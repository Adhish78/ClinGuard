import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for `adminPageResolver` Zero-PHI Clinical Digest Feed
 * queries (`src/resolvers/adminPageResolver.ts`, `src/digests/digestPublisher.ts`,
 * `src/auth/qaReviewerAuth.ts`).
 *
 * Verifies `ADMINISTER_PROJECTS` permission gating, newest-first ordering across
 * `GENERAL` and `QA_ONLY` digests, NaN limit resilience, and strict filtering of
 * `QA_ONLY` rows when an explicit QA Reviewer allowlist excludes the admin caller.
 */

const state: ForgeMockState = createForgeMockState();

/** Invokes `adminPageResolver` with an explicit `backendRuntimePayload.principal.accountId`. */
function invokeAdminResolver(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  payload: Record<string, unknown> = {},
  accountId = '712020:admin-user'
) {
  return resolverFn(
    { call: { functionKey, payload }, context: {} },
    { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId } }
  );
}

describe('adminPageResolver Zero-PHI Digest Feed', () => {
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Reading the Zero-PHI Digest Feed from the Admin Page requires `ADMINISTER_PROJECTS`.
  it('rejects non-admin callers on getDigestFeed', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = false;
    const { adminPageResolver } = await import('../../src/index');

    await expect(
      invokeAdminResolver(adminPageResolver, 'getDigestFeed')
    ).rejects.toThrow(/FORBIDDEN/);
  });

  // Verify newest-first sorting, safe `limit` normalization, and QA Reviewer allowlist gating for `QA_ONLY` rows.
  it('returns persisted GENERAL and QA_ONLY digests sorted newest-first and respects QA allowlist', async () => {
    const { emitZeroPhiDigest } = await import('../../src/digests/digestPublisher');
    const { adminPageResolver } = await import('../../src/index');

    // Step 1: Persist one GENERAL CAPA digest followed chronologically by a QA_ONLY Quarantine digest.
    await emitZeroPhiDigest({
      eventType: 'CAPA_TRIGGERED',
      visibilityScope: 'GENERAL',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      capaKey: 'CLIN-88',
      createdAtUtc: '2026-12-07T01:00:00.000Z',
    });

    await emitZeroPhiDigest({
      eventType: 'QUARANTINE_RAISED',
      issueKey: 'CLIN-42',
      actionRequired: 'QA Reviewer check',
      createdAtUtc: '2026-12-07T02:00:00.000Z',
    });

    // Step 2: With no explicit QA allowlist configured, an admin inherits QA access and sees both newest-first.
    // Pass `limit: Number.NaN` to confirm defensive fallback to the default page size.
    const allRes = (await invokeAdminResolver(adminPageResolver, 'getDigestFeed', {
      scopeFilter: 'ALL',
      limit: Number.NaN,
    })) as {
      includeQaOnly: boolean;
      items: Array<{ eventType: string; visibilityScope: string }>;
    };

    expect(allRes.includeQaOnly).toBe(true);
    expect(allRes.items.map((i) => i.eventType)).toEqual([
      'QUARANTINE_RAISED',
      'CAPA_TRIGGERED',
    ]);

    const generalOnly = (await invokeAdminResolver(adminPageResolver, 'getDigestFeed', {
      scopeFilter: 'GENERAL',
    })) as { items: Array<{ eventType: string }> };
    expect(generalOnly.items.map((i) => i.eventType)).toEqual(['CAPA_TRIGGERED']);

    const qaOnly = (await invokeAdminResolver(adminPageResolver, 'getDigestFeed', {
      scopeFilter: 'QA_ONLY',
    })) as { items: Array<{ eventType: string }> };
    expect(qaOnly.items.map((i) => i.eventType)).toEqual(['QUARANTINE_RAISED']);

    // Step 3: When an explicit QA allowlist excludes this admin, `QA_ONLY` rows are withheld even when filtered.
    state.kvs.set('acl:qa-reviewers', { accountIds: ['712020:qa-specialist'] });
    const filteredRes = (await invokeAdminResolver(adminPageResolver, 'getDigestFeed', {
      scopeFilter: 'ALL',
    })) as {
      includeQaOnly: boolean;
      items: Array<{ eventType: string; visibilityScope: string }>;
    };

    expect(filteredRes.includeQaOnly).toBe(false);
    expect(filteredRes.items.map((i) => i.eventType)).toEqual(['CAPA_TRIGGERED']);

    const withheldQaFilter = (await invokeAdminResolver(adminPageResolver, 'getDigestFeed', {
      scopeFilter: 'QA_ONLY',
    })) as { includeQaOnly: boolean; items: unknown[] };
    expect(withheldQaFilter.includeQaOnly).toBe(false);
    expect(withheldQaFilter.items).toEqual([]);
  });
});

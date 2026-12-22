import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for zero-config lazy initialization across `adminPageResolver`
 * and `issuePanelResolver` (`src/db/appInit.ts`, `src/resolvers/adminPageResolver.ts`,
 * `src/resolvers/issuePanelResolver.ts`), removal of manual migration endpoints,
 * and `slaCheck` schema-readiness self-healing (`src/handlers/lifecycle.ts`).
 */

const state: ForgeMockState = createForgeMockState();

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

function invokeIssuePanel(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  payload: Record<string, unknown> = {},
  accountId = '712020:qa-reviewer-1'
) {
  return resolverFn(
    { call: { functionKey, payload }, context: {} },
    { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId } }
  );
}

describe('Zero-config lazy initialization & migration queue fallback (integration)', () => {
  beforeEach(() => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
  });

  // Unauthorized callers must fail closed before lazy initialization touches SQL or KVS.
  it('rejects unauthorized callers before lazy-initializing tables or baseline fixtures', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = false;
    state.userPermissions.BROWSE_PROJECTS = false;
    const { adminPageResolver, issuePanelResolver } = await import('../../src/index');

    await expect(invokeAdminResolver(adminPageResolver, 'getDigestFeed')).rejects.toThrow(
      /FORBIDDEN/
    );
    await expect(
      invokeIssuePanel(issuePanelResolver, 'getIssueComplianceState', { issueKey: 'CLIN-301' })
    ).rejects.toThrow(/FORBIDDEN/);

    expect(state.tables.size).toBe(0);
    expect(state.kvs.get('sql:schemaVersion')).toBeUndefined();
    expect(state.kvs.get('sim:edc-records')).toBeUndefined();
  });

  // Manual schema migration endpoints must be removed from `adminPageResolver`.
  it('removes manual getMigrationStatus and runAndVerifyMigrations endpoints from adminPageResolver', async () => {
    const { adminPageResolver } = await import('../../src/index');

    await expect(invokeAdminResolver(adminPageResolver, 'getMigrationStatus')).rejects.toThrow(
      /Resolver has no definition/i
    );
    await expect(invokeAdminResolver(adminPageResolver, 'runAndVerifyMigrations')).rejects.toThrow(
      /Resolver has no definition/i
    );
  });

  // First load of adminPageResolver on an uninitialized site runs DDL inline and seeds baseline fixtures once.
  it('lazy-initializes schema tables inline and seeds baseline simulator fixtures once on first adminPageResolver load', async () => {
    const { adminPageResolver } = await import('../../src/index');

    expect(state.tables.size).toBe(0);
    expect(state.kvs.get('sql:schemaVersion')).toBeUndefined();

    const digestRes = (await invokeAdminResolver(adminPageResolver, 'getDigestFeed')) as {
      items: unknown[];
    };
    expect(digestRes.items).toEqual([]);
    expect(state.kvs.get('sql:schemaVersion')).toBe(4);
    expect(Array.from(state.tables.keys())).toEqual(
      expect.arrayContaining([
        'part11_ledger',
        'deviation_events',
        'scrub_audit_log',
        'digest_feed',
      ])
    );

    const edcRecords = state.kvs.get('sim:edc-records') as Array<{ recordId: string }>;
    const ehrValidations = state.kvs.get('sim:ehr-validations') as Array<{ validationId: string }>;
    const docSummaries = state.kvs.get('sim:doc-summaries') as Array<{ docId: string }>;
    expect(edcRecords).toHaveLength(2);
    expect(ehrValidations).toHaveLength(1);
    expect(docSummaries).toHaveLength(1);
    expect(state.kvs.get('sim:baselineSeeded')).toBe(true);

    // Mutate simulator collections to verify a second resolver load does not re-seed or overwrite.
    state.kvs.set('sim:edc-records', [...edcRecords, { recordId: 'CUSTOM-KEEP' }]);
    await invokeAdminResolver(adminPageResolver, 'getSimulatorStatus');
    const persistedEdc = state.kvs.get('sim:edc-records') as Array<{ recordId: string }>;
    expect(persistedEdc.some((r) => r.recordId === 'CUSTOM-KEEP')).toBe(true);
  });

  // First load of issuePanelResolver on an uninitialized site also runs DDL inline and seeds baseline fixtures once.
  it('lazy-initializes schema tables and baseline fixtures on first issuePanelResolver load', async () => {
    state.jiraIssues.set('CLIN-301', {
      id: '10301',
      key: 'CLIN-301',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] ONC-302 / Site-014 — 3-in-30 Minor Deviation Threshold',
        description: null,
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        reporter: { accountId: '712020:system-reporter', displayName: 'ClinGuard Bot' },
        labels: ['clinguard-capa'],
        attachment: [],
      },
    });

    const { issuePanelResolver } = await import('../../src/index');

    const res = (await invokeIssuePanel(issuePanelResolver, 'getIssueComplianceState', {
      issueKey: 'CLIN-301',
    })) as {
      issueKey: string;
      chainVerification: { status: string };
    };

    expect(res.issueKey).toBe('CLIN-301');
    expect(res.chainVerification.status).toBe('CHAIN_VALID');
    expect(state.kvs.get('sql:schemaVersion')).toBe(4);
    expect(state.tables.has('part11_ledger')).toBe(true);
    expect(state.tables.has('deviation_events')).toBe(true);
    expect(state.tables.has('scrub_audit_log')).toBe(true);
    expect(state.tables.has('digest_feed')).toBe(true);
    expect(state.kvs.get('sim:baselineSeeded')).toBe(true);
  });

  // When inline DDL cannot complete immediately (e.g. DDL in flight / rate-limited), lazy init falls back to schema-migration-queue without failing.
  it('falls back gracefully to schema-migration-queue when inline DDL is in flight or fails transiently', async () => {
    // Exceed inline MAX_RETRY_ATTEMPTS (5 in Vitest) so inline migration falls back to queue.
    state.migrationFailuresRemaining = 6;

    const { adminPageResolver, migrationConsumer } = await import('../../src/index');

    const digestRes = (await invokeAdminResolver(adminPageResolver, 'getDigestFeed')) as {
      items: unknown[];
    };
    expect(digestRes.items).toEqual([]);
    expect(state.kvs.get('sql:schemaVersion')).toBeUndefined();
    expect(state.queues.get('schema-migration-queue')?.length).toBe(1);
    expect(state.kvs.get('sim:baselineSeeded')).toBe(true);

    // Once the in-flight DDL clears, draining schema-migration-queue finishes provisioning tables.
    state.migrationFailuresRemaining = 0;
    await drainQueue(state, 'schema-migration-queue', migrationConsumer);
    expect(state.kvs.get('sql:schemaVersion')).toBe(4);
    expect(state.tables.has('part11_ledger')).toBe(true);
  });

  // `slaCheck` must self-heal pending migrations on first run and skip re-enqueueing once at version 4.
  it('enqueues migration on slaCheck only while sql:schemaVersion is behind target', async () => {
    const { slaCheck, migrationConsumer } = await import('../../src/index');

    const first = await slaCheck({}, { installContext: 'ari:cloud:jira::site/test-site' });
    expect(first.migrationCheck.enqueued).toBe(true);

    await drainQueue(state, 'schema-migration-queue', migrationConsumer);

    const second = await slaCheck({}, { installContext: 'ari:cloud:jira::site/test-site' });
    expect(second.migrationCheck.enqueued).toBe(false);
    expect(second.migrationCheck.schemaVersion).toBe(4);
  });
});

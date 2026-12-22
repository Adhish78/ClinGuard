import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for `adminPageResolver` Roles, Segregation of Duties (SoD),
 * and Sign-Off PIN administrative controls (`src/resolvers/adminPageResolver.ts`,
 * `src/auth/part11RoleAuth.ts`, `src/part11/pinStore.ts`).
 *
 * Verifies `ADMINISTER_PROJECTS` enforcement, role allowlist persistence in
 * `@forge/kvs`, Demo SoD Override toggling, and administrative Sign-Off PIN reset
 * without leaking the prior PIN secret or hash.
 */

const state: ForgeMockState = createForgeMockState();

/**
 * Invokes an `@forge/resolver` handler passing `backendRuntimePayload.principal.accountId`
 * so Forge's resolver wrapper binds the verified caller identity.
 */
function invokeAdmin(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  payload: Record<string, unknown> = {},
  accountId = '712020:org-admin'
) {
  return resolverFn(
    { call: { functionKey, payload }, context: {} },
    { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId } }
  );
}

describe('adminPageResolver Roles, SoD & PIN Admin endpoints (integration)', () => {
  // Run full schema migrations before each test so admin endpoints operate against initialized tables.
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // All four Roles/SoD/PIN Admin endpoints must fail closed with `FORBIDDEN` for non-admin users.
  it('rejects non-admin callers on Roles, SoD & PIN Admin endpoints', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = false;
    const { adminPageResolver } = await import('../../src/index');

    await expect(
      invokeAdmin(adminPageResolver, 'getRolesSodAdminState')
    ).rejects.toThrow(/FORBIDDEN/);

    await expect(
      invokeAdmin(adminPageResolver, 'saveRoleAllowlists', {
        crcAnalysts: { accountIds: ['u-1'] },
      })
    ).rejects.toThrow(/FORBIDDEN/);

    await expect(
      invokeAdmin(adminPageResolver, 'setDemoSodOverride', { enabled: true })
    ).rejects.toThrow(/FORBIDDEN/);

    await expect(
      invokeAdmin(adminPageResolver, 'adminResetUserPin', { targetAccountId: 'u-1' })
    ).rejects.toThrow(/FORBIDDEN/);
  });

  // Verify round-trip KVS state for role allowlists, Demo SoD Override, and secret/lockout cleanup on PIN reset.
  it('persists role allowlists, toggles Demo SoD Override, and resets user Sign-Off PIN without revealing prior PIN', async () => {
    const { adminPageResolver, issuePanelResolver } = await import('../../src/index');

    // Step 1: Confirm Single-User Demo Mode is enabled by default before any override is persisted.
    const initial = (await invokeAdmin(
      adminPageResolver,
      'getRolesSodAdminState'
    )) as {
      demoSodOverride: boolean;
      allowlists: {
        crcAnalysts: { accountIds: string[] };
        qaReviewers: { accountIds: string[] };
        piChangeLeads: { accountIds: string[] };
      };
    };
    expect(initial.demoSodOverride).toBe(true);
    expect(state.kvs.get('config:demo-sod-override')).toBeUndefined();
    expect(initial.allowlists.qaReviewers.accountIds).toEqual([]);

    // Step 2: Persist account/group allowlists for CRC Analysts, QA Reviewers, and PI/Change Leads.
    const saved = (await invokeAdmin(adminPageResolver, 'saveRoleAllowlists', {
      crcAnalysts: { accountIds: ['712020:crc-1'], groupNames: ['clinical-crcs'] },
      qaReviewers: { accountIds: ['712020:qa-1'], groupNames: ['clinguard-qa'] },
      piChangeLeads: { accountIds: ['712020:pi-1'], groupNames: ['clinical-pis'] },
    })) as {
      allowlists: {
        crcAnalysts: { accountIds: string[]; groupNames: string[] };
        qaReviewers: { accountIds: string[]; groupNames: string[] };
        piChangeLeads: { accountIds: string[]; groupNames: string[] };
      };
    };
    expect(saved.allowlists.crcAnalysts.accountIds).toEqual(['712020:crc-1']);
    expect(saved.allowlists.qaReviewers.groupNames).toEqual(['clinguard-qa']);
    expect(saved.allowlists.piChangeLeads.accountIds).toEqual(['712020:pi-1']);

    // Step 3: Switch to Strict Two-Person Approval (false) and verify KVS persistence under `config:demo-sod-override`.
    const strictMode = (await invokeAdmin(adminPageResolver, 'setDemoSodOverride', {
      enabled: false,
    })) as { demoSodOverride: boolean };
    expect(strictMode.demoSodOverride).toBe(false);
    expect(state.kvs.get('config:demo-sod-override')).toBe(false);

    const toggledBack = (await invokeAdmin(adminPageResolver, 'setDemoSodOverride', {
      enabled: true,
    })) as { demoSodOverride: boolean };
    expect(toggledBack.demoSodOverride).toBe(true);
    expect(state.kvs.get('config:demo-sod-override')).toBe(true);

    // Step 4: Enroll a PIN for a target user, then lock them out and verify adminResetUserPin clears both
    await issuePanelResolver(
      { call: { functionKey: 'enrollOrUpdatePin', payload: { newPin: '482910' } }, context: {} },
      { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId: '712020:target-u' } }
    );
    state.kvs.set('pin:lockout:712020:target-u', {
      failedAttempts: 5,
      lockedUntilUtc: new Date(Date.now() + 600_000).toISOString(),
    });
    expect(state.kvsSecrets.has('pin:cred:712020:target-u')).toBe(true);

    const resetResult = (await invokeAdmin(adminPageResolver, 'adminResetUserPin', {
      targetAccountId: '712020:target-u',
    })) as Record<string, unknown>;

    // Reset response must never echo the enrolled PIN and must wipe both `kvsSecrets` credential and `kvs` lockout.
    expect(resetResult).toEqual({
      targetAccountId: '712020:target-u',
      reset: true,
    });
    expect(JSON.stringify(resetResult)).not.toContain('482910');
    expect(state.kvsSecrets.has('pin:cred:712020:target-u')).toBe(false);
    expect(state.kvs.has('pin:lockout:712020:target-u')).toBe(false);
  });
});

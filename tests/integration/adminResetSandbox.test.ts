import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for `adminPageResolver` cross-store `resetSandboxBaseline`
 * (`src/resolvers/adminPageResolver.ts`, `src/simulator/sandboxReset.ts`).
 *
 * Verifies confirmation + `ADMINISTER_PROJECTS` safety guards, partial reset
 * mode (`includeJiraAndLedgerCleanup: false`, preserving `part11_ledger` and
 * Jira issues while wiping non-ledger SQL tables, Teamwork Graph `clinguard-sim`
 * objects, and KVS simulator collections), and full cleanup mode (`true`)
 * including `part11_ledger` wipe, created Major CAPA deletion, anchor hold/link
 * clearing on `CLIN-EHR-402`, and clean replay.
 */

const state: ForgeMockState = createForgeMockState();

/** Invokes an `@forge/resolver` handler with an explicit `backendRuntimePayload` principal. */
function invokeResolver(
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

/** Seeds the anchor `EHR Build Change` issue (`CLIN-EHR-402`) used across EHR gate and reset tests. */
function seedAnchorEhrIssue(key = 'CLIN-EHR-402') {
  state.jiraIssues.set(key, {
    id: '20402',
    key,
    fields: {
      project: { key: 'CLIN' },
      issuetype: { name: 'EHR Build Change' },
      summary: 'Epic Q3 Orderset Promotion',
      status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      labels: ['ehr-change'],
      reporter: { accountId: '712020:requester' },
    },
  });
}

describe('adminPageResolver resetSandboxBaseline (cross-store reset)', () => {
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Unconfirmed reset requests and non-admin callers must abort without mutating KVS or SQL.
  it('rejects non-admin callers and unconfirmed reset requests without mutating any store', async () => {
    const { adminPageResolver, onConnectionChange, escalationConsumer } = await import(
      '../../src/index'
    );

    // Step 1: Populate simulator state and trigger 3-in-30 escalation so all stores are non-empty.
    await onConnectionChange({
      action: 'CREATED',
      connectionId: 'conn-reset-guard',
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });
    await drainQueue(state, 'escalation-queue', escalationConsumer);
    await invokeResolver(adminPageResolver, 'injectThirdMinorDeviation');
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const edcCountBefore = (state.kvs.get('sim:edc-records') as unknown[]).length;
    const devCountBefore = state.tables.get('deviation_events')?.rows.length ?? 0;

    // Step 2: Reject `confirmed: false` even for an admin caller.
    await expect(
      invokeResolver(adminPageResolver, 'resetSandboxBaseline', {
        confirmed: false,
        includeJiraAndLedgerCleanup: true,
      })
    ).rejects.toThrow(/CONFIRMATION_REQUIRED/i);

    // Step 3: Reject non-admin caller even when `confirmed: true`.
    state.userPermissions.ADMINISTER_PROJECTS = false;
    await expect(
      invokeResolver(adminPageResolver, 'resetSandboxBaseline', {
        confirmed: true,
        includeJiraAndLedgerCleanup: true,
      })
    ).rejects.toThrow(/FORBIDDEN/);

    expect((state.kvs.get('sim:edc-records') as unknown[]).length).toBe(edcCountBefore);
    expect(state.tables.get('deviation_events')?.rows.length ?? 0).toBe(devCountBefore);
  });

  // Default partial reset wipes simulator state, graph objects, and non-ledger SQL tables while keeping Part 11/Jira intact.
  it('resets KVS simulator collections, Teamwork Graph, and non-ledger SQL tables while preserving PINs, role allowlists, SOP mappings, part11_ledger, and Jira issues when includeJiraAndLedgerCleanup is false', async () => {
    const {
      adminPageResolver,
      issuePanelResolver,
      onConnectionChange,
      escalationConsumer,
      part11LedgerConsumer,
    } = await import('../../src/index');

    seedAnchorEhrIssue('CLIN-EHR-402');

    // Step 1: Configure Sign-Off PIN, lockout sentinel, role allowlists, and custom Controlled SOP mapping.
    await invokeResolver(
      issuePanelResolver,
      'enrollOrUpdatePin',
      { newPin: '739204' },
      '712020:crc-user'
    );
    state.kvs.set('pin:lockout:712020:locked-user', {
      failedAttempts: 5,
      lockedUntilUtc: '2099-01-01T00:00:00.000Z',
    });
    await invokeResolver(adminPageResolver, 'saveRoleAllowlists', {
      crcAnalysts: { accountIds: ['712020:crc-user'], groupNames: [], groupIds: [] },
      qaReviewers: { accountIds: ['712020:qa-user'], groupNames: [], groupIds: [] },
      piChangeLeads: { accountIds: ['712020:pi-user'], groupNames: [], groupIds: [] },
    });
    await invokeResolver(adminPageResolver, 'saveSopMappings', {
      mappings: {
        OUT_OF_WINDOW_VISIT: {
          sopCode: 'SOP-CUSTOM-99',
          sopVersion: 'v9.0',
          pageId: 'sop-custom-99',
          title: 'Custom Controlled SOP',
          relativeUrl: '/wiki/spaces/CLIN/pages/sop-custom-99',
        },
      },
    });

    await onConnectionChange({
      action: 'CREATED',
      connectionId: 'conn-reset-001',
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Step 2: Inject 3rd Minor Deviation + SUP failure + dirty PHI leak + 1 Electronic Signature.
    await invokeResolver(adminPageResolver, 'injectThirdMinorDeviation');
    await invokeResolver(adminPageResolver, 'injectSupValidationFailure');
    await invokeResolver(adminPageResolver, 'simulateDirtyEdcPayload');
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const createdCapas = (state.kvs.get('sim:createdJiraKeys') as string[]) ?? [];
    expect(createdCapas.length).toBeGreaterThanOrEqual(2);
    const firstCapaKey = createdCapas[0];

    await invokeResolver(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: firstCapaKey, meaningOfSignature: 'Reviewed', pin: '739204' },
      '712020:crc-user'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    expect((state.tables.get('part11_ledger')?.rows ?? []).length).toBe(1);
    expect((state.tables.get('scrub_audit_log')?.rows ?? []).length).toBe(1);
    expect((state.tables.get('digest_feed')?.rows ?? []).length).toBeGreaterThan(0);

    // Step 3: Clear spies so we can assert the exact sequential single-statement DELETE order and graph calls.
    state.sqlStatements = [];
    state.graphDeleteCalls = [];
    state.graphSetObjectsCalls = [];
    state.queues.set('escalation-queue', []);

    const resetResult = (await invokeResolver(adminPageResolver, 'resetSandboxBaseline', {
      confirmed: true,
      includeJiraAndLedgerCleanup: false,
    })) as {
      reset: boolean;
      includeJiraAndLedgerCleanup: boolean;
      deletedSqlTables: string[];
      cleanedJiraKeys: string[];
      ingestion: { enqueuedCount: number };
      preserved: {
        connectionId: string | null;
        schemaVersion: number;
      };
      status: {
        syncHealth: { enqueuedCount: number };
        fixtures: { edcCount: number; ehrCount: number; docCount: number };
      };
    };

    expect(resetResult.reset).toBe(true);
    expect(resetResult.includeJiraAndLedgerCleanup).toBe(false);
    expect(resetResult.preserved.connectionId).toBe('conn-reset-001');
    expect(resetResult.ingestion.enqueuedCount).toBe(3);
    expect(resetResult.status.syncHealth.enqueuedCount).toBe(3);
    expect(resetResult.status.fixtures).toMatchObject({ edcCount: 2, ehrCount: 1, docCount: 1 });

    // (1) Preserved KVS credentials, allowlists, SOP mappings, connectionId, schemaVersion
    expect(state.kvs.get('connector:activeConnectionId')).toBe('conn-reset-001');
    expect(state.kvsSecrets.get('pin:cred:712020:crc-user')).toBeDefined();
    expect(state.kvs.get('pin:lockout:712020:locked-user')).toBeDefined();
    expect((state.kvs.get('acl:crc-analysts') as { accountIds: string[] }).accountIds).toEqual([
      '712020:crc-user',
    ]);
    expect(
      (state.kvs.get('config:sop-mappings') as Record<string, { sopCode: string }>)
        .OUT_OF_WINDOW_VISIT.sopCode
    ).toBe('SOP-CUSTOM-99');

    // (2) Teamwork Graph deleted source: 'clinguard-sim' and re-ingested baseline (4 objects)
    expect(state.graphDeleteCalls).toEqual([
      {
        connectionId: 'conn-reset-001',
        objectType: 'atlassian:work-item',
        properties: { source: 'clinguard-sim' },
      },
      {
        connectionId: 'conn-reset-001',
        objectType: 'atlassian:document',
        properties: { source: 'clinguard-sim' },
      },
    ]);
    expect(state.graphSetObjectsCalls).toHaveLength(1);
    expect(state.graphObjects.size).toBe(4);

    // (3) Sequential single-statement DELETE FROM statements without wiping part11_ledger
    expect(state.sqlStatements).toEqual([
      'DELETE FROM digest_feed',
      'DELETE FROM scrub_audit_log',
      'DELETE FROM deviation_events',
    ]);
    expect(state.tables.get('digest_feed')?.rows ?? []).toHaveLength(0);
    expect(state.tables.get('scrub_audit_log')?.rows ?? []).toHaveLength(0);
    expect(state.tables.get('deviation_events')?.rows ?? []).toHaveLength(0);
    expect(state.tables.get('part11_ledger')?.rows ?? []).toHaveLength(1);

    // (4) Jira CAPAs and anchor holds untouched when includeJiraAndLedgerCleanup = false
    expect(resetResult.cleanedJiraKeys).toEqual([]);
    expect(state.jiraIssues.has(firstCapaKey)).toBe(true);
    expect(
      (state.jiraIssues.get('CLIN-EHR-402')?.fields.labels as string[]) ?? []
    ).toContain('promotion-blocked');
  });

  // Full cleanup mode deletes simulator-created Major CAPAs, clears anchor holds/`Blocks` links, wipes `part11_ledger`, and allows clean replay.
  it('performs full Jira Major CAPA cleanup, anchor hold/link clearing, part11_ledger wipe, and supports clean replay when includeJiraAndLedgerCleanup is true', async () => {
    const {
      adminPageResolver,
      issuePanelResolver,
      onConnectionChange,
      escalationConsumer,
      part11LedgerConsumer,
    } = await import('../../src/index');

    seedAnchorEhrIssue('CLIN-EHR-402');

    // Step 1: Enroll Sign-Off PINs and configure role allowlists.
    await invokeResolver(
      issuePanelResolver,
      'enrollOrUpdatePin',
      { newPin: '842915' },
      '712020:crc-user'
    );
    await invokeResolver(adminPageResolver, 'saveRoleAllowlists', {
      crcAnalysts: { accountIds: ['712020:crc-user'], groupNames: [], groupIds: [] },
      qaReviewers: { accountIds: ['712020:qa-user'], groupNames: [], groupIds: [] },
      piChangeLeads: { accountIds: ['712020:pi-user'], groupNames: [], groupIds: [] },
    });

    await onConnectionChange({
      action: 'CREATED',
      connectionId: 'conn-reset-full',
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Step 2: Trigger 3-in-30 CAPA, TST FAILED, SUP FAILED (Blocks + promotion-blocked), and Part 11 sign-off.
    await invokeResolver(adminPageResolver, 'injectThirdMinorDeviation');
    await invokeResolver(adminPageResolver, 'injectSimulatorPreset', { preset: 'TST_FAILED' });
    await invokeResolver(adminPageResolver, 'injectSupValidationFailure');
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const createdCapas = [...((state.kvs.get('sim:createdJiraKeys') as string[]) ?? [])];
    expect(createdCapas).toHaveLength(2);

    // Add an unrelated Relates link (must remain) and a residual Blocks link (must be cleared) on CLIN-EHR-402
    state.jiraIssues.set('CLIN-UNRELATED', {
      id: '29999',
      key: 'CLIN-UNRELATED',
      fields: { project: { key: 'CLIN' }, issuetype: { name: 'Task' }, summary: 'Unrelated' },
    });
    state.jiraIssueLinks.push(
      {
        id: 'relates-keep-1',
        type: 'Relates',
        inwardIssue: 'CLIN-EHR-402',
        outwardIssue: 'CLIN-UNRELATED',
      },
      {
        id: 'blocks-residual-1',
        type: 'Blocks',
        inwardIssue: 'CLIN-EHR-402',
        outwardIssue: 'CLIN-UNRELATED',
      }
    );

    await invokeResolver(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: createdCapas[0], meaningOfSignature: 'Reviewed', pin: '842915' },
      '712020:crc-user'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Step 3: Execute full reset and verify all 4 SQL tables are wiped sequentially.
    state.sqlStatements = [];
    state.queues.set('escalation-queue', []);

    const resetResult = (await invokeResolver(adminPageResolver, 'resetSandboxBaseline', {
      confirmed: true,
      includeJiraAndLedgerCleanup: true,
    })) as {
      reset: boolean;
      includeJiraAndLedgerCleanup: boolean;
      deletedSqlTables: string[];
      cleanedJiraKeys: string[];
      clearedAnchorChangeKey: string | null;
      clearedBlocksLinksCount: number;
    };

    expect(resetResult.reset).toBe(true);
    expect(resetResult.includeJiraAndLedgerCleanup).toBe(true);
    expect(resetResult.deletedSqlTables).toEqual([
      'digest_feed',
      'scrub_audit_log',
      'deviation_events',
      'part11_ledger',
    ]);
    expect(state.sqlStatements).toEqual([
      'DELETE FROM digest_feed',
      'DELETE FROM scrub_audit_log',
      'DELETE FROM deviation_events',
      'DELETE FROM part11_ledger',
    ]);
    expect(state.tables.get('part11_ledger')?.rows ?? []).toHaveLength(0);

    // Created Major CAPAs deleted and sim:createdJiraKeys cleared
    expect(resetResult.cleanedJiraKeys).toEqual(createdCapas);
    for (const capaKey of createdCapas) {
      expect(state.jiraIssues.has(capaKey)).toBe(false);
    }
    expect(state.kvs.get('sim:createdJiraKeys')).toEqual([]);

    // Anchor change key cleared of tst-failed, promotion-blocked, clinguard.ehrGate, and Blocks links
    expect(resetResult.clearedAnchorChangeKey).toBe('CLIN-EHR-402');
    expect(resetResult.clearedBlocksLinksCount).toBe(1);
    const anchorLabels = (state.jiraIssues.get('CLIN-EHR-402')?.fields.labels as string[]) ?? [];
    expect(anchorLabels).toContain('ehr-change');
    expect(anchorLabels).not.toContain('tst-failed');
    expect(anchorLabels).not.toContain('promotion-blocked');
    expect(state.jiraIssueProperties.get('CLIN-EHR-402')?.has('clinguard.ehrGate')).toBe(false);
    expect(
      state.jiraIssueLinks.some(
        (l) =>
          l.type === 'Blocks' &&
          (l.inwardIssue === 'CLIN-EHR-402' || l.outwardIssue === 'CLIN-EHR-402')
      )
    ).toBe(false);
    expect(
      state.jiraIssueLinks.some(
        (l) => l.type === 'Relates' && l.inwardIssue === 'CLIN-EHR-402'
      )
    ).toBe(true);

    // Step 4: Clean replay: drain baseline re-ingestion events, then trigger 3-in-30 again.
    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(state.tables.get('deviation_events')?.rows ?? []).toHaveLength(3); // 2 baseline EDC + 1 TST PASSED

    await invokeResolver(adminPageResolver, 'injectThirdMinorDeviation');
    await drainQueue(state, 'escalation-queue', escalationConsumer);
    const replayedCapas = (state.kvs.get('sim:createdJiraKeys') as string[]) ?? [];
    expect(replayedCapas).toHaveLength(1);
    expect(replayedCapas[0]).not.toBe(createdCapas[0]);
  });

  // Full reset deletes auto-created clinguard-ehr-change tickets, untracked clinguard-capa tickets,
  // clears clinguard-quarantined holds/security, and resets sim:anchorChangeKey back to CLIN-EHR-402.
  it('deletes demo clinguard-ehr-change & untracked clinguard-capa tickets, clears clinguard-quarantined issues, and resets sim:anchorChangeKey to default', async () => {
    const {
      adminPageResolver,
      onConnectionChange,
      escalationConsumer,
      jiraIssueTrigger,
    } = await import('../../src/index');

    await onConnectionChange({
      action: 'CREATED',
      connectionId: 'conn-reset-chapter1',
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Chapter 2: auto-provision a real demo EHR Build Change (`clinguard-ehr-change`) and trigger SUP FAILED.
    await invokeResolver(adminPageResolver, 'injectSupValidationFailure');
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const provisionedAnchorKey = state.kvs.get('sim:anchorChangeKey') as string;
    expect(provisionedAnchorKey).toBeDefined();
    expect(provisionedAnchorKey).not.toBe('CLIN-EHR-402');
    expect(
      (state.jiraIssues.get(provisionedAnchorKey)?.fields.labels as string[]) ?? []
    ).toContain('clinguard-ehr-change');

    // Also leave an older untracked demo CAPA and a separate manually quarantined Protocol Deviation ticket.
    state.jiraIssues.set('CLIN-OLD-CAPA', {
      id: '90001',
      key: 'CLIN-OLD-CAPA',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: 'Old untracked CAPA',
        labels: ['clinguard-capa', 'minor-3in30'],
      },
    });
    state.jiraIssues.set('CLIN-MANUAL-DEV', {
      id: '90002',
      key: 'CLIN-MANUAL-DEV',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Protocol Deviation' },
        summary: 'Manual test ticket',
        description: 'Patient MRN-88421 DOB 1984-07-19',
        labels: ['protocol-deviation'],
      },
    });
    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-MANUAL-DEV'),
      },
      {}
    );

    expect(
      (state.jiraIssues.get('CLIN-MANUAL-DEV')?.fields.labels as string[]) ?? []
    ).toContain('clinguard-quarantined');
    expect(state.jiraIssueProperties.get('CLIN-MANUAL-DEV')?.get('clinguard.quarantined')).toBe(
      true
    );

    state.queues.set('escalation-queue', []);

    const resetResult = (await invokeResolver(adminPageResolver, 'resetSandboxBaseline', {
      confirmed: true,
      includeJiraAndLedgerCleanup: true,
    })) as {
      cleanedJiraKeys: string[];
      deletedDemoEhrKeys: string[];
      unquarantinedJiraKeys: string[];
      anchorResetToDefault: boolean;
      status: { syncHealth: { anchorChangeKey: string } };
    };

    expect(resetResult.cleanedJiraKeys).toContain('CLIN-OLD-CAPA');
    expect(resetResult.deletedDemoEhrKeys).toContain(provisionedAnchorKey);
    expect(resetResult.unquarantinedJiraKeys).toEqual(['CLIN-MANUAL-DEV']);
    expect(resetResult.anchorResetToDefault).toBe(true);
    expect(resetResult.status.syncHealth.anchorChangeKey).toBe('CLIN-EHR-402');
    expect(state.kvs.get('sim:anchorChangeKey')).toBe('CLIN-EHR-402');

    // Demo CAPA and demo EHR Build Change deleted; manual test ticket preserved without Quarantine lock.
    expect(state.jiraIssues.has(provisionedAnchorKey)).toBe(false);
    expect(state.jiraIssues.has('CLIN-OLD-CAPA')).toBe(false);
    expect(state.jiraIssues.has('CLIN-MANUAL-DEV')).toBe(true);
    const manualLabels =
      (state.jiraIssues.get('CLIN-MANUAL-DEV')?.fields.labels as string[]) ?? [];
    expect(manualLabels).not.toContain('clinguard-quarantined');
    expect(state.jiraIssueProperties.get('CLIN-MANUAL-DEV')?.get('clinguard.quarantined')).toBe(
      false
    );
    expect(state.jiraIssues.get('CLIN-MANUAL-DEV')?.fields.security).toBeNull();
  });
});

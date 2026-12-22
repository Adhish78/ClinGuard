import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for `adminPageResolver` Simulator Cockpit & Connector Sync
 * Health endpoints (`src/resolvers/adminPageResolver.ts`,
 * `src/simulator/ingestionPipeline.ts`, `src/privacy/safeHarborScrubber.ts`).
 *
 * Verifies admin gating, live `TaskInfo` and partial `setObjects()` rejection
 * visibility, zero auto-created Jira issues for clean baseline records (ADR-0003),
 * and pre-ingestion PHI quarantine (`REJECTED_PRE_INGEST`) on `simulateDirtyEdcPayload`.
 */

const state: ForgeMockState = createForgeMockState();

/** Invokes `adminPageResolver` with an explicit verified `backendRuntimePayload` caller. */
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

describe('adminPageResolver Simulator Cockpit & Connector Sync Health', () => {
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Simulator Cockpit mutations and status views require `ADMINISTER_PROJECTS`.
  it('rejects non-admin callers on simulator resolver functions', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = false;
    const { adminPageResolver } = await import('../../src/index');

    for (const fnKey of ['getSimulatorStatus', 'syncSimulatorBaseline', 'simulateDirtyEdcPayload']) {
      await expect(invokeAdminResolver(adminPageResolver, fnKey)).rejects.toThrow(/FORBIDDEN/);
    }
  });

  // Verify baseline sync surfaces `graph.setObjects()` accepted/rejected counts without creating Jira issues.
  it('syncSimulatorBaseline and getSimulatorStatus expose live TaskInfo and setObjects counts without creating Jira issues', async () => {
    const { adminPageResolver, onConnectionChange, escalationConsumer } = await import(
      '../../src/index'
    );
    const connectionId = 'conn-admin-001';

    // Step 1: Initialize simulator connection and inject a partial Teamwork Graph rejection for `SUM-ONC-302-014`.
    await onConnectionChange({
      action: 'CREATED',
      connectionId,
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });

    state.graphRejectedObjectIds.add('SUM-ONC-302-014');

    // Step 2: Re-sync baseline and verify partial rejection metrics flow into both sync response and `getSimulatorStatus`.
    const syncRes = (await invokeAdminResolver(adminPageResolver, 'syncSimulatorBaseline')) as {
      ingestion: { acceptedCount: number; rejectedCount: number };
      status: {
        syncHealth: {
          connectionId: string;
          acceptedCount: number;
          rejectedCount: number;
          taskInfo: { completed: boolean } | null;
        };
        fixtures: { edcCount: number; ehrCount: number; docCount: number };
      };
    };

    expect(syncRes.ingestion.acceptedCount).toBe(3);
    expect(syncRes.ingestion.rejectedCount).toBe(1);
    expect(syncRes.status.syncHealth.connectionId).toBe(connectionId);
    expect(syncRes.status.syncHealth.acceptedCount).toBe(3);
    expect(syncRes.status.syncHealth.rejectedCount).toBe(1);
    expect(syncRes.status.syncHealth.taskInfo?.completed).toBe(true);
    expect(syncRes.status.fixtures).toMatchObject({ edcCount: 2, ehrCount: 1, docCount: 1 });

    const liveStatus = (await invokeAdminResolver(adminPageResolver, 'getSimulatorStatus')) as {
      syncHealth: { acceptedCount: number; rejectedCount: number; taskInfo: { completed: boolean } };
    };
    expect(liveStatus.syncHealth.acceptedCount).toBe(3);
    expect(liveStatus.syncHealth.rejectedCount).toBe(1);
    expect(liveStatus.syncHealth.taskInfo.completed).toBe(true);

    // Step 3: Clean baseline records stay in `deviation_events` and Teamwork Graph—never auto-creating Jira issues.
    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(state.apiCalls.some((c) => c.method === 'POST' && c.path.includes('/rest/api/3/issue'))).toBe(false);
  });

  // `simulateDirtyEdcPayload` must block PHI pre-ingestion, log `REJECTED_PRE_INGEST`, and emit `QA_ONLY` digest without storing raw PHI.
  it('simulateDirtyEdcPayload rejects MRN-88421 + full DOB pre-ingestion with zero raw PHI in KVS, Graph, or deviation_events', async () => {
    const { adminPageResolver, onConnectionChange, escalationConsumer } = await import(
      '../../src/index'
    );

    // Step 1: Seed clean baseline and snapshot store counts prior to dirty payload simulation.
    await onConnectionChange({
      action: 'CREATED',
      connectionId: 'conn-admin-002',
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const graphSizeBefore = state.graphObjects.size;
    const edcBefore = (state.kvs.get('sim:edc-records') as unknown[]).length;
    const devRowsBefore = (state.tables.get('deviation_events')?.rows ?? []).length;

    // Step 2: Run dirty payload simulation and assert `HIPAA_08_MRN` / `HIPAA_03_DATE_SPECIFIC` rejection without echoing PHI.
    const leakResult = (await invokeAdminResolver(
      adminPageResolver,
      'simulateDirtyEdcPayload'
    )) as {
      rejected: boolean;
      auditLogId: string;
      matchedRuleIds: string[];
      redactedExcerpt: string;
      digestEmitted: boolean;
    };

    expect(leakResult.rejected).toBe(true);
    expect(leakResult.auditLogId).toBeTruthy();
    expect(leakResult.matchedRuleIds).toContain('HIPAA_08_MRN');
    expect(leakResult.matchedRuleIds).toContain('HIPAA_03_DATE_SPECIFIC');
    expect(leakResult.redactedExcerpt).not.toContain('MRN-88421');
    expect(leakResult.redactedExcerpt).not.toContain('1984-07-19');
    expect(leakResult.digestEmitted).toBe(true);

    // Step 3: Verify zero raw PHI reached `@forge/kvs` collections, Teamwork Graph, or `deviation_events`.
    expect((state.kvs.get('sim:edc-records') as unknown[]).length).toBe(edcBefore);
    expect(JSON.stringify(Array.from(state.kvs.entries()))).not.toContain('MRN-88421');
    expect(JSON.stringify(Array.from(state.kvs.entries()))).not.toContain('1984-07-19');
    expect(state.graphObjects.size).toBe(graphSizeBefore);
    expect(JSON.stringify(Array.from(state.graphObjects.values()))).not.toContain('MRN-88421');

    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect((state.tables.get('deviation_events')?.rows ?? []).length).toBe(devRowsBefore);

    // Step 4: Confirm redacted `scrub_audit_log` row and `QA_ONLY` digest entry exist with zero raw PHI.
    const scrubRows = state.tables.get('scrub_audit_log')?.rows ?? [];
    expect(scrubRows).toHaveLength(1);
    expect(scrubRows[0].status).toBe('REJECTED_PRE_INGEST');
    expect(String(scrubRows[0].redacted_excerpt)).not.toContain('MRN-88421');
    expect(String(scrubRows[0].redacted_excerpt)).not.toContain('1984-07-19');

    const digestRows = state.tables.get('digest_feed')?.rows ?? [];
    expect(digestRows.some((d) => d.event_type === 'QUARANTINE_RAISED' && d.visibility_scope === 'QA_ONLY')).toBe(
      true
    );
    expect(JSON.stringify(digestRows)).not.toContain('MRN-88421');
    expect(JSON.stringify(digestRows)).not.toContain('1984-07-19');
  });

  // Admin can configure and clear persisted Teamwork Graph query keys (`config:twg-query-keys`) without redeploying.
  it('getTwgQueryKeys and saveTwgQueryKeys require admin access and persist/clear config:twg-query-keys', async () => {
    const { adminPageResolver } = await import('../../src/index');

    const initial = (await invokeAdminResolver(adminPageResolver, 'getTwgQueryKeys')) as {
      issueTraceabilityQueryKey: string;
      sopLinkedCapasQueryKey: string;
      effectiveIssueTraceabilityQueryKey: string;
      effectiveSopLinkedCapasQueryKey: string;
    };
    expect(initial.issueTraceabilityQueryKey).toBe('');
    expect(initial.sopLinkedCapasQueryKey).toBe('');
    expect(initial.effectiveIssueTraceabilityQueryKey).toBe('clinguard-issue-traceability-v1');
    expect(initial.effectiveSopLinkedCapasQueryKey).toBe('clinguard-sop-linked-capas-v1');

    const saved = (await invokeAdminResolver(adminPageResolver, 'saveTwgQueryKeys', {
      issueTraceabilityQueryKey: '  11111111-2222-3333-4444-555555555555  ',
      sopLinkedCapasQueryKey: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    })) as typeof initial;
    expect(saved.issueTraceabilityQueryKey).toBe('11111111-2222-3333-4444-555555555555');
    expect(saved.sopLinkedCapasQueryKey).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(saved.effectiveIssueTraceabilityQueryKey).toBe('11111111-2222-3333-4444-555555555555');
    expect(saved.effectiveSopLinkedCapasQueryKey).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(state.kvs.get('config:twg-query-keys')).toEqual({
      issueTraceabilityQueryKey: '11111111-2222-3333-4444-555555555555',
      sopLinkedCapasQueryKey: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    });

    const cleared = (await invokeAdminResolver(adminPageResolver, 'saveTwgQueryKeys', {
      issueTraceabilityQueryKey: '',
      sopLinkedCapasQueryKey: '   ',
    })) as typeof initial;
    expect(cleared.effectiveIssueTraceabilityQueryKey).toBe('clinguard-issue-traceability-v1');
    expect(cleared.effectiveSopLinkedCapasQueryKey).toBe('clinguard-sop-linked-capas-v1');
    expect(state.kvs.get('config:twg-query-keys')).toBeUndefined();

    state.userPermissions.ADMINISTER_PROJECTS = false;
    await expect(invokeAdminResolver(adminPageResolver, 'getTwgQueryKeys')).rejects.toThrow(
      /FORBIDDEN/
    );
    await expect(
      invokeAdminResolver(adminPageResolver, 'saveTwgQueryKeys', {
        issueTraceabilityQueryKey: 'uuid-1',
      })
    ).rejects.toThrow(/FORBIDDEN/);
  });
});

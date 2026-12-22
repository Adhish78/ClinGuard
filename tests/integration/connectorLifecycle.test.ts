import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for the `@forge/teamwork-graph` `graph:connector` lifecycle
 * (`src/handlers/connector.ts`, `src/simulator/simulatorStore.ts`).
 *
 * Verifies strictly read-only `validateConnection()`, one-time baseline seeding
 * and UUID v4 `rootTaskId` scheduling on `onConnectionChange(CREATED)`,
 * fixture preservation across `UPDATED`, key cleanup on `DELETED`, and
 * `taskRunner` short-circuit/pending/`ENTITY_NOT_FOUND` status reporting.
 */

const state: ForgeMockState = createForgeMockState();

describe('graph:connector lifecycle (validateConnection, onConnectionChange, taskRunner)', () => {
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // `validateConnection` must probe `@forge/kvs` read-only without seeding fixtures or touching `kvsSecrets`.
  it('validateConnection performs strictly read-only @forge/kvs health checks without mutating fixtures', async () => {
    const { validateConnection } = await import('../../src/index');
    const kvsSizeBefore = state.kvs.size;

    // Step 1: Valid config passes without creating any simulator KVS keys.
    const validResult = await validateConnection({
      name: 'ClinGuard Sandbox',
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });

    expect(validResult).toEqual({
      success: true,
      message: expect.any(String),
    });
    expect(state.kvs.size).toBe(kvsSizeBefore);
    expect(state.kvs.get('sim:edc-records')).toBeUndefined();
    expect(state.kvs.get('sim:ehr-validations')).toBeUndefined();
    expect(state.kvs.get('sim:doc-summaries')).toBeUndefined();
    expect(state.kvsSecrets.size).toBe(0);

    // Step 2: Pre-existing fixture state must not be overwritten or seeded by validateConnection.
    const sentinel = [{ recordId: 'EXISTING-1' }];
    state.kvs.set('sim:edc-records', sentinel);
    await validateConnection({
      name: 'ClinGuard Sandbox',
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });
    expect(state.kvs.get('sim:edc-records')).toEqual(sentinel);

    // Step 3: Blank `sandboxMode` rejects with `INVALID_CONFIGURATION`.
    const missingMode = await validateConnection({
      name: 'ClinGuard Sandbox',
      configProperties: { sandboxMode: '   ' },
    });
    expect(missingMode).toEqual({
      success: false,
      reasonCode: 'INVALID_CONFIGURATION',
      message: expect.stringContaining('sandboxMode'),
    });
  });

  // `CREATED` seeds 2 recent Minor Deviations + 1 TST PASSED validation + 1 External Clinical Summary and schedules `rootTaskId`.
  it('onConnectionChange CREATED seeds empty baseline fixtures once, runs immediate ingestion, and schedules UUID v4 rootTaskId', async () => {
    const { onConnectionChange } = await import('../../src/index');
    const connectionId = 'conn-sim-001';

    const result = await onConnectionChange({
      action: 'CREATED',
      name: 'ClinGuard Sandbox',
      connectionId,
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });

    expect(result.success).toBe(true);
    expect(state.kvs.get('connector:activeConnectionId')).toBe(connectionId);
    expect(state.kvs.get('sim:sandboxProfile')).toBe('clinical-ehr-demo');

    // Verify `rootTaskId` matches RFC 4122 UUID v4 format required by `@forge/teamwork-graph`.
    const rootTaskId = state.kvs.get(`sim:rootTaskId:${connectionId}`) as string;
    expect(rootTaskId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    // Verify baseline EDC Deviation Events fall inside the trailing 30-day window so the 3rd triggers escalation.
    const edcRecords = state.kvs.get('sim:edc-records') as Array<{
      trialId: string;
      siteCode: string;
      severity: string;
      occurredAt: string;
    }>;
    expect(edcRecords).toHaveLength(2);
    const fourteenDaysAgo = Date.now() - 14 * 24 * 60 * 60 * 1000;
    for (const rec of edcRecords) {
      expect(rec.trialId).toBe('ONC-302');
      expect(rec.siteCode).toBe('Site-014');
      expect(rec.severity).toBe('MINOR_DEVIATION');
      expect(new Date(rec.occurredAt).getTime()).toBeGreaterThanOrEqual(fourteenDaysAgo);
    }

    const anchorKey = state.kvs.get('sim:anchorChangeKey') as string;
    expect(anchorKey).toBeTruthy();

    // Verify baseline EHR Build Validation and External Clinical Summary fixtures plus immediate graph ingestion.
    const ehrValidations = state.kvs.get('sim:ehr-validations') as Array<{
      changeId: string;
      sourceEnv: string;
      checkStatus: string;
      anchorChangeKey: string;
    }>;
    expect(ehrValidations).toHaveLength(1);
    expect(ehrValidations[0]).toMatchObject({
      changeId: 'EPIC-REL-402',
      sourceEnv: 'TST',
      checkStatus: 'PASSED',
      anchorChangeKey: anchorKey,
    });

    const docSummaries = state.kvs.get('sim:doc-summaries') as Array<{ docId: string }>;
    expect(docSummaries).toHaveLength(1);

    const taskInfo = state.kvs.get(`sim:taskInfo:${rootTaskId}`) as {
      completed: boolean;
      acceptedCount: number;
      rejectedCount: number;
    };
    expect(taskInfo.completed).toBe(true);
    expect(taskInfo.acceptedCount).toBe(4);
    expect(taskInfo.rejectedCount).toBe(0);

    expect(state.graphTasks.get(rootTaskId)?.kind).toBe('scheduleOrUpdateTask');
    expect(state.graphObjects.size).toBe(4);
    expect(state.apiCalls.some((c) => c.method === 'POST' && c.path.includes('/rest/api/3/issue'))).toBe(false);
  });

  // `UPDATED` must preserve operator-injected fixtures and reuse `rootTaskId`; `DELETED` clears active state.
  it('onConnectionChange UPDATED reuses rootTaskId and preserves non-empty collections; DELETED clears connection and root task keys', async () => {
    const { onConnectionChange } = await import('../../src/index');
    const connectionId = 'conn-sim-002';

    await onConnectionChange({
      action: 'CREATED',
      name: 'ClinGuard Sandbox',
      connectionId,
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });

    const firstRootTaskId = state.kvs.get(`sim:rootTaskId:${connectionId}`) as string;

    // Add a custom 3rd EDC record to confirm UPDATED does not re-seed/overwrite non-empty collections.
    const existingEdc = state.kvs.get('sim:edc-records') as Array<Record<string, unknown>>;
    state.kvs.set('sim:edc-records', [
      ...existingEdc,
      {
        recordId: 'EDC-CUSTOM-999',
        sourceSystem: 'EDC',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
        subjectToken: 'SUBJ-014-777',
        severity: 'MINOR_DEVIATION',
        deviationCategory: 'OUT_OF_WINDOW_VISIT',
        title: 'Trial ONC-302 Site-014 Minor Deviation (EDC-CUSTOM-999)',
        summary: 'De-identified custom record EDC-CUSTOM-999.',
        occurredAt: new Date().toISOString(),
      },
    ]);

    const updated = await onConnectionChange({
      action: 'UPDATED',
      name: 'ClinGuard Sandbox',
      connectionId,
      configProperties: { sandboxMode: 'sandbox-updated' },
    });

    expect(updated.success).toBe(true);
    expect(state.kvs.get(`sim:rootTaskId:${connectionId}`)).toBe(firstRootTaskId);
    expect(state.kvs.get('sim:sandboxProfile')).toBe('sandbox-updated');
    expect((state.kvs.get('sim:edc-records') as unknown[]).length).toBe(3);

    const deleted = await onConnectionChange({
      action: 'DELETED',
      name: 'ClinGuard Sandbox',
      connectionId,
    });
    expect(deleted.success).toBe(true);
    expect(state.kvs.get('connector:activeConnectionId')).toBeUndefined();
    expect(state.kvs.get(`sim:rootTaskId:${connectionId}`)).toBeUndefined();
  });

  // `taskRunner` handles three states: already-completed short-circuit, pending ingestion, and missing `ENTITY_NOT_FOUND`.
  it('taskRunner short-circuits cleanly when already completed and handles pending or missing tasks', async () => {
    const { onConnectionChange, taskRunner } = await import('../../src/index');
    const connectionId = 'conn-sim-003';

    await onConnectionChange({
      action: 'CREATED',
      name: 'ClinGuard Sandbox',
      connectionId,
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });

    const rootTaskId = state.kvs.get(`sim:rootTaskId:${connectionId}`) as string;
    const callsBeforeShortCircuit = state.graphSetObjectsCalls.length;

    // Case 1: Completed task reports success without re-invoking `graph.setObjects()`.
    const dupResult = await taskRunner({
      connectionId,
      taskId: rootTaskId,
      scanId: 'scan-1',
      taskExecutionId: 'exec-1',
    });

    expect(dupResult.success).toBe(true);
    expect(state.graphSetObjectsCalls.length).toBe(callsBeforeShortCircuit);
    expect(state.graphTaskStatusUpdates.at(-1)).toMatchObject({
      connectionId,
      scanId: 'scan-1',
      taskExecutionId: 'exec-1',
      status: 'success',
      task: { taskId: rootTaskId },
    });

    // Case 2: Pending task executes ingestion and marks `completed = true`.
    const pendingTaskId = '11111111-1111-4111-8111-111111111111';
    state.kvs.set(`sim:taskInfo:${pendingTaskId}`, {
      taskId: pendingTaskId,
      taskType: 'entity_ingestion_full',
      connectionId,
      createdAt: new Date().toISOString(),
      completed: false,
      acceptedCount: 0,
      rejectedCount: 0,
    });

    const pendingResult = await taskRunner({
      connectionId,
      taskId: pendingTaskId,
      scanId: 'scan-2',
      taskExecutionId: 'exec-2',
    });
    expect(pendingResult.success).toBe(true);
    expect(state.graphSetObjectsCalls.length).toBeGreaterThan(callsBeforeShortCircuit);
    expect((state.kvs.get(`sim:taskInfo:${pendingTaskId}`) as { completed: boolean }).completed).toBe(true);

    // Case 3: Missing `TaskInfo` reports SDK enum `ENTITY_NOT_FOUND`.
    const missingTaskId = '22222222-2222-4222-8222-222222222222';
    const missingResult = await taskRunner({
      connectionId,
      taskId: missingTaskId,
      scanId: 'scan-3',
      taskExecutionId: 'exec-3',
    });
    expect(missingResult.success).toBe(false);
    expect(state.graphTaskStatusUpdates.at(-1)).toMatchObject({
      status: 'failure',
      failureReason: 'ENTITY_NOT_FOUND',
      task: { taskId: missingTaskId },
    });
  });
});

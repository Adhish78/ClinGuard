/**
 * Teamwork Graph `graph:connector` handlers (`clinguard-edc-connector` in `manifest.yml`)
 * bridging Forge datasource orchestration with ClinGuard's `@forge/kvs` Mock EDC/EHR
 * Simulator Virtual Source.
 *
 * Architecture & Callers:
 * - Implements ADR-0003: `graph:connector` callbacks cannot use `@forge/storage`, so all
 *   connection metadata, `TaskInfoRecord` state, and baseline simulator collections live
 *   in `@forge/kvs`, while ingested records mirror to Teamwork Graph and `escalation-queue`.
 * - Exported via `src/index.ts` as `validateConnectionFn`, `onConnectionChangeFn`, and
 *   `taskRunnerFn` (900s timeout).
 * - Verified by `tests/integration/connectorLifecycle.test.ts`.
 */
import { randomUUID } from 'node:crypto';
import { kvs } from '@forge/kvs';
import { graph, types } from '@forge/teamwork-graph';
import type { ValidateConnectionResponse } from '@forge/teamwork-graph/out/types/connection-validation';
import { ingestSimulatorBatch, type IngestBatchResult } from '../simulator/ingestionPipeline';
import {
  ACTIVE_CONNECTION_ID_KEY,
  DEFAULT_SANDBOX_PROFILE,
  SIM_SANDBOX_PROFILE_KEY,
  simRootTaskIdKey,
  simTaskInfoKey,
  type TaskInfoRecord,
} from '../simulator/simulatorModel';
import { seedBaselineFixturesIfEmpty, updateTaskInfoFromSync } from '../simulator/simulatorStore';

// -----------------------------------------------------------------------------
// Request Contracts
// -----------------------------------------------------------------------------

/** Datasource configuration payload passed to `validateConnection`. */
export interface ValidateConnectionRequest {
  readonly name?: string;
  readonly configProperties?: Record<string, unknown>;
}

/** Lifecycle event payload delivered when a connector datasource is created, updated, or deleted. */
export interface OnConnectionChangeRequest {
  readonly action: 'CREATED' | 'UPDATED' | 'DELETED';
  readonly name?: string;
  readonly connectionId: string;
  readonly configProperties?: Record<string, unknown>;
}

/** Orchestrated sync execution payload delivered to `taskRunner` by `@forge/teamwork-graph`. */
export interface TaskRunnerRequest {
  readonly connectionId: string;
  readonly taskId: string;
  readonly scanId: string;
  readonly taskExecutionId: string;
}

// -----------------------------------------------------------------------------
// Connection Validation & Lifecycle
// -----------------------------------------------------------------------------

/**
 * Strictly read-only, idempotent `graph:connector` connection validator.
 * Reads `@forge/kvs` without mutating or seeding simulator fixtures.
 */
export async function validateConnection(
  request: ValidateConnectionRequest
): Promise<ValidateConnectionResponse> {
  // Require a non-empty `sandboxMode` string matching the form property declared in `manifest.yml`.
  const rawMode = request?.configProperties?.sandboxMode;
  const sandboxMode = typeof rawMode === 'string' ? rawMode.trim() : '';

  if (!sandboxMode) {
    return {
      success: false,
      reasonCode: types.CONNECTION_VALIDATION_REASON_CODES.INVALID_CONFIGURATION,
      message: 'Sandbox profile (sandboxMode) is required.',
    };
  }

  // Verify read-only @forge/kvs health without mutating any keys or fixtures.
  await kvs.get<string>(ACTIVE_CONNECTION_ID_KEY);

  return {
    success: true,
    message: `ClinGuard EDC & EHR Sandbox (${sandboxMode}) read-only health check passed.`,
  };
}

/**
 * Handles `graph:connector` lifecycle (`CREATED`, `UPDATED`, `DELETED`).
 * Seeds baseline simulator fixtures only when collections are empty, writes `TaskInfo`,
 * runs immediate `ingestSimulatorBatch`, and schedules a UUID v4 `rootTaskId`.
 */
export async function onConnectionChange(request: OnConnectionChangeRequest): Promise<{
  success: boolean;
  message?: string;
  connectionId?: string;
  rootTaskId?: string;
  ingestion?: IngestBatchResult;
}> {
  const { action, connectionId, configProperties } = request;

  // Handle datasource removal without clobbering a different active connection ID.
  if (action === 'DELETED') {
    const activeConnectionId = await kvs.get<string>(ACTIVE_CONNECTION_ID_KEY);
    if (!activeConnectionId || activeConnectionId === connectionId) {
      await kvs.delete(ACTIVE_CONNECTION_ID_KEY);
    }
    await kvs.delete(simRootTaskIdKey(connectionId));
    return { success: true, connectionId };
  }

  // Normalize sandbox profile from form config, falling back to the default simulator profile.
  const rawMode = configProperties?.sandboxMode;
  const sandboxProfile =
    typeof rawMode === 'string' && rawMode.trim() ? rawMode.trim() : DEFAULT_SANDBOX_PROFILE;

  // Persist active connection metadata and lazily seed baseline simulator fixtures only when empty.
  await kvs.set(ACTIVE_CONNECTION_ID_KEY, connectionId);
  await kvs.set(SIM_SANDBOX_PROFILE_KEY, sandboxProfile);
  await seedBaselineFixturesIfEmpty();

  // Reuse the existing UUID v4 `rootTaskId` on `UPDATED` so scheduled sync identity stays stable.
  let rootTaskId = await kvs.get<string>(simRootTaskIdKey(connectionId));
  if (!rootTaskId) {
    rootTaskId = randomUUID();
    await kvs.set(simRootTaskIdKey(connectionId), rootTaskId);
  }

  // Initialize `TaskInfoRecord` before running the immediate initial ingestion batch.
  const nowIso = new Date().toISOString();
  const initialTaskInfo: TaskInfoRecord = {
    taskId: rootTaskId,
    taskType: types.FORGE_TASK_TYPES.ENTITY_INGESTION_FULL,
    connectionId,
    createdAt: nowIso,
    completed: false,
    lastRunAt: null,
    acceptedCount: 0,
    rejectedCount: 0,
    rejectedItems: [],
    lastError: null,
  };
  await kvs.set(simTaskInfoKey(rootTaskId), initialTaskInfo);

  // Run Safe-Harbor pre-ingestion scrub, `graph.setObjects`, and `escalation-queue` dispatch now,
  // then record the resulting sync metrics back onto `TaskInfoRecord`.
  const ingestion = await ingestSimulatorBatch(connectionId);
  await updateTaskInfoFromSync(rootTaskId, initialTaskInfo, ingestion);

  // Register recurring daily full-mirror sync (`timeUnit` must be plural per `@forge/teamwork-graph`).
  const scheduleResponse = await graph.scheduleOrUpdateTask({
    connectionId,
    scheduleInterval: { value: 1, timeUnit: 'days' },
    task: {
      taskId: rootTaskId,
      taskType: types.FORGE_TASK_TYPES.ENTITY_INGESTION_FULL,
    },
  });

  if (scheduleResponse.error) {
    console.error('[clinguard-sim] scheduleOrUpdateTask failed:', scheduleResponse.error);
    return {
      success: false,
      message: scheduleResponse.error,
      connectionId,
      rootTaskId,
      ingestion,
    };
  }

  return {
    success: true,
    connectionId,
    rootTaskId,
    ingestion,
  };
}

// -----------------------------------------------------------------------------
// Orchestrated Task Runner
// -----------------------------------------------------------------------------

/**
 * Orchestrated `graph:connector` `taskRunner`.
 * Short-circuits cleanly on duplicate/completed deliveries without deleting `TaskInfo`.
 */
export async function taskRunner(request: TaskRunnerRequest): Promise<{
  success: boolean;
  message?: string;
}> {
  const { taskId, scanId, taskExecutionId, connectionId } = request;
  const taskInfo = await kvs.get<TaskInfoRecord>(simTaskInfoKey(taskId));

  // Report `ENTITY_NOT_FOUND` when Forge invokes a task whose KVS metadata was cleared or never created.
  if (!taskInfo) {
    await graph.updateTaskStatus({
      scanId,
      taskExecutionId,
      connectionId,
      status: 'failure',
      failureReason: 'ENTITY_NOT_FOUND',
      task: { taskId },
    });
    return { success: false, message: 'Task not found' };
  }

  // Acknowledge duplicate/replayed Forge task deliveries idempotently while keeping `TaskInfo` intact.
  if (taskInfo.completed) {
    await graph.updateTaskStatus({
      scanId,
      taskExecutionId,
      connectionId,
      status: 'success',
      task: { taskId },
    });
    return { success: true, message: 'Already completed (duplicate delivery)' };
  }

  try {
    // Execute batch ingestion, persist completion/metrics, and report SDK-enum status back to Teamwork Graph.
    const ingestion = await ingestSimulatorBatch(connectionId);
    await updateTaskInfoFromSync(taskId, taskInfo, ingestion);

    await graph.updateTaskStatus({
      scanId,
      taskExecutionId,
      connectionId,
      status: ingestion.success ? 'success' : 'failure',
      failureReason: ingestion.success ? undefined : 'RETRYABLE_ERROR',
      task: { taskId },
    });

    return {
      success: ingestion.success,
      message: ingestion.lastError ?? undefined,
    };
  } catch (error) {
    // Unexpected runtime exceptions map to `NON_RETRYABLE_ERROR` (SDK forbids `'INTERNAL_ERROR'`).
    const message = error instanceof Error ? error.message : 'Simulator taskRunner failed.';
    console.error('[clinguard-sim] taskRunner error:', error);
    await graph.updateTaskStatus({
      scanId,
      taskExecutionId,
      connectionId,
      status: 'failure',
      failureReason: 'NON_RETRYABLE_ERROR',
      task: { taskId },
    });
    return { success: false, message };
  }
}

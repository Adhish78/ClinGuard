/**
 * `@forge/kvs` persistence store for the Mock EDC/EHR Simulator Virtual Source,
 * connector `TaskInfo` state, and Admin Cockpit sync health snapshots.
 *
 * Architecture & Callers:
 * - Implements the `@forge/kvs` Virtual Source layer from ADR 0003 (`@forge/storage`
 *   is unsupported inside `graph:connector` handlers, so simulator state uses `@forge/kvs`).
 * - `ingestionPipeline.ts` reads persisted simulator collections and records
 *   `PersistedSyncSnapshot` telemetry after each batch run.
 * - `sandboxReset.ts` restores baseline collections without overwriting connection IDs,
 *   enrolled **Sign-Off PIN** records, role allowlists, or **Controlled SOP** mappings.
 * - `handlers/connector.ts` seeds empty collections on connection creation and updates
 *   `TaskInfoRecord` state on sync completion.
 * - `resolvers/adminPageResolver.ts` appends preset events and queries `getSyncHealthSummary`.
 */
import { kvs } from '@forge/kvs';
import {
  ACTIVE_CONNECTION_ID_KEY,
  buildBaselineDocSummaries,
  buildBaselineEdcRecords,
  buildBaselineEhrValidations,
  DEFAULT_ANCHOR_CHANGE_KEY,
  DEFAULT_SANDBOX_PROFILE,
  SIM_ANCHOR_CHANGE_KEY,
  SIM_DOC_SUMMARIES_KEY,
  SIM_EDC_RECORDS_KEY,
  SIM_EHR_VALIDATIONS_KEY,
  SIM_LAST_SYNC_SUMMARY_KEY,
  SIM_SANDBOX_PROFILE_KEY,
  simRootTaskIdKey,
  simTaskInfoKey,
  type PersistedSyncSnapshot,
  type SimDocSummaryRecord,
  type SimEdcRecord,
  type SimEhrValidationRecord,
  type SyncHealthSummary,
  type SyncMetrics,
  type TaskInfoRecord,
} from './simulatorModel';

// -----------------------------------------------------------------------------
// Collection Types & Internal KVS Readers
// -----------------------------------------------------------------------------

/** Snapshot of all simulator Virtual Source collections and the active EHR anchor key. */
export interface SimulatorCollections {
  readonly edcRecords: SimEdcRecord[];
  readonly ehrValidations: SimEhrValidationRecord[];
  readonly docSummaries: SimDocSummaryRecord[];
  readonly anchorChangeKey: string;
}

/**
 * Reads all four simulator KVS entries in parallel and normalizes missing/non-array
 * values to empty collections plus the fallback `DEFAULT_ANCHOR_CHANGE_KEY`.
 */
async function readRawSimulatorCollections(): Promise<SimulatorCollections & { hasStoredAnchor: boolean }> {
  const [edcRecords, ehrValidations, docSummaries, rawAnchor] = await Promise.all([
    kvs.get<SimEdcRecord[]>(SIM_EDC_RECORDS_KEY),
    kvs.get<SimEhrValidationRecord[]>(SIM_EHR_VALIDATIONS_KEY),
    kvs.get<SimDocSummaryRecord[]>(SIM_DOC_SUMMARIES_KEY),
    kvs.get<string>(SIM_ANCHOR_CHANGE_KEY),
  ]);

  const trimmedAnchor = rawAnchor?.trim() ?? '';

  return {
    edcRecords: Array.isArray(edcRecords) ? edcRecords : [],
    ehrValidations: Array.isArray(ehrValidations) ? ehrValidations : [],
    docSummaries: Array.isArray(docSummaries) ? docSummaries : [],
    anchorChangeKey: trimmedAnchor || DEFAULT_ANCHOR_CHANGE_KEY,
    hasStoredAnchor: trimmedAnchor.length > 0,
  };
}

/**
 * Reads all Mock EDC/EHR Simulator collections from `@forge/kvs`.
 */
export async function readSimulatorCollections(): Promise<SimulatorCollections> {
  const { edcRecords, ehrValidations, docSummaries, anchorChangeKey } =
    await readRawSimulatorCollections();
  return { edcRecords, ehrValidations, docSummaries, anchorChangeKey };
}

// -----------------------------------------------------------------------------
// Seeding, Baseline Restoration & Collection Upserts
// -----------------------------------------------------------------------------

/**
 * Seeds baseline de-identified simulator fixtures into `@forge/kvs` ONLY when
 * each target collection is empty, preserving any previously injected fixtures.
 */
export async function seedBaselineFixturesIfEmpty(
  now: Date = new Date()
): Promise<{ seededCollections: string[]; collections: SimulatorCollections }> {
  const raw = await readRawSimulatorCollections();
  const seededCollections: string[] = [];

  // Persist the default anchor key once so subsequent preset validations stay bound consistently.
  if (!raw.hasStoredAnchor) {
    await kvs.set(SIM_ANCHOR_CHANGE_KEY, raw.anchorChangeKey);
  }

  let edcRecords = raw.edcRecords;
  if (edcRecords.length === 0) {
    edcRecords = buildBaselineEdcRecords(now);
    await kvs.set(SIM_EDC_RECORDS_KEY, edcRecords);
    seededCollections.push(SIM_EDC_RECORDS_KEY);
  }

  let ehrValidations = raw.ehrValidations;
  if (ehrValidations.length === 0) {
    ehrValidations = buildBaselineEhrValidations(raw.anchorChangeKey, now);
    await kvs.set(SIM_EHR_VALIDATIONS_KEY, ehrValidations);
    seededCollections.push(SIM_EHR_VALIDATIONS_KEY);
  }

  let docSummaries = raw.docSummaries;
  if (docSummaries.length === 0) {
    docSummaries = buildBaselineDocSummaries(now);
    await kvs.set(SIM_DOC_SUMMARIES_KEY, docSummaries);
    seededCollections.push(SIM_DOC_SUMMARIES_KEY);
  }

  return {
    seededCollections,
    collections: {
      edcRecords,
      ehrValidations,
      docSummaries,
      anchorChangeKey: raw.anchorChangeKey,
    },
  };
}

/**
 * Unconditionally restores baseline Mock EDC/EHR simulator collections in `@forge/kvs`
 * while preserving `connector:activeConnectionId`, `sim:sandboxProfile`, `sim:anchorChangeKey`,
 * Sign-Off PIN credentials/lockouts, role allowlists, and Controlled SOP mappings.
 */
export async function restoreBaselineSimulatorFixtures(
  now: Date = new Date()
): Promise<SimulatorCollections> {
  const raw = await readRawSimulatorCollections();
  if (!raw.hasStoredAnchor) {
    await kvs.set(SIM_ANCHOR_CHANGE_KEY, raw.anchorChangeKey);
  }

  const edcRecords = buildBaselineEdcRecords(now);
  const ehrValidations = buildBaselineEhrValidations(raw.anchorChangeKey, now);
  const docSummaries = buildBaselineDocSummaries(now);

  // Overwrite only the three simulator collection keys so admin configs remain intact.
  await Promise.all([
    kvs.set(SIM_EDC_RECORDS_KEY, edcRecords),
    kvs.set(SIM_EHR_VALIDATIONS_KEY, ehrValidations),
    kvs.set(SIM_DOC_SUMMARIES_KEY, docSummaries),
  ]);

  return {
    edcRecords,
    ehrValidations,
    docSummaries,
    anchorChangeKey: raw.anchorChangeKey,
  };
}

/**
 * Idempotently replaces an existing collection entry with matching ID or appends it,
 * preventing duplicate simulator records when presets or retries replay the same ID.
 */
async function upsertKvsCollectionItem<T>(
  kvsKey: string,
  currentItems: readonly T[],
  item: T,
  getId: (entry: T) => string
): Promise<T[]> {
  const targetId = getId(item);
  const existingIdx = currentItems.findIndex((entry) => getId(entry) === targetId);
  const nextItems =
    existingIdx >= 0
      ? currentItems.map((entry, idx) => (idx === existingIdx ? item : entry))
      : [...currentItems, item];
  await kvs.set(kvsKey, nextItems);
  return nextItems;
}

/** Appends or updates an EDC **Deviation Event** record in `@forge/kvs` keyed by `recordId`. */
export async function appendSimulatorEdcRecord(record: SimEdcRecord): Promise<SimEdcRecord[]> {
  const raw = await readRawSimulatorCollections();
  return upsertKvsCollectionItem(SIM_EDC_RECORDS_KEY, raw.edcRecords, record, (r) => r.recordId);
}

/** Appends or updates an **EHR Build Validation** record in `@forge/kvs` keyed by `validationId`. */
export async function appendSimulatorEhrValidation(
  record: SimEhrValidationRecord
): Promise<SimEhrValidationRecord[]> {
  const raw = await readRawSimulatorCollections();
  return upsertKvsCollectionItem(
    SIM_EHR_VALIDATIONS_KEY,
    raw.ehrValidations,
    record,
    (r) => r.validationId
  );
}

/**
 * Updates `sim:anchorChangeKey` in `@forge/kvs` and rebinds any stored simulator
 * **EHR Build Validation** records to the new Jira/JSM **EHR Build Change** key.
 */
export async function updateAnchorChangeKey(
  nextAnchorChangeKey: string
): Promise<SimulatorCollections> {
  const trimmed = nextAnchorChangeKey.trim();
  if (!trimmed) {
    throw new Error('INVALID_PAYLOAD: anchorChangeKey must not be empty.');
  }

  const raw = await readRawSimulatorCollections();
  const reboundValidations = raw.ehrValidations.map((val) => {
    if (val.anchorChangeKey === trimmed) {
      return val;
    }
    return {
      ...val,
      anchorChangeKey: trimmed,
      summary: `Epic ${val.sourceEnv} environment build validation ${val.checkStatus} for ${val.changeId} bound to EHR Build Change ${trimmed}.`,
    };
  });

  await Promise.all([
    kvs.set(SIM_ANCHOR_CHANGE_KEY, trimmed),
    raw.ehrValidations.length > 0
      ? kvs.set(SIM_EHR_VALIDATIONS_KEY, reboundValidations)
      : Promise.resolve(),
  ]);

  return {
    edcRecords: raw.edcRecords,
    ehrValidations: reboundValidations,
    docSummaries: raw.docSummaries,
    anchorChangeKey: trimmed,
  };
}

// -----------------------------------------------------------------------------
// TaskInfo & Sync Health Telemetry Persistence
// -----------------------------------------------------------------------------

/**
 * Merges `syncResult` metrics onto `baseTaskInfo` and persists the updated `TaskInfoRecord`.
 */
export async function updateTaskInfoFromSync(
  taskId: string,
  baseTaskInfo: TaskInfoRecord,
  syncResult: SyncMetrics & { success: boolean }
): Promise<TaskInfoRecord> {
  const updated: TaskInfoRecord = {
    ...baseTaskInfo,
    completed: syncResult.success,
    lastRunAt: syncResult.lastRunAt,
    acceptedCount: syncResult.acceptedCount,
    rejectedCount: syncResult.rejectedCount,
    rejectedItems: syncResult.rejectedItems,
    lastError: syncResult.lastError,
  };
  await kvs.set(simTaskInfoKey(taskId), updated);
  return updated;
}

/**
 * Updates the active connection's `TaskInfo` record after a simulator sync, if present.
 */
export async function syncActiveConnectionTaskInfo(
  connectionId: string | null,
  syncResult: SyncMetrics & { success: boolean }
): Promise<TaskInfoRecord | null> {
  if (!connectionId) {
    return null;
  }

  const rootTaskId = await kvs.get<string>(simRootTaskIdKey(connectionId));
  if (!rootTaskId) {
    return null;
  }

  const existingTaskInfo = await kvs.get<TaskInfoRecord>(simTaskInfoKey(rootTaskId));
  if (!existingTaskInfo) {
    return null;
  }

  return updateTaskInfoFromSync(rootTaskId, existingTaskInfo, syncResult);
}

/** Persists the latest `PersistedSyncSnapshot` summary for Admin Cockpit display. */
export async function saveLastSyncSnapshot(snapshot: PersistedSyncSnapshot): Promise<void> {
  await kvs.set(SIM_LAST_SYNC_SUMMARY_KEY, snapshot);
}

/**
 * Aggregates connection registration, active `TaskInfoRecord`, and last sync metrics
 * into a single `SyncHealthSummary` for the Admin Cockpit **Simulator** tab.
 */
export async function getSyncHealthSummary(): Promise<SyncHealthSummary> {
  const [connectionId, sandboxProfile, anchorChangeKey, lastSnapshot] = await Promise.all([
    kvs.get<string>(ACTIVE_CONNECTION_ID_KEY),
    kvs.get<string>(SIM_SANDBOX_PROFILE_KEY),
    kvs.get<string>(SIM_ANCHOR_CHANGE_KEY),
    kvs.get<PersistedSyncSnapshot>(SIM_LAST_SYNC_SUMMARY_KEY),
  ]);

  const activeConnectionId = connectionId ?? null;

  // Chain lookups only when an active connection and scheduled root task exist.
  const rootTaskId = activeConnectionId
    ? (await kvs.get<string>(simRootTaskIdKey(activeConnectionId))) ?? null
    : null;
  const taskInfo = rootTaskId
    ? (await kvs.get<TaskInfoRecord>(simTaskInfoKey(rootTaskId))) ?? null
    : null;

  // Prefer live TaskInfo telemetry when available, falling back to the last standalone snapshot.
  return {
    connectionId: activeConnectionId,
    sandboxProfile: sandboxProfile ?? DEFAULT_SANDBOX_PROFILE,
    anchorChangeKey: anchorChangeKey ?? DEFAULT_ANCHOR_CHANGE_KEY,
    rootTaskId,
    taskInfo,
    lastRunAt: taskInfo?.lastRunAt ?? lastSnapshot?.lastRunAt ?? null,
    acceptedCount: taskInfo?.acceptedCount ?? lastSnapshot?.acceptedCount ?? 0,
    rejectedCount: taskInfo?.rejectedCount ?? lastSnapshot?.rejectedCount ?? 0,
    rejectedItems: taskInfo?.rejectedItems ?? lastSnapshot?.rejectedItems ?? [],
    lastError: taskInfo?.lastError ?? lastSnapshot?.lastError ?? null,
    enqueuedCount: lastSnapshot?.enqueuedCount ?? 0,
  };
}

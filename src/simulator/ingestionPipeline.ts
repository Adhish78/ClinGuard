/**
 * Shared Mock EDC/EHR Simulator ingestion pipeline enforcing pre-ingestion HIPAA
 * Safe-Harbor **Quarantine**, Teamwork Graph upsert (`graph.setObjects`), and
 * `@forge/events` escalation queue dispatch (`escalation-queue`).
 *
 * Architecture & Callers:
 * - Implements the ingestion boundary from ADR 0003: every external EDC/EHR/summary
 *   record passes `scrubFields()` *before* Teamwork Graph URL construction,
 *   `graph.setObjects()`, or Jira `@forge/sql` `deviation_events` insertion.
 * - `handlers/connector.ts` invokes `ingestSimulatorBatch` during `onConnectionChange`
 *   and scheduled `taskRunner` executions.
 * - `resolvers/adminPageResolver.ts` invokes `ingestSimulatorBatch` for Admin Cockpit
 *   manual syncs and synthetic dirty-PHI verification (`simulateDirtyEdcPayload`).
 * - `sandboxReset.ts` calls `ingestSimulatorBatch` with `deferEscalationEnqueue: true`,
 *   then calls `enqueueSimulatorEscalationEvents` only after SQL/Jira cleanup completes.
 * - `handlers/jiraIssueTrigger.ts` and `handlers/escalationConsumer.ts` share the
 *   `ESCALATION_QUEUE_KEY` and `EscalationQueueMessage` contract.
 */
import { randomUUID } from 'node:crypto';
import { Queue } from '@forge/events';
import { graph } from '@forge/teamwork-graph';
import type { Object as GraphObject } from '@forge/teamwork-graph/out/types';
import { listExistingDeviationSourceKeys } from '../db/deviationEventsRepo';
import { executeUpdate, toSqlUtcDateTime } from '../db/sqlClient';
import { emitZeroPhiDigest } from '../digests/digestPublisher';
import { buildEscalationKey } from '../escalation/escalationPolicy';
import { scrubFields, type SafeHarborRuleId, type ScrubResult } from '../privacy/safeHarborScrubber';
import {
  SIMULATOR_SOURCE_PROPERTY,
  type RejectedGraphItemSummary,
  type SimDocSummaryRecord,
  type SimEdcRecord,
  type SimEhrValidationRecord,
  type SyncMetrics,
} from './simulatorModel';
import { readSimulatorCollections, saveLastSyncSnapshot } from './simulatorStore';
import {
  mapDocSummaryToGraphObject,
  mapEdcRecordToGraphObject,
  mapEhrValidationToGraphObject,
} from './teamworkGraphMapper';

// -----------------------------------------------------------------------------
// Queue Constants & Pipeline Contracts
// -----------------------------------------------------------------------------

/** `@forge/events` queue key shared with `handlers/escalationConsumer.ts`. */
export const ESCALATION_QUEUE_KEY = 'escalation-queue';

/** Maximum objects per `graph.setObjects()` call enforced by Teamwork Graph batching. */
const MAX_SET_OBJECTS_BATCH_SIZE = 100;

/** Normalized Jira **Protocol Deviation** payload enqueued by `handlers/jiraIssueTrigger.ts`. */
export interface JiraDeviationQueueRecord {
  readonly issueKey: string;
  readonly issueId: string;
  readonly trialId: string | null;
  readonly siteCode: string | null;
  readonly subjectToken?: string | null;
  readonly severity: string;
  readonly deviationCategory: string;
  readonly occurredAt: string;
  readonly quarantined: boolean;
}

/** Discriminated union of all messages processed by `escalationConsumer.ts`. */
export type EscalationQueueMessage =
  | {
      readonly kind: 'EDC_DEVIATION';
      readonly record: SimEdcRecord;
    }
  | {
      readonly kind: 'JIRA_DEVIATION';
      readonly record: JiraDeviationQueueRecord;
    }
  | {
      readonly kind: 'EHR_VALIDATION';
      readonly record: SimEhrValidationRecord;
    };

/** Audit summary returned when the Safe-Harbor gate rejects a payload pre-ingestion. */
export interface PreIngestionQuarantineResult {
  readonly rejected: true;
  readonly auditLogId: string;
  readonly targetRef: string;
  readonly firstFieldLocation: string | null;
  readonly matchedRuleIds: SafeHarborRuleId[];
  readonly fieldLocations: string[];
  readonly redactedExcerpt: string;
  readonly digestEmitted: boolean;
}

/** End-to-end outcome of `ingestSimulatorBatch`, combining Safe-Harbor, Graph, and queue metrics. */
export interface IngestBatchResult extends SyncMetrics {
  readonly success: boolean;
  readonly connectionId: string | null;
  readonly totalScanned: number;
  readonly cleanCount: number;
  readonly rejectedPhiCount: number;
  readonly quarantinedPayloads: PreIngestionQuarantineResult[];
  readonly enqueuedCount: number;
  readonly deferredEscalationEvents?: readonly QueuedEscalationEvent[];
  readonly lastRunAt: string;
}

/** Optional overrides controlling synthetic PHI injection, KVS reads, and deferred queue dispatch. */
export interface IngestSimulatorBatchOptions {
  readonly now?: Date;
  readonly syntheticEdcPayloads?: readonly SimEdcRecord[];
  readonly skipPersistedCollections?: boolean;
  readonly deferEscalationEnqueue?: boolean;
  /** Skip re-enqueuing EDC/EHR records already persisted in `deviation_events`. */
  readonly skipAlreadyPersistedInSql?: boolean;
}

/** Serialized escalation queue entry paired with its per-key `limit: 1` concurrency partition. */
export interface QueuedEscalationEvent {
  readonly body: EscalationQueueMessage;
  readonly concurrency: { readonly key: string; readonly limit: number };
}

// -----------------------------------------------------------------------------
// Pre-Ingestion Safe-Harbor Scrubber & Quarantine Helpers
// -----------------------------------------------------------------------------

/** Extracts clinical and free-text fields from an EDC **Deviation Event** for Safe-Harbor inspection. */
function scrubEdcFields(record: SimEdcRecord): ScrubResult {
  return scrubFields({
    recordId: record.recordId,
    trialId: record.trialId,
    siteCode: record.siteCode,
    subjectToken: record.subjectToken,
    deviationCategory: record.deviationCategory,
    title: record.title,
    summary: record.summary,
    rawNote: record.rawNote,
  });
}

/** Extracts validation metadata and notes from an **EHR Build Validation** for Safe-Harbor inspection. */
function scrubEhrFields(record: SimEhrValidationRecord): ScrubResult {
  return scrubFields({
    validationId: record.validationId,
    changeId: record.changeId,
    ehrVendor: record.ehrVendor,
    sourceEnv: record.sourceEnv,
    targetEnv: record.targetEnv,
    checkStatus: record.checkStatus,
    anchorChangeKey: record.anchorChangeKey,
    title: record.title,
    summary: record.summary,
    rawNote: record.rawNote,
  });
}

/** Extracts narrative fields from an **External Clinical Summary** for Safe-Harbor inspection. */
function scrubDocFields(record: SimDocSummaryRecord): ScrubResult {
  return scrubFields({
    docId: record.docId,
    trialId: record.trialId,
    siteCode: record.siteCode,
    title: record.title,
    contentText: record.contentText,
    rawNote: record.rawNote,
  });
}

/**
 * Logs a pre-ingestion **Quarantine** rejection (`REJECTED_PRE_INGEST`) in `scrub_audit_log`
 * with only a redacted excerpt + SHA-256 fingerprint, then emits a `QA_ONLY` **Zero-PHI Clinical Digest**.
 */
async function recordPreIngestionQuarantine(params: {
  targetRef: string;
  trialId: string | null;
  siteCode: string | null;
  scrubResult: ScrubResult;
  now: Date;
}): Promise<PreIngestionQuarantineResult> {
  const auditLogId = randomUUID();
  const fieldLocation = params.scrubResult.firstFieldLocation ?? 'payload';
  const matchedRuleIdsCsv = params.scrubResult.matchedRuleIds.join(',');

  // Persist a redacted audit record in TiDB-backed @forge/sql; raw PHI never leaves the gate.
  await executeUpdate(
    `INSERT INTO scrub_audit_log (id, source_surface, target_ref, field_location, matched_rule_ids, payload_sha256, redacted_excerpt, status, cleared_by_account_id, cleared_ledger_id, created_at, cleared_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      auditLogId,
      'CONNECTOR_INGEST',
      params.targetRef,
      fieldLocation,
      matchedRuleIdsCsv,
      params.scrubResult.payloadSha256,
      params.scrubResult.redactedExcerpt,
      'REJECTED_PRE_INGEST',
      null,
      null,
      toSqlUtcDateTime(params.now),
      null,
    ]
  );

  // Notify authorized QA Reviewers over @forge/realtime without exposing matched PHI tokens.
  const digestResult = await emitZeroPhiDigest({
    eventType: 'QUARANTINE_RAISED',
    visibilityScope: 'QA_ONLY',
    trialId: params.trialId,
    siteCode: params.siteCode,
    actionRequired: `Pre-ingestion PHI blocked (${params.scrubResult.matchedRuleIds.join(', ')})`,
    createdAtUtc: params.now.toISOString(),
  });

  return {
    rejected: true,
    auditLogId,
    targetRef: params.targetRef,
    firstFieldLocation: params.scrubResult.firstFieldLocation,
    matchedRuleIds: params.scrubResult.matchedRuleIds,
    fieldLocations: params.scrubResult.fieldLocations,
    redactedExcerpt: params.scrubResult.redactedExcerpt,
    digestEmitted: digestResult.ok,
  };
}

/**
 * Splits a homogeneous collection into clean records and pre-ingestion **Quarantine** audit results,
 * ensuring rejected records never enter Teamwork Graph or `deviation_events`.
 */
async function partitionCleanRecords<T>(
  records: readonly T[],
  scrubFn: (record: T) => ScrubResult,
  metaFn: (record: T) => { targetRef: string; trialId: string | null; siteCode: string | null },
  now: Date,
  quarantinedPayloads: PreIngestionQuarantineResult[]
): Promise<T[]> {
  const clean: T[] = [];
  for (const record of records) {
    const scrubResult = scrubFn(record);
    if (!scrubResult.clean) {
      const meta = metaFn(record);
      quarantinedPayloads.push(
        await recordPreIngestionQuarantine({
          ...meta,
          scrubResult,
          now,
        })
      );
      continue;
    }
    clean.push(record);
  }
  return clean;
}

// -----------------------------------------------------------------------------
// Escalation Queue Dispatch Helpers
// -----------------------------------------------------------------------------

/**
 * Pushes prepared escalation events onto `escalation-queue` with their per-partition
 * concurrency keys (`limit: 1`), returning the count of queued items.
 */
export async function enqueueSimulatorEscalationEvents(
  events: readonly QueuedEscalationEvent[]
): Promise<number> {
  if (events.length === 0) {
    return 0;
  }
  const escalationQueue = new Queue<EscalationQueueMessage>({ key: ESCALATION_QUEUE_KEY });
  await escalationQueue.push(
    events.map((evt) => ({
      body: evt.body,
      concurrency: { key: evt.concurrency.key, limit: evt.concurrency.limit },
    }))
  );
  return events.length;
}

/**
 * Derives the serialization partition key for an EDC **Deviation Event** so concurrent
 * threshold evaluations for the same `(trialId, siteCode)` serialize without duplicate CAPAs.
 */
function concurrencyKeyForEdc(record: SimEdcRecord): string {
  if (record.severity === 'IRB_REPORTABLE') {
    return buildEscalationKey({
      kind: 'IRB_REPORTABLE',
      sourceSystem: 'EDC',
      externalRecordId: record.recordId,
    });
  }
  return buildEscalationKey({
    kind: 'MINOR_THRESHOLD',
    trialId: record.trialId,
    siteCode: record.siteCode,
  });
}

// -----------------------------------------------------------------------------
// Main Simulator Ingestion Pipeline
// -----------------------------------------------------------------------------

/**
 * Shared Mock EDC/EHR Simulator ingestion pipeline.
 * Runs the 18-identifier Safe-Harbor scrubber before any Teamwork Graph or SQL write,
 * maps clean records to `atlassian:work-item` / `atlassian:document` (`ATLASSIAN_WORKSPACE`),
 * inspects `response.success`, `response.error`, and `response.results?.rejected`, and
 * enqueues clean EDC/EHR records onto `escalation-queue`.
 */
export async function ingestSimulatorBatch(
  connectionId: string | null,
  options: IngestSimulatorBatchOptions = {}
): Promise<IngestBatchResult> {
  const now = options.now ?? new Date();
  const lastRunAt = now.toISOString();
  const sequenceNumber = now.getTime();

  // Step 1: Load persisted simulator collections unless running a synthetic-only probe.
  const persisted = options.skipPersistedCollections
    ? { edcRecords: [], ehrValidations: [], docSummaries: [] }
    : await readSimulatorCollections();

  const edcInputs = [...persisted.edcRecords, ...(options.syntheticEdcPayloads ?? [])];
  const ehrInputs = persisted.ehrValidations;
  const docInputs = persisted.docSummaries;
  const totalScanned = edcInputs.length + ehrInputs.length + docInputs.length;

  // Step 2: Scrub all clinical/EHR/summary fields *before* constructing Teamwork Graph URLs
  // so synthetic locator URLs never mask or trigger HIPAA_14_URL checks.
  const quarantinedPayloads: PreIngestionQuarantineResult[] = [];
  const cleanEdc = await partitionCleanRecords(
    edcInputs,
    scrubEdcFields,
    (r) => ({ targetRef: r.recordId, trialId: r.trialId, siteCode: r.siteCode }),
    now,
    quarantinedPayloads
  );
  const cleanEhr = await partitionCleanRecords(
    ehrInputs,
    scrubEhrFields,
    (r) => ({ targetRef: r.validationId, trialId: null, siteCode: null }),
    now,
    quarantinedPayloads
  );
  const cleanDocs = await partitionCleanRecords(
    docInputs,
    scrubDocFields,
    (r) => ({ targetRef: r.docId, trialId: r.trialId, siteCode: r.siteCode }),
    now,
    quarantinedPayloads
  );

  // Step 3: Map only Safe-Harbor-verified records into Teamwork Graph objects.
  const graphObjects: GraphObject[] = [
    ...cleanEdc.map((rec) => mapEdcRecordToGraphObject(rec, sequenceNumber)),
    ...cleanEhr.map((val) => mapEhrValidationToGraphObject(val, sequenceNumber)),
    ...cleanDocs.map((doc) => mapDocSummaryToGraphObject(doc, sequenceNumber)),
  ];

  // Step 4: Upsert objects into Teamwork Graph AND build/enqueue escalation-queue events in parallel.
  // All payloads were already Safe-Harbor scrubbed in Step 2.
  let acceptedCount = 0;
  let rejectedCount = 0;
  const rejectedItems: RejectedGraphItemSummary[] = [];
  let lastError: string | null = null;
  let graphSuccess = true;

  const upsertGraphObjects = async () => {
    if (!connectionId || graphObjects.length === 0) {
      return;
    }
    for (let i = 0; i < graphObjects.length; i += MAX_SET_OBJECTS_BATCH_SIZE) {
      const batch = graphObjects.slice(i, i + MAX_SET_OBJECTS_BATCH_SIZE);
      const response = await graph.setObjects({
        connectionId,
        objects: batch,
        properties: { ...SIMULATOR_SOURCE_PROPERTY },
      });

      const batchRejected = response.results?.rejected ?? [];
      const batchAccepted = response.results?.accepted?.length ?? 0;
      acceptedCount += batchAccepted;
      rejectedCount += batchRejected.length;

      for (const rej of batchRejected) {
        rejectedItems.push({
          id: rej.key?.entityId?.id ?? rej.errors?.[0]?.key ?? 'unknown',
          errors: rej.errors ?? [],
        });
      }

      // Flag partial or total batch failures while preserving aggregated counts across chunks.
      if (!response.success || batchRejected.length > 0) {
        if (!response.success) {
          graphSuccess = false;
        }
        lastError =
          response.error ??
          lastError ??
          `${batchRejected.length} Teamwork Graph object(s) rejected during setObjects.`;
        console.error('[clinguard-sim] graph.setObjects partial/full failure', {
          connectionId,
          acceptedCount: batchAccepted,
          rejectedCount: batchRejected.length,
          error: response.error,
        });
      }
    }
  };

  // Step 5: Build serialized escalation-queue events for clean EDC and EHR records
  // (External Clinical Summaries are reference documents only and do not escalate).
  const existingKeys = options.skipAlreadyPersistedInSql
    ? await listExistingDeviationSourceKeys()
    : null;
  const edcToQueue = existingKeys
    ? cleanEdc.filter((r) => !existingKeys.has(`EDC:${r.recordId}`))
    : cleanEdc;
  const ehrToQueue = existingKeys
    ? cleanEhr.filter((r) => !existingKeys.has(`EHR:${r.validationId}`))
    : cleanEhr;

  const events: QueuedEscalationEvent[] = [
    ...edcToQueue.map((record) => ({
      body: { kind: 'EDC_DEVIATION' as const, record },
      concurrency: { key: concurrencyKeyForEdc(record), limit: 1 },
    })),
    ...ehrToQueue.map((record) => ({
      body: { kind: 'EHR_VALIDATION' as const, record },
      concurrency: { key: `ehr:${record.changeId}`, limit: 1 },
    })),
  ];

  // Allow sandboxReset to defer queue dispatch until SQL deletes and Jira cleanups finish.
  const [, enqueuedCount] = await Promise.all([
    upsertGraphObjects(),
    options.deferEscalationEnqueue ? Promise.resolve(0) : enqueueSimulatorEscalationEvents(events),
  ]);

  // Step 6: Persist sync snapshot telemetry for the Admin Cockpit unless skipped.
  if (!options.skipPersistedCollections) {
    await saveLastSyncSnapshot({
      lastRunAt,
      acceptedCount,
      rejectedCount,
      rejectedItems,
      lastError,
      enqueuedCount,
    });
  }

  return {
    success: graphSuccess,
    connectionId,
    totalScanned,
    cleanCount: cleanEdc.length + cleanEhr.length + cleanDocs.length,
    rejectedPhiCount: quarantinedPayloads.length,
    quarantinedPayloads,
    acceptedCount,
    rejectedCount,
    rejectedItems,
    lastError,
    enqueuedCount,
    ...(options.deferEscalationEnqueue ? { deferredEscalationEvents: events } : {}),
    lastRunAt,
  };
}

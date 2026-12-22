/**
 * In-Forge Mock EDC/EHR Sandbox Simulator domain types, `@forge/kvs` key constants,
 * baseline de-identified fixtures, and synthetic preset/dirty-PHI payload builders.
 *
 * Architecture & Callers:
 * - Zero-I/O model and fixture layer for the `@forge/kvs`-backed Virtual Source
 *   described in ADR 0003 (avoiding external egress while simulating EDC/EHR feeds).
 * - `simulatorStore.ts` reads and persists these collections, connection/task state,
 *   and sync snapshots under `@forge/kvs`.
 * - `teamworkGraphMapper.ts` maps `SimEdcRecord`, `SimEhrValidationRecord`, and
 *   `SimDocSummaryRecord` into Teamwork Graph objects.
 * - `ingestionPipeline.ts` and `sandboxReset.ts` orchestrate Safe-Harbor scrubbing,
 *   graph sync, escalation queuing, and baseline restoration using these models.
 * - `handlers/connector.ts`, `handlers/escalationConsumer.ts`, and
 *   `resolvers/adminPageResolver.ts` consume these types, keys, and preset factories.
 */
import type { ForgeTaskType } from '@forge/teamwork-graph/out/types/orchestration';

// -----------------------------------------------------------------------------
// `@forge/kvs` Storage Keys & Simulator Defaults
// -----------------------------------------------------------------------------

/** KVS key storing the array of de-identified EDC **Deviation Event** simulator records. */
export const SIM_EDC_RECORDS_KEY = 'sim:edc-records';

/** KVS key storing the array of non-production **EHR Build Validation** simulator records. */
export const SIM_EHR_VALIDATIONS_KEY = 'sim:ehr-validations';

/** KVS key storing the array of de-identified **External Clinical Summary** documents. */
export const SIM_DOC_SUMMARIES_KEY = 'sim:doc-summaries';

/** KVS key tracking the currently active `graph:connector` `connectionId`. */
export const ACTIVE_CONNECTION_ID_KEY = 'connector:activeConnectionId';

/** KVS key recording the configured connector sandbox profile label. */
export const SIM_SANDBOX_PROFILE_KEY = 'sim:sandboxProfile';

/** KVS key storing the Jira **EHR Build Change** issue key anchored to EHR validations. */
export const SIM_ANCHOR_CHANGE_KEY = 'sim:anchorChangeKey';

/** KVS key storing the standalone Step 2 Patient-Data Lock demo ticket when Step 1 has not run. */
export const SIM_STEP2_LOCK_TICKET_KEY = 'sim:step2LockTicketKey';

/** KVS key storing the latest `PersistedSyncSnapshot` metrics for the Admin Cockpit. */
export const SIM_LAST_SYNC_SUMMARY_KEY = 'sim:lastSyncSummary';

/** Derives the KVS key holding the scheduled UUID v4 root task ID for a `graph:connector` connection. */
export function simRootTaskIdKey(connectionId: string): string {
  return `sim:rootTaskId:${connectionId}`;
}

/** Derives the KVS key holding `TaskInfoRecord` execution state for a connector `taskId`. */
export function simTaskInfoKey(taskId: string): string {
  return `sim:taskInfo:${taskId}`;
}

/** Default sandbox profile applied when `onConnectionChange` omits `sandboxMode`. */
export const DEFAULT_SANDBOX_PROFILE = 'clinical-ehr-demo';

/** Default Jira **EHR Build Change** anchor key used when no custom anchor is stored in KVS. */
export const DEFAULT_ANCHOR_CHANGE_KEY = 'CLIN-EHR-402';

/** Source property tag attached to Teamwork Graph `setObjects` / `deleteObjectsByProperties` calls for clean reset. */
export const SIMULATOR_SOURCE_PROPERTY = { source: 'clinguard-sim' } as const;

// -----------------------------------------------------------------------------
// Simulator Domain Types & Sync Telemetry Contracts
// -----------------------------------------------------------------------------

/** Supported clinical severity tiers for simulated EDC **Deviation Events**. */
export type DeviationSeverity = 'MINOR_DEVIATION' | 'IRB_REPORTABLE';

/** Non-production EHR environments verified prior to production promotion (`TST` -> `SUP`). */
export type EhrEnvironment = 'TST' | 'SUP';

/** Outcome of a single simulated **EHR Build Validation** execution. */
export type EhrCheckStatus = 'PASSED' | 'FAILED';

/**
 * De-identified external Electronic Data Capture (EDC) **Deviation Event** stored in `@forge/kvs`.
 * Uses **Site Code** and non-reversible **Subject Pseudonym Token** identifiers; optional
 * `rawNote` exists only for synthetic **Quarantine** tests and is scrubbed before any downstream write.
 */
export interface SimEdcRecord {
  readonly recordId: string;
  readonly sourceSystem: 'EDC';
  readonly trialId: string;
  readonly siteCode: string;
  readonly subjectToken: string;
  readonly severity: DeviationSeverity;
  readonly deviationCategory: string;
  readonly title: string;
  readonly summary: string;
  readonly rawNote?: string;
  readonly occurredAt: string;
}

/**
 * Non-production **EHR Build Validation** record linked to a tracked Jira **EHR Build Change**.
 * `TST` failures flag `anchorChangeKey`, whereas `SUP` failures block promotion and open a **Major CAPA**.
 */
export interface SimEhrValidationRecord {
  readonly validationId: string;
  readonly sourceSystem: 'EHR';
  readonly changeId: string;
  readonly ehrVendor: string;
  readonly sourceEnv: EhrEnvironment;
  readonly targetEnv: 'SUP' | 'PROD';
  readonly checkStatus: EhrCheckStatus;
  readonly anchorChangeKey: string;
  readonly title: string;
  readonly summary: string;
  readonly rawNote?: string;
  readonly occurredAt: string;
}

/**
 * De-identified **External Clinical Summary** document indexed alongside clinical deviations
 * in Teamwork Graph as an `atlassian:document`.
 */
export interface SimDocSummaryRecord {
  readonly docId: string;
  readonly trialId: string;
  readonly siteCode: string;
  readonly title: string;
  readonly contentText: string;
  readonly mimeType: string;
  readonly rawNote?: string;
  readonly createdAt: string;
  readonly lastUpdatedAt: string;
}

/** Per-object rejection details surfaced from `graph.setObjects()` results. */
export interface RejectedGraphItemSummary {
  readonly id: string;
  readonly errors: Array<{ key: string; message: string }>;
}

/** Common telemetry fields shared across sync snapshots and `TaskInfoRecord`. */
export interface SyncMetrics {
  readonly lastRunAt: string | null;
  readonly acceptedCount: number;
  readonly rejectedCount: number;
  readonly rejectedItems: RejectedGraphItemSummary[];
  readonly lastError: string | null;
}

/** Last connector/simulator sync summary persisted under `SIM_LAST_SYNC_SUMMARY_KEY`. */
export interface PersistedSyncSnapshot extends SyncMetrics {
  readonly enqueuedCount: number;
}

/** Scheduled `graph:connector` task metadata tracked in `@forge/kvs` per `rootTaskId`. */
export interface TaskInfoRecord extends SyncMetrics {
  readonly taskId: string;
  readonly taskType: ForgeTaskType;
  readonly connectionId: string;
  readonly createdAt: string;
  readonly completed: boolean;
}

/** Combined simulator and connector health payload returned to the Admin Cockpit UI. */
export interface SyncHealthSummary extends PersistedSyncSnapshot {
  readonly connectionId: string | null;
  readonly sandboxProfile: string;
  readonly anchorChangeKey: string;
  readonly rootTaskId: string | null;
  readonly taskInfo: TaskInfoRecord | null;
}

// -----------------------------------------------------------------------------
// Baseline Fixture & Preset Payload Builders
// -----------------------------------------------------------------------------

/** Computes an ISO-8601 UTC timestamp `days` earlier than `now` for trailing-window fixtures. */
function daysAgoIso(now: Date, days: number): string {
  const ms = now.getTime() - days * 24 * 60 * 60 * 1000;
  return new Date(ms).toISOString();
}

/**
 * Builds the 2 baseline **Minor Deviation** EDC records for `(ONC-302, Site-014)`.
 * Placing two events within the last 10 days leaves the 3-in-30 threshold unbreached at rest
 * so injecting a 3rd **Minor Deviation** deterministically triggers a **Major CAPA**.
 */
export function buildBaselineEdcRecords(now: Date = new Date()): SimEdcRecord[] {
  return [
    {
      recordId: 'EDC-2026-001',
      sourceSystem: 'EDC',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      subjectToken: 'SUBJ-014-089',
      severity: 'MINOR_DEVIATION',
      deviationCategory: 'OUT_OF_WINDOW_VISIT',
      title: 'Trial ONC-302 Site-014 Minor Deviation (EDC-2026-001)',
      summary:
        'De-identified EDC record EDC-2026-001 for Trial ONC-302 at Site-014 (SUBJ-014-089): out-of-window follow-up visit (+2d).',
      occurredAt: daysAgoIso(now, 10),
    },
    {
      recordId: 'EDC-2026-002',
      sourceSystem: 'EDC',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      subjectToken: 'SUBJ-014-104',
      severity: 'MINOR_DEVIATION',
      deviationCategory: 'DELAYED_LAB_SHIPMENT',
      title: 'Trial ONC-302 Site-014 Minor Deviation (EDC-2026-002)',
      summary:
        'De-identified EDC record EDC-2026-002 for Trial ONC-302 at Site-014 (SUBJ-014-104): delayed central lab shipment.',
      occurredAt: daysAgoIso(now, 4),
    },
  ];
}

/**
 * Builds the baseline passing `TST` **EHR Build Validation** bound to `anchorChangeKey`.
 * Establishes a clean initial verification baseline before demoing `TST` or `SUP` failures.
 */
export function buildBaselineEhrValidations(
  anchorChangeKey: string = DEFAULT_ANCHOR_CHANGE_KEY,
  now: Date = new Date()
): SimEhrValidationRecord[] {
  return [
    {
      validationId: 'EHR-VAL-402-001',
      sourceSystem: 'EHR',
      changeId: 'EPIC-REL-402',
      ehrVendor: 'Epic',
      sourceEnv: 'TST',
      targetEnv: 'SUP',
      checkStatus: 'PASSED',
      anchorChangeKey,
      title: 'EPIC-REL-402 TST PASSED EHR Build Validation',
      summary: `Epic TST environment build validation PASSED for EPIC-REL-402 bound to EHR Build Change ${anchorChangeKey}.`,
      occurredAt: daysAgoIso(now, 2),
    },
  ];
}

/**
 * Builds the baseline de-identified **External Clinical Summary** document for `(ONC-302, Site-014)`.
 */
export function buildBaselineDocSummaries(now: Date = new Date()): SimDocSummaryRecord[] {
  const timestamp = daysAgoIso(now, 1);
  return [
    {
      docId: 'SUM-ONC-302-014',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      title: 'External Clinical Summary: Trial ONC-302 Site-014 Monitoring Digest',
      contentText:
        'De-identified external monitoring summary for Trial ONC-302 Site-014 covering routine visit windows and specimen logistics under GCP oversight.',
      mimeType: 'text/plain',
      createdAt: timestamp,
      lastUpdatedAt: timestamp,
    },
  ];
}

/**
 * Constructs a synthetic dirty-PHI EDC payload (`MRN-88421` + full `DOB`) for verifying
 * the pre-ingestion HIPAA Safe-Harbor **Quarantine** gate without persisting PHI in KVS.
 */
export function createDirtyPhiTestPayload(now: Date = new Date()): SimEdcRecord {
  return {
    recordId: 'EDC-PHI-LEAK-TEST',
    sourceSystem: 'EDC',
    trialId: 'ONC-302',
    siteCode: 'Site-014',
    subjectToken: 'SUBJ-014-999',
    severity: 'MINOR_DEVIATION',
    deviationCategory: 'OUT_OF_WINDOW_VISIT',
    title: 'Synthetic Dirty EDC Payload Test',
    summary: 'Pre-ingestion Safe-Harbor gate verification payload.',
    rawNote: 'Unredacted intake note: MRN-88421 DOB: 1984-07-19 out-of-window lab draw.',
    occurredAt: now.toISOString(),
  };
}

/**
 * Constructs the 3rd **Minor Deviation** preset (`EDC-2026-003`) for `(ONC-302, Site-014)`,
 * crossing the 3-in-30 threshold alongside the two baseline EDC records.
 */
export function createThirdMinorDeviationRecord(now: Date = new Date()): SimEdcRecord {
  return {
    recordId: 'EDC-2026-003',
    sourceSystem: 'EDC',
    trialId: 'ONC-302',
    siteCode: 'Site-014',
    subjectToken: 'SUBJ-014-121',
    severity: 'MINOR_DEVIATION',
    deviationCategory: 'OUT_OF_WINDOW_VISIT',
    title: 'Trial ONC-302 Site-014 Minor Deviation (EDC-2026-003)',
    summary:
      'De-identified EDC record EDC-2026-003 for Trial ONC-302 at Site-014 (SUBJ-014-121): out-of-window follow-up visit (+3d), breaching 3-in-30 threshold.',
    occurredAt: now.toISOString(),
  };
}

/**
 * Constructs an **IRB-Reportable Deviation** preset (`INFORMED_CONSENT_MISSING`) that
 * deterministically triggers an immediate **Major CAPA** regardless of prior site counts.
 */
export function createIrbReportablePresetRecord(
  sequenceNum = 1,
  now: Date = new Date()
): SimEdcRecord {
  // Zero-pad sequence numbers to keep preset record IDs and subject tokens lexicographically stable.
  const suffix = String(sequenceNum).padStart(3, '0');
  const recordId = `EDC-2026-IRB-${suffix}`;

  return {
    recordId,
    sourceSystem: 'EDC',
    trialId: 'ONC-302',
    siteCode: 'Site-014',
    subjectToken: `SUBJ-014-IRB-${suffix}`,
    severity: 'IRB_REPORTABLE',
    deviationCategory: 'INFORMED_CONSENT_MISSING',
    title: `Trial ONC-302 Site-014 IRB-Reportable Deviation (${recordId})`,
    summary: `De-identified EDC record ${recordId} for Trial ONC-302 at Site-014 (SUBJ-014-IRB-${suffix}): missed informed consent re-signature prior to study dosing.`,
    occurredAt: now.toISOString(),
  };
}

/**
 * Constructs an **EHR Build Validation** preset (`TST` -> `SUP` or `SUP` -> `PROD`)
 * bound to the configured Jira **EHR Build Change** anchor key.
 */
export function createEhrValidationPresetRecord(params: {
  readonly sourceEnv: EhrEnvironment;
  readonly checkStatus: EhrCheckStatus;
  readonly anchorChangeKey?: string;
  readonly sequenceNum?: number;
  readonly now?: Date;
}): SimEhrValidationRecord {
  const sequence = String(params.sequenceNum ?? 1).padStart(3, '0');
  const now = params.now ?? new Date();
  const anchorChangeKey = params.anchorChangeKey?.trim() || DEFAULT_ANCHOR_CHANGE_KEY;

  // Map non-prod pipeline stages: TST validates promotion to SUP; SUP validates promotion to PROD.
  const targetEnv: 'SUP' | 'PROD' = params.sourceEnv === 'TST' ? 'SUP' : 'PROD';
  const validationId = `EHR-VAL-402-${params.sourceEnv}-${params.checkStatus}-${sequence}`;

  return {
    validationId,
    sourceSystem: 'EHR',
    changeId: 'EPIC-REL-402',
    ehrVendor: 'Epic',
    sourceEnv: params.sourceEnv,
    targetEnv,
    checkStatus: params.checkStatus,
    anchorChangeKey,
    title: `EPIC-REL-402 ${params.sourceEnv} ${params.checkStatus} EHR Build Validation`,
    summary: `Epic ${params.sourceEnv} environment build validation ${params.checkStatus} for EPIC-REL-402 bound to EHR Build Change ${anchorChangeKey}.`,
    occurredAt: now.toISOString(),
  };
}

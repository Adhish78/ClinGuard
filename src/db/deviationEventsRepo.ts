/**
 * `@forge/sql` repository for `deviation_events` (clinical Deviation Events, manual
 * Jira Protocol Deviations, and HealthIT EHR Build Validation runs).
 *
 * Sits between Jira-anchored TiDB storage and:
 * - `escalationConsumer.ts` (ingesting EDC/EHR/Jira events, reading 30-day Minor windows,
 *   and stamping `escalated_capa_key` once a Major CAPA is opened).
 * - `jiraQuarantineClient.ts` (toggling `quarantined` on PHI-flagged Jira deviations).
 * - `portalPanelResolver.ts` (querying EHR Build Validation runs for an issue or change ID).
 * - Rovo actions (`checkSiteThresholdAction.ts`, `generateNtfDraftAction.ts`).
 *
 * SQL compatibility invariant (`./clinguard/AGENTS.md`): all queries use flat `AND`
 * conjunctions and at most one `ORDER BY` column; `OR` unions and secondary sorts are
 * performed in TypeScript so queries behave identically under TiDB and `forgeMocks.ts`.
 */
import { randomUUID } from 'node:crypto';
import {
  executeQuery,
  executeUpdate,
  isTableMissingError,
  parseSqlBigInt,
  parseSqlBool,
  parseSqlUtcDateTime,
  toSqlBool,
  toSqlUtcDateTime,
  tryInsertIdempotent,
  type SqlPrimitive,
} from './sqlClient';
import {
  normalizeDeviationSeverity,
  type DeviationEventCandidate,
  type DeviationSourceSystem,
} from '../escalation/escalationPolicy';

export type { DeviationSourceSystem };

// -----------------------------------------------------------------------------
// Repository Input / Output Types & Row Mapper
// -----------------------------------------------------------------------------

/** Normalized input payload accepted when recording or syncing a deviation/validation event. */
export interface UpsertDeviationEventInput {
  readonly sourceSystem: DeviationSourceSystem;
  readonly externalRecordId: string;
  readonly trialId?: string | null;
  readonly siteCode?: string | null;
  readonly subjectToken?: string | null;
  readonly severity: string;
  readonly deviationCategory: string;
  readonly occurredAt: string | Date;
  readonly jiraIssueKey?: string | null;
  readonly ehrChangeId?: string | null;
  readonly quarantined?: boolean;
  readonly createdAt?: string | Date;
}

/** Result metadata reporting whether the row was freshly inserted, deduplicated, or updated. */
export interface UpsertDeviationEventResult {
  readonly inserted: boolean;
  readonly deduplicated: boolean;
  readonly updated?: boolean;
  readonly sourceSystem: DeviationSourceSystem;
  readonly externalRecordId: string;
}

/** Hydrated domain projection of a `deviation_events` row with ISO-8601 UTC timestamps. */
export interface StoredDeviationEvent extends DeviationEventCandidate {
  readonly subjectToken: string | null;
  readonly jiraIssueKey: string | null;
  readonly ehrChangeId: string | null;
  readonly createdAt: string;
}

/** Raw snake_case row shape returned by `@forge/sql` for `deviation_events`. */
interface DeviationEventSqlRow {
  id: string;
  source_system: string;
  external_record_id: string;
  trial_id: string | null;
  site_code: string | null;
  subject_token: string | null;
  severity: string;
  deviation_category: string;
  occurred_at: string;
  jira_issue_key: string | null;
  ehr_change_id: string | null;
  escalated_capa_key: string | null;
  quarantined: number | boolean;
  created_at: string;
}

/** Converts a raw SQL row into a typed `StoredDeviationEvent` with normalized timestamps/booleans. */
function mapDeviationRow(row: DeviationEventSqlRow): StoredDeviationEvent {
  return {
    id: row.id,
    sourceSystem: row.source_system as DeviationSourceSystem,
    externalRecordId: row.external_record_id,
    trialId: row.trial_id,
    siteCode: row.site_code,
    subjectToken: row.subject_token,
    severity: row.severity,
    deviationCategory: row.deviation_category,
    occurredAt: parseSqlUtcDateTime(row.occurred_at),
    jiraIssueKey: row.jira_issue_key,
    ehrChangeId: row.ehr_change_id,
    escalatedCapaKey: row.escalated_capa_key,
    quarantined: parseSqlBool(row.quarantined),
    createdAt: parseSqlUtcDateTime(row.created_at),
  };
}

// -----------------------------------------------------------------------------
// Ingestion & Synchronization Writes
// -----------------------------------------------------------------------------

/**
 * Idempotently inserts a normalized deviation or EHR validation event into
 * `@forge/sql` `deviation_events`, deduplicating on `UNIQUE (source_system, external_record_id)`.
 */
export async function upsertDeviationEvent(
  input: UpsertDeviationEventInput
): Promise<UpsertDeviationEventResult> {
  const createdAt = input.createdAt ?? new Date();
  const { inserted } = await tryInsertIdempotent(
    `INSERT INTO deviation_events (id, source_system, external_record_id, trial_id, site_code, subject_token, severity, deviation_category, occurred_at, jira_issue_key, ehr_change_id, escalated_capa_key, quarantined, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      input.sourceSystem,
      input.externalRecordId,
      input.trialId ?? null,
      input.siteCode ?? null,
      input.subjectToken ?? null,
      input.severity,
      input.deviationCategory,
      toSqlUtcDateTime(input.occurredAt),
      input.jiraIssueKey ?? null,
      input.ehrChangeId ?? null,
      null,
      toSqlBool(Boolean(input.quarantined)),
      toSqlUtcDateTime(createdAt),
    ]
  );

  return {
    inserted,
    deduplicated: !inserted,
    sourceSystem: input.sourceSystem,
    externalRecordId: input.externalRecordId,
  };
}

/**
 * Inserts or updates a Jira-originated deviation event so field completions
 * (Trial ID / Site Code) and severity upgrades (`Minor` -> `IRB_REPORTABLE`)
 * participate in escalation without losing `escalated_capa_key`.
 */
export async function syncJiraDeviationEvent(
  input: UpsertDeviationEventInput
): Promise<UpsertDeviationEventResult & { readonly row: StoredDeviationEvent }> {
  // Attempt an initial insert first; on duplicate `(source_system, external_record_id)`,
  // fall through to update mutable issue fields while leaving `escalated_capa_key` untouched.
  const initial = await upsertDeviationEvent(input);
  let updated = false;

  if (!initial.inserted) {
    await executeUpdate(
      `UPDATE deviation_events SET trial_id = ?, site_code = ?, subject_token = ?, severity = ?, deviation_category = ?, occurred_at = ?, jira_issue_key = ?, quarantined = ? WHERE source_system = ? AND external_record_id = ?`,
      [
        input.trialId ?? null,
        input.siteCode ?? null,
        input.subjectToken ?? null,
        input.severity,
        input.deviationCategory,
        toSqlUtcDateTime(input.occurredAt),
        input.jiraIssueKey ?? null,
        toSqlBool(Boolean(input.quarantined)),
        input.sourceSystem,
        input.externalRecordId,
      ]
    );
    updated = true;
  }

  // Re-read the persisted row so the caller sees authoritative `id` and existing `escalatedCapaKey`.
  const row = await getDeviationEventBySource(input.sourceSystem, input.externalRecordId);
  if (!row) {
    throw new Error(
      `Expected deviation_events row after sync for ${input.sourceSystem}:${input.externalRecordId}`
    );
  }

  return {
    ...initial,
    updated,
    row,
  };
}

// -----------------------------------------------------------------------------
// Queries & Escalation Window Lookups
// -----------------------------------------------------------------------------

const DEVIATION_EVENT_SELECT =
  'SELECT id, source_system, external_record_id, trial_id, site_code, subject_token, severity, deviation_category, occurred_at, jira_issue_key, ehr_change_id, escalated_capa_key, quarantined, created_at FROM deviation_events';

/** Looks up a single `deviation_events` row by its natural `(source_system, external_record_id)` key. */
export async function getDeviationEventBySource(
  sourceSystem: DeviationSourceSystem,
  externalRecordId: string
): Promise<StoredDeviationEvent | null> {
  const rows = await executeQuery<DeviationEventSqlRow>(
    `${DEVIATION_EVENT_SELECT} WHERE source_system = ? AND external_record_id = ? LIMIT 1`,
    [sourceSystem, externalRecordId]
  );
  return rows[0] ? mapDeviationRow(rows[0]) : null;
}

/** Looks up the most recent non-quarantined `deviation_events` row linked to an escalated **Major CAPA** key. */
export async function getLatestDeviationEventByEscalatedCapaKey(
  capaKey: string
): Promise<StoredDeviationEvent | null> {
  const rows = await executeQuery<DeviationEventSqlRow>(
    `${DEVIATION_EVENT_SELECT} WHERE escalated_capa_key = ? AND quarantined = ? ORDER BY occurred_at DESC LIMIT 1`,
    [capaKey, 0]
  );
  return rows[0] ? mapDeviationRow(rows[0]) : null;
}

/**
 * Returns a set of `"<source_system>:<external_record_id>"` keys already persisted in
 * `deviation_events`, allowing preset simulator injections to skip redundant queue hops.
 */
export async function listExistingDeviationSourceKeys(): Promise<Set<string>> {
  try {
    const rows = await executeQuery<{ source_system: string; external_record_id: string }>(
      `SELECT source_system, external_record_id FROM deviation_events LIMIT 1000`
    );
    return new Set(rows.map((r) => `${r.source_system}:${r.external_record_id}`));
  } catch (err) {
    if (isTableMissingError(err)) {
      return new Set<string>();
    }
    throw err;
  }
}

/**
 * Returns un-escalated, non-quarantined `Minor Deviation` records for `(trialId, siteCode)`
 * within the trailing 30-day UTC window (`DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)`).
 */
export async function listTrailing30DayUnescalatedMinorEvents(
  trialId: string,
  siteCode: string
): Promise<StoredDeviationEvent[]> {
  const rows = await executeQuery<DeviationEventSqlRow>(
    `${DEVIATION_EVENT_SELECT} WHERE trial_id = ? AND site_code = ? AND escalated_capa_key IS NULL AND quarantined = ? AND occurred_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY) ORDER BY occurred_at ASC`,
    [trialId, siteCode, 0]
  );

  // Filter severity in TypeScript via `normalizeDeviationSeverity` so raw string aliases
  // (e.g., `MINOR`, `ROUTINE_MINOR`, `MINOR_DEVIATION`) are handled without SQL `IN (...)` drift.
  return rows
    .map(mapDeviationRow)
    .filter((row) => normalizeDeviationSeverity(row.severity) === 'MINOR_DEVIATION');
}

/**
 * Returns all non-quarantined deviation events for `(trialId, siteCode)` within the
 * trailing 30-day UTC window ordered newest-first.
 */
export async function listTrailing30DayEventsForTrialSite(
  trialId: string,
  siteCode: string
): Promise<StoredDeviationEvent[]> {
  const rows = await executeQuery<DeviationEventSqlRow>(
    `${DEVIATION_EVENT_SELECT} WHERE trial_id = ? AND site_code = ? AND quarantined = ? AND occurred_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY) ORDER BY occurred_at DESC`,
    [trialId, siteCode, 0]
  );

  return rows.map(mapDeviationRow);
}

/**
 * Returns distinct non-empty `escalated_capa_key` values linked to non-quarantined
 * events for `(trialId, siteCode)`.
 */
export async function listEscalatedCapaKeysForTrialSite(
  trialId: string,
  siteCode: string
): Promise<string[]> {
  const rows = await executeQuery<{ escalated_capa_key: string | null }>(
    `SELECT escalated_capa_key FROM deviation_events WHERE trial_id = ? AND site_code = ? AND quarantined = ?`,
    [trialId, siteCode, 0]
  );

  // Deduplicate in TypeScript instead of `SELECT DISTINCT` with `IS NOT NULL` for mock parity.
  const seen = new Set<string>();
  for (const row of rows) {
    if (typeof row.escalated_capa_key === 'string' && row.escalated_capa_key.trim()) {
      seen.add(row.escalated_capa_key.trim());
    }
  }
  return Array.from(seen);
}

// -----------------------------------------------------------------------------
// Escalation & Quarantine State Updates
// -----------------------------------------------------------------------------

/**
 * Links a batch of `deviation_events` IDs to the `Major CAPA` issue key that escalated them,
 * preventing those events from triggering duplicate CAPAs on subsequent threshold checks.
 */
export async function stampEscalatedCapaKey(
  eventIds: readonly string[],
  capaKey: string
): Promise<number> {
  if (eventIds.length === 0) {
    return 0;
  }
  const placeholders = eventIds.map(() => '?').join(', ');
  const params: SqlPrimitive[] = [capaKey, ...eventIds];
  const res = await executeUpdate(
    `UPDATE deviation_events SET escalated_capa_key = ? WHERE id IN (${placeholders})`,
    params
  );
  return res.affectedRows;
}

/**
 * Marks or clears `quarantined` on a Jira-originated deviation event so PHI-flagged issues
 * are excluded from Site Code escalation counts until `Quarantine Cleared` sign-off.
 */
export async function setDeviationQuarantinedByJiraKey(
  issueKey: string,
  quarantined: boolean
): Promise<number> {
  // Swallows SQL errors (e.g., if the Jira issue had no `deviation_events` row or pre-migration)
  // because Jira issue quarantine itself must never block on analytics table state.
  try {
    const res = await executeUpdate(
      `UPDATE deviation_events SET quarantined = ? WHERE source_system = ? AND external_record_id = ?`,
      [toSqlBool(quarantined), 'JIRA', issueKey]
    );
    return res.affectedRows;
  } catch {
    return 0;
  }
}

/** Counts how many `deviation_events` rows have been escalated into the given `Major CAPA` key. */
export async function countEventsLinkedToCapa(capaKey: string): Promise<number> {
  const rows = await executeQuery<{ cnt: string | number }>(
    `SELECT COUNT(*) AS cnt FROM deviation_events WHERE escalated_capa_key = ?`,
    [capaKey]
  );
  const raw = rows[0]?.cnt ?? 0;
  return Number(parseSqlBigInt(raw));
}

/**
 * Lists HealthIT `EHR` validation runs matching either a Jira `EHR Build Change` key or
 * external `ehr_change_id`, ordered newest-first.
 */
export async function listEhrValidationsForIssueOrChange(
  issueKey: string,
  changeId?: string | null
): Promise<StoredDeviationEvent[]> {
  // Run two flat-`AND` queries in parallel instead of SQL `OR` to stay compatible with `forgeMocks.ts`.
  const [byIssueRows, byChangeRows] = await Promise.all([
    executeQuery<DeviationEventSqlRow>(
      `${DEVIATION_EVENT_SELECT} WHERE source_system = ? AND jira_issue_key = ? ORDER BY occurred_at DESC`,
      ['EHR', issueKey]
    ),
    changeId
      ? executeQuery<DeviationEventSqlRow>(
          `${DEVIATION_EVENT_SELECT} WHERE source_system = ? AND ehr_change_id = ? ORDER BY occurred_at DESC`,
          ['EHR', changeId]
        )
      : Promise.resolve([]),
  ]);

  // Union by primary `id` to avoid duplicate entries when both `jira_issue_key` and `ehr_change_id` match.
  const byId = new Map<string, StoredDeviationEvent>();
  for (const row of [...byIssueRows, ...byChangeRows]) {
    if (!byId.has(row.id)) {
      byId.set(row.id, mapDeviationRow(row));
    }
  }

  // Secondary sort by `createdAt` breaks ties cleanly if two validation runs share a timestamp.
  return Array.from(byId.values()).sort((a, b) => {
    const occCmp = b.occurredAt.localeCompare(a.occurredAt);
    return occCmp !== 0 ? occCmp : b.createdAt.localeCompare(a.createdAt);
  });
}

/**
 * Rebinds persisted `EHR` validation rows in `deviation_events` to the active
 * Jira/JSM **EHR Build Change** anchor key (tolerating unmigrated tables).
 */
export async function rebindEhrDeviationEventsAnchorKey(
  changeId: string,
  anchorChangeKey: string
): Promise<number> {
  try {
    const res = await executeUpdate(
      `UPDATE deviation_events SET jira_issue_key = ? WHERE source_system = ? AND ehr_change_id = ?`,
      [anchorChangeKey, 'EHR', changeId]
    );
    return res.affectedRows;
  } catch (err) {
    if (isTableMissingError(err)) {
      return 0;
    }
    throw err;
  }
}

/**
 * `@forge/sql` repository for `scrub_audit_log` (zero-PHI token-redacted quarantine
 * and pre-ingestion rejection records). Never persists raw PHI.
 *
 * Callers:
 * - `jiraQuarantineClient.ts`: inserts `'ACTIVE'` rows when Jira issue fields/comments
 *   trigger Safe-Harbor Quarantine, and marks them `'CLEARED'` upon `Quarantine Cleared`
 *   Electronic Signature.
 * - `ingestionPipeline.ts` / `generateNtfDraftAction.ts`: records `'REJECTED_PRE_INGEST'`
 *   audit evidence when external payloads or NTF context contain PHI.
 * - `issuePanelResolver.ts` & `adminPageResolver.ts`: surfaces active/historical audit entries
 *   strictly to authorized Jira/QA reviewers (never exposed to JSM portal panels).
 */
import { randomUUID } from 'node:crypto';
import {
  clampSqlLimit,
  executeQuery,
  executeUpdate,
  isTableMissingError,
  parseSqlUtcDateTime,
  toSqlUtcDateTime,
  type SqlPrimitive,
} from './sqlClient';

// -----------------------------------------------------------------------------
// Types & Row Mapper
// -----------------------------------------------------------------------------

/** Origin surface where the Safe-Harbor scrubber intercepted potential PHI. */
export type ScrubAuditSourceSurface = 'CONNECTOR_INGEST' | 'JIRA_TRIGGER' | 'NTF_DRAFT';

/** Lifecycle state of a scrub audit record (`ACTIVE` = quarantined Jira item pending clearance). */
export type ScrubAuditStatus = 'ACTIVE' | 'CLEARED' | 'REJECTED_PRE_INGEST';

/** Hydrated domain projection of a `scrub_audit_log` row. */
export interface ScrubAuditLogEntry {
  readonly id: string;
  readonly sourceSurface: ScrubAuditSourceSurface;
  readonly targetRef: string;
  readonly fieldLocation: string;
  readonly matchedRuleIds: readonly string[];
  readonly payloadSha256: string;
  readonly redactedExcerpt: string;
  readonly status: ScrubAuditStatus;
  readonly clearedByAccountId: string | null;
  readonly clearedLedgerId: string | null;
  readonly createdAt: string;
  readonly clearedAt: string | null;
}

/** Raw snake_case SQL row returned by `@forge/sql` for `scrub_audit_log`. */
interface ScrubAuditLogSqlRow {
  id: string;
  source_surface: string;
  target_ref: string;
  field_location: string;
  matched_rule_ids: string;
  payload_sha256: string;
  redacted_excerpt: string;
  status: string;
  cleared_by_account_id: string | null;
  cleared_ledger_id: string | null;
  created_at: string;
  cleared_at: string | null;
}

// Explicit column order shared by INSERT and SELECT statements.
const SCRUB_AUDIT_COLUMNS =
  'id, source_surface, target_ref, field_location, matched_rule_ids, payload_sha256, redacted_excerpt, status, cleared_by_account_id, cleared_ledger_id, created_at, cleared_at';

/** Converts a SQL row into a `ScrubAuditLogEntry`, splitting comma-delimited HIPAA rule IDs. */
function mapScrubAuditRow(row: ScrubAuditLogSqlRow): ScrubAuditLogEntry {
  return {
    id: row.id,
    sourceSurface: row.source_surface as ScrubAuditSourceSurface,
    targetRef: row.target_ref,
    fieldLocation: row.field_location,
    matchedRuleIds: row.matched_rule_ids
      ? row.matched_rule_ids
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
    payloadSha256: row.payload_sha256,
    redactedExcerpt: row.redacted_excerpt,
    status: row.status as ScrubAuditStatus,
    clearedByAccountId: row.cleared_by_account_id,
    clearedLedgerId: row.cleared_ledger_id,
    createdAt: parseSqlUtcDateTime(row.created_at),
    clearedAt: row.cleared_at ? parseSqlUtcDateTime(row.cleared_at) : null,
  };
}

// -----------------------------------------------------------------------------
// Writes & Queries
// -----------------------------------------------------------------------------

/**
 * Persists a zero-PHI scrub audit entry with truncated identifiers/excerpts matching
 * `scrub_audit_log` column widths (`VARCHAR(128)` / `VARCHAR(512)`).
 */
export async function insertScrubAuditLog(params: {
  readonly id?: string;
  readonly sourceSurface: ScrubAuditSourceSurface;
  readonly targetRef: string;
  readonly fieldLocation: string;
  readonly matchedRuleIds: readonly string[];
  readonly payloadSha256: string;
  readonly redactedExcerpt: string;
  readonly status: ScrubAuditStatus;
  readonly createdAt?: Date | string;
}): Promise<string> {
  const id = params.id ?? randomUUID();
  const createdAt = params.createdAt ?? new Date();

  // Slice variable-length strings defensively so long rule lists or excerpts never overflow TiDB column limits.
  await executeUpdate(
    `INSERT INTO scrub_audit_log (${SCRUB_AUDIT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      params.sourceSurface,
      params.targetRef.slice(0, 128),
      params.fieldLocation.slice(0, 128),
      params.matchedRuleIds.join(',').slice(0, 512),
      params.payloadSha256,
      params.redactedExcerpt.slice(0, 512),
      params.status,
      null,
      null,
      toSqlUtcDateTime(createdAt),
      null,
    ]
  );
  return id;
}

/**
 * Lists currently `'ACTIVE'` quarantine findings for a given `targetRef` (typically a Jira issue key),
 * ordered newest-first. Returns `[]` defensively if the table is unavailable.
 */
export async function listActiveScrubAuditForTarget(
  targetRef: string
): Promise<ScrubAuditLogEntry[]> {
  try {
    const rows = await executeQuery<ScrubAuditLogSqlRow>(
      `SELECT ${SCRUB_AUDIT_COLUMNS} FROM scrub_audit_log WHERE target_ref = ? AND status = ? ORDER BY created_at DESC`,
      [targetRef, 'ACTIVE']
    );
    return rows.map(mapScrubAuditRow);
  } catch {
    return [];
  }
}

/**
 * Lists scrub audit entries for `jira:adminPage`, optionally filtered by `status` and
 * clamped to `[1, 200]` rows (default 50) newest-first.
 */
export async function listScrubAuditLog(options: {
  readonly status?: ScrubAuditStatus;
  readonly limit?: number;
} = {}): Promise<ScrubAuditLogEntry[]> {
  const limit = clampSqlLimit(options.limit, 50, 200);
  const whereClause = options.status ? ' WHERE status = ?' : '';
  const params: SqlPrimitive[] = options.status ? [options.status] : [];

  try {
    const rows = await executeQuery<ScrubAuditLogSqlRow>(
      `SELECT ${SCRUB_AUDIT_COLUMNS} FROM scrub_audit_log${whereClause} ORDER BY created_at DESC LIMIT ${limit}`,
      params
    );
    return rows.map(mapScrubAuditRow);
  } catch (error) {
    if (isTableMissingError(error)) {
      return [];
    }
    throw error;
  }
}

/**
 * Transitions all `'ACTIVE'` quarantine findings for `targetRef` to `'CLEARED'` and links
 * the authorizing QA Reviewer and `part11_ledger` signature ID.
 */
export async function markScrubAuditCleared(params: {
  readonly targetRef: string;
  readonly clearedByAccountId: string;
  readonly clearedLedgerId: string;
  readonly clearedAt: Date | string;
}): Promise<number> {
  // scrub_audit_log.cleared_at is DATETIME (seconds precision)
  const clearedAtSql = toSqlUtcDateTime(params.clearedAt).slice(0, 19);
  const res = await executeUpdate(
    `UPDATE scrub_audit_log SET status = ?, cleared_by_account_id = ?, cleared_ledger_id = ?, cleared_at = ? WHERE target_ref = ? AND status = ?`,
    [
      'CLEARED',
      params.clearedByAccountId,
      params.clearedLedgerId,
      clearedAtSql,
      params.targetRef,
      'ACTIVE',
    ]
  );
  return res.affectedRows;
}

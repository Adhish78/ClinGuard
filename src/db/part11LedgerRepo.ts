/**
 * `@forge/sql` repository for `part11_ledger` reads and serialized hash-chained writes.
 *
 * Implements the persistence layer for ADR-0001:
 * - Single installation-wide SHA-256 hash chain (`seq_no = 1, 2, 3...`), where writes
 *   are issued only by the serialized `part11-ledger-consumer` (`concurrency.limit: 1`).
 * - Read helpers serve `chainVerifier.ts`, `signingPolicy.ts`, `slaMonitor.ts`,
 *   `jiraIssueTrigger.ts`, `jiraEscalationClient.ts`, UI resolvers, and Rovo actions.
 */
import type { MeaningOfSignature, SignerRole } from '../part11/ledgerCrypto';
import {
  clampSqlLimit,
  executeQuery,
  executeUpdate,
  isTableMissingError,
  parseSqlBigInt,
  parseSqlBool,
  toSqlBigInt,
  toSqlBool,
} from './sqlClient';

// -----------------------------------------------------------------------------
// Types & Row Mapping
// -----------------------------------------------------------------------------

/** Tracks whether post-append Jira side effects (transitions/clearance) have finished. */
export type JiraSyncStatus = 'PENDING' | 'SYNCED';

/** Raw snake_case SQL projection returned from `part11_ledger`. */
export interface Part11LedgerRow {
  readonly id: string;
  readonly request_id: string;
  readonly seq_no: string | number;
  readonly prev_hash: string;
  readonly entry_hash: string;
  readonly issue_key: string;
  readonly issue_id: string;
  readonly signer_account_id: string;
  readonly signer_display_name: string;
  readonly signer_role: string;
  readonly meaning_of_signature: string;
  readonly signed_at_utc: string;
  readonly old_value_digest: string;
  readonly new_value_digest: string;
  readonly snapshot_json: string;
  readonly sod_override: number | boolean;
  readonly jira_sync_status: string;
}

/** Domain representation of an immutable 21 CFR Part 11 `Electronic Signature` row. */
export interface Part11LedgerEntry {
  readonly id: string;
  readonly requestId: string;
  readonly seqNo: number;
  readonly prevHash: string;
  readonly entryHash: string;
  readonly issueKey: string;
  readonly issueId: string;
  readonly signerAccountId: string;
  readonly signerDisplayName: string;
  readonly signerRole: SignerRole;
  readonly meaningOfSignature: MeaningOfSignature;
  readonly signedAtUtc: string;
  readonly oldValueDigest: string;
  readonly newValueDigest: string;
  readonly snapshotJson: string;
  readonly sodOverride: boolean;
  readonly jiraSyncStatus: JiraSyncStatus;
}

// Explicit column list shared across SELECT and INSERT statements to guarantee positional alignment.
const LEDGER_COLUMNS =
  'id, request_id, seq_no, prev_hash, entry_hash, issue_key, issue_id, signer_account_id, signer_display_name, signer_role, meaning_of_signature, signed_at_utc, old_value_digest, new_value_digest, snapshot_json, sod_override, jira_sync_status';

/** Hydrates a `Part11LedgerRow` from SQL into a typed `Part11LedgerEntry`. */
function mapLedgerRow(row: Part11LedgerRow): Part11LedgerEntry {
  return {
    id: row.id,
    requestId: row.request_id,
    seqNo: Number(parseSqlBigInt(row.seq_no)),
    prevHash: row.prev_hash,
    entryHash: row.entry_hash,
    issueKey: row.issue_key,
    issueId: row.issue_id,
    signerAccountId: row.signer_account_id,
    signerDisplayName: row.signer_display_name,
    signerRole: row.signer_role as SignerRole,
    meaningOfSignature: row.meaning_of_signature as MeaningOfSignature,
    signedAtUtc: row.signed_at_utc,
    oldValueDigest: row.old_value_digest,
    newValueDigest: row.new_value_digest,
    snapshotJson: row.snapshot_json,
    sodOverride: parseSqlBool(row.sod_override),
    jiraSyncStatus: row.jira_sync_status === 'SYNCED' ? 'SYNCED' : 'PENDING',
  };
}

// -----------------------------------------------------------------------------
// Status & Policy Queries
// -----------------------------------------------------------------------------

/**
 * Checks whether a `Major CAPA` has an authoritative `'CAPA Closed'` Electronic Signature
 * in `part11_ledger`. Returns `false` if migrations have not yet created the table.
 */
export async function isCapaClosedInLedger(issueKey: string): Promise<boolean> {
  try {
    const rows = await executeQuery<{ id: string }>(
      `SELECT id FROM part11_ledger WHERE issue_key = ? AND meaning_of_signature = ? LIMIT 1`,
      [issueKey, 'CAPA Closed']
    );
    return rows.length > 0;
  } catch (error) {
    // Allow pre-migration triggers and SLA checks to treat uninitialized sites as having no closed CAPAs.
    if (isTableMissingError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * Returns the UTC timestamp of the most recent `'Approved for Prod EHR'` signature for an
 * `EHR Build Change`, used to detect whether subsequent validation runs or edits supersede approval.
 */
export async function getLatestApprovedForProdTimestamp(
  issueKey: string
): Promise<string | null> {
  const rows = await executeQuery<{ signed_at_utc: string }>(
    `SELECT signed_at_utc FROM part11_ledger WHERE issue_key = ? AND meaning_of_signature = ? ORDER BY seq_no DESC LIMIT 1`,
    [issueKey, 'Approved for Prod EHR']
  );
  return rows[0]?.signed_at_utc ?? null;
}

// -----------------------------------------------------------------------------
// Chain Verification & History Reads
// -----------------------------------------------------------------------------

/** Page size for full-chain `verifyPart11Chain()` sweeps, bounded for Forge memory/timeout budgets. */
export const PART11_LEDGER_BATCH_SIZE = 500;

/**
 * Keyset-paginated forward scan (`seq_no > afterSeqNo`) used by `chainVerifier.ts` to walk
 * the global hash chain in ascending order without `OFFSET` drift.
 */
export async function listLedgerEntriesBatch(
  afterSeqNo: number,
  limit: number = PART11_LEDGER_BATCH_SIZE
): Promise<Part11LedgerEntry[]> {
  const safeLimit = clampSqlLimit(limit, 500, 500);
  try {
    const rows = await executeQuery<Part11LedgerRow>(
      `SELECT ${LEDGER_COLUMNS} FROM part11_ledger WHERE seq_no > ? ORDER BY seq_no ASC LIMIT ${safeLimit}`,
      [toSqlBigInt(afterSeqNo)]
    );
    return rows.map(mapLedgerRow);
  } catch (error) {
    if (isTableMissingError(error)) {
      return [];
    }
    throw error;
  }
}

/**
 * Lists all ledger entries for a single Jira work item in chronological `seq_no` order.
 * Returns `[]` defensively if the database is not yet initialized.
 */
export async function listLedgerEntriesByIssue(issueKey: string): Promise<Part11LedgerEntry[]> {
  try {
    const rows = await executeQuery<Part11LedgerRow>(
      `SELECT ${LEDGER_COLUMNS} FROM part11_ledger WHERE issue_key = ? ORDER BY seq_no ASC`,
      [issueKey]
    );
    return rows.map(mapLedgerRow);
  } catch {
    return [];
  }
}

/**
 * Returns up to 25 recent ledger entries (newest `seq_no` first), scoped to `issueKey`
 * when provided or across the entire installation when `null` (e.g., Rovo `GLOBAL` check).
 */
export async function listRecentLedgerEntries(
  issueKey: string | null,
  limit = 10
): Promise<Part11LedgerEntry[]> {
  // Hard cap at 25 rows so UI panels and Rovo's 256 KB response envelope stay bounded.
  const safeLimit = clampSqlLimit(limit, 10, 25);
  try {
    const rows = issueKey
      ? await executeQuery<Part11LedgerRow>(
          `SELECT ${LEDGER_COLUMNS} FROM part11_ledger WHERE issue_key = ? ORDER BY seq_no DESC LIMIT ${safeLimit}`,
          [issueKey]
        )
      : await executeQuery<Part11LedgerRow>(
          `SELECT ${LEDGER_COLUMNS} FROM part11_ledger ORDER BY seq_no DESC LIMIT ${safeLimit}`
        );
    return rows.map(mapLedgerRow);
  } catch {
    return [];
  }
}

// -----------------------------------------------------------------------------
// Serialized Append & Sync Status Mutations
// -----------------------------------------------------------------------------

/** Looks up an existing signature by idempotency `request_id` before attempting a chain append. */
export async function getLedgerEntryByRequestId(
  requestId: string
): Promise<Part11LedgerEntry | null> {
  const rows = await executeQuery<Part11LedgerRow>(
    `SELECT ${LEDGER_COLUMNS} FROM part11_ledger WHERE request_id = ? LIMIT 1`,
    [requestId]
  );
  return rows[0] ? mapLedgerRow(rows[0]) : null;
}

/**
 * Reads the current global chain tip (`seqNo`, `entryHash`), or `null` when the ledger
 * is empty (signaling the consumer to start at `seqNo = 1` and `GENESIS_PREV_HASH`).
 */
export async function getLatestLedgerHead(): Promise<{
  readonly seqNo: number;
  readonly entryHash: string;
} | null> {
  const rows = await executeQuery<{ seq_no: string | number; entry_hash: string }>(
    `SELECT seq_no, entry_hash FROM part11_ledger ORDER BY seq_no DESC LIMIT 1`
  );
  if (!rows[0]) {
    return null;
  }
  return {
    seqNo: Number(parseSqlBigInt(rows[0].seq_no)),
    entryHash: rows[0].entry_hash,
  };
}

/**
 * Inserts a newly hashed `Electronic Signature` row. Relies on `UNIQUE` constraints on
 * `request_id`, `seq_no`, `prev_hash`, and `entry_hash` as DB-level fork protection.
 */
export async function insertLedgerEntry(entry: Part11LedgerEntry): Promise<void> {
  await executeUpdate(
    `INSERT INTO part11_ledger (${LEDGER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.id,
      entry.requestId,
      toSqlBigInt(entry.seqNo),
      entry.prevHash,
      entry.entryHash,
      entry.issueKey,
      entry.issueId,
      entry.signerAccountId,
      entry.signerDisplayName,
      entry.signerRole,
      entry.meaningOfSignature,
      entry.signedAtUtc,
      entry.oldValueDigest,
      entry.newValueDigest,
      entry.snapshotJson,
      toSqlBool(entry.sodOverride),
      entry.jiraSyncStatus,
    ]
  );
}

/** Marks a persisted ledger entry as `'SYNCED'` once post-append Jira updates finish. */
export async function markLedgerEntrySynced(id: string): Promise<void> {
  await executeUpdate(
    `UPDATE part11_ledger SET jira_sync_status = ? WHERE id = ?`,
    ['SYNCED', id]
  );
}

// -----------------------------------------------------------------------------
// Cross-Table Gate Helper
// -----------------------------------------------------------------------------

/**
 * Finds the latest `seq_no` of a `CAPA Closed` ledger entry for any `SUP` Major CAPA
 * linked to the given `EHR Build Change` issue key or `changeId` so stale `Reviewed`
 * signatures recorded before that closure are invalidated.
 */
export async function getLatestSupCapaClosedSeqForChange(
  anchorChangeKey: string,
  changeId: string | null
): Promise<number | null> {
  try {
    // Query linked `EHR` validation rows separately by `jira_issue_key` and `ehr_change_id`
    // (avoiding SQL `OR` for `forgeMocks.ts` compatibility).
    const byIssueRows = await executeQuery<{ escalated_capa_key: string | null }>(
      `SELECT escalated_capa_key FROM deviation_events WHERE source_system = ? AND jira_issue_key = ?`,
      ['EHR', anchorChangeKey]
    );
    const byChangeRows = changeId
      ? await executeQuery<{ escalated_capa_key: string | null }>(
          `SELECT escalated_capa_key FROM deviation_events WHERE source_system = ? AND ehr_change_id = ?`,
          ['EHR', changeId]
        )
      : [];

    // Collect every unique non-empty CAPA key referenced by those EHR validation runs.
    const capaKeys = new Set<string>();
    for (const r of [...byIssueRows, ...byChangeRows]) {
      if (typeof r.escalated_capa_key === 'string' && r.escalated_capa_key.trim()) {
        capaKeys.add(r.escalated_capa_key.trim());
      }
    }

    // Find the highest `seq_no` across any `'CAPA Closed'` signature on those CAPAs.
    let latestSeqNo: number | null = null;
    for (const capaKey of capaKeys) {
      const closedRows = await executeQuery<{ seq_no: string | number }>(
        `SELECT seq_no FROM part11_ledger WHERE issue_key = ? AND meaning_of_signature = ? ORDER BY seq_no DESC LIMIT 1`,
        [capaKey, 'CAPA Closed']
      );
      if (closedRows[0]) {
        const seq = Number(parseSqlBigInt(closedRows[0].seq_no));
        if (latestSeqNo === null || seq > latestSeqNo) {
          latestSeqNo = seq;
        }
      }
    }
    return latestSeqNo;
  } catch {
    return null;
  }
}

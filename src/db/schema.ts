/**
 * TiDB-safe `@forge/sql` DDL definitions for ClinGuard's Jira-anchored compliance database.
 *
 * Architectural context (ADR-0001, ADR-0003):
 * `@forge/sql` runs on TiDB and is provisioned per Atlassian product, so ClinGuard anchors
 * all four compliance tables in Jira and consumes these definitions exclusively from
 * `./src/db/migrations.ts` (and `./tests/integration/migrations.test.ts` for schema verification).
 *
 * Rules enforced across all 4 tables:
 * - `CHAR(36)` UUID primary keys (avoids TiDB `AUTO_INCREMENT` write hotspots).
 * - Inline `UNIQUE` keys and `INDEX`es inside `CREATE TABLE IF NOT EXISTS` (4 total DDL ops).
 * - No `FOREIGN KEY`s, `JSON` columns, SQL `SHA2(...)`, or multi-statement queries.
 */

// -----------------------------------------------------------------------------
// Schema & Migration Types
// -----------------------------------------------------------------------------

/**
 * Immutable migration unit pairing a unique migration identifier with its single-statement DDL.
 */
export interface MigrationDefinition {
  readonly name: string;
  readonly tableName: ComplianceTableName;
  readonly statement: string;
}

/**
 * Canonical list of Jira-anchored `@forge/sql` compliance tables audited by
 * `getMigrationVerificationStatus()` and `tests/integration/migrations.test.ts`.
 */
export const COMPLIANCE_TABLE_NAMES = [
  'part11_ledger',
  'deviation_events',
  'scrub_audit_log',
  'digest_feed',
] as const;

/** Union of the four managed compliance table names. */
export type ComplianceTableName = (typeof COMPLIANCE_TABLE_NAMES)[number];

// -----------------------------------------------------------------------------
// Table DDL Definitions
// -----------------------------------------------------------------------------

/**
 * Append-only 21 CFR Part 11 Electronic Signature ledger (`part11_ledger`).
 *
 * Stores a single installation-wide SHA-256 hash chain (`seq_no = 1, 2, 3...`,
 * genesis `prev_hash = '0'.repeat(64)`) rather than isolated per-issue chains so
 * silent deletion of an issue's signature history breaks verification (ADR-0001).
 *
 * Uniqueness invariants enforced at the DB layer:
 * - `request_id`: guarantees idempotency across `@forge/events` queue retries.
 * - `seq_no` & `prev_hash`: hard backstop preventing concurrent chain forks even if
 *   queue single-writer serialization were ever bypassed.
 * - `entry_hash`: prevents duplicate cryptographic record digests.
 */
export const CREATE_PART11_LEDGER_TABLE = `CREATE TABLE IF NOT EXISTS part11_ledger (
  id CHAR(36) PRIMARY KEY,
  request_id CHAR(36) NOT NULL UNIQUE,
  seq_no BIGINT NOT NULL UNIQUE,
  prev_hash CHAR(64) NOT NULL UNIQUE,
  entry_hash CHAR(64) NOT NULL UNIQUE,
  issue_key VARCHAR(32) NOT NULL,
  issue_id VARCHAR(32) NOT NULL,
  signer_account_id VARCHAR(128) NOT NULL,
  signer_display_name VARCHAR(255) NOT NULL,
  signer_role VARCHAR(32) NOT NULL,
  meaning_of_signature VARCHAR(32) NOT NULL,
  signed_at_utc VARCHAR(32) NOT NULL,
  old_value_digest CHAR(64) NOT NULL,
  new_value_digest CHAR(64) NOT NULL,
  snapshot_json TEXT NOT NULL,
  sod_override TINYINT(1) NOT NULL DEFAULT 0,
  jira_sync_status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  INDEX idx_part11_issue_seq (issue_key, seq_no)
)`;

/**
 * Normalized clinical Deviation Event and HealthIT EHR Build Validation log (`deviation_events`).
 *
 * Mirrors ingested EDC/EHR simulator records alongside manual Jira Protocol Deviation
 * updates so `escalationConsumer` can deterministically evaluate 3-in-30 Minor Deviation
 * thresholds, IRB-Reportable escalations, and `SUP` EHR validation gates (ADR-0003).
 *
 * Key invariants:
 * - `uq_dev_source_record`: deduplicates retries across `('EDC' | 'JIRA' | 'EHR', external_record_id)`.
 * - `quarantined`: excludes PHI-flagged Jira records from Site Code escalation thresholds.
 * - `idx_dev_threshold`: composite index covering trailing 30-day un-escalated Minor queries.
 */
export const CREATE_DEVIATION_EVENTS_TABLE = `CREATE TABLE IF NOT EXISTS deviation_events (
  id CHAR(36) PRIMARY KEY,
  source_system VARCHAR(16) NOT NULL,
  external_record_id VARCHAR(128) NOT NULL,
  trial_id VARCHAR(64) NULL,
  site_code VARCHAR(64) NULL,
  subject_token VARCHAR(64) NULL,
  severity VARCHAR(32) NOT NULL,
  deviation_category VARCHAR(64) NOT NULL,
  occurred_at DATETIME(3) NOT NULL,
  jira_issue_key VARCHAR(32) NULL,
  ehr_change_id VARCHAR(64) NULL,
  escalated_capa_key VARCHAR(32) NULL,
  quarantined TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL,
  UNIQUE KEY uq_dev_source_record (source_system, external_record_id),
  INDEX idx_dev_threshold (trial_id, site_code, severity, escalated_capa_key, quarantined, occurred_at),
  INDEX idx_dev_capa (escalated_capa_key),
  INDEX idx_dev_jira_issue (jira_issue_key)
)`;

/**
 * Zero-PHI Safe-Harbor Quarantine and pre-ingestion rejection audit trail (`scrub_audit_log`).
 *
 * Records rule IDs, SHA-256 payload fingerprints, and token-redacted excerpts when
 * potential Protected Health Information is caught on connector ingestion, Jira triggers,
 * or Rovo NTF drafts. Never stores raw unredacted PHI.
 */
export const CREATE_SCRUB_AUDIT_LOG_TABLE = `CREATE TABLE IF NOT EXISTS scrub_audit_log (
  id CHAR(36) PRIMARY KEY,
  source_surface VARCHAR(32) NOT NULL,
  target_ref VARCHAR(128) NOT NULL,
  field_location VARCHAR(128) NOT NULL,
  matched_rule_ids VARCHAR(512) NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  redacted_excerpt VARCHAR(512) NOT NULL,
  status VARCHAR(24) NOT NULL,
  cleared_by_account_id VARCHAR(128) NULL,
  cleared_ledger_id CHAR(36) NULL,
  created_at DATETIME(3) NOT NULL,
  cleared_at DATETIME NULL,
  INDEX idx_scrub_target_status (target_ref, status, created_at),
  INDEX idx_scrub_status_created (status, created_at)
)`;

/**
 * Persisted Zero-PHI Clinical Digest feed (`digest_feed`).
 *
 * Complements ephemeral `@forge/realtime` `publishGlobal()` notifications (ADR-0002)
 * by retaining allowlist-composed operational alerts partitioned by `visibility_scope`
 * (`GENERAL` vs `QA_QUARANTINE`) for the issue panel and admin Digest Feed.
 */
export const CREATE_DIGEST_FEED_TABLE = `CREATE TABLE IF NOT EXISTS digest_feed (
  id CHAR(36) PRIMARY KEY,
  event_type VARCHAR(32) NOT NULL,
  visibility_scope VARCHAR(16) NOT NULL,
  trial_id VARCHAR(64) NULL,
  site_code VARCHAR(64) NULL,
  issue_key VARCHAR(32) NULL,
  capa_key VARCHAR(32) NULL,
  payload_json TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL,
  INDEX idx_digest_scope_created (visibility_scope, created_at),
  INDEX idx_digest_capa (capa_key, created_at)
)`;

// -----------------------------------------------------------------------------
// Ordered Migration Registry
// -----------------------------------------------------------------------------

/**
 * Ordered list of migrations consumed by `migrationRunner` in `./src/db/migrations.ts`.
 * `MIGRATIONS.length` defines `CURRENT_SCHEMA_VERSION`, so appending a new entry
 * automatically triggers re-migration on next upgrade or admin check.
 */
export const MIGRATIONS: readonly MigrationDefinition[] = [
  {
    name: 'v001_create_part11_ledger',
    tableName: 'part11_ledger',
    statement: CREATE_PART11_LEDGER_TABLE,
  },
  {
    name: 'v002_create_deviation_events',
    tableName: 'deviation_events',
    statement: CREATE_DEVIATION_EVENTS_TABLE,
  },
  {
    name: 'v003_create_scrub_audit_log',
    tableName: 'scrub_audit_log',
    statement: CREATE_SCRUB_AUDIT_LOG_TABLE,
  },
  {
    name: 'v004_create_digest_feed',
    tableName: 'digest_feed',
    statement: CREATE_DIGEST_FEED_TABLE,
  },
] as const;

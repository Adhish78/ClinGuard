/**
 * Shared TiDB-safe `@forge/sql` client wrapper, error classifiers, and primitive normalizers.
 *
 * Sits directly above `@forge/sql` and is used by every SQL repository (`part11LedgerRepo`,
 * `deviationEventsRepo`, `scrubAuditRepo`), `migrations.ts`, `digestPublisher.ts`,
 * `slaMonitor.ts`, and `sandboxReset.ts`.
 *
 * Enforces ClinGuard's TiDB invariants at runtime:
 * - Single-statement prepared `?` queries only (rejects stacked `;` statements).
 * - Rejects SQL `SHA2(...)` calls so cryptographic hashing stays deterministic in `node:crypto`.
 * - Normalizes MySQL/TiDB `BIGINT` strings, `DATETIME(3)` UTC timestamps, and `TINYINT(1)` booleans.
 * - Translates driver duplicate-key errors into typed `SqlConflictError` for idempotent inserts.
 */
import { errorCodes, sql, type UpdateQueryResponse } from '@forge/sql';

// -----------------------------------------------------------------------------
// Types & Typed SQL Errors
// -----------------------------------------------------------------------------

/** Allowed bound parameter types for `@forge/sql` prepared statements. */
export type SqlPrimitive = string | number | boolean | null;

/**
 * Raised by `executeUpdate()` when TiDB / MySQL reports a unique-constraint collision (`ER_DUP_ENTRY`),
 * allowing callers like `tryInsertIdempotent()` or `part11LedgerConsumer` to distinguish
 * idempotent/concurrency conflicts from transient transport failures.
 */
export class SqlConflictError extends Error {
  readonly code = 'ER_DUP_ENTRY';

  constructor(message: string, override readonly cause?: unknown) {
    super(message);
    this.name = 'SqlConflictError';
  }
}

/**
 * Raised synchronously before query execution if SQL violates ClinGuard's `@forge/sql`
 * TiDB policy (empty query, multi-statement `;`, or forbidden `SHA2()` function).
 */
export class SqlQueryPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlQueryPolicyError';
  }
}

// -----------------------------------------------------------------------------
// TiDB Primitive Normalizers (BIGINT, UTC DATETIME, TINYINT(1) Boolean)
// -----------------------------------------------------------------------------

/**
 * Serializes a JS `bigint` or safe integer `number` to a decimal string for `BIGINT`
 * bind parameters without losing precision above `Number.MAX_SAFE_INTEGER`.
 */
export function toSqlBigInt(value: bigint | number): string {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new RangeError(`Expected an integer for BIGINT parameter, received: ${String(value)}`);
  }
  return value.toString();
}

/**
 * Parses TiDB `BIGINT` values (which drivers frequently return as strings to preserve
 * 64-bit precision) into a native `bigint`.
 */
export function parseSqlBigInt(value: string | number | bigint | null | undefined): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new RangeError(`Expected integer BIGINT value, received: ${String(value)}`);
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    // Reject floats, hex, or whitespace-embedded garbage before invoking `BigInt()`.
    if (!/^-?\d+$/.test(trimmed)) {
      throw new RangeError(`Invalid BIGINT string: "${value}"`);
    }
    return BigInt(trimmed);
  }
  throw new TypeError(`Cannot parse BIGINT from ${String(value)}`);
}

// Matches MySQL/TiDB `YYYY-MM-DD HH:MM:SS[.ffffff]` strings that omit an explicit UTC `Z` suffix.
const MYSQL_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)$/;

/**
 * Normalizes either a `Date`, ISO-8601 string, or timezone-less MySQL datetime string
 * into a validated UTC `Date` instance.
 */
function parseUtcDate(value: Date | string): Date {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new RangeError('Invalid Date value');
    }
    return value;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new RangeError('Empty datetime string');
  }

  // Interpret bare MySQL `DATETIME` strings as UTC rather than local server timezone.
  const mysqlMatch = MYSQL_DATETIME_RE.exec(trimmed);
  const normalized = mysqlMatch ? `${mysqlMatch[1]}T${mysqlMatch[2]}Z` : trimmed;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new RangeError(`Invalid datetime string: "${value}"`);
  }
  return parsed;
}

/**
 * Formats a `Date` or timestamp string as a UTC `YYYY-MM-DD HH:mm:ss.SSS` string
 * compatible with TiDB `DATETIME(3)` columns.
 */
export function toSqlUtcDateTime(dateOrIso: Date | string): string {
  const date = parseUtcDate(dateOrIso);
  return date.toISOString().replace('T', ' ').slice(0, 23);
}

/**
 * Converts a TiDB `DATETIME` string or `Date` back into a canonical ISO-8601 UTC string.
 */
export function parseSqlUtcDateTime(value: string | Date): string {
  return parseUtcDate(value).toISOString();
}

/** Encodes a boolean for `TINYINT(1)` columns (`1` or `0`). */
export function toSqlBool(value: boolean): 0 | 1 {
  return value ? 1 : 0;
}

/** Decodes a TiDB `TINYINT(1)` (`0`/`1`) or JS boolean into a strict boolean. */
export function parseSqlBool(value: unknown): boolean {
  return Number(value) === 1 || value === true;
}

// -----------------------------------------------------------------------------
// Forge SQL Driver Error Classifiers
// -----------------------------------------------------------------------------

interface SqlDebugInfo {
  code?: string;
  errno?: number;
  sqlMessage?: string;
}

interface SqlLikeError {
  code?: string;
  message?: string;
  debug?: SqlDebugInfo;
  context?: {
    debug?: SqlDebugInfo;
  };
}

/**
 * ForgeSQLAPIError attaches driver metadata under `error.context.debug`, while older
 * SDK examples check top-level `error.debug`; inspect both defensively.
 */
function getSqlDebug(err: SqlLikeError): SqlDebugInfo | undefined {
  return err.context?.debug ?? err.debug;
}

/**
 * Returns `true` if `error` represents a MySQL/TiDB duplicate-key violation (`ER_DUP_ENTRY` / errno `1062`).
 */
export function isDuplicateEntryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as SqlLikeError;
  const debug = getSqlDebug(err);

  // `@forge/sql` wraps MySQL driver failures under `SQL_EXECUTION_ERROR` with nested `debug`.
  if (err.code === errorCodes.SQL_EXECUTION_ERROR) {
    return debug?.code === 'ER_DUP_ENTRY' || debug?.errno === 1062;
  }
  return debug?.code === 'ER_DUP_ENTRY' || err.code === 'ER_DUP_ENTRY';
}

/**
 * Returns `true` when `@forge/sql` reports a missing table (`ER_NO_SUCH_TABLE` / errno `1146`),
 * used by pre-migration read guards such as `getMigrationVerificationStatus()` and `isCapaClosedInLedger()`.
 */
export function isTableMissingError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as SqlLikeError;
  const debug = getSqlDebug(err);
  if (debug?.code === 'ER_NO_SUCH_TABLE' || debug?.errno === 1146) {
    return true;
  }

  // Fall back to message matching for mock or wrapped driver errors lacking structured `errno`.
  const msg = `${err.message ?? ''} ${debug?.sqlMessage ?? ''}`.toLowerCase();
  return msg.includes("doesn't exist") || msg.includes('no such table');
}

// -----------------------------------------------------------------------------
// TiDB Query Policy Guard & Prepared Execution Helpers
// -----------------------------------------------------------------------------

/**
 * Masks single-quoted SQL string literals (including escaped `''`) so policy checks
 * do not false-positive on `;` or `SHA2(` inside literal values.
 */
function stripSingleQuotedLiterals(query: string): string {
  return query.replace(/'(?:''|[^'])*'/g, "''");
}

/**
 * Enforces ClinGuard's static SQL policy before sending any statement to `@forge/sql`.
 */
function assertTiDbSafeQuery(query: string): void {
  const trimmed = query.trim();
  if (!trimmed) {
    throw new SqlQueryPolicyError('SQL query must not be empty.');
  }

  const unquoted = stripSingleQuotedLiterals(trimmed);
  // Allow a single optional trailing semicolon, but reject any internal `;` statement separator.
  const withoutTrailingSemicolon = unquoted.replace(/;\s*$/, '');
  if (withoutTrailingSemicolon.includes(';')) {
    throw new SqlQueryPolicyError('Multi-statement SQL queries are prohibited in @forge/sql.');
  }

  // Enforce ADR-0001 / TiDB rule: compute SHA-256 digests in Node (`node:crypto`), never in SQL.
  if (/\bSHA2\s*\(/i.test(unquoted)) {
    throw new SqlQueryPolicyError('SQL SHA2() is prohibited; compute SHA-256 in Node crypto.');
  }
}

/**
 * Clamps an untrusted pagination limit to a safe integer in `[1, max]` so callers
 * can embed `LIMIT ${safeLimit}` as a literal (TiDB rejects `LIMIT ?` in `@forge/sql`).
 */
export function clampSqlLimit(limit: unknown, fallback: number, max: number): number {
  const safeMax = Number.isSafeInteger(max) && max >= 1 ? max : 1;
  const safeFallback = Number.isSafeInteger(fallback) && fallback >= 1 ? Math.min(fallback, safeMax) : 1;
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return safeFallback;
  }
  return Math.min(Math.max(Math.trunc(limit), 1), safeMax);
}

/**
 * Executes a policy-checked, parameterized `SELECT` / `SHOW` query via `@forge/sql`.
 */
export async function executeQuery<Row = Record<string, unknown>>(
  query: string,
  params: SqlPrimitive[] = []
): Promise<Row[]> {
  assertTiDbSafeQuery(query);
  const result = await sql.prepare<Row>(query).bindParams(...params).execute();
  return result.rows as Row[];
}

/**
 * Executes a policy-checked, parameterized `INSERT` / `UPDATE` / `DELETE` statement,
 * translating unique-key collisions into `SqlConflictError`.
 */
export async function executeUpdate(
  query: string,
  params: SqlPrimitive[] = []
): Promise<UpdateQueryResponse> {
  assertTiDbSafeQuery(query);
  try {
    const result = await sql.prepare<UpdateQueryResponse>(query).bindParams(...params).execute();
    return result.rows;
  } catch (error) {
    if (isDuplicateEntryError(error)) {
      const msg = error instanceof Error ? error.message : 'Duplicate entry conflict';
      throw new SqlConflictError(msg, error);
    }
    throw error;
  }
}

/**
 * Runs an `INSERT` statement idempotently: returns `{ inserted: true }` on success
 * or `{ inserted: false, affectedRows: 0 }` when a unique constraint detects a replay.
 * Any non-conflict error is rethrown.
 */
export async function tryInsertIdempotent(
  query: string,
  params: SqlPrimitive[] = []
): Promise<{ inserted: boolean; affectedRows: number }> {
  try {
    const result = await executeUpdate(query, params);
    return { inserted: true, affectedRows: result.affectedRows };
  } catch (error) {
    if (error instanceof SqlConflictError) {
      return { inserted: false, affectedRows: 0 };
    }
    throw error;
  }
}

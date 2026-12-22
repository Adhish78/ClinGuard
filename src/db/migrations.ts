/**
 * Serialized `@forge/sql` DDL migration orchestration and schema readiness telemetry.
 *
 * Bridges `./src/db/schema.ts` with Forge lifecycle triggers (`handlers/lifecycle.ts`),
 * `adminPageResolver` (`runSqlMigrations`, `getSqlMigrationStatus`), and `sandboxReset.ts`.
 *
 * Design highlights:
 * - Only `runSchemaMigrations()` calls `migrationRunner.run()`, invoked exclusively from
 *   the single-writer `schema-migration-queue` consumer (`concurrency.limit: 1`) so
 *   concurrent install/upgrade/SLA events cannot race on TiDB DDL statements.
 * - `@forge/kvs` key `sql:schemaVersion` tracks the highest verified schema version and
 *   is written only after `migrationRunner.run()` succeeds.
 */
import { Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import { migrationRunner } from '@forge/sql';
import { COMPLIANCE_TABLE_NAMES, MIGRATIONS, type ComplianceTableName } from './schema';
import { executeQuery, isTableMissingError, parseSqlBigInt } from './sqlClient';

// -----------------------------------------------------------------------------
// Constants & KVS / Queue Keys
// -----------------------------------------------------------------------------

/** Target schema version derived from the number of entries in `MIGRATIONS`. */
export const CURRENT_SCHEMA_VERSION = MIGRATIONS.length;

/** `@forge/kvs` key recording the last completed DDL migration version on this site. */
export const SCHEMA_VERSION_KVS_KEY = 'sql:schemaVersion';

/** Queue name matching `modules.consumer[key=schema-migration-consumer]` in `manifest.yml`. */
export const SCHEMA_MIGRATION_QUEUE_KEY = 'schema-migration-queue';

/** Single-writer concurrency key serializing all DDL runs across the installation. */
export const SCHEMA_MIGRATION_CONCURRENCY_KEY = 'schema-migration';

// Retry budget for transient Forge SQL DDL rate-limits during app install/upgrade.
const RETRY_TIMEOUT_MS = 60_000;
const RETRY_BACKOFF_MS = process.env.VITEST ? 0 : 2_000;
const MAX_RETRY_ATTEMPTS = process.env.VITEST ? 5 : 30;

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

/** Payload pushed onto `schema-migration-queue` for auditability in queue logs. */
export interface SchemaMigrationEventBody {
  reason: string;
  requestedAtUtc: string;
  [key: string]: unknown;
}

/** Per-table existence and row-count snapshot surfaced on `jira:adminPage`. */
export interface TableReadiness {
  tableName: ComplianceTableName;
  exists: boolean;
  rowCount: string | null;
}

/** Combined KVS version, Forge `__migrations` history, and table count report. */
export interface MigrationVerificationStatus {
  schemaVersion: number;
  targetVersion: number;
  upToDate: boolean;
  appliedMigrations: Array<{ name: string; migratedAtUtc: string }>;
  tables: TableReadiness[];
}

// -----------------------------------------------------------------------------
// Queue & Migration Runner Helpers
// -----------------------------------------------------------------------------

const migrationQueue = new Queue<SchemaMigrationEventBody>({ key: SCHEMA_MIGRATION_QUEUE_KEY });

/** Chains every DDL definition from `MIGRATIONS` onto `@forge/sql` `migrationRunner`. */
function buildEnqueuedRunner() {
  let chain = migrationRunner;
  for (const migration of MIGRATIONS) {
    chain = chain.enqueue(migration.name, migration.statement);
  }
  return chain;
}

/**
 * Enqueue a serialized schema migration run using single-writer concurrency.
 */
export async function enqueueSchemaMigration(reason: string): Promise<{ jobId: string }> {
  return migrationQueue.push({
    body: {
      reason,
      requestedAtUtc: new Date().toISOString(),
    },
    concurrency: {
      key: SCHEMA_MIGRATION_CONCURRENCY_KEY,
      limit: 1,
    },
  });
}

/**
 * Guard used by scheduled triggers and admin endpoints to enqueue migrations
 * whenever KVS sql:schemaVersion has not reached CURRENT_SCHEMA_VERSION.
 */
export async function ensureSchemaMigrationEnqueued(reason: string): Promise<{
  enqueued: boolean;
  schemaVersion: number;
  targetVersion: number;
  jobId?: string;
}> {
  // Fast-path check against KVS avoids pushing redundant queue jobs once schema is current.
  const currentVersion = (await kvs.get<number>(SCHEMA_VERSION_KVS_KEY)) ?? 0;
  if (currentVersion >= CURRENT_SCHEMA_VERSION) {
    return {
      enqueued: false,
      schemaVersion: currentVersion,
      targetVersion: CURRENT_SCHEMA_VERSION,
    };
  }

  const { jobId } = await enqueueSchemaMigration(reason);
  return {
    enqueued: true,
    schemaVersion: currentVersion,
    targetVersion: CURRENT_SCHEMA_VERSION,
    jobId,
  };
}

/**
 * Single invocation site for Forge SQL migrationRunner.run().
 * Retries transient DDL rate-limit failures up to 60s (and bounded attempts),
 * advancing KVS sql:schemaVersion only after all migrations succeed.
 */
export async function runSchemaMigrations(): Promise<{
  applied: string[];
  schemaVersion: number;
}> {
  const runner = buildEnqueuedRunner();
  const deadline = Date.now() + RETRY_TIMEOUT_MS;
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt += 1) {
    try {
      const applied = await runner.run();
      // Persist the schema version only after DDL succeeds so failures remain retryable.
      await kvs.set(SCHEMA_VERSION_KVS_KEY, CURRENT_SCHEMA_VERSION);
      return { applied, schemaVersion: CURRENT_SCHEMA_VERSION };
    } catch (error) {
      lastError = error;
      if (attempt >= MAX_RETRY_ATTEMPTS || Date.now() >= deadline) {
        break;
      }
      if (RETRY_BACKOFF_MS > 0) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS));
      }
    }
  }

  throw lastError;
}

/**
 * Read-only schema verification telemetry for jira:adminPage.
 * Handles fresh sites where __migrations has not yet been initialized by migrationRunner.
 */
export async function getMigrationVerificationStatus(): Promise<MigrationVerificationStatus> {
  const schemaVersion = (await kvs.get<number>(SCHEMA_VERSION_KVS_KEY)) ?? 0;

  // Query `@forge/sql` internal migration history, tolerating fresh sites with no `__migrations` table yet.
  let listed: Awaited<ReturnType<typeof migrationRunner.list>> = [];
  try {
    listed = await migrationRunner.list();
  } catch (error) {
    if (!isTableMissingError(error)) {
      throw error;
    }
  }

  const appliedMigrations = listed.map((item) => ({
    name: item.name,
    migratedAtUtc:
      item.migratedAt instanceof Date ? item.migratedAt.toISOString() : String(item.migratedAt),
  }));

  // Inspect existing tables via `SHOW TABLES` first so missing tables never trigger noisy SQL errors.
  const tableRows = await executeQuery<Record<string, unknown>>('SHOW TABLES');
  const presentTables = new Set(
    tableRows.flatMap((row) => Object.values(row).map((val) => String(val)))
  );

  const tables: TableReadiness[] = [];
  for (const tableName of COMPLIANCE_TABLE_NAMES) {
    if (!presentTables.has(tableName)) {
      tables.push({ tableName, exists: false, rowCount: null });
      continue;
    }

    // `tableName` comes strictly from the compile-time `COMPLIANCE_TABLE_NAMES` constant tuple.
    try {
      const counts = await executeQuery<{ cnt: string | number }>(
        `SELECT COUNT(*) AS cnt FROM ${tableName}`
      );
      const countBigInt = counts.length > 0 ? parseSqlBigInt(counts[0].cnt) : 0n;
      tables.push({ tableName, exists: true, rowCount: countBigInt.toString() });
    } catch (error) {
      if (isTableMissingError(error)) {
        tables.push({ tableName, exists: false, rowCount: null });
      } else {
        throw error;
      }
    }
  }

  return {
    schemaVersion,
    targetVersion: CURRENT_SCHEMA_VERSION,
    upToDate:
      schemaVersion >= CURRENT_SCHEMA_VERSION && tables.every((table) => table.exists),
    appliedMigrations,
    tables,
  };
}

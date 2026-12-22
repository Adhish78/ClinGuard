/**
 * Forge app lifecycle, schema-migration queue consumer, and hourly CAPA SLA entrypoint.
 *
 * Architecture & Callers:
 * - Wired in `manifest.yml` via `src/index.ts` as `appLifecycleTriggerFn`
 *   (`avi:forge:installed:app`, `avi:forge:upgraded:app`), `migrationConsumerFn`
 *   (`schema-migration-queue`), and `slaCheckFn` (`capa-sla-hourly-check`).
 * - Delegates TiDB DDL execution to `../db/migrations` and hourly **Major CAPA**
 *   24h/72h SLA sweeps to `../escalation/slaMonitor`.
 */
import type { AsyncEvent } from '@forge/events';
import {
  enqueueSchemaMigration,
  ensureSchemaMigrationEnqueued,
  runSchemaMigrations,
  type SchemaMigrationEventBody,
} from '../db/migrations';
import {
  runHourlyCapaSlaCheck,
  type HourlySlaCheckResult,
} from '../escalation/slaMonitor';

/** Payload delivered by Forge install/upgrade lifecycle events (`avi:forge:*:app`). */
export interface LifecycleEvent {
  eventType?: string;
}

/**
 * Forge lifecycle trigger (`avi:forge:installed:app`, `avi:forge:upgraded:app`).
 * Enqueues DDL work onto the async `schema-migration-queue` so migrations run
 * with a 900s timeout and single-writer concurrency instead of inside the trigger.
 */
export async function appLifecycleTrigger(
  event: LifecycleEvent,
  _context: Record<string, unknown>
): Promise<{ queued: boolean; jobId: string }> {
  // Normalize missing event metadata to a stable audit reason before enqueueing.
  const reason = event?.eventType ?? 'avi:forge:lifecycle';

  // Offload DDL creation to `schema-migration-queue` so short lifecycle trigger limits never abort migrations.
  const { jobId } = await enqueueSchemaMigration(reason);
  return { queued: true, jobId };
}

/**
 * `@forge/events` v2/v3 async consumer for `schema-migration-queue`.
 * Receives `{ body }` wrapped payloads and executes the single `migrationRunner.run()` site.
 */
export async function migrationConsumer(
  event: AsyncEvent<SchemaMigrationEventBody>,
  _context: Record<string, unknown>
): Promise<{ applied: string[]; schemaVersion: number; reason: string }> {
  // Execute idempotent TiDB DDL migrations and stamp `@forge/kvs` `sql:schemaVersion`.
  const result = await runSchemaMigrations();

  // Echo the originating trigger/guard reason alongside migration output for Forge log diagnostics.
  return {
    ...result,
    reason: event.body?.reason ?? 'unknown',
  };
}

/**
 * Hourly `scheduledTrigger` entrypoint.
 * Guards `@forge/kvs` `sql:schemaVersion` so minor/patch releases (where
 * `avi:forge:upgraded:app` does not fire) still enqueue pending migrations, and
 * evaluates open and unsigned-closed **Major CAPA** work items against 24h/72h creation SLAs.
 */
export async function slaCheck(
  _event: Record<string, unknown>,
  _context: Record<string, unknown>
): Promise<{
  migrationCheck: Awaited<ReturnType<typeof ensureSchemaMigrationEnqueued>>;
  slaResult?: HourlySlaCheckResult;
}> {
  // Check whether TiDB schema version lags behind the target before querying SQL tables.
  const migrationCheck = await ensureSchemaMigrationEnqueued('scheduled-sla-guard');

  // Skip the SLA SQL sweep until the async migration consumer finishes upgrading the schema.
  if (migrationCheck.schemaVersion < migrationCheck.targetVersion) {
    return { migrationCheck };
  }

  // Sweep open and unsigned-closed Major CAPAs for 24h/72h SLA breaches and emit Zero-PHI Clinical Digests.
  const slaResult = await runHourlyCapaSlaCheck();
  return { migrationCheck, slaResult };
}

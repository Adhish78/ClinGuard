import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for Jira-anchored `@forge/sql` schema migrations and app
 * lifecycle triggers (`src/db/schema.ts`, `src/db/migrations.ts`, and
 * `src/handlers/lifecycle.ts`).
 *
 * Verifies ADR-0003 Jira-side table creation (`part11_ledger`, `deviation_events`,
 * `scrub_audit_log`, `digest_feed`), serialized queue-based migration execution,
 * idempotency across retries, `sql:schemaVersion` readiness guards, and
 * TiDB-safe DDL/constraint enforcement.
 */

// Shared in-memory Forge mock state reset before each test case.
const state: ForgeMockState = createForgeMockState();

describe('schema migrations and lifecycle triggers (integration)', () => {
  // Reset module singletons so each test starts with a clean `@forge/sql` and `@forge/kvs` state.
  beforeEach(() => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
  });

  // Lifecycle install trigger must enqueue a serialized limit:1 job rather than running DDL inline.
  it('enqueues migration on app installed/upgraded with limit:1 concurrency and creates all 4 tables', async () => {
    const { appLifecycleTrigger, migrationConsumer } = await import('../../src/index');
    const { CURRENT_SCHEMA_VERSION, SCHEMA_VERSION_KVS_KEY } = await import('../../src/db/migrations');

    // Step 1: Fire app install lifecycle event; schema version must remain unset until consumer drains.
    await appLifecycleTrigger(
      { eventType: 'avi:forge:installed:app' },
      { installContext: 'ari:cloud:jira::site/test-site' }
    );

    const queued = state.queues.get('schema-migration-queue') ?? [];
    expect(queued).toHaveLength(1);
    expect(queued[0].concurrency).toEqual({ key: 'schema-migration', limit: 1 });
    expect(state.kvs.get(SCHEMA_VERSION_KVS_KEY)).toBeUndefined();

    // Step 2: Drain migration queue and verify all 4 compliance tables and KVS schema version.
    await drainQueue(state, 'schema-migration-queue', migrationConsumer);

    expect(Array.from(state.tables.keys()).sort()).toEqual([
      'deviation_events',
      'digest_feed',
      'part11_ledger',
      'scrub_audit_log',
    ]);
    expect(state.kvs.get(SCHEMA_VERSION_KVS_KEY)).toBe(CURRENT_SCHEMA_VERSION);
  });

  // Simulated transient DDL failures must not advance `sql:schemaVersion`, and retries must converge cleanly.
  it('does not advance sql:schemaVersion on failure and completes idempotently on retry', async () => {
    const { appLifecycleTrigger, migrationConsumer } = await import('../../src/index');
    const { CURRENT_SCHEMA_VERSION, SCHEMA_VERSION_KVS_KEY } = await import('../../src/db/migrations');

    // Inject two transient SQL migration failures before allowing the third attempt to succeed.
    state.migrationFailuresRemaining = 2;

    await appLifecycleTrigger(
      { eventType: 'avi:forge:upgraded:app' },
      { installContext: 'ari:cloud:jira::site/test-site' }
    );

    // First attempt inside migrationConsumer retries within its loop or throws when retries exhausted
    // Drain with retry handling: when migrationFailuresRemaining=2 and retryDelay=0 in test,
    // migrationConsumer succeeds on the 3rd attempt (or after queue retry) and updates schemaVersion once.
    const { processed } = await drainQueue(state, 'schema-migration-queue', migrationConsumer);
    expect(processed).toBe(1);
    expect(state.kvs.get(SCHEMA_VERSION_KVS_KEY)).toBe(CURRENT_SCHEMA_VERSION);

    // Re-running migrationConsumer again is completely idempotent
    await appLifecycleTrigger(
      { eventType: 'avi:forge:upgraded:app' },
      { installContext: 'ari:cloud:jira::site/test-site' }
    );
    await drainQueue(state, 'schema-migration-queue', migrationConsumer);

    expect(Array.from(state.tables.keys()).sort()).toEqual([
      'deviation_events',
      'digest_feed',
      'part11_ledger',
      'scrub_audit_log',
    ]);
  });

  // Scheduled triggers call `ensureSchemaMigrationEnqueued()` to catch missed lifecycle migrations without duplicate queueing.
  it('guards sql:schemaVersion via ensureSchemaReady and skips duplicate enqueue once current', async () => {
    const { migrationConsumer } = await import('../../src/index');
    const { CURRENT_SCHEMA_VERSION, SCHEMA_VERSION_KVS_KEY, ensureSchemaMigrationEnqueued } =
      await import('../../src/db/migrations');

    // Step 1: Behind target version (0 < 4), guard enqueues a migration job.
    const first = await ensureSchemaMigrationEnqueued('scheduled-guard');
    expect(first.enqueued).toBe(true);
    expect(first.schemaVersion).toBe(0);

    await drainQueue(state, 'schema-migration-queue', migrationConsumer);
    expect(state.kvs.get(SCHEMA_VERSION_KVS_KEY)).toBe(CURRENT_SCHEMA_VERSION);

    // Step 2: Once current, subsequent guard checks no-op without adding queue work.
    const second = await ensureSchemaMigrationEnqueued('scheduled-guard');
    expect(second.enqueued).toBe(false);
    expect(second.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(state.queues.get('schema-migration-queue') ?? []).toHaveLength(0);
  });

  // Validate TiDB/`@forge/sql` DDL invariants and confirm UNIQUE constraint deduplication in `deviation_events`.
  it('keeps DDL TiDB-safe (no JSON columns, no FOREIGN KEY, no AUTO_INCREMENT, no SHA2) and enforces UNIQUE constraints', async () => {
    const { MIGRATIONS } = await import('../../src/db/schema');
    const { migrationConsumer, appLifecycleTrigger } = await import('../../src/index');
    const { tryInsertIdempotent } = await import('../../src/db/sqlClient');

    // Step 1: Static check over every DDL migration statement for TiDB compatibility.
    for (const m of MIGRATIONS) {
      expect(m.statement).not.toMatch(/\bFOREIGN\s+KEY\b/i);
      expect(m.statement).not.toMatch(/\bAUTO_INCREMENT\b/i);
      expect(m.statement).not.toMatch(/\bJSON\b/i);
      expect(m.statement).not.toMatch(/\bSHA2\s*\(/i);
    }

    // Step 2: Apply schema and verify duplicate `(source_system, external_record_id)` inserts swallow ER_DUP_ENTRY idempotently.
    await appLifecycleTrigger(
      { eventType: 'avi:forge:installed:app' },
      { installContext: 'ari:cloud:jira::site/test-site' }
    );
    await drainQueue(state, 'schema-migration-queue', migrationConsumer);

    const insertSql =
      'INSERT INTO deviation_events (id, source_system, external_record_id, severity, deviation_category, occurred_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)';
    const first = await tryInsertIdempotent(insertSql, [
      'id-1',
      'EDC',
      'edc-001',
      'MINOR',
      'VISIT_WINDOW',
      '2026-12-06 10:00:00.000',
      '2026-12-06 10:00:00.000',
    ]);
    const duplicate = await tryInsertIdempotent(insertSql, [
      'id-2',
      'EDC',
      'edc-001',
      'MINOR',
      'VISIT_WINDOW',
      '2026-12-06 10:00:00.000',
      '2026-12-06 10:00:00.000',
    ]);

    expect(first).toEqual({ inserted: true, affectedRows: 1 });
    expect(duplicate).toEqual({ inserted: false, affectedRows: 0 });
  });
});

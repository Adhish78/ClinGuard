/**
 * Zero-configuration lazy initialization guard for ClinGuard entry resolvers.
 *
 * Ensures `@forge/sql` DDL migrations and baseline `@forge/kvs` simulator
 * fixtures are initialized on first load of `adminPageResolver` or
 * `issuePanelResolver` without manual migration clicks.
 */
import { kvs } from '@forge/kvs';
import {
  CURRENT_SCHEMA_VERSION,
  ensureSchemaMigrationEnqueued,
  runSchemaMigrations,
  SCHEMA_VERSION_KVS_KEY,
} from './migrations';
import { seedBaselineFixturesIfEmpty } from '../simulator/simulatorStore';

/** `@forge/kvs` flag recording that baseline simulator fixtures were seeded once. */
export const SIM_BASELINE_SEEDED_KVS_KEY = 'sim:baselineSeeded';

let inFlightInit: Promise<void> | null = null;

/**
 * Ensures database schema readiness and baseline simulator seeding once per site.
 * Concurrent calls in the same runtime share a single initialization promise.
 */
export async function ensureAppInitialized(): Promise<void> {
  if (inFlightInit) {
    return inFlightInit;
  }

  inFlightInit = (async () => {
    const [schemaVersion, baselineSeeded] = await Promise.all([
      kvs.get<number>(SCHEMA_VERSION_KVS_KEY),
      kvs.get<boolean>(SIM_BASELINE_SEEDED_KVS_KEY),
    ]);

    if ((schemaVersion ?? 0) < CURRENT_SCHEMA_VERSION) {
      try {
        await runSchemaMigrations();
      } catch (error) {
        console.warn(
          '[clinguard-init] Inline schema migration failed or DDL in flight; falling back to queue:',
          error instanceof Error ? error.message : String(error)
        );
        await ensureSchemaMigrationEnqueued('lazy-init-fallback');
      }
    }

    if (baselineSeeded !== true) {
      await seedBaselineFixturesIfEmpty();
      await kvs.set(SIM_BASELINE_SEEDED_KVS_KEY, true);
    }
  })();

  try {
    await inFlightInit;
  } finally {
    inFlightInit = null;
  }
}

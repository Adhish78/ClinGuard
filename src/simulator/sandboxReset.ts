/**
 * Deterministic cross-store `Reset Sandbox Baseline` orchestrator spanning:
 * (1) `@forge/kvs` baseline simulator fixture restoration (preserving connection ID,
 *     enrolled **Sign-Off PIN** credentials/lockouts, role allowlists, and **Controlled SOP** mappings);
 * (2) Teamwork Graph deletion (`source: 'clinguard-sim'`) and baseline re-ingestion;
 * (3) Sequential single-statement `@forge/sql` `DELETE FROM` across `digest_feed`,
 *     `scrub_audit_log`, `deviation_events`, and (only when confirmed) `part11_ledger`;
 * (4) Conditional Jira cleanup of `sim:createdJiraKeys` **Major CAPAs** and anchor change holds/links.
 *
 * Baseline `escalation-queue` events are dispatched only after Steps 3 and 4 finish so async
 * `escalationConsumer` workers cannot race against `DELETE FROM deviation_events` or anchor cleanup.
 *
 * Architecture & Callers:
 * - Invoked by `resolvers/adminPageResolver.ts` (`resetSandboxBaseline`) after verifying
 *   `ADMINISTER_PROJECTS` and explicit admin confirmation.
 */
import { kvs } from '@forge/kvs';
import { graph } from '@forge/teamwork-graph';
import { SCHEMA_VERSION_KVS_KEY } from '../db/migrations';
import { executeUpdate, isTableMissingError } from '../db/sqlClient';
import { buildEscalationKey } from '../escalation/escalationPolicy';
import { cleanupDemoCapasAndAnchorHolds } from '../escalation/jiraEscalationClient';
import { SIM_CREATED_JIRA_KEYS_KVS_KEY } from '../escalation/sopMappingStore';
import { clearJiraQuarantineForReset } from '../privacy/jiraQuarantineClient';
import {
  enqueueSimulatorEscalationEvents,
  ingestSimulatorBatch,
  type IngestBatchResult,
} from './ingestionPipeline';
import {
  ACTIVE_CONNECTION_ID_KEY,
  buildBaselineEdcRecords,
  buildBaselineEhrValidations,
  DEFAULT_ANCHOR_CHANGE_KEY,
  SIM_ANCHOR_CHANGE_KEY,
  SIM_STEP2_LOCK_TICKET_KEY,
  SIMULATOR_SOURCE_PROPERTY,
} from './simulatorModel';
import {
  restoreBaselineSimulatorFixtures,
  saveLastSyncSnapshot,
  syncActiveConnectionTaskInfo,
} from './simulatorStore';

// -----------------------------------------------------------------------------
// Reset Contracts & Constants
// -----------------------------------------------------------------------------

/** Input options requiring explicit confirmation before wiping sandbox state. */
export interface ResetSandboxBaselineOptions {
  readonly confirmed: boolean;
  readonly includeJiraAndLedgerCleanup?: boolean;
  readonly now?: Date;
}

/** Cross-store audit summary returned to the Admin Cockpit after baseline reset completes. */
export interface ResetSandboxBaselineResult {
  readonly reset: true;
  readonly includeJiraAndLedgerCleanup: boolean;
  readonly ingestion: IngestBatchResult;
  readonly deletedSqlTables: string[];
  readonly cleanedJiraKeys: string[];
  readonly deletedDemoEhrKeys: string[];
  readonly unquarantinedJiraKeys: string[];
  readonly clearedAnchorChangeKey: string | null;
  readonly anchorResetToDefault: boolean;
  readonly clearedBlocksLinksCount: number;
  readonly preserved: {
    readonly connectionId: string | null;
    readonly schemaVersion: number;
  };
}

/** Operational SQL tables cleared on every reset; `part11_ledger` requires `includeJiraAndLedgerCleanup`. */
const RESETTABLE_NON_LEDGER_TABLES = [
  'digest_feed',
  'scrub_audit_log',
  'deviation_events',
] as const;

// -----------------------------------------------------------------------------
// Teamwork Graph Cleanup Helper & Main Reset Orchestrator
// -----------------------------------------------------------------------------

/**
 * Deletes all Teamwork Graph objects previously ingested by ClinGuard's simulator
 * (`source: 'clinguard-sim'`) across both `atlassian:work-item` and `atlassian:document`.
 */
async function deleteGraphObjectsBySource(connectionId: string): Promise<void> {
  const objectTypes = ['atlassian:work-item', 'atlassian:document'] as const;
  for (const objectType of objectTypes) {
    const res = await graph.deleteObjectsByProperties({
      connectionId,
      objectType,
      properties: { ...SIMULATOR_SOURCE_PROPERTY },
    });
    if (!res.success) {
      throw new Error(
        `Teamwork Graph deleteObjectsByProperties failed for ${objectType}: ${res.error ?? 'Unknown error'}`
      );
    }
  }
}

/**
 * Resets the ClinGuard sandbox cleanly across `@forge/kvs`, Teamwork Graph, `@forge/sql`,
 * and optionally Jira **Major CAPA** issues + `part11_ledger`, then replays baseline ingestion.
 */
export async function resetSandboxBaseline(
  options: ResetSandboxBaselineOptions
): Promise<ResetSandboxBaselineResult> {
  // Fail closed unless the caller explicitly confirmed the destructive reset.
  if (options.confirmed !== true) {
    throw new Error('CONFIRMATION_REQUIRED: Reset Sandbox Baseline requires explicit confirmation.');
  }

  const now = options.now ?? new Date();
  const includeJiraAndLedgerCleanup = options.includeJiraAndLedgerCleanup === true;

  // Read preserved installation metadata and current Jira tracking keys before mutating stores.
  const [activeConnectionIdRaw, schemaVersionRaw, currentAnchorKeyRaw, rawCreatedKeys] =
    await Promise.all([
      kvs.get<string>(ACTIVE_CONNECTION_ID_KEY),
      kvs.get<number>(SCHEMA_VERSION_KVS_KEY),
      kvs.get<string>(SIM_ANCHOR_CHANGE_KEY),
      kvs.get<string[]>(SIM_CREATED_JIRA_KEYS_KVS_KEY),
    ]);
  const activeConnectionId = activeConnectionIdRaw ?? null;
  const schemaVersion = typeof schemaVersionRaw === 'number' ? schemaVersionRaw : 0;
  const currentAnchorKey =
    typeof currentAnchorKeyRaw === 'string' && currentAnchorKeyRaw.trim()
      ? currentAnchorKeyRaw.trim()
      : DEFAULT_ANCHOR_CHANGE_KEY;

  // Step 1: When full cleanup is requested, delete demo Major CAPAs and demo EHR Build Change
  // tickets (`clinguard-ehr-change`), reset deleted demo anchors back to `CLIN-EHR-402`,
  // clear preserved anchor holds/`Blocks` links, and remove leftover `clinguard-quarantined` state.
  let cleanedJiraKeys: string[] = [];
  let deletedDemoEhrKeys: string[] = [];
  let unquarantinedJiraKeys: string[] = [];
  let clearedAnchorChangeKey: string | null = null;
  let anchorResetToDefault = false;
  let clearedBlocksLinksCount = 0;

  if (includeJiraAndLedgerCleanup) {
    const createdKeys = Array.isArray(rawCreatedKeys)
      ? rawCreatedKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      : [];

    // Derive baseline escalation keys so orphaned demo CAPAs without KVS key tracking get cleared.
    const fallbackEscalationKeys = [
      ...buildBaselineEdcRecords(now).map((r) =>
        buildEscalationKey({
          kind: 'MINOR_THRESHOLD',
          trialId: r.trialId,
          siteCode: r.siteCode,
        })
      ),
      ...buildBaselineEhrValidations(DEFAULT_ANCHOR_CHANGE_KEY, now).map((v) =>
        buildEscalationKey({
          kind: 'EHR_SUP_FAILURE',
          changeId: v.changeId,
        })
      ),
    ];

    const jiraCleanup = await cleanupDemoCapasAndAnchorHolds({
      createdJiraKeys: createdKeys,
      anchorChangeKey: currentAnchorKey,
      fallbackEscalationKeys,
    });

    await Promise.all([
      kvs.set(SIM_CREATED_JIRA_KEYS_KVS_KEY, []),
      kvs.delete(SIM_STEP2_LOCK_TICKET_KEY),
    ]);
    cleanedJiraKeys = jiraCleanup.cleanedJiraKeys;
    deletedDemoEhrKeys = jiraCleanup.deletedDemoEhrKeys;
    clearedAnchorChangeKey = jiraCleanup.clearedAnchorChangeKey;
    clearedBlocksLinksCount = jiraCleanup.clearedBlocksLinksCount;

    if (
      jiraCleanup.anchorWasDeleted ||
      (jiraCleanup.anchorMissingInJira && currentAnchorKey !== DEFAULT_ANCHOR_CHANGE_KEY)
    ) {
      await kvs.set(SIM_ANCHOR_CHANGE_KEY, DEFAULT_ANCHOR_CHANGE_KEY);
      anchorResetToDefault = true;
    }

    const skipIssueKeys = new Set<string>([...cleanedJiraKeys, ...deletedDemoEhrKeys]);
    unquarantinedJiraKeys = await clearJiraQuarantineForReset({
      extraIssueKeys: clearedAnchorChangeKey ? [clearedAnchorChangeKey] : [],
      skipIssueKeys,
      nowIso: now.toISOString(),
    });
  }

  // Step 2: Restore baseline @forge/kvs simulator collections (after any anchor reset to default)
  // while preserving connector:activeConnectionId, Sign-Off PINs/lockouts, role allowlists, and SOP mappings.
  await restoreBaselineSimulatorFixtures(now);

  // Step 3: Delete Teamwork Graph objects tagged source: 'clinguard-sim' and re-ingest baseline
  // into Teamwork Graph, deferring escalation-queue push until SQL cleanup completes.
  if (activeConnectionId) {
    await deleteGraphObjectsBySource(activeConnectionId);
  }
  const graphIngestion = await ingestSimulatorBatch(activeConnectionId, {
    now,
    deferEscalationEnqueue: true,
  });

  // Step 4: Sequential single-statement DELETE FROM statements on compliance tables.
  // Keep part11_ledger intact unless full Jira + ledger cleanup was explicitly requested.
  const tablesToDelete: string[] = [...RESETTABLE_NON_LEDGER_TABLES];
  if (includeJiraAndLedgerCleanup) {
    tablesToDelete.push('part11_ledger');
  }

  const deletedSqlTables: string[] = [];
  for (const tableName of tablesToDelete) {
    try {
      await executeUpdate(`DELETE FROM ${tableName}`);
      deletedSqlTables.push(tableName);
    } catch (error) {
      // Tolerate unmigrated/missing tables during early sandbox initialization, rethrow real SQL errors.
      if (!isTableMissingError(error)) {
        throw error;
      }
    }
  }

  // Post-cleanup dispatch: enqueue baseline escalation events safely after SQL/Jira resets
  // and update both KVS sync telemetry and connector TaskInfo with the actual queued count.
  const enqueuedCount = await enqueueSimulatorEscalationEvents(
    graphIngestion.deferredEscalationEvents ?? []
  );
  const { deferredEscalationEvents: _deferred, ...baseIngestion } = graphIngestion;
  const ingestion: IngestBatchResult = {
    ...baseIngestion,
    enqueuedCount,
  };
  await saveLastSyncSnapshot({
    lastRunAt: ingestion.lastRunAt,
    acceptedCount: ingestion.acceptedCount,
    rejectedCount: ingestion.rejectedCount,
    rejectedItems: ingestion.rejectedItems,
    lastError: ingestion.lastError,
    enqueuedCount,
  });
  await syncActiveConnectionTaskInfo(activeConnectionId, ingestion);

  return {
    reset: true,
    includeJiraAndLedgerCleanup,
    ingestion,
    deletedSqlTables,
    cleanedJiraKeys,
    deletedDemoEhrKeys,
    unquarantinedJiraKeys,
    clearedAnchorChangeKey,
    anchorResetToDefault,
    clearedBlocksLinksCount,
    preserved: {
      connectionId: activeConnectionId,
      schemaVersion,
    },
  };
}

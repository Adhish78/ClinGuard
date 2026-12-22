/**
 * Isolated resolver for `jira:adminPage` (`clinguard-admin-page`).
 *
 * Architecture & Callers:
 * - Mounted in `manifest.yml` (`jira:adminPage` -> `adminPageResolverFn`) and exported via
 *   `src/index.ts`.
 * - Serves `src/frontend/admin-page.jsx` across six single-page admin tabs (ADR-0004):
 *   1. Simulator Cockpit & Connector Sync Health (`getSimulatorStatus`, `syncSimulatorBaseline`,
 *      `injectThirdMinorDeviation`, `injectSupValidationFailure`, `injectSimulatorPreset`,
 *      `simulateDirtyEdcPayload`, `resetSandboxBaseline`).
 *   2. Zero-PHI Digest Feed (`getDigestFeed`).
 *   3. QA-gated HIPAA Safe-Harbor Quarantine Log (`getQuarantineLog`).
 *   4. Controlled SOP Mappings (`listConfluenceSpacesForSopSetup`, `autoSetupDemoSopPages`,
 *      `getSopMappings`, `saveSopMappings`).
 *   5. Compliance Roles, Demo SoD Override, PIN Reset & Project Settings
 *      (`getRolesSodAdminState`, `saveRoleAllowlists`, `setDemoSodOverride`,
 *      `adminResetUserPin`, `getProjectSettings`, `saveProjectSettings`).
 * - Enforces `ADMINISTER_PROJECTS` (`assertAdminProjectAccess()`) on every endpoint, with
 *   secondary QA Reviewer allowlist gating on `QA_ONLY` digests and `scrub_audit_log`.
 * - Tested in `tests/integration/admin*.test.ts` and `tests/integration/liveJiraQuarantine.test.ts`.
 */
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import Resolver from '@forge/resolver';
import {
  getDemoSodOverride,
  getRoleAllowlists,
  saveRoleAllowlists,
  setDemoSodOverride,
  type RoleAllowlistsConfig,
} from '../auth/part11RoleAuth';
import {
  getUserJiraPermissions,
  getUserJiraPermissionsWithStatus,
  isAuthorizedQaReviewer,
  type UserJiraPermissions,
} from '../auth/qaReviewerAuth';
import {
  getDeviationEventBySource,
  rebindEhrDeviationEventsAnchorKey,
} from '../db/deviationEventsRepo';
import { ensureAppInitialized } from '../db/appInit';
import { listScrubAuditLog, type ScrubAuditStatus } from '../db/scrubAuditRepo';
import { isTableMissingError } from '../db/sqlClient';
import { listDigestFeed } from '../digests/digestPublisher';
import { authorizeAndMintRealtimeTokens } from '../digests/realtimeChannelAuth';
import type { DigestVisibilityScope } from '../digests/zeroPhiDigest';
import {
  autoSetupDefaultControlledSops,
  listConfluenceSpaces,
} from '../escalation/confluenceSopSetup';
import { buildEscalationKey, DEFAULT_SOP_FALLBACK } from '../escalation/escalationPolicy';
import {
  buildJiraIssueUrl,
  createStandaloneLockDemoIssue,
  ensureAnchorEhrChangeIssueExists,
  findActiveCapaByEscalationKey,
  postUserJiraComment,
  readIssuePropertyValue,
  resolveAtlassianBaseUrl,
  verifyJiraIssueExists,
} from '../escalation/jiraEscalationClient';
import {
  getConfiguredJiraProjectKey,
  getSopCategoryMappings,
  listAccessibleJiraProjects,
  saveConfiguredJiraProjectKey,
  saveSopCategoryMappings,
} from '../escalation/sopMappingStore';
import { getPersistedQueryKeysConfig, savePersistedQueryKeysConfig } from '../graph/teamworkGraphClient';
import { jiraIssueTrigger } from '../handlers/jiraIssueTrigger';
import { adminResetUserPin } from '../part11/pinStore';
import {
  QUARANTINE_META_PROPERTY,
  QUARANTINED_LABEL,
  QUARANTINED_PROPERTY,
  type QuarantineMetaPropertyState,
} from '../privacy/jiraQuarantineClient';
import { ingestSimulatorBatch } from '../simulator/ingestionPipeline';
import { resetSandboxBaseline } from '../simulator/sandboxReset';
import {
  ACTIVE_CONNECTION_ID_KEY,
  createDirtyPhiTestPayload,
  createEhrValidationPresetRecord,
  createIrbReportablePresetRecord,
  createThirdMinorDeviationRecord,
  SIM_STEP2_LOCK_TICKET_KEY,
} from '../simulator/simulatorModel';
import {
  appendSimulatorEdcRecord,
  appendSimulatorEhrValidation,
  getSyncHealthSummary,
  readSimulatorCollections,
  seedBaselineFixturesIfEmpty,
  syncActiveConnectionTaskInfo,
  updateAnchorChangeKey,
} from '../simulator/simulatorStore';

// -----------------------------------------------------------------------------
// Admin Authorization Guard
// -----------------------------------------------------------------------------

/**
 * Verifies the active Atlassian user holds Jira `ADMINISTER_PROJECTS` permission
 * via `api.asUser()` before accessing `@forge/sql` schema controls or admin actions.
 */
async function assertAdminProjectAccess(): Promise<UserJiraPermissions> {
  const permissions = await getUserJiraPermissions();
  if (!permissions.administerProjects) {
    throw new Error('FORBIDDEN: ADMINISTER_PROJECTS permission is required.');
  }
  return permissions;
}

/** Verifies admin access and lazily initializes database schema and baseline fixtures. */
async function assertAdminAndInit(): Promise<UserJiraPermissions> {
  const permissions = await assertAdminProjectAccess();
  await ensureAppInitialized();
  return permissions;
}

const resolver = new Resolver();

/** Reason codes returned by `getAdminAccessStatus` when console access is denied. */
export type AdminAccessDeniedReason =
  | 'NO_PROJECT_ACCESS'
  | 'MISSING_PROJECT_ADMIN'
  | 'PERMISSION_CHECK_FAILED';

/** Preflight access check result consumed by `admin-page.jsx` before loading tabs. */
export interface AdminAccessStatus {
  readonly authorized: boolean;
  readonly reason: AdminAccessDeniedReason | null;
  readonly httpStatus?: number;
}

/**
 * Lightweight, non-throwing preflight check for `jira:adminPage` / `jira:globalPage`.
 * Avoids firing parallel `FORBIDDEN` resolver calls on first load when a user opens the
 * console on an empty Jira site (no projects yet) or without `ADMINISTER_PROJECTS`.
 * All privileged endpoints still enforce `assertAdminProjectAccess()` independently.
 */
resolver.define('getAdminAccessStatus', async (): Promise<AdminAccessStatus> => {
  const { permissions, ok, httpStatus } = await getUserJiraPermissionsWithStatus();
  if (permissions.administerProjects) {
    return { authorized: true, reason: null };
  }

  if (!ok) {
    return {
      authorized: false,
      reason: 'PERMISSION_CHECK_FAILED',
      ...(httpStatus !== null ? { httpStatus } : {}),
    };
  }

  const accessibleProjects = await listAccessibleJiraProjects('user');
  return {
    authorized: false,
    reason: accessibleProjects.length === 0 ? 'NO_PROJECT_ACCESS' : 'MISSING_PROJECT_ADMIN',
  };
});

// -----------------------------------------------------------------------------
// Zero-PHI Digest Feed & Quarantine Log
// -----------------------------------------------------------------------------

/**
 * Lists persisted Zero-PHI digests from `@forge/sql` `digest_feed`, gating
 * `QA_ONLY` entries strictly behind the `@forge/kvs` QA Reviewer allowlist.
 */
resolver.define('getDigestFeed', async ({ payload, context }) => {
  const permissions = await assertAdminAndInit();
  const accountId = typeof context?.accountId === 'string' ? context.accountId : undefined;
  const includeQaOnly = await isAuthorizedQaReviewer(accountId, permissions);

  // Clamp untrusted scope filter and limit before querying `digest_feed`.
  const rawScope = (payload as { scopeFilter?: unknown } | undefined)?.scopeFilter;
  const scopeFilter: 'ALL' | DigestVisibilityScope =
    rawScope === 'GENERAL' || rawScope === 'QA_ONLY' ? rawScope : 'ALL';
  const rawLimit = (payload as { limit?: unknown } | undefined)?.limit;
  const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : 50;

  const [items, jiraBaseUrl] = await Promise.all([
    listDigestFeed({
      includeQaOnly,
      scopeFilter,
      limit,
    }),
    resolveAtlassianBaseUrl(),
  ]);

  return {
    includeQaOnly,
    jiraBaseUrl,
    items,
  };
});

/**
 * Lists zero-PHI token-redacted `scrub_audit_log` entries (`ACTIVE`, `CLEARED`,
 * `REJECTED_PRE_INGEST`), gated strictly behind `ADMINISTER_PROJECTS` and the
 * `@forge/kvs` QA Reviewer allowlist.
 */
resolver.define('getQuarantineLog', async ({ payload, context }) => {
  const permissions = await assertAdminAndInit();
  const accountId = typeof context?.accountId === 'string' ? context.accountId : undefined;
  const authorized = await isAuthorizedQaReviewer(accountId, permissions);

  // Return an explicit unauthorized flag rather than throwing so the UI tab renders a polite access notice.
  if (!authorized) {
    return {
      authorized: false,
      items: [],
    };
  }

  const rawStatus = (payload as { statusFilter?: unknown } | undefined)?.statusFilter;
  const status: ScrubAuditStatus | undefined =
    rawStatus === 'ACTIVE' || rawStatus === 'CLEARED' || rawStatus === 'REJECTED_PRE_INGEST'
      ? rawStatus
      : undefined;
  const rawLimit = (payload as { limit?: unknown } | undefined)?.limit;
  const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : 50;

  const items = await listScrubAuditLog({ status, limit });
  return {
    authorized: true,
    items,
  };
});

// -----------------------------------------------------------------------------
// Mock EDC/EHR Simulator Cockpit & Connector Sync Controls
// -----------------------------------------------------------------------------

/** Aggregates connector sync health telemetry and current KVS simulator collections. */
async function buildSimulatorStatus() {
  const [syncHealth, collections] = await Promise.all([
    getSyncHealthSummary(),
    readSimulatorCollections(),
  ]);

  return {
    syncHealth,
    fixtures: {
      edcCount: collections.edcRecords.length,
      ehrCount: collections.ehrValidations.length,
      docCount: collections.docSummaries.length,
      edcRecords: collections.edcRecords,
      ehrValidations: collections.ehrValidations,
      docSummaries: collections.docSummaries,
    },
  };
}

/**
 * Returns live Mock EDC/EHR simulator collections, `TaskInfo` completion status,
 * and `setObjects` accepted/rejected counts for Simulator Cockpit & Connector Sync Health.
 */
resolver.define('getSimulatorStatus', async () => {
  await assertAdminAndInit();
  return buildSimulatorStatus();
});

/**
 * Runs a single simulator ingestion batch against the active Teamwork Graph connection
 * (when configured), updates connector `TaskInfo` telemetry, and refreshes simulator status.
 */
async function runSimulatorBatchAndUpdateTask(options?: {
  skipAlreadyPersistedInSql?: boolean;
}) {
  const activeConnectionId = (await kvs.get<string>(ACTIVE_CONNECTION_ID_KEY)) ?? null;
  const ingestion = await ingestSimulatorBatch(activeConnectionId, {
    skipAlreadyPersistedInSql: options?.skipAlreadyPersistedInSql,
  });
  await syncActiveConnectionTaskInfo(activeConnectionId, ingestion);

  return {
    ingestion,
    status: await buildSimulatorStatus(),
  };
}

/**
 * Seeds baseline simulator fixtures when empty and runs an on-demand ingestion batch
 * without auto-creating Jira `Protocol Deviation` issues.
 */
resolver.define('syncSimulatorBaseline', async () => {
  await assertAdminAndInit();
  await seedBaselineFixturesIfEmpty();
  return runSimulatorBatchAndUpdateTask();
});

const STEP1_THIRD_DEVIATION_RECORD_ID = 'EDC-2026-003';
const STEP2_SYNTHETIC_PHI_COMMENT = 'Patient MRN-88421 DOB 1984-07-19';

interface CoreWalkthroughTicketSummary {
  readonly issueKey: string;
  readonly issueUrl: string;
  readonly quarantined: boolean;
  readonly quarantineCleared: boolean;
  readonly statusName: string | null;
  readonly isStandalone?: boolean;
}

/** Loads status and Quarantine state for a candidate demo ticket, returning `null` if deleted. */
async function loadCoreWalkthroughTicketSummary(
  candidateKey: string,
  isStandalone: boolean,
  jiraBaseUrl?: string
): Promise<CoreWalkthroughTicketSummary | null> {
  const [issueRes, quarantinedProp, quarantineMeta, resolvedBaseUrl] = await Promise.all([
    api.asApp().requestJira(route`/rest/api/3/issue/${candidateKey}?fields=status,labels`),
    readIssuePropertyValue<unknown>(candidateKey, QUARANTINED_PROPERTY),
    readIssuePropertyValue<Partial<QuarantineMetaPropertyState>>(
      candidateKey,
      QUARANTINE_META_PROPERTY
    ),
    jiraBaseUrl !== undefined ? Promise.resolve(jiraBaseUrl) : resolveAtlassianBaseUrl(),
  ]);

  if (!issueRes.ok) {
    return null;
  }

  const issueData = (await issueRes.json()) as {
    fields?: {
      status?: { name?: string };
      labels?: unknown;
    };
  };
  const labels = Array.isArray(issueData.fields?.labels)
    ? issueData.fields!.labels.filter((l): l is string => typeof l === 'string')
    : [];
  const quarantined =
    labels.some((l) => l.toLowerCase() === QUARANTINED_LABEL) ||
    quarantinedProp === true ||
    (quarantinedProp as { quarantined?: boolean } | null)?.quarantined === true;
  const quarantineCleared = !quarantined && Boolean(quarantineMeta?.clearedAtUtc);

  return {
    issueKey: candidateKey,
    issueUrl: buildJiraIssueUrl(candidateKey, resolvedBaseUrl),
    quarantined,
    quarantineCleared,
    statusName:
      typeof issueData.fields?.status?.name === 'string' ? issueData.fields.status.name : null,
    isStandalone,
  };
}

/**
 * Resolves the active Step 1 Core Walkthrough investigation ticket (`ONC-302` / `Site-014`)
 * from `deviation_events` (`EDC-2026-003`) or active CAPA lookup, falling back to a
 * previously created standalone Step 2 demo lock ticket if Step 1 has not run.
 */
async function resolveActiveCoreWalkthroughTicket(
  jiraBaseUrl?: string
): Promise<CoreWalkthroughTicketSummary | null> {
  let candidateKey: string | null = null;
  try {
    const existingRow = await getDeviationEventBySource('EDC', STEP1_THIRD_DEVIATION_RECORD_ID);
    candidateKey = existingRow?.escalatedCapaKey ?? null;
  } catch (err) {
    if (!isTableMissingError(err)) {
      throw err;
    }
  }

  if (!candidateKey) {
    candidateKey = await findActiveCapaByEscalationKey(
      buildEscalationKey({
        kind: 'MINOR_THRESHOLD',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
      })
    );
  }

  if (candidateKey) {
    const step1Ticket = await loadCoreWalkthroughTicketSummary(candidateKey, false, jiraBaseUrl);
    if (step1Ticket) {
      return step1Ticket;
    }
  }

  const standaloneKeyRaw = await kvs.get<string>(SIM_STEP2_LOCK_TICKET_KEY);
  const standaloneKey = typeof standaloneKeyRaw === 'string' ? standaloneKeyRaw.trim() : '';
  if (standaloneKey) {
    return loadCoreWalkthroughTicketSummary(standaloneKey, true, jiraBaseUrl);
  }

  return null;
}

/**
 * Returns the active Core Walkthrough investigation ticket (Step 1 CAPA, or standalone Step 2
 * demo ticket if Step 2 ran first) and site base URL for the "Interactive Demo" strip.
 */
resolver.define('getDemoJourneyState', async () => {
  await assertAdminAndInit();
  const jiraBaseUrl = await resolveAtlassianBaseUrl();
  const activeTicket = await resolveActiveCoreWalkthroughTicket(jiraBaseUrl);
  return {
    jiraBaseUrl,
    activeTicket,
  };
});

/**
 * Step 2 of the Core Walkthrough strip: posts a sample patient-identifier comment
 * (`Patient MRN-88421 DOB 1984-07-19`) onto the active Step 1 ticket (or auto-creates a
 * standalone **Protocol Deviation** demo ticket if Step 1 has not run) as the current user
 * (`api.asUser()`), and invokes `jiraIssueTrigger` directly so live Quarantine engages even
 * though Forge suppresses `selfGenerated: true` app-originated events under `ignoreSelf: true`.
 */
resolver.define('testPatientDataLock', async () => {
  await assertAdminAndInit();
  const jiraBaseUrl = await resolveAtlassianBaseUrl();
  let activeTicket = await resolveActiveCoreWalkthroughTicket(jiraBaseUrl);
  let createdStandaloneTicket = false;

  if (!activeTicket) {
    const created = await createStandaloneLockDemoIssue();
    await kvs.set(SIM_STEP2_LOCK_TICKET_KEY, created.key);
    createdStandaloneTicket = true;
    activeTicket = {
      issueKey: created.key,
      issueUrl: buildJiraIssueUrl(created.key, jiraBaseUrl),
      quarantined: false,
      quarantineCleared: false,
      statusName: null,
      isStandalone: true,
    };
  }

  const posted = await postUserJiraComment(activeTicket.issueKey, STEP2_SYNTHETIC_PHI_COMMENT);
  const triggerResult = await jiraIssueTrigger(
    {
      eventType: 'avi:jira:commented:issue',
      issue: { key: activeTicket.issueKey },
      comment: {
        id: posted.id,
        body: posted.body,
      },
    },
    {}
  );
  const quarantined = triggerResult.action === 'QUARANTINED_PHI';
  const nextQuarantined = activeTicket.quarantined || quarantined;
  const updatedTicket: CoreWalkthroughTicketSummary = {
    ...activeTicket,
    quarantined: nextQuarantined,
    quarantineCleared: !nextQuarantined && Boolean(activeTicket.quarantineCleared),
  };

  return {
    triggered: true,
    createdStandaloneTicket,
    quarantined: updatedTicket.quarantined,
    action: triggerResult.action,
    issueKey: activeTicket.issueKey,
    issueUrl: activeTicket.issueUrl,
    commentId: posted.id,
    auditLogId: triggerResult.auditLogId ?? null,
    matchedRuleIds: triggerResult.matchedRuleIds ?? [],
    fieldLocations: triggerResult.fieldLocations ?? [],
    activeTicket: updatedTicket,
    jiraBaseUrl,
    message: quarantined
      ? createdStandaloneTicket
        ? `Patient-Data Lock engaged on new demo ticket ${activeTicket.issueKey}. Open it and check ClinGuard Safety & Sign-Off to run Re-Scan & Unlock.`
        : `Patient-Data Lock engaged on ${activeTicket.issueKey}. Open the ticket and check ClinGuard Safety & Sign-Off to run Re-Scan & Unlock.`
      : `Posted sample patient data onto ${activeTicket.issueKey}, but no Patient-Data Lock was applied.`,
  };
});

/**
 * Seeds baseline fixtures if empty, injects the 3rd Minor Deviation (`EDC-2026-003`)
 * at `Site-014`, and runs an immediate sync to trigger deterministic 3-in-30 CAPA escalation.
 */
resolver.define('injectThirdMinorDeviation', async () => {
  await assertAdminAndInit();
  await seedBaselineFixturesIfEmpty();
  const injectedRecord = createThirdMinorDeviationRecord();

  // Surface prior escalation state so the Cockpit can inform operators if Reset Sandbox Baseline is needed.
  const readExistingEscalation = async () => {
    try {
      const existingRow = await getDeviationEventBySource('EDC', injectedRecord.recordId);
      return existingRow?.escalatedCapaKey ?? null;
    } catch (err) {
      if (!isTableMissingError(err)) {
        throw err;
      }
      return null;
    }
  };

  const [alreadyEscalatedCapaKey] = await Promise.all([
    readExistingEscalation(),
    appendSimulatorEdcRecord(injectedRecord),
  ]);
  const syncResult = await runSimulatorBatchAndUpdateTask({ skipAlreadyPersistedInSql: true });
  const jiraBaseUrl = await resolveAtlassianBaseUrl();
  const activeTicket = await resolveActiveCoreWalkthroughTicket(jiraBaseUrl);
  return {
    injectedRecord,
    alreadyEscalatedCapaKey,
    jiraBaseUrl,
    activeTicket,
    ...syncResult,
  };
});

const JIRA_ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;

/**
 * Persists a new `sim:anchorChangeKey` in `@forge/kvs`, rebinds stored simulator
 * `EHR Build Validation` fixtures, and updates matching SQL `deviation_events` rows.
 */
async function applyAnchorChangeKeyUpdate(nextAnchorKey: string) {
  const updatedCollections = await updateAnchorChangeKey(nextAnchorKey);
  await rebindEhrDeviationEventsAnchorKey('EPIC-REL-402', updatedCollections.anchorChangeKey);
  return updatedCollections;
}

/**
 * Validates and binds `sim:anchorChangeKey` to an existing Jira/JSM **EHR Build Change**
 * issue key accessible to the current admin user.
 */
resolver.define('setAnchorChangeKey', async ({ payload }) => {
  await assertAdminAndInit();
  const rawKey = (payload as { anchorChangeKey?: unknown } | undefined)?.anchorChangeKey;
  const normalizedKey = typeof rawKey === 'string' ? rawKey.trim().toUpperCase() : '';
  if (!JIRA_ISSUE_KEY_RE.test(normalizedKey)) {
    throw new Error(
      'INVALID_PAYLOAD: Enter a valid Jira or JSM issue key (for example, CLIN-1 or JSM-1).'
    );
  }

  const exists = await verifyJiraIssueExists(normalizedKey, 'user');
  if (!exists) {
    throw new Error(
      `ISSUE_NOT_FOUND: Jira/JSM issue ${normalizedKey} was not found or is not accessible to your account.`
    );
  }

  await applyAnchorChangeKeyUpdate(normalizedKey);
  return {
    anchorChangeKey: normalizedKey,
    status: await buildSimulatorStatus(),
  };
});

/**
 * Ensures `sim:anchorChangeKey` points to a real Jira issue, creating a Zero-PHI
 * **EHR Build Change** issue in the configured `CLIN` project when missing.
 */
resolver.define('provisionAnchorEhrChange', async () => {
  await assertAdminAndInit();
  await seedBaselineFixturesIfEmpty();
  const collections = await readSimulatorCollections();
  const ensured = await ensureAnchorEhrChangeIssueExists(collections.anchorChangeKey, 'EPIC-REL-402');

  if (ensured.created || ensured.issueKey !== collections.anchorChangeKey) {
    await applyAnchorChangeKeyUpdate(ensured.issueKey);
  }

  return {
    anchorChangeKey: ensured.issueKey,
    created: ensured.created,
    status: await buildSimulatorStatus(),
  };
});

/**
 * Appends a numbered `TST` or `SUP` **EHR Build Validation** preset anchored to the
 * configured `sim:anchorChangeKey` (auto-provisioning a real Jira **EHR Build Change**
 * if the anchor key does not yet exist in Jira) and runs ingestion + escalation.
 */
async function injectAndSyncEhrPreset(
  sourceEnv: 'TST' | 'SUP',
  checkStatus: 'PASSED' | 'FAILED'
) {
  await seedBaselineFixturesIfEmpty();
  let collections = await readSimulatorCollections();
  const ensured = await ensureAnchorEhrChangeIssueExists(collections.anchorChangeKey, 'EPIC-REL-402');
  if (ensured.created || ensured.issueKey !== collections.anchorChangeKey) {
    collections = await applyAnchorChangeKeyUpdate(ensured.issueKey);
  }

  const matchingCount = collections.ehrValidations.filter(
    (r) => r.sourceEnv === sourceEnv && r.checkStatus === checkStatus
  ).length;
  const injectedRecord = createEhrValidationPresetRecord({
    sourceEnv,
    checkStatus,
    anchorChangeKey: collections.anchorChangeKey,
    sequenceNum: matchingCount + 1,
  });
  await appendSimulatorEhrValidation(injectedRecord);
  const syncResult = await runSimulatorBatchAndUpdateTask({ skipAlreadyPersistedInSql: true });
  return {
    injectedRecord,
    provisionedAnchorKey: ensured.created ? ensured.issueKey : null,
    ...syncResult,
  };
}

/**
 * Primary HealthIT EHR simulator action: injects a staging (`SUP FAILED`)
 * `EHR Build Validation` and syncs immediately to open/reuse a `SUP` Major CAPA,
 * link `Blocks`, and enforce `promotion-blocked` on `sim:anchorChangeKey`.
 */
resolver.define('injectSupValidationFailure', async () => {
  await assertAdminAndInit();
  return injectAndSyncEhrPreset('SUP', 'FAILED');
});

/**
 * Injects a secondary clinical or EHR simulator preset (`IRB_REPORTABLE`, `TST_FAILED`,
 * `TST_PASSED`, `SUP_PASSED`) and syncs immediately through Safe-Harbor + `escalation-queue`.
 */
resolver.define('injectSimulatorPreset', async ({ payload }) => {
  await assertAdminAndInit();
  const preset = (payload as { preset?: unknown } | undefined)?.preset;

  // Dispatch HealthIT EHR validation presets first.
  if (preset === 'TST_FAILED') {
    const res = await injectAndSyncEhrPreset('TST', 'FAILED');
    return { preset, ...res };
  }
  if (preset === 'TST_PASSED') {
    const res = await injectAndSyncEhrPreset('TST', 'PASSED');
    return { preset, ...res };
  }
  if (preset === 'SUP_PASSED') {
    const res = await injectAndSyncEhrPreset('SUP', 'PASSED');
    return { preset, ...res };
  }
  if (preset !== 'IRB_REPORTABLE') {
    throw new Error(`Unsupported simulator preset: ${String(preset)}`);
  }

  // Otherwise seed baseline fixtures if needed and inject a numbered `IRB_REPORTABLE` record.
  await seedBaselineFixturesIfEmpty();
  const collections = await readSimulatorCollections();
  const existingIrbCount = collections.edcRecords.filter(
    (r) => r.severity === 'IRB_REPORTABLE'
  ).length;
  const injectedRecord = createIrbReportablePresetRecord(existingIrbCount + 1);
  await appendSimulatorEdcRecord(injectedRecord);
  const syncResult = await runSimulatorBatchAndUpdateTask({ skipAlreadyPersistedInSql: true });
  return {
    preset,
    injectedRecord,
    ...syncResult,
  };
});

// -----------------------------------------------------------------------------
// Controlled SOP Mappings & Pre-Ingestion Dirty PHI Test
// -----------------------------------------------------------------------------

/**
 * Lists accessible global Confluence spaces in user context for the SOP space picker,
 * degrading gracefully when Confluence is optional/unavailable, missing upgraded scopes,
 * or inaccessible to the current user.
 */
resolver.define('listConfluenceSpacesForSopSetup', async () => {
  await assertAdminAndInit();
  return listConfluenceSpaces();
});

/**
 * Creates or reuses ClinGuard's three default **Controlled SOP** pages in the chosen
 * Confluence space strictly in user context (`api.asUser()`), stamps
 * `clinguard-sop-byline-props`, merges succeeded mappings into `@forge/kvs`, and
 * refreshes **Controlled SOP** remote links on open **Major CAPA** work items by default.
 */
resolver.define('autoSetupDemoSopPages', async ({ payload }) => {
  await assertAdminAndInit();
  const [setupResult, siteBaseUrl] = await Promise.all([
    autoSetupDefaultControlledSops((payload as { spaceId?: unknown } | undefined)?.spaceId),
    resolveAtlassianBaseUrl(),
  ]);
  return {
    ...setupResult,
    siteBaseUrl,
  };
});

/**
 * Returns admin-editable Controlled SOP category mappings stored in `@forge/kvs`
 * alongside the deterministic default fallback (`SOP-GCP-04 v3.2`).
 */
resolver.define('getSopMappings', async () => {
  await assertAdminAndInit();
  const mappings = await getSopCategoryMappings();
  return {
    mappings,
    defaultFallback: DEFAULT_SOP_FALLBACK,
  };
});

/**
 * Persists updated Controlled SOP category mappings to `@forge/kvs`.
 */
resolver.define('saveSopMappings', async ({ payload }) => {
  await assertAdminAndInit();
  const rawMappings = (payload as { mappings?: unknown } | undefined)?.mappings;
  if (!rawMappings || typeof rawMappings !== 'object' || Array.isArray(rawMappings)) {
    throw new Error('INVALID_PAYLOAD: mappings object is required.');
  }
  const mappings = await saveSopCategoryMappings(rawMappings as Record<string, unknown>);
  return {
    mappings,
    defaultFallback: DEFAULT_SOP_FALLBACK,
  };
});

/**
 * Runs a synthetic dirty EDC payload (`MRN-88421`, full DOB) directly through
 * `ingestSimulatorBatch`'s Safe-Harbor pre-ingestion gate, logging `REJECTED_PRE_INGEST`
 * and emitting `QA_ONLY` `QUARANTINE_RAISED` without writing raw PHI anywhere.
 */
resolver.define('simulateDirtyEdcPayload', async () => {
  await assertAdminAndInit();

  // `skipPersistedCollections: true` avoids polluting KVS simulator fixtures with the dirty synthetic payload.
  const result = await ingestSimulatorBatch(null, {
    syntheticEdcPayloads: [createDirtyPhiTestPayload()],
    skipPersistedCollections: true,
  });
  return result.quarantinedPayloads[0];
});

// -----------------------------------------------------------------------------
// Compliance Roles, Demo SoD Override, PIN Reset & Sandbox Reset
// -----------------------------------------------------------------------------

/**
 * Returns configured ClinGuard role allowlists (`CRC / Analyst`, `QA Reviewer`,
 * `PI / Change Lead`) and the Demo SoD Override toggle state.
 */
resolver.define('getRolesSodAdminState', async () => {
  await assertAdminAndInit();
  const [allowlists, demoSodOverride] = await Promise.all([
    getRoleAllowlists(),
    getDemoSodOverride(),
  ]);
  return {
    allowlists,
    demoSodOverride,
  };
});

/**
 * Persists role allowlists (`accountIds`, `groupNames`, `groupIds`) to `@forge/kvs`.
 */
resolver.define('saveRoleAllowlists', async ({ payload }) => {
  await assertAdminAndInit();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('INVALID_PAYLOAD: allowlists payload must be an object.');
  }
  const body = payload as Partial<RoleAllowlistsConfig>;
  const allowlists = await saveRoleAllowlists({
    crcAnalysts: body.crcAnalysts,
    qaReviewers: body.qaReviewers,
    piChangeLeads: body.piChangeLeads,
  });
  return { allowlists };
});

/**
 * Toggles the audited Allow Single-Operator Demo SoD Override flag in `@forge/kvs`.
 */
resolver.define('setDemoSodOverride', async ({ payload }) => {
  await assertAdminAndInit();
  const enabled = Boolean((payload as { enabled?: unknown } | undefined)?.enabled);
  const demoSodOverride = await setDemoSodOverride(enabled);
  return { demoSodOverride };
});

/**
 * Resets a target user's Sign-Off PIN credential and lockout counter in `@forge/kvs`
 * without ever reading or revealing the prior PIN.
 */
resolver.define('adminResetUserPin', async ({ payload }) => {
  await assertAdminAndInit();
  const targetAccountId = (payload as { targetAccountId?: unknown } | undefined)?.targetAccountId;
  if (typeof targetAccountId !== 'string' || !targetAccountId.trim()) {
    throw new Error('INVALID_PAYLOAD: targetAccountId is required.');
  }
  return adminResetUserPin(targetAccountId);
});

/**
 * Confirmation-gated cross-store Reset Sandbox Baseline across `@forge/kvs`,
 * Teamwork Graph, `@forge/sql`, and (when confirmed) demo Jira Major CAPAs & `part11_ledger`.
 */
resolver.define('resetSandboxBaseline', async ({ payload }) => {
  await assertAdminAndInit();
  const body = (payload ?? {}) as {
    confirmed?: unknown;
    includeJiraAndLedgerCleanup?: unknown;
  };
  const result = await resetSandboxBaseline({
    confirmed: body.confirmed === true,
    includeJiraAndLedgerCleanup: body.includeJiraAndLedgerCleanup === true,
  });
  return {
    ...result,
    status: await buildSimulatorStatus(),
  };
});

/**
 * Reads persisted Teamwork Graph `queryKey` overrides (`config:twg-query-keys`) for Connector Sync Health.
 */
resolver.define('getTwgQueryKeys', async () => {
  await assertAdminAndInit();
  return getPersistedQueryKeysConfig();
});

/**
 * Saves or clears persisted Teamwork Graph `queryKey` overrides (`config:twg-query-keys`)
 * without redeploying the app.
 */
resolver.define('saveTwgQueryKeys', async ({ payload }) => {
  await assertAdminAndInit();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('INVALID_PAYLOAD: query keys payload must be an object.');
  }
  const body = payload as {
    issueTraceabilityQueryKey?: unknown;
    sopLinkedCapasQueryKey?: unknown;
  };
  if (
    body.issueTraceabilityQueryKey !== undefined &&
    typeof body.issueTraceabilityQueryKey !== 'string'
  ) {
    throw new Error('INVALID_PAYLOAD: issueTraceabilityQueryKey must be a string.');
  }
  if (
    body.sopLinkedCapasQueryKey !== undefined &&
    typeof body.sopLinkedCapasQueryKey !== 'string'
  ) {
    throw new Error('INVALID_PAYLOAD: sopLinkedCapasQueryKey must be a string.');
  }
  return savePersistedQueryKeysConfig({
    issueTraceabilityQueryKey: body.issueTraceabilityQueryKey,
    sopLinkedCapasQueryKey: body.sopLinkedCapasQueryKey,
  });
});

/**
 * Returns the active (or auto-detected) target Jira project key and accessible projects
 * for Settings.
 */
resolver.define('getProjectSettings', async () => {
  await assertAdminAndInit();
  const [projectKey, availableProjects] = await Promise.all([
    getConfiguredJiraProjectKey('user'),
    listAccessibleJiraProjects('user'),
  ]);
  return {
    projectKey,
    availableProjects,
  };
});

/**
 * Validates and persists an updated target Jira project key in `@forge/kvs`.
 */
resolver.define('saveProjectSettings', async ({ payload }) => {
  await assertAdminAndInit();
  const rawProjectKey = (payload as { projectKey?: unknown } | undefined)?.projectKey;
  const [projectKey, availableProjects] = await Promise.all([
    saveConfiguredJiraProjectKey(rawProjectKey),
    listAccessibleJiraProjects('user'),
  ]);
  return {
    projectKey,
    availableProjects,
  };
});

/**
 * Mints authorized `@forge/realtime` subscribe tokens for the Admin/Global page so
 * Zero-PHI Clinical Digest `showFlag()` banners appear live during simulator runs.
 */
resolver.define('getRealtimeChannelTokens', async ({ context }) => {
  return authorizeAndMintRealtimeTokens(context);
});

/** Exported Forge function handler bound to `adminPageResolverFn` in `manifest.yml`. */
export const adminPageResolver = resolver.getDefinitions();

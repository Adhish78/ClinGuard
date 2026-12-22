/**
 * Isolated resolver for `jira:issuePanel` (`clinguard-issue-panel`).
 *
 * Architecture & Callers:
 * - Mounted in `manifest.yml` (`jira:issuePanel` -> `issuePanelResolverFn`) and exported via
 *   `src/index.ts`.
 * - Serves `src/frontend/issue-panel.jsx` across five compliance capabilities:
 *   1. Compliance & **Electronic Signature** state loading (`getIssueComplianceState`).
 *   2. 21 CFR Part 11 SHA-256 hash-chain verification (`verifyIssuePart11Chain`).
 *   3. 21 CFR §11.200 **Sign-Off PIN** enrollment/update (`enrollOrUpdatePin`).
 *   4. Synchronous pre-enqueue signature eligibility + PIN verification (`submitSignOff`),
 *      plus two-step PHI re-scan and clearance (`rescanIssueForQuarantine`,
 *      `rescanAndClearQuarantine`) routed onto the serialized `part11-ledger-queue`
 *      (ADR-0001).
 *   5. User-context **Teamwork Graph** traceability (`getIssueTeamworkGraph`, ADR-0003).
 * - Tested in `tests/integration/issuePanelSignOff.test.ts`,
 *   `tests/integration/issuePanelTeamworkGraph.test.ts`, `tests/integration/part11ChainVerifier.test.ts`,
 *   `tests/integration/capaUnsignedClosure.test.ts`, and `tests/integration/liveJiraQuarantine.test.ts`.
 */
import { randomUUID } from 'node:crypto';
import api, { route } from '@forge/api';
import { Queue } from '@forge/events';
import Resolver from '@forge/resolver';
import {
  extractCloudIdFromContext,
  readUserJiraBaseUrl,
  readUserJiraTraceabilityContext,
} from '../graph/jiraUserGraphContext';
import { executePersistedTeamworkGraphQuery } from '../graph/teamworkGraphClient';
import { projectIssueTraceabilityViewModel } from '../graph/teamworkGraphViewModel';
import {
  getCurrentUserDisplayName,
  getDemoSodOverride,
  resolveUserComplianceRoles,
} from '../auth/part11RoleAuth';
import { getUserJiraPermissions } from '../auth/qaReviewerAuth';
import { ensureAppInitialized } from '../db/appInit';
import {
  getLatestSupCapaClosedSeqForChange,
  listLedgerEntriesByIssue,
  type Part11LedgerEntry,
} from '../db/part11LedgerRepo';
import { listActiveScrubAuditForTarget } from '../db/scrubAuditRepo';
import { normalizeNonEmptyString } from '../escalation/escalationPolicy';
import {
  DEMO_CAPA_LABEL,
  DEMO_EHR_CHANGE_LABEL,
  ISSUE_ROLE_PROPERTY,
  TRACKED_ISSUE_LABEL,
  UNSIGNED_CLOSURE_LABELS,
} from '../escalation/jiraEscalationClient';
import {
  SIGNATURE_MEANINGS,
  type MeaningOfSignature,
  type SignerRole,
} from '../part11/ledgerCrypto';
import { readLiveJiraIssueContext } from '../part11/jiraSnapshot';
import {
  enrollInlineAndVerifyPin,
  enrollOrUpdateUserPin,
  getUserPinStatus,
  verifyAndConsumePinAttempt,
} from '../part11/pinStore';
import { buildSignOffViewModel } from '../part11/signOffViewModel';
import {
  verifyPart11ChainIntegrity,
  type ChainVerificationScope,
} from '../part11/chainVerifier';
import {
  evaluateSigningEligibility,
  getLatestActiveFinalApproval,
  getLatestActiveReviewed,
  getStandardMeaningsForIssueType,
  issueRoleToSupportedIssueType,
  resolveGovernedIssueType,
} from '../part11/signingPolicy';
import { scrubLiveJiraIssueAndComments } from '../privacy/jiraQuarantineClient';

// -----------------------------------------------------------------------------
// Queue Constants & Payload Types
// -----------------------------------------------------------------------------

/** `@forge/events` queue key matching `part11-ledger-consumer` in `manifest.yml`. */
export const PART11_LEDGER_QUEUE_KEY = 'part11-ledger-queue';

/**
 * Single-writer concurrency key passed to `queue.push()` (`limit: 1`) so all
 * `part11_ledger` appends serialize cleanly without `@forge/sql` transactions (ADR-0001).
 */
export const PART11_LEDGER_CONCURRENCY_KEY = 'part11-ledger-global';

/** Job payload pushed onto `part11-ledger-queue` and consumed by `part11LedgerConsumer.ts`. */
export interface Part11LedgerQueueMessage extends Record<string, unknown> {
  readonly requestId: string;
  readonly issueKey: string;
  readonly issueId: string;
  readonly signerAccountId: string;
  readonly signerDisplayName: string;
  readonly signerRole: SignerRole;
  readonly meaningOfSignature: MeaningOfSignature;
  readonly requestedAtUtc: string;
}

// -----------------------------------------------------------------------------
// Auth, Context & Signing-Context Helpers
// -----------------------------------------------------------------------------

/** Requires an authenticated Forge principal (`context.accountId`) on every resolver call. */
function resolveAccountId(context: Record<string, unknown> | undefined): string {
  const accountId = normalizeNonEmptyString(context?.accountId);
  if (!accountId) {
    throw new Error('FORBIDDEN: Authenticated Jira session context.accountId is required.');
  }
  return accountId;
}

/** Extracts the active Jira `issueKey` from explicit payload or `context.extension.issue.key`. */
function resolveIssueKey(
  payload: unknown,
  context: Record<string, unknown> | undefined
): string {
  const fromPayload = normalizeNonEmptyString((payload as { issueKey?: unknown } | undefined)?.issueKey);
  if (fromPayload) {
    return fromPayload;
  }

  const ext = context?.extension as { issue?: { key?: unknown } } | undefined;
  const fromContext = normalizeNonEmptyString(ext?.issue?.key);
  if (fromContext) {
    return fromContext;
  }

  throw new Error('INVALID_PAYLOAD: issueKey is required.');
}

/** Verifies live Jira `BROWSE_PROJECTS` permission via `api.asUser()`. */
async function assertBrowseAccess(): Promise<ReturnType<typeof getUserJiraPermissions>> {
  const permissions = await getUserJiraPermissions();
  if (!permissions.browseProjects) {
    throw new Error('FORBIDDEN: BROWSE_PROJECTS permission is required.');
  }
  return permissions;
}

/** Authenticates caller, checks `BROWSE_PROJECTS`, and lazily initializes schema/baseline state. */
async function assertBrowseAndInit(
  context: Record<string, unknown> | undefined
): Promise<{ accountId: string; permissions: Awaited<ReturnType<typeof getUserJiraPermissions>> }> {
  const accountId = resolveAccountId(context);
  const permissions = await assertBrowseAccess();
  await ensureAppInitialized();
  return { accountId, permissions };
}

/**
 * Loads the complete compliance snapshot needed to evaluate 21 CFR Part 11 signing
 * eligibility (`jiraSnapshot`, `part11_ledger`, user compliance roles, Demo SoD Override,
 * and linked `SUP` CAPA closure sequence for `EHR Build Change` issues).
 */
async function loadIssueSigningContext(
  issueKey: string,
  accountId: string,
  permissions: Awaited<ReturnType<typeof getUserJiraPermissions>>
) {
  // 1. Fetch live Jira context, existing ledger entries, user roles, and SoD toggle in parallel.
  const [issueCtx, entries, signerRoles, demoSodOverride] = await Promise.all([
    readLiveJiraIssueContext(issueKey, 'user'),
    listLedgerEntriesByIssue(issueKey),
    resolveUserComplianceRoles(accountId, permissions),
    getDemoSodOverride(),
  ]);

  // 2. Resolve governed role (`clinguard.issueRole` -> labels -> native issue type) and SUP CAPA history for EHR Build Change.
  const supportedType = resolveGovernedIssueType({
    issueRole: issueCtx.issueRole,
    labels: issueCtx.labels,
    issueType: issueCtx.nativeIssueType,
  });
  const latestSupCapaClosedSeqNo =
    supportedType === 'EHR Build Change'
      ? await getLatestSupCapaClosedSeqForChange(issueCtx.issueKey, issueCtx.changeId)
      : null;

  // 3. Project minimal prior-signature summaries expected by `signingPolicy.ts`.
  const priorSummaries = entries.map((e: Part11LedgerEntry) => ({
    seqNo: e.seqNo,
    meaningOfSignature: e.meaningOfSignature,
    signerAccountId: e.signerAccountId,
    signedAtUtc: e.signedAtUtc,
  }));

  return {
    issueCtx,
    entries,
    signerRoles,
    demoSodOverride,
    supportedType,
    latestSupCapaClosedSeqNo,
    priorSummaries,
  };
}

// -----------------------------------------------------------------------------
// Forge Resolver Definitions
// -----------------------------------------------------------------------------

const resolver = new Resolver();

const TRACKABLE_ROLES = {
  MAJOR_CAPA: 'MAJOR_CAPA',
  'MAJOR CAPA': 'MAJOR_CAPA',
  EHR_BUILD_CHANGE: 'EHR_BUILD_CHANGE',
  'EHR BUILD CHANGE': 'EHR_BUILD_CHANGE',
} as const;

type TrackableIssueRole = 'MAJOR_CAPA' | 'EHR_BUILD_CHANGE';

/** Parses and validates the target tracking role for `trackIssueWithClinGuard` (defaulting to `MAJOR_CAPA`). */
function parseTrackableIssueRole(rawRole: unknown): TrackableIssueRole {
  if (rawRole === undefined || rawRole === null || String(rawRole).trim() === '') {
    return 'MAJOR_CAPA';
  }
  if (typeof rawRole !== 'string') {
    throw new Error('INVALID_PAYLOAD: issueRole must be MAJOR_CAPA or EHR_BUILD_CHANGE.');
  }
  const normalized = rawRole.trim().toUpperCase();
  const mapped = TRACKABLE_ROLES[normalized as keyof typeof TRACKABLE_ROLES];
  if (!mapped) {
    throw new Error(
      `INVALID_PAYLOAD: Unsupported issueRole "${rawRole}". Expected MAJOR_CAPA or EHR_BUILD_CHANGE.`
    );
  }
  return mapped;
}

type LoadedIssueSigningContext = Awaited<ReturnType<typeof loadIssueSigningContext>>;

/** Shared helper evaluating 21 CFR Part 11 signing eligibility from loaded issue context. */
function evaluateIssueEligibility(
  signingCtx: LoadedIssueSigningContext,
  signerAccountId: string,
  meaningOfSignature: MeaningOfSignature
) {
  return evaluateSigningEligibility({
    issueType: signingCtx.issueCtx.nativeIssueType,
    issueRole: signingCtx.issueCtx.issueRole,
    labels: signingCtx.issueCtx.labels,
    meaningOfSignature,
    signerAccountId,
    signerRoles: signingCtx.signerRoles,
    reporterAccountId: signingCtx.issueCtx.reporterAccountId,
    quarantined: signingCtx.issueCtx.quarantined,
    tstFailed: signingCtx.issueCtx.tstFailed,
    promotionBlocked: signingCtx.issueCtx.promotionBlocked,
    priorIssueEntries: signingCtx.priorSummaries,
    latestSupCapaClosedSeqNo: signingCtx.latestSupCapaClosedSeqNo,
    demoSodOverride: signingCtx.demoSodOverride,
  });
}

/** Projects a `SigningEligibilityResult` into the public resolver DTO shape. */
function toEligibilityDto(eligibility: ReturnType<typeof evaluateIssueEligibility>) {
  return {
    allowed: eligibility.allowed,
    code: eligibility.allowed ? null : eligibility.code,
    reason: eligibility.allowed ? null : eligibility.reason,
    sodOverrideWillApply: eligibility.allowed ? eligibility.sodOverrideApplied : false,
  };
}

/**
 * Computes the complete issue compliance state returned by `getIssueComplianceState`
 * and `trackIssueWithClinGuard`.
 */
async function buildIssueComplianceState(
  issueKey: string,
  accountId: string,
  permissions: Awaited<ReturnType<typeof getUserJiraPermissions>>
) {
  // 1. Load issue signing state, caller PIN status, and per-issue chain verification concurrently.
  const [signingCtx, pinStatus, chainVerification] = await Promise.all([
    loadIssueSigningContext(issueKey, accountId, permissions),
    getUserPinStatus(accountId),
    verifyPart11ChainIntegrity({ scope: 'ISSUE', issueKey, actor: 'user' }),
  ]);
  const {
    issueCtx,
    entries,
    signerRoles,
    demoSodOverride,
    supportedType,
    latestSupCapaClosedSeqNo,
    priorSummaries,
  } = signingCtx;

  // 2. Expose token-redacted `scrub_audit_log` records strictly to allowlisted QA Reviewers.
  const isQaReviewer = signerRoles.includes('QA Reviewer');
  const activeQuarantineRecords = isQaReviewer
    ? await listActiveScrubAuditForTarget(issueKey)
    : [];

  // 3. Determine active cycle stage (`Reviewed` freshness + final approval) and per-meaning eligibility.
  const activeReviewed = supportedType
    ? getLatestActiveReviewed(supportedType, priorSummaries, latestSupCapaClosedSeqNo)
    : null;
  const activeFinalApproval = supportedType
    ? getLatestActiveFinalApproval(supportedType, priorSummaries, latestSupCapaClosedSeqNo)
    : null;
  const toSignerSummary = (seqNo: number | undefined) => {
    if (seqNo === undefined) {
      return null;
    }
    const matched = entries.find((e) => e.seqNo === seqNo);
    if (!matched) {
      return null;
    }
    return {
      signerDisplayName: matched.signerDisplayName,
      signerRole: matched.signerRole,
      signedAtUtc: matched.signedAtUtc,
      sodOverride: matched.sodOverride,
    };
  };

  const candidateMeanings = getStandardMeaningsForIssueType(supportedType);
  const availableActions = candidateMeanings.map((meaning) => ({
    meaningOfSignature: meaning,
    ...toEligibilityDto(evaluateIssueEligibility(signingCtx, accountId, meaning)),
  }));

  // 4. Compute unsigned-closure flag (Jira transitioned/labeled closed without `CAPA Closed` in ledger) and UI workflow model.
  const sodOverrideCountOnIssue = entries.filter((e) => e.sodOverride).length;
  const labelSet = new Set(issueCtx.labels.map((l) => l.trim().toLowerCase()));
  const capaClosedInLedger = entries.some((e) => e.meaningOfSignature === 'CAPA Closed');
  const unsignedClosure =
    !capaClosedInLedger &&
    UNSIGNED_CLOSURE_LABELS.some((label) => labelSet.has(label.toLowerCase()));
  const viewModel = buildSignOffViewModel({
    issueType: supportedType,
    quarantined: issueCtx.quarantined,
    tstFailed: issueCtx.tstFailed,
    promotionBlocked: issueCtx.promotionBlocked,
    hasFreshReviewed: Boolean(activeReviewed),
    hasFinalApproval: Boolean(activeFinalApproval),
    demoSodOverrideEnabled: demoSodOverride,
    sodOverrideCountOnIssue,
    reviewedSigner: toSignerSummary(activeReviewed?.seqNo),
    finalSigner: toSignerSummary(activeFinalApproval?.seqNo),
  });

  // 5. Separately evaluate `Quarantine Cleared` eligibility for the Quarantine clearance banner/action.
  const quarantineClearanceEligibility = toEligibilityDto(
    evaluateIssueEligibility(signingCtx, accountId, 'Quarantine Cleared')
  );

  return {
    issueKey: issueCtx.issueKey,
    issueId: issueCtx.issueId,
    issueType: issueCtx.nativeIssueType,
    supportedIssueType: supportedType,
    issueRole: issueCtx.issueRole,
    status: issueCtx.status,
    quarantined: issueCtx.quarantined,
    isQaReviewer,
    activeQuarantineRecords,
    quarantineClearanceEligibility,
    tstFailed: issueCtx.tstFailed,
    promotionBlocked: issueCtx.promotionBlocked,
    attachmentCount: issueCtx.attachmentCount,
    sopRef: issueCtx.sopRef,
    signerAccountId: accountId,
    signerRoles,
    pinStatus,
    demoSodOverride,
    sodOverrideCountOnIssue,
    unsignedClosure,
    chainVerification,
    viewModel,
    availableActions,
    ledgerEntries: entries.map((e) => ({
      id: e.id,
      seqNo: e.seqNo,
      signerAccountId: e.signerAccountId,
      signerDisplayName: e.signerDisplayName,
      signerRole: e.signerRole,
      meaningOfSignature: e.meaningOfSignature,
      signedAtUtc: e.signedAtUtc,
      entryHash: e.entryHash,
      sodOverride: e.sodOverride,
      jiraSyncStatus: e.jiraSyncStatus,
    })),
  };
}

/**
 * Loads the full issue compliance view for `src/frontend/issue-panel.jsx`, including
 * signing stage progress, role/SoD eligibility per **Meaning of Signature**, **Sign-Off PIN**
 * enrollment/lockout status, chain integrity, unsigned-closure alert, and QA-gated
 * **Quarantine** audit records.
 */
resolver.define('getIssueComplianceState', async ({ payload, context }) => {
  const { accountId, permissions } = await assertBrowseAndInit(context);
  const issueKey = resolveIssueKey(payload, context);
  return buildIssueComplianceState(issueKey, accountId, permissions);
});

/**
 * Brings an untracked standard Jira issue under ClinGuard governance in one click by
 * stamping `clinguard.issueRole` (`MAJOR_CAPA` default or `EHR_BUILD_CHANGE`), the
 * `clinguard-tracked` label, and the matching role label (`clinguard-capa` or
 * `clinguard-ehr-change`) as the authenticated user (`api.asUser()`).
 */
resolver.define('trackIssueWithClinGuard', async ({ payload, context }) => {
  const { accountId, permissions } = await assertBrowseAndInit(context);
  if (!permissions.editIssues) {
    throw new Error('FORBIDDEN: EDIT_ISSUES permission is required to track an issue with ClinGuard.');
  }

  const issueKey = resolveIssueKey(payload, context);
  const body = (payload ?? {}) as { issueRole?: unknown };
  const targetRole = parseTrackableIssueRole(body.issueRole);
  const roleLabel =
    targetRole === 'EHR_BUILD_CHANGE' ? DEMO_EHR_CHANGE_LABEL : DEMO_CAPA_LABEL;

  // Enforce user-scoped Jira issue visibility and prevent role reassignment once signatures exist.
  const [issueRes, existingEntries] = await Promise.all([
    api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=labels`),
    listLedgerEntriesByIssue(issueKey),
  ]);
  if (!issueRes.ok) {
    throw new Error(`ISSUE_NOT_ACCESSIBLE: Unable to read Jira issue ${issueKey} (${issueRes.status}).`);
  }

  if (existingEntries.length > 0) {
    const currentCtx = await readLiveJiraIssueContext(issueKey, 'user');
    const existingSupportedType = resolveGovernedIssueType({
      issueRole: currentCtx.issueRole,
      labels: currentCtx.labels,
      issueType: currentCtx.nativeIssueType,
    });
    const targetSupportedType = issueRoleToSupportedIssueType(targetRole);
    if (existingSupportedType && existingSupportedType !== targetSupportedType) {
      throw new Error(
        `CONFLICT: Issue ${issueKey} already has 21 CFR Part 11 Electronic Signatures under ${existingSupportedType}.`
      );
    }
  }

  const issueData = (await issueRes.json()) as { fields?: { labels?: unknown } };
  const currentLabels = Array.isArray(issueData.fields?.labels)
    ? issueData.fields!.labels.filter((l): l is string => typeof l === 'string')
    : [];

  // Stamp `clinguard.issueRole` property via `api.asUser()`.
  const propRes = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${issueKey}/properties/${ISSUE_ROLE_PROPERTY}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(targetRole),
    });
  if (!propRes.ok) {
    const errText = await propRes.text();
    throw new Error(
      `Failed to set Jira issue property ${ISSUE_ROLE_PROPERTY} on ${issueKey}: ${propRes.status} ${errText}`
    );
  }

  // Merge `clinguard-tracked` and role label idempotently without disturbing existing labels.
  const nextLabels = [...currentLabels];
  for (const labelToAdd of [TRACKED_ISSUE_LABEL, roleLabel]) {
    if (!nextLabels.some((existing) => existing.toLowerCase() === labelToAdd.toLowerCase())) {
      nextLabels.push(labelToAdd);
    }
  }
  const labelsChanged =
    nextLabels.length !== currentLabels.length ||
    nextLabels.some((label, idx) => currentLabels[idx] !== label);

  if (labelsChanged) {
    const labelRes = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { labels: nextLabels } }),
    });
    if (!labelRes.ok) {
      const errText = await labelRes.text();
      throw new Error(`Failed to update tracking labels on ${issueKey}: ${labelRes.status} ${errText}`);
    }
  }

  const complianceState = await buildIssueComplianceState(issueKey, accountId, permissions);
  return {
    ...complianceState,
    tracked: true,
    trackedRole: targetRole,
  };
});

/**
 * Runs on-demand cryptographic SHA-256 hash-chain and Jira snapshot drift verification
 * scoped either to the current issue (`ISSUE`) or the entire ledger (`GLOBAL`).
 */
resolver.define('verifyIssuePart11Chain', async ({ payload, context }) => {
  await assertBrowseAndInit(context);

  const body = (payload ?? {}) as { scope?: unknown; issueKey?: unknown };
  const rawScope = normalizeNonEmptyString(body.scope)?.toUpperCase();
  const scope: ChainVerificationScope = rawScope === 'GLOBAL' ? 'GLOBAL' : 'ISSUE';
  const issueKey = scope === 'GLOBAL' ? null : resolveIssueKey(payload, context);

  return verifyPart11ChainIntegrity({
    scope,
    issueKey,
    actor: 'user',
  });
});

/**
 * Enrolls or rotates the caller's 21 CFR §11.200 **Sign-Off PIN** in `@forge/kvs`
 * (verifying `currentPin` when a PIN is already enrolled).
 */
resolver.define('enrollOrUpdatePin', async ({ payload, context }) => {
  const { accountId } = await assertBrowseAndInit(context);

  const body = (payload ?? {}) as { currentPin?: unknown; newPin?: unknown };
  const newPin = typeof body.newPin === 'string' ? body.newPin : '';
  const currentPin = typeof body.currentPin === 'string' ? body.currentPin : undefined;
  return enrollOrUpdateUserPin(accountId, { currentPin, newPin });
});

/**
 * Verifies a returning signer's existing **Sign-Off PIN** (`pin`) or performs
 * first-time inline enrollment + verification (`newPin`) in a single server call.
 */
async function verifyOrEnrollSignOffPin(
  accountId: string,
  body: { readonly pin?: unknown; readonly newPin?: unknown }
): Promise<{ readonly pinEnrolledInline: boolean }> {
  if (body.newPin !== undefined) {
    const newPin = typeof body.newPin === 'string' ? body.newPin : '';
    await enrollInlineAndVerifyPin(accountId, newPin);
    return { pinEnrolledInline: true };
  }

  const candidatePin = typeof body.pin === 'string' ? body.pin : '';
  await verifyAndConsumePinAttempt(accountId, candidatePin);
  return { pinEnrolledInline: false };
}

/**
 * Pushes a verified **Electronic Signature** request onto `part11-ledger-queue` with
 * single-writer concurrency (`limit: 1`) and a unique `requestId` for idempotency.
 */
async function enqueuePart11SignOff(params: {
  readonly accountId: string;
  readonly issueKey: string;
  readonly issueId: string;
  readonly resolvedRole: SignerRole;
  readonly meaningOfSignature: MeaningOfSignature;
  readonly sodOverrideApplied: boolean;
  readonly pinEnrolledInline: boolean;
}) {
  const signerDisplayName = await getCurrentUserDisplayName(params.accountId);
  const requestId = randomUUID();
  const queue = new Queue<Part11LedgerQueueMessage>({ key: PART11_LEDGER_QUEUE_KEY });
  const { jobId } = await queue.push({
    body: {
      requestId,
      issueKey: params.issueKey,
      issueId: params.issueId,
      signerAccountId: params.accountId,
      signerDisplayName,
      signerRole: params.resolvedRole,
      meaningOfSignature: params.meaningOfSignature,
      requestedAtUtc: new Date().toISOString(),
    },
    concurrency: { key: PART11_LEDGER_CONCURRENCY_KEY, limit: 1 },
  });

  return {
    enqueued: true,
    requestId,
    jobId,
    issueKey: params.issueKey,
    meaningOfSignature: params.meaningOfSignature,
    signerRole: params.resolvedRole,
    sodOverrideExpected: params.sodOverrideApplied,
    pinEnrolledInline: params.pinEnrolledInline,
  };
}

/**
 * Validates and enqueues a standard 21 CFR Part 11 **Electronic Signature** (`Reviewed`,
 * `CAPA Closed`, or `Approved for Prod EHR`).
 *
 * `Quarantine Cleared` is intentionally rejected here so callers cannot bypass the live
 * HIPAA Safe-Harbor re-scan enforced by `rescanAndClearQuarantine`.
 */
resolver.define('submitSignOff', async ({ payload, context }) => {
  const { accountId, permissions } = await assertBrowseAndInit(context);
  const issueKey = resolveIssueKey(payload, context);

  // 1. Validate that `meaningOfSignature` belongs to the closed Part 11 enum and is not Quarantine Cleared.
  const body = (payload ?? {}) as { meaningOfSignature?: unknown; pin?: unknown; newPin?: unknown };
  const rawMeaning = normalizeNonEmptyString(body.meaningOfSignature);
  if (!rawMeaning || !SIGNATURE_MEANINGS.includes(rawMeaning as MeaningOfSignature)) {
    throw new Error(`INVALID_PAYLOAD: Unsupported Meaning of Signature "${String(body.meaningOfSignature)}".`);
  }
  const meaningOfSignature = rawMeaning as MeaningOfSignature;
  if (meaningOfSignature === 'Quarantine Cleared') {
    throw new Error(
      'QUARANTINE_CLEARANCE_REQUIRES_RESCAN: Use Re-Scan & Clear Quarantine to record Quarantine Cleared.'
    );
  }

  // 2. Evaluate role, sequence, EHR/quarantine gates, and SoD before touching PIN enrollment or lockout state.
  const signingCtx = await loadIssueSigningContext(issueKey, accountId, permissions);
  const { issueCtx } = signingCtx;
  const eligibility = evaluateIssueEligibility(signingCtx, accountId, meaningOfSignature);

  if (!eligibility.allowed) {
    throw new Error(`${eligibility.code}: ${eligibility.reason}`);
  }

  // 3. Verify existing Sign-Off PIN or enroll & verify first-time Approval Code inline (21 CFR §11.200).
  const { pinEnrolledInline } = await verifyOrEnrollSignOffPin(accountId, body);

  return enqueuePart11SignOff({
    accountId,
    issueKey: issueCtx.issueKey,
    issueId: issueCtx.issueId,
    resolvedRole: eligibility.resolvedRole,
    meaningOfSignature,
    sodOverrideApplied: eligibility.sodOverrideApplied,
    pinEnrolledInline,
  });
});

/**
 * Shared gate for **Quarantine** re-scan and clearance: verifies `QA Reviewer` + SoD
 * eligibility for `Quarantine Cleared`, then re-scans the live Jira issue and comments
 * as the caller (`'user'`) via `scrubLiveJiraIssueAndComments`.
 */
async function evaluateAndScrubQuarantineClearance(
  issueKey: string,
  accountId: string,
  permissions: Awaited<ReturnType<typeof getUserJiraPermissions>>
) {
  const signingCtx = await loadIssueSigningContext(issueKey, accountId, permissions);
  const { issueCtx } = signingCtx;
  const eligibility = evaluateIssueEligibility(signingCtx, accountId, 'Quarantine Cleared');

  if (!eligibility.allowed) {
    throw new Error(`${eligibility.code}: ${eligibility.reason}`);
  }

  // Re-scan fails closed if any Jira comment fetch fails or any of the 18 Safe-Harbor rules match.
  const { scrubResult } = await scrubLiveJiraIssueAndComments(issueCtx.issueKey, 'user');
  return { issueCtx, eligibility, scrubResult };
}

/**
 * Dry-run Safe-Harbor re-scan invoked by QA Reviewers before entering their Sign-Off PIN
 * to preview whether any PHI still remains on the quarantined issue or its comments.
 */
resolver.define('rescanIssueForQuarantine', async ({ payload, context }) => {
  const { accountId, permissions } = await assertBrowseAndInit(context);
  const issueKey = resolveIssueKey(payload, context);

  const { issueCtx, scrubResult } = await evaluateAndScrubQuarantineClearance(
    issueKey,
    accountId,
    permissions
  );
  return {
    clean: scrubResult.clean,
    issueKey: issueCtx.issueKey,
    fieldLocations: scrubResult.fieldLocations,
    matchedRuleIds: scrubResult.matchedRuleIds,
    redactedExcerpt: scrubResult.redactedExcerpt,
    hits: scrubResult.hits,
  };
});

/**
 * Atomically re-scans a quarantined Jira issue and, only when HIPAA Safe-Harbor clean,
 * verifies the QA Reviewer's **Sign-Off PIN** and enqueues `Quarantine Cleared`.
 */
resolver.define('rescanAndClearQuarantine', async ({ payload, context }) => {
  const { accountId, permissions } = await assertBrowseAndInit(context);
  const issueKey = resolveIssueKey(payload, context);

  const body = (payload ?? {}) as { pin?: unknown; newPin?: unknown };

  // 1. Re-verify QA Reviewer eligibility and run a fresh Safe-Harbor scan across fields + comments.
  const { issueCtx, eligibility, scrubResult } = await evaluateAndScrubQuarantineClearance(
    issueKey,
    accountId,
    permissions
  );

  // Reject before enrolling or consuming a PIN attempt if PHI still remains on the issue.
  if (!scrubResult.clean) {
    throw new Error(
      `QUARANTINE_PHI_REMAINS: Remaining PHI detected in field_location=[${scrubResult.fieldLocations.join(', ')}] matched_rule_ids=[${scrubResult.matchedRuleIds.join(', ')}].`
    );
  }

  // 2. Verify existing Sign-Off PIN or enroll & verify first-time Approval Code inline, then enqueue `Quarantine Cleared`.
  const { pinEnrolledInline } = await verifyOrEnrollSignOffPin(accountId, body);

  return enqueuePart11SignOff({
    accountId,
    issueKey: issueCtx.issueKey,
    issueId: issueCtx.issueId,
    resolvedRole: eligibility.resolvedRole,
    meaningOfSignature: 'Quarantine Cleared',
    sodOverrideApplied: eligibility.sodOverrideApplied,
    pinEnrolledInline,
  });
});

/**
 * Queries persisted **Teamwork Graph** traceability (`ISSUE_TRACEABILITY`) as the active
 * Jira user (`api.asUser()`) and merges user-context Jira Remote Links / issue links for
 * immediate post-write consistency (ADR-0003).
 */
resolver.define('getIssueTeamworkGraph', async ({ payload, context }) => {
  await assertBrowseAndInit(context);
  const issueKey = resolveIssueKey(payload, context);

  const body = (payload ?? {}) as { first?: unknown; after?: unknown };
  const requestedFirst = typeof body.first === 'number' ? body.first : undefined;
  const after = typeof body.after === 'string' ? body.after : undefined;

  // 1. Fetch Jira issue ID + fallback Remote Links and base URL in parallel.
  const [{ issueId, extraNodes }, baseUrl] = await Promise.all([
    readUserJiraTraceabilityContext(issueKey),
    readUserJiraBaseUrl(),
  ]);

  // 2. Execute the persisted `ISSUE_TRACEABILITY` Teamwork Graph query (`first <= 25`).
  const cloudId = extractCloudIdFromContext(context);
  const twgResult = await executePersistedTeamworkGraphQuery({
    kind: 'ISSUE_TRACEABILITY',
    queryParams: {
      issueKey,
      issueId,
      issueAri: `ari:cloud:jira:${cloudId ?? ''}:issue/${issueId}`,
    },
    first: requestedFirst,
    after,
  });

  // 3. Deduplicate and project external EDC/EHR objects, Jira CAPAs, and Confluence SOPs.
  const viewModel = projectIssueTraceabilityViewModel({
    issueKey,
    nodes: twgResult.nodes,
    extraNodes,
    baseUrl,
  });

  return {
    ...viewModel,
    issueId,
    queryKey: twgResult.queryKey,
    first: twgResult.first,
    twgStatus: twgResult.ok ? 'OK' : 'QUERY_ERROR',
    twgErrors: twgResult.errors,
    pageInfo: twgResult.pageInfo,
  };
});

/** Exported Forge function handler bound to `issuePanelResolverFn` in `manifest.yml`. */
export const issuePanelResolver = resolver.getDefinitions();

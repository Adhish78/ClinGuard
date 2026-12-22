/**
 * Pure 21 CFR Part 11 role, two-step sequence, quarantine/validation gate,
 * stale-Reviewed invalidation, and Segregation of Duties (SoD) policy evaluator.
 *
 * Architecture & Callers:
 * - Deterministic, side-effect-free compliance state machine evaluated identically in
 *   both the synchronous resolver (`issuePanelResolver.ts`) and the serialized async
 *   writer (`part11LedgerConsumer.ts`) so TOCTOU changes between enqueue and commit fail closed.
 * - `signOffViewModel.ts`: imports `Part11SupportedIssueType` to project tracker stages.
 */
import type { MeaningOfSignature, SignerRole } from './ledgerCrypto';

// -----------------------------------------------------------------------------
// Policy Types & Role/Meaning Matrices
// -----------------------------------------------------------------------------

/** Jira issue types governed by ClinGuard 21 CFR Part 11 **Electronic Signatures**. */
export type Part11SupportedIssueType =
  | 'Major CAPA'
  | 'EHR Build Change'
  | 'Protocol Deviation';

/** Canonical `clinguard.issueRole` Jira issue property values. */
export const CLIN_GUARD_ISSUE_ROLES = [
  'MAJOR_CAPA',
  'EHR_BUILD_CHANGE',
  'PROTOCOL_DEVIATION',
] as const;

/** Canonical ClinGuard governed role stored in `clinguard.issueRole`. */
export type ClinGuardIssueRole = (typeof CLIN_GUARD_ISSUE_ROLES)[number];

/** Minimal prior ledger entry projection needed to evaluate cycle freshness and SoD. */
export interface PriorLedgerSummary {
  readonly seqNo: number;
  readonly meaningOfSignature: MeaningOfSignature;
  readonly signerAccountId: string;
  readonly signedAtUtc: string;
}

/** Machine-readable rejection codes returned when a signature request violates policy. */
export type SigningPolicyRejectionCode =
  | 'UNSUPPORTED_ISSUE_TYPE'
  | 'DISALLOWED_MEANING_FOR_ISSUE_TYPE'
  | 'QUARANTINE_LOCKED'
  | 'NON_QUARANTINE_ISSUE'
  | 'EHR_VALIDATION_GATE_ACTIVE'
  | 'ROLE_NOT_AUTHORIZED'
  | 'MISSING_FRESH_REVIEWED'
  | 'ALREADY_SIGNED_IN_CYCLE'
  | 'SOD_REVIEWER_SAME_AS_APPROVER'
  | 'SOD_REPORTER_CANNOT_APPROVE';

/** Complete policy evaluation context gathered from Jira, KVS, and `part11_ledger`. */
export interface SigningEligibilityInput {
  readonly issueType: string;
  readonly issueRole?: unknown;
  readonly labels?: readonly unknown[];
  readonly meaningOfSignature: MeaningOfSignature;
  readonly signerAccountId: string;
  readonly signerRoles: readonly SignerRole[];
  readonly reporterAccountId: string | null;
  readonly quarantined: boolean;
  readonly tstFailed: boolean;
  readonly promotionBlocked: boolean;
  readonly priorIssueEntries: readonly PriorLedgerSummary[];
  readonly latestSupCapaClosedSeqNo: number | null;
  readonly demoSodOverride: boolean;
}

/** Discriminated policy decision indicating resolved signer role and any SoD bypass flags. */
export type SigningEligibilityResult =
  | {
      readonly allowed: true;
      readonly resolvedRole: SignerRole;
      readonly sodOverrideApplied: boolean;
      readonly sodBypassReasons: readonly ('REVIEWER_MATCH' | 'REPORTER_MATCH')[];
    }
  | {
      readonly allowed: false;
      readonly code: SigningPolicyRejectionCode;
      readonly reason: string;
    };

// Precedence-ordered signer roles permitted per Meaning of Signature (QA Reviewer preferred over CRC for Reviewed).
const ALLOWED_ROLES_BY_MEANING: Record<MeaningOfSignature, readonly SignerRole[]> = {
  Reviewed: ['QA Reviewer', 'CRC / Analyst'],
  'CAPA Closed': ['PI / Change Lead'],
  'Approved for Prod EHR': ['PI / Change Lead'],
  'Quarantine Cleared': ['QA Reviewer'],
};

// Closed-set signature meanings allowed for each governed Jira issue type.
const ALLOWED_MEANINGS_BY_ISSUE_TYPE: Record<
  Part11SupportedIssueType,
  readonly MeaningOfSignature[]
> = {
  'Major CAPA': ['Reviewed', 'CAPA Closed', 'Quarantine Cleared'],
  'EHR Build Change': ['Reviewed', 'Approved for Prod EHR', 'Quarantine Cleared'],
  'Protocol Deviation': ['Reviewed', 'Quarantine Cleared'],
};

// -----------------------------------------------------------------------------
// Issue Type, Role & Cycle Freshness Helpers
// -----------------------------------------------------------------------------

const ISSUE_ROLE_TO_SUPPORTED_TYPE: Record<ClinGuardIssueRole, Part11SupportedIssueType> = {
  MAJOR_CAPA: 'Major CAPA',
  EHR_BUILD_CHANGE: 'EHR Build Change',
  PROTOCOL_DEVIATION: 'Protocol Deviation',
};

const SUPPORTED_TYPE_TO_ISSUE_ROLE: Record<Part11SupportedIssueType, ClinGuardIssueRole> = {
  'Major CAPA': 'MAJOR_CAPA',
  'EHR Build Change': 'EHR_BUILD_CHANGE',
  'Protocol Deviation': 'PROTOCOL_DEVIATION',
};

const SUPPORTED_ISSUE_TYPE_ALIASES: Record<string, Part11SupportedIssueType> = {
  'major capa': 'Major CAPA',
  'ehr build change': 'EHR Build Change',
  'protocol deviation': 'Protocol Deviation',
};

const ISSUE_ROLE_ALIASES: Record<string, ClinGuardIssueRole> = {
  MAJOR_CAPA: 'MAJOR_CAPA',
  'MAJOR CAPA': 'MAJOR_CAPA',
  EHR_BUILD_CHANGE: 'EHR_BUILD_CHANGE',
  'EHR BUILD CHANGE': 'EHR_BUILD_CHANGE',
  PROTOCOL_DEVIATION: 'PROTOCOL_DEVIATION',
  'PROTOCOL DEVIATION': 'PROTOCOL_DEVIATION',
};

const LABEL_TO_SUPPORTED_TYPE: readonly (readonly [string, Part11SupportedIssueType])[] = [
  ['clinguard-capa', 'Major CAPA'],
  ['clinguard-ehr-change', 'EHR Build Change'],
  ['clinguard-protocol-deviation', 'Protocol Deviation'],
];

/** Normalizes a Jira issue type name into a supported `Part11SupportedIssueType` or `null`. */
export function normalizeSupportedIssueType(
  rawIssueType: string | null | undefined
): Part11SupportedIssueType | null {
  const trimmed = typeof rawIssueType === 'string' ? rawIssueType.trim().toLowerCase() : '';
  return SUPPORTED_ISSUE_TYPE_ALIASES[trimmed] ?? null;
}

/** Normalizes a `clinguard.issueRole` property value into a canonical `ClinGuardIssueRole` or `null`. */
export function normalizeIssueRole(rawRole: unknown): ClinGuardIssueRole | null {
  const rawString =
    typeof rawRole === 'string'
      ? rawRole
      : rawRole && typeof rawRole === 'object'
        ? ((rawRole as { role?: unknown; value?: unknown }).role ??
          (rawRole as { value?: unknown }).value)
        : null;
  const trimmed = typeof rawString === 'string' ? rawString.trim().toUpperCase() : '';
  return ISSUE_ROLE_ALIASES[trimmed] ?? null;
}

/** Maps a canonical `ClinGuardIssueRole` to its canonical `Part11SupportedIssueType`. */
export function issueRoleToSupportedIssueType(role: ClinGuardIssueRole): Part11SupportedIssueType {
  return ISSUE_ROLE_TO_SUPPORTED_TYPE[role];
}

/** Maps a canonical `Part11SupportedIssueType` to its `clinguard.issueRole` property value. */
export function supportedIssueTypeToIssueRole(
  issueType: Part11SupportedIssueType
): ClinGuardIssueRole {
  return SUPPORTED_TYPE_TO_ISSUE_ROLE[issueType];
}

/** Returns standard (non-quarantine) **Meaning of Signature** actions for a governed issue type. */
export function getStandardMeaningsForIssueType(
  issueType: Part11SupportedIssueType | null
): MeaningOfSignature[] {
  if (!issueType) {
    return [];
  }
  return ALLOWED_MEANINGS_BY_ISSUE_TYPE[issueType].filter(
    (meaning) => meaning !== 'Quarantine Cleared'
  );
}

/**
 * Resolves the canonical ClinGuard governed role in precedence order:
 * 1. `clinguard.issueRole` issue property
 * 2. ClinGuard role labels (`clinguard-capa`, `clinguard-ehr-change`, `clinguard-protocol-deviation`)
 * 3. Native Jira issue-type name (`Major CAPA`, `EHR Build Change`, `Protocol Deviation`)
 */
export function resolveGovernedIssueType(params: {
  readonly issueRole?: unknown;
  readonly labels?: readonly unknown[];
  readonly issueType?: string | null;
}): Part11SupportedIssueType | null {
  const normalizedRole = normalizeIssueRole(params.issueRole);
  if (normalizedRole) {
    return ISSUE_ROLE_TO_SUPPORTED_TYPE[normalizedRole];
  }

  const labelSet = new Set(
    (params.labels ?? [])
      .filter((label): label is string => typeof label === 'string')
      .map((label) => label.trim().toLowerCase())
      .filter(Boolean)
  );
  for (const [label, supportedType] of LABEL_TO_SUPPORTED_TYPE) {
    if (labelSet.has(label)) {
      return supportedType;
    }
  }

  return normalizeSupportedIssueType(params.issueType);
}

/** Picks the highest-precedence role from `signerRoles` authorized for `meaning`. */
export function resolveAuthorizedRoleForMeaning(
  signerRoles: readonly SignerRole[],
  meaning: MeaningOfSignature
): SignerRole | null {
  const accepted = ALLOWED_ROLES_BY_MEANING[meaning];
  for (const role of accepted) {
    if (signerRoles.includes(role)) {
      return role;
    }
  }
  return null;
}

/**
 * Finds the most recent prior entry for `targetMeaning` that remains valid in the
 * current compliance cycle.
 *
 * Cycle invalidation boundaries:
 * - Any `Quarantine Cleared` signature invalidates earlier `Reviewed` / final approvals
 *   on that issue so remediated work items must be re-reviewed before closure.
 * - For `EHR Build Change`, closing a linked `SUP` **Major CAPA** (`latestSupCapaClosedSeqNo`)
 *   invalidates earlier `Reviewed` / `Approved for Prod EHR` rows from prior release cycles.
 */
function getLatestValidEntryInCycle(
  issueType: Part11SupportedIssueType,
  priorIssueEntries: readonly PriorLedgerSummary[],
  targetMeaning: MeaningOfSignature,
  latestSupCapaClosedSeqNo: number | null
): PriorLedgerSummary | null {
  const sorted = [...priorIssueEntries].sort((a, b) => a.seqNo - b.seqNo);
  const latestQuarantineClearedSeq = sorted
    .filter((e) => e.meaningOfSignature === 'Quarantine Cleared')
    .reduce((max, e) => Math.max(max, e.seqNo), 0);

  const latestMatch = [...sorted]
    .reverse()
    .find((e) => e.meaningOfSignature === targetMeaning);

  if (!latestMatch || latestMatch.seqNo <= latestQuarantineClearedSeq) {
    return null;
  }

  if (
    issueType === 'EHR Build Change' &&
    latestSupCapaClosedSeqNo !== null &&
    latestMatch.seqNo <= latestSupCapaClosedSeqNo
  ) {
    return null;
  }

  return latestMatch;
}

/** Returns the latest cycle-fresh `Reviewed` ledger entry, or `null` if missing/invalidated. */
export function getLatestActiveReviewed(
  issueType: Part11SupportedIssueType,
  priorIssueEntries: readonly PriorLedgerSummary[],
  latestSupCapaClosedSeqNo: number | null
): PriorLedgerSummary | null {
  return getLatestValidEntryInCycle(
    issueType,
    priorIssueEntries,
    'Reviewed',
    latestSupCapaClosedSeqNo
  );
}

/**
 * Returns the latest cycle-fresh final approval ledger entry (`CAPA Closed` for
 * `Major CAPA`, `Approved for Prod EHR` for `EHR Build Change`), or `null` if
 * missing/invalidated or for `Protocol Deviation`.
 */
export function getLatestActiveFinalApproval(
  issueType: Part11SupportedIssueType,
  priorIssueEntries: readonly PriorLedgerSummary[],
  latestSupCapaClosedSeqNo: number | null
): PriorLedgerSummary | null {
  if (issueType === 'Protocol Deviation') {
    return null;
  }
  const targetMeaning: MeaningOfSignature =
    issueType === 'Major CAPA' ? 'CAPA Closed' : 'Approved for Prod EHR';
  return getLatestValidEntryInCycle(
    issueType,
    priorIssueEntries,
    targetMeaning,
    latestSupCapaClosedSeqNo
  );
}

/**
 * Returns `true` when `Major CAPA` (`CAPA Closed`) or `EHR Build Change` (`Approved for Prod EHR`)
 * already has an active final approval in the current compliance cycle.
 */
export function hasActiveFinalApproval(
  issueType: Part11SupportedIssueType,
  priorIssueEntries: readonly PriorLedgerSummary[],
  latestSupCapaClosedSeqNo: number | null
): boolean {
  return Boolean(
    getLatestActiveFinalApproval(
      issueType,
      priorIssueEntries,
      latestSupCapaClosedSeqNo
    )
  );
}

// -----------------------------------------------------------------------------
// Main Policy Gate
// -----------------------------------------------------------------------------

/**
 * Evaluates whether `signerAccountId` may execute `meaningOfSignature` on the target issue.
 *
 * Enforces gates in fail-closed order:
 * 1. Supported issue type & allowed **Meaning of Signature**.
 * 2. **Quarantine** lock (only `Quarantine Cleared` allowed while quarantined).
 * 3. Role authorization (`ALLOWED_ROLES_BY_MEANING`).
 * 4. **EHR Build Validation** release gate (`tst-failed` / `promotion-blocked`).
 * 5. Two-step cycle ordering (fresh `Reviewed` required before closure/release; no duplicate final sign-off).
 * 6. **Segregation of Duties (SoD)** (reviewer != approver, reporter != approver/quarantine clearer, unless Demo SoD Override is enabled).
 */
export function evaluateSigningEligibility(
  input: SigningEligibilityInput
): SigningEligibilityResult {
  // Gate 1: Supported governed role (`clinguard.issueRole` -> labels -> native issue type) and allowed Meaning of Signature.
  const issueType = resolveGovernedIssueType({
    issueRole: input.issueRole,
    labels: input.labels,
    issueType: input.issueType,
  });
  if (!issueType) {
    return {
      allowed: false,
      code: 'UNSUPPORTED_ISSUE_TYPE',
      reason: `Issue type "${input.issueType}" does not support 21 CFR Part 11 Electronic Signatures.`,
    };
  }

  if (!ALLOWED_MEANINGS_BY_ISSUE_TYPE[issueType].includes(input.meaningOfSignature)) {
    return {
      allowed: false,
      code: 'DISALLOWED_MEANING_FOR_ISSUE_TYPE',
      reason: `Meaning of Signature "${input.meaningOfSignature}" is not permitted for ${issueType}.`,
    };
  }

  // Gate 2: Quarantine mutual exclusion — quarantined items only accept Quarantine Cleared.
  if (input.meaningOfSignature === 'Quarantine Cleared') {
    if (!input.quarantined) {
      return {
        allowed: false,
        code: 'NON_QUARANTINE_ISSUE',
        reason: 'Quarantine Cleared is only valid while the issue is actively quarantined.',
      };
    }
  } else if (input.quarantined) {
    return {
      allowed: false,
      code: 'QUARANTINE_LOCKED',
      reason:
        'Issue is in PHI Quarantine. Only Quarantine Cleared by an authorized QA Reviewer is permitted after remediation.',
    };
  }

  // Gate 3: Signer must hold at least one authorized ClinGuard role for the requested meaning.
  const resolvedRole = resolveAuthorizedRoleForMeaning(
    input.signerRoles,
    input.meaningOfSignature
  );
  if (!resolvedRole) {
    return {
      allowed: false,
      code: 'ROLE_NOT_AUTHORIZED',
      reason: `User lacks an authorized ClinGuard role for "${input.meaningOfSignature}".`,
    };
  }

  // Gate 4: Block production EHR release approval while TST or SUP validation gates are active.
  if (
    issueType === 'EHR Build Change' &&
    input.meaningOfSignature === 'Approved for Prod EHR' &&
    (input.tstFailed || input.promotionBlocked)
  ) {
    const activeFlags = [
      input.tstFailed ? 'tst-failed' : null,
      input.promotionBlocked ? 'promotion-blocked' : null,
    ]
      .filter(Boolean)
      .join(', ');
    return {
      allowed: false,
      code: 'EHR_VALIDATION_GATE_ACTIVE',
      reason: `Approved for Prod EHR is blocked while active EHR gate flags remain: ${activeFlags}.`,
    };
  }

  // Gate 5: Final closure/release requires a fresh Reviewed signature and no prior final sign-off in this cycle.
  const isFinalClosureOrRelease =
    input.meaningOfSignature === 'CAPA Closed' ||
    input.meaningOfSignature === 'Approved for Prod EHR';

  let activeReviewed: PriorLedgerSummary | null = null;
  if (isFinalClosureOrRelease) {
    if (
      hasActiveFinalApproval(
        issueType,
        input.priorIssueEntries,
        input.latestSupCapaClosedSeqNo
      )
    ) {
      return {
        allowed: false,
        code: 'ALREADY_SIGNED_IN_CYCLE',
        reason: `${input.meaningOfSignature} has already been recorded for the current compliance cycle.`,
      };
    }

    activeReviewed = getLatestActiveReviewed(
      issueType,
      input.priorIssueEntries,
      input.latestSupCapaClosedSeqNo
    );
    if (!activeReviewed) {
      return {
        allowed: false,
        code: 'MISSING_FRESH_REVIEWED',
        reason:
          'A fresh Reviewed Electronic Signature (recorded after any Quarantine Cleared or SUP CAPA Closed) is required first.',
      };
    }
  }

  // Gate 6: Enforce Segregation of Duties (SoD) or record explicit Demo SoD Override bypass reasons.
  const sodBypassReasons: ('REVIEWER_MATCH' | 'REPORTER_MATCH')[] = [];
  if (
    isFinalClosureOrRelease &&
    activeReviewed &&
    activeReviewed.signerAccountId === input.signerAccountId
  ) {
    if (!input.demoSodOverride) {
      return {
        allowed: false,
        code: 'SOD_REVIEWER_SAME_AS_APPROVER',
        reason: `Segregation of Duties (SoD): the Reviewed signer cannot execute ${input.meaningOfSignature} on the same issue.`,
      };
    }
    sodBypassReasons.push('REVIEWER_MATCH');
  }

  if (
    (isFinalClosureOrRelease || input.meaningOfSignature === 'Quarantine Cleared') &&
    input.reporterAccountId &&
    input.reporterAccountId === input.signerAccountId
  ) {
    if (!input.demoSodOverride) {
      return {
        allowed: false,
        code: 'SOD_REPORTER_CANNOT_APPROVE',
        reason: `Segregation of Duties (SoD): the Jira issue reporter cannot execute ${input.meaningOfSignature}.`,
      };
    }
    sodBypassReasons.push('REPORTER_MATCH');
  }

  return {
    allowed: true,
    resolvedRole,
    sodOverrideApplied: sodBypassReasons.length > 0,
    sodBypassReasons,
  };
}

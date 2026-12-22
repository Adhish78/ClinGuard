/**
 * `verify-part11-chain` (`GET`) Rovo Agent & MCP action handler.
 *
 * Architecture & Callers:
 * - Exported via `src/index.ts` as `verifyPart11Chain` and bound in `manifest.yml`
 *   to `verifyPart11ChainFn` for `clinguard-qa-officer` and `clinguard-mcp`.
 * - Delegates full installation-wide or issue-scoped SHA-256 verification to
 *   `verifyPart11ChainIntegrity` (which walks `part11_ledger` in `ORDER BY seq_no ASC`
 *   batches of 500 and detects post-sign-off Jira snapshot drift via `api.asUser()`).
 * - Ignores contextual `issueKey` when `scope === 'GLOBAL'` and bounds recent
 *   signatures to 10 entries inside a <= 256 KB envelope.
 */
import { listRecentLedgerEntries } from '../db/part11LedgerRepo';
import { normalizeNonEmptyString } from '../escalation/escalationPolicy';
import {
  verifyPart11ChainIntegrity,
  type ChainVerificationScope,
  type ChainVerificationStatus,
  type LedgerTamperDetail,
} from '../part11/chainVerifier';
import { readLiveJiraIssueContext } from '../part11/jiraSnapshot';
import {
  errorEnvelope,
  extractIssueKeyFromPayloadOrContext,
  okEnvelope,
  requireRovoAuthorizedUser,
  type RovoActionEnvelope,
} from './rovoEnvelope';

/** Input payload for `verify-part11-chain`. */
export interface VerifyPart11ChainActionPayload {
  readonly scope?: unknown;
  readonly issueKey?: unknown;
  readonly context?: unknown;
}

/** Compact summary of an **Electronic Signature** row returned in `recentSignatures`. */
export interface RecentLedgerSignatureSummary {
  readonly seqNo: number;
  readonly issueKey: string;
  readonly signerDisplayName: string;
  readonly signerRole: string;
  readonly meaningOfSignature: string;
  readonly signedAtUtc: string;
  readonly sodOverride: boolean;
  readonly jiraSyncStatus: string;
}

/** Bounded verification report returned by `verifyPart11ChainAction`. */
export interface VerifyPart11ChainActionData extends Record<string, unknown> {
  readonly chainStatus: ChainVerificationStatus;
  readonly scope: ChainVerificationScope;
  readonly issueKey: string | null;
  readonly batchesScanned: number;
  readonly totalEntriesChecked: number;
  readonly issueEntriesChecked: number;
  readonly firstMismatchSeqNo: number | null;
  readonly tamperDetail: LedgerTamperDetail | null;
  readonly postSignModified: boolean;
  readonly changedFields: readonly string[];
  readonly expectedSnapshotDigest: string | null;
  readonly liveSnapshotDigest: string | null;
  readonly quarantined: boolean;
  readonly sodOverrideCount: number;
  readonly globalSodOverrideCount: number;
  readonly checkedAtUtc: string;
  readonly recentSignatures: readonly RecentLedgerSignatureSummary[];
}

/**
 * Verifies the 21 CFR Part 11 SHA-256 `part11_ledger` hash chain and, for `ISSUE`
 * scope, checks whether the Jira issue was mutated after its latest signature.
 */
export async function verifyPart11ChainAction(
  payload: VerifyPart11ChainActionPayload | undefined,
  context: Record<string, unknown> | undefined
): Promise<RovoActionEnvelope<VerifyPart11ChainActionData>> {
  const rawScope = normalizeNonEmptyString(payload?.scope)?.toUpperCase();
  const explicitScope: ChainVerificationScope | undefined =
    rawScope === 'GLOBAL' ? 'GLOBAL' : rawScope === 'ISSUE' ? 'ISSUE' : undefined;

  // When scope is explicitly GLOBAL, intentionally ignore any active Jira issue context
  // so Rovo prompts on an issue page can still inspect the installation-wide chain.
  const resolved =
    explicitScope !== 'GLOBAL'
      ? extractIssueKeyFromPayloadOrContext(
          payload as Record<string, unknown> | undefined,
          context
        )
      : null;

  // 1. Authenticate caller and enforce BROWSE_PROJECTS before querying part11_ledger.
  const auth = await requireRovoAuthorizedUser(context, {
    issueKey: resolved && resolved.valid ? resolved.issueKey : null,
  });
  if (!auth.ok) {
    return auth.envelope;
  }

  // 2. Validate explicit scope and issueKey requirements.
  if (rawScope && rawScope !== 'GLOBAL' && rawScope !== 'ISSUE') {
    return errorEnvelope(
      'INVALID_INPUT',
      `Invalid scope "${rawScope}". Expected GLOBAL or ISSUE.`,
      'Provide scope as GLOBAL or ISSUE (or omit scope to infer from issueKey).'
    );
  }

  let targetIssueKey: string | null = null;
  if (explicitScope !== 'GLOBAL' && resolved) {
    if (resolved.provided && !resolved.valid) {
      return errorEnvelope(
        'INVALID_INPUT',
        'Invalid Jira issueKey format.',
        'Provide a valid Jira issue key such as CLIN-101.'
      );
    }
    targetIssueKey = resolved.issueKey;
  }

  if (explicitScope === 'ISSUE' && !targetIssueKey) {
    return errorEnvelope(
      'INVALID_INPUT',
      'issueKey is required when scope is ISSUE.',
      'Supply an issueKey (or invoke from a Jira issue context) or use scope GLOBAL.'
    );
  }

  // Default to ISSUE scope when an issueKey is available (explicit or contextual), else GLOBAL.
  const effectiveScope: ChainVerificationScope =
    explicitScope ?? (targetIssueKey ? 'ISSUE' : 'GLOBAL');

  // 3. For ISSUE scope, confirm user-context Jira access and capture Quarantine status cleanly.
  let quarantined = false;
  if (effectiveScope === 'ISSUE' && targetIssueKey) {
    try {
      const liveCtx = await readLiveJiraIssueContext(targetIssueKey, 'user');
      quarantined = liveCtx.quarantined;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.startsWith('ISSUE_NOT_ACCESSIBLE')) {
        return errorEnvelope(
          'NOT_FOUND',
          `Jira issue ${targetIssueKey} could not be accessed.`,
          'Verify the issue key exists and your Jira account has permission to view it.'
        );
      }
      throw error;
    }
  }

  // 4. Execute batched SHA-256 chain verification and fetch the 10 newest relevant signatures.
  const verification = await verifyPart11ChainIntegrity({
    scope: effectiveScope,
    issueKey: effectiveScope === 'GLOBAL' ? null : targetIssueKey,
    actor: 'user',
  });

  const recentEntries = await listRecentLedgerEntries(
    effectiveScope === 'GLOBAL' ? null : targetIssueKey,
    10
  );

  const recentSignatures: RecentLedgerSignatureSummary[] = recentEntries.map((entry) => ({
    seqNo: entry.seqNo,
    issueKey: entry.issueKey,
    signerDisplayName: entry.signerDisplayName,
    signerRole: entry.signerRole,
    meaningOfSignature: entry.meaningOfSignature,
    signedAtUtc: entry.signedAtUtc,
    sodOverride: entry.sodOverride,
    jiraSyncStatus: entry.jiraSyncStatus,
  }));

  // 5. Return the bounded verification report inside the uniform Rovo/MCP envelope.
  return okEnvelope({
    chainStatus: verification.status,
    scope: verification.scope,
    issueKey: verification.issueKey,
    batchesScanned: verification.batchesScanned,
    totalEntriesChecked: verification.totalEntriesChecked,
    issueEntriesChecked: verification.issueEntriesChecked,
    firstMismatchSeqNo: verification.firstMismatchSeqNo,
    tamperDetail: verification.tamperDetail,
    postSignModified: verification.postSignModified,
    changedFields: verification.changedFields,
    expectedSnapshotDigest: verification.expectedSnapshotDigest,
    liveSnapshotDigest: verification.liveSnapshotDigest,
    quarantined,
    sodOverrideCount: verification.sodOverrideCount,
    globalSodOverrideCount: verification.globalSodOverrideCount,
    checkedAtUtc: verification.checkedAtUtc,
    recentSignatures,
  });
}

/**
 * Global SHA-256 chain tamper detector and issue-scoped post-sign-off Jira drift verifier
 * for 21 CFR Part 11 `part11_ledger`.
 *
 * Architecture & Callers:
 * - Walks the installation-wide `part11_ledger` chain (ADR-0001) in 5 MB-safe batches
 *   (`PART11_LEDGER_BATCH_SIZE`) verifying contiguous `seq_no`, `prev_hash` linkage from
 *   genesis (`'0'.repeat(64)`), and recomputed `entry_hash`.
 * - In `'ISSUE'` scope, also compares the latest signed `new_value_digest` against a fresh
 *   `IssueCanonicalSnapshot` of the live Jira issue to catch post-sign-off edits (`POST_SIGN_MODIFICATION_DETECTED`).
 * - `issuePanelResolver.ts`: runs issue-scoped verification on the Part 11 Verify / Ledger tab.
 * - `verifyPart11ChainAction.ts`: exposes global or issue-scoped verification to Rovo / MCP.
 */
import {
  listLedgerEntriesBatch,
  PART11_LEDGER_BATCH_SIZE,
  type Part11LedgerEntry,
} from '../db/part11LedgerRepo';
import { normalizeNonEmptyString } from '../escalation/escalationPolicy';
import { buildCanonicalSnapshotFromContext, readLiveJiraIssueContext } from './jiraSnapshot';
import {
  computeLedgerEntryHash,
  computeSnapshotDigest,
  GENESIS_PREV_HASH,
  LEDGER_HASH_SCHEMA_VERSION,
  type IssueCanonicalSnapshot,
} from './ledgerCrypto';

// -----------------------------------------------------------------------------
// Verification Status & Result Types
// -----------------------------------------------------------------------------

/** Verification mode: full installation ledger only (`GLOBAL`) or ledger + live Jira drift (`ISSUE`). */
export type ChainVerificationScope = 'GLOBAL' | 'ISSUE';

/** Overall integrity verdict returned by `verifyPart11ChainIntegrity`. */
export type ChainVerificationStatus =
  | 'CHAIN_VALID'
  | 'LEDGER_TAMPER_DETECTED'
  | 'POST_SIGN_MODIFICATION_DETECTED';

/** Specific cryptographic or sequence invariant violated on a tampered ledger row. */
export type LedgerTamperReason =
  | 'SEQ_GAP'
  | 'GENESIS_PREV_HASH_MISMATCH'
  | 'PREV_HASH_MISMATCH'
  | 'ENTRY_HASH_MISMATCH';

/** Diagnostic record pinpointing the first failing row in `part11_ledger`. */
export interface LedgerTamperDetail {
  readonly seqNo: number;
  readonly entryId: string;
  readonly issueKey: string;
  readonly reason: LedgerTamperReason;
  readonly expected: string | number;
  readonly actual: string | number;
}

/** Complete audit-ready output of a Part 11 chain and snapshot verification run. */
export interface Part11ChainVerificationResult {
  readonly status: ChainVerificationStatus;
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
  readonly sodOverrideCount: number;
  readonly globalSodOverrideCount: number;
  readonly checkedAtUtc: string;
}

// -----------------------------------------------------------------------------
// Snapshot Diff & Result Builder Helpers
// -----------------------------------------------------------------------------

/**
 * Compares the signed `snapshot_json` against the live Jira canonical snapshot
 * to surface human-readable changed field names (without exposing free text).
 */
function diffCanonicalSnapshots(
  signedSnapshot: IssueCanonicalSnapshot | null,
  liveSnapshot: IssueCanonicalSnapshot
): string[] {
  if (!signedSnapshot) {
    return ['snapshot'];
  }
  const changed: string[] = [];
  if (signedSnapshot.issueType !== liveSnapshot.issueType) {
    changed.push('issueType');
  }
  if (signedSnapshot.status !== liveSnapshot.status) {
    changed.push('status');
  }
  if (signedSnapshot.summarySha256 !== liveSnapshot.summarySha256) {
    changed.push('summary');
  }
  if (signedSnapshot.descriptionSha256 !== liveSnapshot.descriptionSha256) {
    changed.push('description');
  }
  const prevSop = signedSnapshot.sopRef
    ? `${signedSnapshot.sopRef.sopCode}:${signedSnapshot.sopRef.sopVersion}`
    : null;
  const nextSop = liveSnapshot.sopRef
    ? `${liveSnapshot.sopRef.sopCode}:${liveSnapshot.sopRef.sopVersion}`
    : null;
  if (prevSop !== nextSop) {
    changed.push('sopRef');
  }
  if (signedSnapshot.quarantined !== liveSnapshot.quarantined) {
    changed.push('quarantined');
  }
  if (
    signedSnapshot.validationStatus?.tstFailed !== liveSnapshot.validationStatus.tstFailed ||
    signedSnapshot.validationStatus?.promotionBlocked !==
      liveSnapshot.validationStatus.promotionBlocked
  ) {
    changed.push('validationStatus');
  }
  if (signedSnapshot.priorSignatureCount !== liveSnapshot.priorSignatureCount) {
    changed.push('priorSignatureCount');
  }
  return changed;
}

/** Safely parses `part11_ledger.snapshot_json` for field-level drift reporting. */
function parseSnapshotJson(raw: string): IssueCanonicalSnapshot | null {
  try {
    const parsed = JSON.parse(raw) as IssueCanonicalSnapshot;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Normalizes optional fields on `Part11ChainVerificationResult`. */
function buildVerificationResult(params: {
  readonly status: ChainVerificationStatus;
  readonly scope: ChainVerificationScope;
  readonly issueKey: string | null;
  readonly batchesScanned: number;
  readonly totalEntriesChecked: number;
  readonly issueEntriesChecked: number;
  readonly sodOverrideCount: number;
  readonly globalSodOverrideCount: number;
  readonly checkedAtUtc: string;
  readonly tamperDetail?: LedgerTamperDetail | null;
  readonly postSignModified?: boolean;
  readonly changedFields?: readonly string[];
  readonly expectedSnapshotDigest?: string | null;
  readonly liveSnapshotDigest?: string | null;
}): Part11ChainVerificationResult {
  const tamperDetail = params.tamperDetail ?? null;
  return {
    status: params.status,
    scope: params.scope,
    issueKey: params.issueKey,
    batchesScanned: params.batchesScanned,
    totalEntriesChecked: params.totalEntriesChecked,
    issueEntriesChecked: params.issueEntriesChecked,
    firstMismatchSeqNo: tamperDetail?.seqNo ?? null,
    tamperDetail,
    postSignModified: params.postSignModified ?? false,
    changedFields: params.changedFields ?? [],
    expectedSnapshotDigest: params.expectedSnapshotDigest ?? null,
    liveSnapshotDigest: params.liveSnapshotDigest ?? null,
    sodOverrideCount: params.sodOverrideCount,
    globalSodOverrideCount: params.globalSodOverrideCount,
    checkedAtUtc: params.checkedAtUtc,
  };
}

// -----------------------------------------------------------------------------
// Main Verification Routine
// -----------------------------------------------------------------------------

/**
 * Verifies the full installation-wide `part11_ledger` SHA-256 chain and, when
 * `scope` resolves to `'ISSUE'`, checks the target Jira issue for post-sign-off drift.
 *
 * Continues scanning remaining batches even after capturing the first `tamperDetail`
 * so `totalEntriesChecked`, `issueEntriesChecked`, and `sodOverrideCount` remain accurate.
 */
export async function verifyPart11ChainIntegrity(params: {
  readonly scope?: ChainVerificationScope;
  readonly issueKey?: string | null;
  readonly actor?: 'user' | 'app';
  readonly batchSize?: number;
}): Promise<Part11ChainVerificationResult> {
  const checkedAtUtc = new Date().toISOString();
  const batchSize = params.batchSize ?? PART11_LEDGER_BATCH_SIZE;

  // Explicit GLOBAL scope ignores any contextual issueKey supplied by Rovo/UI callers.
  const scopedIssueKey =
    params.scope === 'GLOBAL' ? null : normalizeNonEmptyString(params.issueKey);
  const effectiveScope: ChainVerificationScope = scopedIssueKey ? 'ISSUE' : 'GLOBAL';

  let cursorSeqNo = 0;
  let expectedSeqNo = 1;
  let expectedPrevHash = GENESIS_PREV_HASH;
  let batchesScanned = 0;
  let totalEntriesChecked = 0;
  let issueEntriesChecked = 0;
  let issueSodOverrideCount = 0;
  let globalSodOverrideCount = 0;
  let latestIssueEntry: Part11LedgerEntry | null = null;
  let tamperDetail: LedgerTamperDetail | null = null;

  // Phase 1: Stream all ledger rows in ascending `seq_no` batches (`seq_no > cursorSeqNo`).
  while (true) {
    const batch = await listLedgerEntriesBatch(cursorSeqNo, batchSize);
    if (batch.length === 0) {
      break;
    }
    batchesScanned += 1;

    for (const entry of batch) {
      totalEntriesChecked += 1;
      if (entry.sodOverride) {
        globalSodOverrideCount += 1;
      }
      if (scopedIssueKey && entry.issueKey === scopedIssueKey) {
        issueEntriesChecked += 1;
        latestIssueEntry = entry;
        if (entry.sodOverride) {
          issueSodOverrideCount += 1;
        }
      }

      // Check sequence continuity, prev_hash chain link, and recomputed SHA-256 entry_hash.
      if (!tamperDetail) {
        if (entry.seqNo !== expectedSeqNo) {
          tamperDetail = {
            seqNo: entry.seqNo,
            entryId: entry.id,
            issueKey: entry.issueKey,
            reason: 'SEQ_GAP',
            expected: expectedSeqNo,
            actual: entry.seqNo,
          };
        } else if (entry.prevHash !== expectedPrevHash) {
          tamperDetail = {
            seqNo: entry.seqNo,
            entryId: entry.id,
            issueKey: entry.issueKey,
            reason:
              expectedSeqNo === 1 ? 'GENESIS_PREV_HASH_MISMATCH' : 'PREV_HASH_MISMATCH',
            expected: expectedPrevHash,
            actual: entry.prevHash,
          };
        } else {
          const recomputedHash = computeLedgerEntryHash({
            schemaVersion: LEDGER_HASH_SCHEMA_VERSION,
            seqNo: entry.seqNo,
            prevHash: entry.prevHash,
            issueKey: entry.issueKey,
            signerAccountId: entry.signerAccountId,
            signerDisplayName: entry.signerDisplayName,
            signerRole: entry.signerRole,
            meaningOfSignature: entry.meaningOfSignature,
            signedAtUtc: entry.signedAtUtc,
            oldValueDigest: entry.oldValueDigest,
            newValueDigest: entry.newValueDigest,
            sodOverride: entry.sodOverride,
          });
          if (recomputedHash !== entry.entryHash) {
            tamperDetail = {
              seqNo: entry.seqNo,
              entryId: entry.id,
              issueKey: entry.issueKey,
              reason: 'ENTRY_HASH_MISMATCH',
              expected: recomputedHash,
              actual: entry.entryHash,
            };
          }
        }
      }

      expectedSeqNo = entry.seqNo + 1;
      expectedPrevHash = entry.entryHash;
      cursorSeqNo = entry.seqNo;
    }

    if (batch.length < batchSize) {
      break;
    }
  }

  const baseStats = {
    scope: effectiveScope,
    issueKey: scopedIssueKey,
    batchesScanned,
    totalEntriesChecked,
    issueEntriesChecked,
    sodOverrideCount:
      effectiveScope === 'ISSUE' ? issueSodOverrideCount : globalSodOverrideCount,
    globalSodOverrideCount,
    checkedAtUtc,
  };

  // Ledger tampering takes precedence over live Jira drift checks.
  if (tamperDetail) {
    return buildVerificationResult({
      ...baseStats,
      status: 'LEDGER_TAMPER_DETECTED',
      tamperDetail,
    });
  }

  // Phase 2: In ISSUE scope with at least one signature, compare live Jira state vs. latest new_value_digest.
  if (effectiveScope === 'ISSUE' && scopedIssueKey && latestIssueEntry) {
    const liveCtx = await readLiveJiraIssueContext(scopedIssueKey, params.actor ?? 'user');
    const liveSnapshot = buildCanonicalSnapshotFromContext(liveCtx, issueEntriesChecked);
    const liveSnapshotDigest = computeSnapshotDigest(liveSnapshot);
    const expectedSnapshotDigest = latestIssueEntry.newValueDigest;

    if (liveSnapshotDigest !== expectedSnapshotDigest) {
      const signedSnapshot = parseSnapshotJson(latestIssueEntry.snapshotJson);
      return buildVerificationResult({
        ...baseStats,
        status: 'POST_SIGN_MODIFICATION_DETECTED',
        postSignModified: true,
        changedFields: diffCanonicalSnapshots(signedSnapshot, liveSnapshot),
        expectedSnapshotDigest,
        liveSnapshotDigest,
      });
    }

    return buildVerificationResult({
      ...baseStats,
      status: 'CHAIN_VALID',
      expectedSnapshotDigest,
      liveSnapshotDigest,
    });
  }

  return buildVerificationResult({
    ...baseStats,
    status: 'CHAIN_VALID',
  });
}

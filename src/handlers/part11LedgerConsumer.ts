/**
 * `@forge/events` single-writer consumer for `part11-ledger-queue` (`part11LedgerConsumerFn`
 * in `manifest.yml`, 900s timeout, `concurrency: { key: 'part11-ledger-global', limit: 1 }`).
 *
 * Architecture & Callers:
 * - Implements ADR-0001: `../resolvers/issuePanelResolver` verifies session identity,
 *   compliance roles, **Segregation of Duties (SoD)**, and **Sign-Off PIN** synchronously, then
 *   enqueues `Part11LedgerQueueMessage` here so all `part11_ledger` appends serialize cleanly
 *   without SQL transactions.
 * - Re-validates live preconditions under the single-writer lock, re-scrubs live Jira content
 *   for `Quarantine Cleared`, appends the SHA-256 hash-chained **Electronic Signature** row,
 *   executes post-sign-off Jira transitions/hold-clearing/re-enqueue, and publishes
 *   `SIGN_OFF_RECORDED` / `SIGN_OFF_REJECTED` via `@forge/realtime` `publishGlobal()` (ADR-0002).
 * - Covered by `tests/integration/part11LedgerConsumer.test.ts` and
 *   `tests/integration/issuePanelSignOff.test.ts`.
 */
import api, { route } from '@forge/api';
import { randomUUID } from 'node:crypto';
import type { AsyncEvent } from '@forge/events';
import {
  getDemoSodOverride,
  resolveUserComplianceRolesAsApp,
} from '../auth/part11RoleAuth';
import {
  getLatestLedgerHead,
  getLatestSupCapaClosedSeqForChange,
  getLedgerEntryByRequestId,
  insertLedgerEntry,
  listLedgerEntriesByIssue,
  markLedgerEntrySynced,
  type Part11LedgerEntry,
} from '../db/part11LedgerRepo';
import { executeQuery } from '../db/sqlClient';
import { publishZeroPhiRealtimeNotification } from '../digests/digestPublisher';
import {
  PROTOCOL_DEVIATION_ISSUE_TYPE,
  syncCapaClosedInJira,
} from '../escalation/jiraEscalationClient';
import {
  buildCanonicalSnapshotFromContext,
  readLiveJiraIssueContext,
  type LiveJiraIssueSnapshotContext,
} from '../part11/jiraSnapshot';
import {
  computeLedgerEntryHash,
  computeSnapshotDigest,
  GENESIS_PREV_HASH,
  LEDGER_HASH_SCHEMA_VERSION,
} from '../part11/ledgerCrypto';
import {
  evaluateSigningEligibility,
  resolveGovernedIssueType,
} from '../part11/signingPolicy';
import {
  clearJiraQuarantine,
  scrubLiveJiraIssueAndComments,
} from '../privacy/jiraQuarantineClient';
import type { Part11LedgerQueueMessage } from '../resolvers/issuePanelResolver';
import { enqueueJiraDeviationIfEligible } from './jiraIssueTrigger';

/**
 * `@forge/events` single-writer consumer for `part11-ledger-queue`
 * (`concurrency: { key: 'part11-ledger-global', limit: 1 }`).
 * Performs idempotent `request_id` checks, live precondition re-validation,
 * SHA-256 hash-chained `part11_ledger` insertion, Jira transition/hold sync,
 * and `@forge/realtime` confirmation/rejection publication.
 */

// -----------------------------------------------------------------------------
// Consumer Outcome Contracts
// -----------------------------------------------------------------------------

/** Structured outcome returned by `part11LedgerConsumer` for idempotency, rejection, and test verification. */
export interface Part11ConsumerResult {
  readonly ok: boolean;
  readonly status: 'RECORDED' | 'DEDUPLICATED' | 'RESUMED_SYNC' | 'REJECTED' | 'IGNORED';
  readonly requestId?: string;
  readonly seqNo?: number;
  readonly entryHash?: string;
  readonly code?: string;
  readonly reason?: string;
}

// -----------------------------------------------------------------------------
// Post-Sign-Off Jira Synchronization & Realtime Helpers
// -----------------------------------------------------------------------------

/**
 * Collects all **EHR Build Change** issue keys blocked by a **Major CAPA**, combining
 * Jira issue properties/links with `deviation_events` SQL rows (`source_system = 'EHR'`).
 */
async function collectLinkedEhrKeysForCapa(
  issueCtx: LiveJiraIssueSnapshotContext
): Promise<string[]> {
  const keys = new Set<string>(issueCtx.linkedBlockedEhrKeys);
  try {
    // Query SQL as a secondary source in case a Jira issue link was manually removed or incomplete.
    const rows = await executeQuery<{ jira_issue_key: string | null }>(
      `SELECT jira_issue_key FROM deviation_events WHERE source_system = ? AND escalated_capa_key = ?`,
      ['EHR', issueCtx.issueKey]
    );
    for (const row of rows) {
      if (typeof row.jira_issue_key === 'string' && row.jira_issue_key.trim()) {
        keys.add(row.jira_issue_key.trim());
      }
    }
  } catch {
    // Fall back to Jira issue properties/links already collected in issueCtx
  }
  return Array.from(keys);
}

/**
 * Applies Jira-side workflow effects after a `part11_ledger` row is durably inserted,
 * then marks `jira_sync_status = 'SYNCED'` so retries resume safely without double-inserting:
 * - `CAPA Closed`: transitions the **Major CAPA** to Done, clears unsigned-closure markers,
 *   and releases `promotion-blocked` holds on linked **EHR Build Change** work items.
 * - `Quarantine Cleared`: restores security level / clears Quarantine markers and re-enqueues
 *   the cleared **Protocol Deviation** onto `escalation-queue`.
 */
async function executePostSignOffJiraSync(
  entry: Part11LedgerEntry,
  issueCtx?: LiveJiraIssueSnapshotContext
): Promise<void> {
  if (entry.meaningOfSignature === 'CAPA Closed') {
    const ctx = issueCtx ?? (await readLiveJiraIssueContext(entry.issueKey, 'app'));
    const linkedEhrKeys = await collectLinkedEhrKeysForCapa(ctx);
    await syncCapaClosedInJira({
      capaKey: entry.issueKey,
      linkedEhrKeys,
      signedAtUtc: entry.signedAtUtc,
    });
  } else if (entry.meaningOfSignature === 'Quarantine Cleared') {
    await clearJiraQuarantine({
      issueKey: entry.issueKey,
      clearedByAccountId: entry.signerAccountId,
      clearedLedgerId: entry.id,
      signedAtUtc: entry.signedAtUtc,
    });

    // Re-evaluate a cleared Protocol Deviation so valid clinical deviations rejoin escalation.
    const ctx = issueCtx ?? (await readLiveJiraIssueContext(entry.issueKey, 'app'));
    if (ctx.issueType.toLowerCase() === PROTOCOL_DEVIATION_ISSUE_TYPE.toLowerCase()) {
      const issueRes = await api.asApp().requestJira(route`/rest/api/3/issue/${entry.issueKey}`);
      if (issueRes.ok) {
        const liveIssue = (await issueRes.json()) as {
          id?: string;
          key?: string;
          fields?: Record<string, unknown>;
        };
        await enqueueJiraDeviationIfEligible({
          id: liveIssue.id ?? entry.issueId,
          key: liveIssue.key ?? entry.issueKey,
          fields: liveIssue.fields ?? {},
        });
      }
    }
  }

  // Flip `jira_sync_status` to `'SYNCED'` only after all Jira side effects finish.
  await markLedgerEntrySynced(entry.id);
}

/**
 * Publishes an allowlisted, Zero-PHI sign-off confirmation or rejection notice over
 * `@forge/realtime` `publishGlobal()` (`GENERAL` scope, required inside async `@forge/events`
 * consumers per ADR-0002).
 */
async function emitSignOffRealtime(params: {
  readonly eventType: 'SIGN_OFF_RECORDED' | 'SIGN_OFF_REJECTED';
  readonly issueKey: string;
  readonly meaningOfSignature: string;
  readonly detailCode: string;
  readonly createdAtUtc: string;
}): Promise<void> {
  await publishZeroPhiRealtimeNotification({
    eventType: params.eventType,
    visibilityScope: 'GENERAL',
    issueKey: params.issueKey,
    thresholdTrigger: params.meaningOfSignature,
    actionRequired: params.detailCode,
    createdAtUtc: params.createdAtUtc,
  });
}

// -----------------------------------------------------------------------------
// Single-Writer Ledger Consumer Entrypoint
// -----------------------------------------------------------------------------

/**
 * Serialized queue consumer appending **Electronic Signature** records to `part11_ledger`.
 * Enforces idempotency via `requestId`, live compliance eligibility, Safe-Harbor clearance
 * checks, hash-chain continuity (`seqNo`, `prevHash` -> `entryHash`), and post-commit Jira sync.
 */
export async function part11LedgerConsumer(
  event: AsyncEvent<Part11LedgerQueueMessage>,
  _context: Record<string, unknown>
): Promise<Part11ConsumerResult> {
  // Ignore malformed queue events lacking the required idempotency/issue keys.
  const body = event?.body;
  if (!body || typeof body !== 'object' || !body.requestId || !body.issueKey) {
    return { ok: true, status: 'IGNORED' };
  }

  // Step 1: Idempotency & crash-recovery check keyed by `request_id`.
  const existing = await getLedgerEntryByRequestId(body.requestId);
  if (existing) {
    if (existing.jiraSyncStatus === 'SYNCED') {
      return {
        ok: true,
        status: 'DEDUPLICATED',
        requestId: existing.requestId,
        seqNo: existing.seqNo,
        entryHash: existing.entryHash,
      };
    }

    // Resume Jira post-sign-off sync if an earlier run inserted the ledger row but failed before SYNCED.
    await executePostSignOffJiraSync(existing);
    await emitSignOffRealtime({
      eventType: 'SIGN_OFF_RECORDED',
      issueKey: existing.issueKey,
      meaningOfSignature: existing.meaningOfSignature,
      detailCode: `SEQ_${existing.seqNo}_SYNCED`,
      createdAtUtc: new Date().toISOString(),
    });
    return {
      ok: true,
      status: 'RESUMED_SYNC',
      requestId: existing.requestId,
      seqNo: existing.seqNo,
      entryHash: existing.entryHash,
    };
  }

  // Step 2: Re-load live Jira context, issue ledger history, signer compliance roles, and SoD override.
  const nowIso = new Date().toISOString();
  const [issueCtx, priorEntries, signerRoles, demoSodOverride] = await Promise.all([
    readLiveJiraIssueContext(body.issueKey, 'app'),
    listLedgerEntriesByIssue(body.issueKey),
    resolveUserComplianceRolesAsApp(body.signerAccountId, body.issueKey),
    getDemoSodOverride(),
  ]);

  // For EHR Build Change sign-offs, check whether an upstream SUP CAPA Closed ledger entry exists.
  const supportedType = resolveGovernedIssueType({
    issueRole: issueCtx.issueRole,
    labels: issueCtx.labels,
    issueType: issueCtx.issueType,
  });
  const latestSupCapaClosedSeqNo =
    supportedType === 'EHR Build Change'
      ? await getLatestSupCapaClosedSeqForChange(issueCtx.issueKey, issueCtx.changeId)
      : null;

  // Step 3: Re-validate role, Meaning of Signature, SoD, Quarantine, and EHR hold preconditions
  // under the global single-writer lock to prevent TOCTOU races between enqueue and execution.
  const eligibility = evaluateSigningEligibility({
    issueType: issueCtx.nativeIssueType,
    issueRole: issueCtx.issueRole,
    labels: issueCtx.labels,
    meaningOfSignature: body.meaningOfSignature,
    signerAccountId: body.signerAccountId,
    signerRoles,
    reporterAccountId: issueCtx.reporterAccountId,
    quarantined: issueCtx.quarantined,
    tstFailed: issueCtx.tstFailed,
    promotionBlocked: issueCtx.promotionBlocked,
    priorIssueEntries: priorEntries.map((e) => ({
      seqNo: e.seqNo,
      meaningOfSignature: e.meaningOfSignature,
      signerAccountId: e.signerAccountId,
      signedAtUtc: e.signedAtUtc,
    })),
    latestSupCapaClosedSeqNo,
    demoSodOverride,
  });

  if (!eligibility.allowed) {
    await emitSignOffRealtime({
      eventType: 'SIGN_OFF_REJECTED',
      issueKey: body.issueKey,
      meaningOfSignature: body.meaningOfSignature,
      detailCode: eligibility.code,
      createdAtUtc: nowIso,
    });
    return {
      ok: false,
      status: 'REJECTED',
      requestId: body.requestId,
      code: eligibility.code,
      reason: eligibility.reason,
    };
  }

  // Step 4: Re-verify live Jira fields and all comments are Safe-Harbor clean before clearing Quarantine.
  if (body.meaningOfSignature === 'Quarantine Cleared') {
    const { scrubResult } = await scrubLiveJiraIssueAndComments(issueCtx.issueKey, 'app');
    if (!scrubResult.clean) {
      await emitSignOffRealtime({
        eventType: 'SIGN_OFF_REJECTED',
        issueKey: body.issueKey,
        meaningOfSignature: body.meaningOfSignature,
        detailCode: 'QUARANTINE_PHI_REMAINS',
        createdAtUtc: nowIso,
      });
      return {
        ok: false,
        status: 'REJECTED',
        requestId: body.requestId,
        code: 'QUARANTINE_PHI_REMAINS',
        reason: `PHI remains in field_location=[${scrubResult.fieldLocations.join(', ')}] matched_rule_ids=[${scrubResult.matchedRuleIds.join(', ')}].`,
      };
    }
  }

  // Step 5: Compute monotonic `seqNo`, link `prevHash` to current chain head (or genesis zeros),
  // and digest before/after canonical Jira snapshots with `node:crypto` SHA-256.
  const head = await getLatestLedgerHead();
  const seqNo = head ? head.seqNo + 1 : 1;
  const prevHash = head ? head.entryHash : GENESIS_PREV_HASH;
  const signedAtUtc = nowIso;

  const oldSnapshot = buildCanonicalSnapshotFromContext(issueCtx, priorEntries.length);
  const newSnapshot = buildCanonicalSnapshotFromContext(issueCtx, priorEntries.length + 1, {
    status: body.meaningOfSignature === 'CAPA Closed' ? 'Done' : issueCtx.status,
    quarantined:
      body.meaningOfSignature === 'Quarantine Cleared' ? false : issueCtx.quarantined,
  });

  const oldValueDigest = computeSnapshotDigest(oldSnapshot);
  const newValueDigest = computeSnapshotDigest(newSnapshot);
  const entryHash = computeLedgerEntryHash({
    schemaVersion: LEDGER_HASH_SCHEMA_VERSION,
    seqNo,
    prevHash,
    issueKey: issueCtx.issueKey,
    signerAccountId: body.signerAccountId,
    signerDisplayName: body.signerDisplayName || body.signerAccountId,
    signerRole: eligibility.resolvedRole,
    meaningOfSignature: body.meaningOfSignature,
    signedAtUtc,
    oldValueDigest,
    newValueDigest,
    sodOverride: eligibility.sodOverrideApplied,
  });

  // Step 6: Insert the immutable ledger entry (`PENDING`), execute Jira sync, and broadcast completion.
  const entry: Part11LedgerEntry = {
    id: randomUUID(),
    requestId: body.requestId,
    seqNo,
    prevHash,
    entryHash,
    issueKey: issueCtx.issueKey,
    issueId: issueCtx.issueId,
    signerAccountId: body.signerAccountId,
    signerDisplayName: body.signerDisplayName || body.signerAccountId,
    signerRole: eligibility.resolvedRole,
    meaningOfSignature: body.meaningOfSignature,
    signedAtUtc,
    oldValueDigest,
    newValueDigest,
    snapshotJson: JSON.stringify(newSnapshot),
    sodOverride: eligibility.sodOverrideApplied,
    jiraSyncStatus: 'PENDING',
  };

  await insertLedgerEntry(entry);
  await executePostSignOffJiraSync(entry, issueCtx);

  await emitSignOffRealtime({
    eventType: 'SIGN_OFF_RECORDED',
    issueKey: entry.issueKey,
    meaningOfSignature: entry.meaningOfSignature,
    detailCode: `SEQ_${entry.seqNo}_SYNCED`,
    createdAtUtc: signedAtUtc,
  });

  return {
    ok: true,
    status: 'RECORDED',
    requestId: entry.requestId,
    seqNo: entry.seqNo,
    entryHash: entry.entryHash,
  };
}

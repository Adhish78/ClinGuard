import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for the 21 CFR Part 11 `chainVerifier` and its Rovo /
 * UI Kit entrypoints (`src/part11/chainVerifier.ts`,
 * `src/rovo/verifyPart11ChainAction.ts`, `src/resolvers/issuePanelResolver.ts`).
 *
 * Verifies paginated 500-row `ORDER BY seq_no ASC` scanning, detection of
 * `ENTRY_HASH_MISMATCH`, `PREV_HASH_MISMATCH`, `GENESIS_PREV_HASH_MISMATCH`,
 * `SEQ_GAP`, and `POST_SIGN_MODIFICATION_DETECTED` (live Jira field drift),
 * fail-closed `BROWSE_PROJECTS` authorization, and on-demand panel verification.
 */

const state: ForgeMockState = createForgeMockState();

/** Seeds `count` hash-chained `Reviewed` rows directly into `part11_ledger`. */
async function seedValidLedgerChain(count: number, issueKeyPrefix = 'CLIN'): Promise<void> {
  const {
    computeLedgerEntryHash,
    computeSnapshotDigest,
    GENESIS_PREV_HASH,
    LEDGER_HASH_SCHEMA_VERSION,
  } = await import('../../src/part11/ledgerCrypto');
  const { insertLedgerEntry } = await import('../../src/db/part11LedgerRepo');

  let prevHash = GENESIS_PREV_HASH;
  for (let seqNo = 1; seqNo <= count; seqNo += 1) {
    const issueKey = `${issueKeyPrefix}-${100 + ((seqNo - 1) % 5)}`;
    const snapshot = {
      issueKey,
      issueType: 'Major CAPA',
      status: 'In Progress',
      summarySha256: 'a'.repeat(64),
      descriptionSha256: 'b'.repeat(64),
      sopRef: null,
      quarantined: false,
      validationStatus: { tstFailed: false, promotionBlocked: false },
      priorSignatureCount: Math.ceil(seqNo / 5),
    };
    const oldValueDigest = computeSnapshotDigest({
      ...snapshot,
      priorSignatureCount: snapshot.priorSignatureCount - 1,
    });
    const newValueDigest = computeSnapshotDigest(snapshot);
    const signedAtUtc = `2026-12-07T10:${String(Math.floor(seqNo / 60)).padStart(2, '0')}:${String(seqNo % 60).padStart(2, '0')}.000Z`;
    const entryHash = computeLedgerEntryHash({
      schemaVersion: LEDGER_HASH_SCHEMA_VERSION,
      seqNo,
      prevHash,
      issueKey,
      signerAccountId: '712020:qa-reviewer-1',
      signerDisplayName: 'QA Reviewer 1',
      signerRole: 'QA Reviewer',
      meaningOfSignature: 'Reviewed',
      signedAtUtc,
      oldValueDigest,
      newValueDigest,
      sodOverride: false,
    });

    await insertLedgerEntry({
      id: randomUUID(),
      requestId: randomUUID(),
      seqNo,
      prevHash,
      entryHash,
      issueKey,
      issueId: `10${100 + ((seqNo - 1) % 5)}`,
      signerAccountId: '712020:qa-reviewer-1',
      signerDisplayName: 'QA Reviewer 1',
      signerRole: 'QA Reviewer',
      meaningOfSignature: 'Reviewed',
      signedAtUtc,
      oldValueDigest,
      newValueDigest,
      snapshotJson: JSON.stringify(snapshot),
      sodOverride: false,
      jiraSyncStatus: 'SYNCED',
    });

    prevHash = entryHash;
  }
}

describe('Part 11 Chain Verifier (integration)', () => {
  // Reset mocks and run Jira `@forge/sql` migrations before each test.
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T12:00:00.000Z');
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Verify paginated 500-row ledger scans across >1 page return `CHAIN_VALID` for `GLOBAL` scope.
  it('walks part11_ledger in ORDER BY seq_no ASC batches of 500 and returns CHAIN_VALID for 505 valid entries', async () => {
    await seedValidLedgerChain(505);
    const { verifyPart11Chain } = await import('../../src/index');

    const result = await verifyPart11Chain(
      { scope: 'GLOBAL', issueKey: 'CLIN-100' },
      {
        principal: { accountId: '712020:auditor-1' },
        extension: { issue: { key: 'CLIN-100' } },
      }
    );

    expect(result).toMatchObject({
      ok: true,
      code: 'OK',
      data: {
        chainStatus: 'CHAIN_VALID',
        scope: 'GLOBAL',
        issueKey: null,
        totalEntriesChecked: 505,
        batchesScanned: 2,
        firstMismatchSeqNo: null,
        tamperDetail: null,
        postSignModified: false,
        sodOverrideCount: 0,
      },
    });
  });

  // Verify each cryptographic tamper mode (`ENTRY_HASH_MISMATCH`, `PREV_HASH_MISMATCH`, `GENESIS_PREV_HASH_MISMATCH`, `SEQ_GAP`).
  it('detects LEDGER_TAMPER_DETECTED on mutated row fields, broken prev_hash, and seq_no gaps with exact entry details', async () => {
    await seedValidLedgerChain(5);
    const { verifyPart11Chain } = await import('../../src/index');
    const table = state.tables.get('part11_ledger')!;

    // Step 1: Mutate `signer_role` on `seq_no` 3 -> `ENTRY_HASH_MISMATCH`.
    const row3 = table.rows.find((r) => String(r.seq_no) === '3')!;
    const originalRole = row3.signer_role;
    row3.signer_role = 'PI / Change Lead';

    const mutatedRes = await verifyPart11Chain(
      { scope: 'GLOBAL' },
      { principal: { accountId: '712020:auditor-1' } }
    );
    expect(mutatedRes).toMatchObject({
      ok: true,
      code: 'OK',
      data: {
        chainStatus: 'LEDGER_TAMPER_DETECTED',
        firstMismatchSeqNo: 3,
        tamperDetail: {
          seqNo: 3,
          entryId: row3.id,
          issueKey: row3.issue_key,
          reason: 'ENTRY_HASH_MISMATCH',
        },
      },
    });

    // Step 2: Restore row 3 and break `prev_hash` on row 4 -> `PREV_HASH_MISMATCH`.
    row3.signer_role = originalRole;
    const row4 = table.rows.find((r) => String(r.seq_no) === '4')!;
    const originalPrevHash = row4.prev_hash;
    row4.prev_hash = 'f'.repeat(64);

    const prevHashRes = await verifyPart11Chain(
      { scope: 'GLOBAL' },
      { principal: { accountId: '712020:auditor-1' } }
    );
    expect(prevHashRes).toMatchObject({
      ok: true,
      code: 'OK',
      data: {
        chainStatus: 'LEDGER_TAMPER_DETECTED',
        firstMismatchSeqNo: 4,
        tamperDetail: {
          seqNo: 4,
          entryId: row4.id,
          reason: 'PREV_HASH_MISMATCH',
        },
      },
    });

    // Step 3: Restore row 4 and corrupt genesis `prev_hash` on `seq_no` 1 -> `GENESIS_PREV_HASH_MISMATCH`.
    row4.prev_hash = originalPrevHash;
    const row1 = table.rows.find((r) => String(r.seq_no) === '1')!;
    const originalGenesisPrevHash = row1.prev_hash;
    row1.prev_hash = 'e'.repeat(64);

    const genesisRes = await verifyPart11Chain(
      { scope: 'GLOBAL' },
      { principal: { accountId: '712020:auditor-1' } }
    );
    expect(genesisRes).toMatchObject({
      ok: true,
      code: 'OK',
      data: {
        chainStatus: 'LEDGER_TAMPER_DETECTED',
        firstMismatchSeqNo: 1,
        tamperDetail: {
          seqNo: 1,
          entryId: row1.id,
          reason: 'GENESIS_PREV_HASH_MISMATCH',
        },
      },
    });

    // Step 4: Restore row 1 and delete `seq_no` 2 -> `SEQ_GAP`.
    row1.prev_hash = originalGenesisPrevHash;
    table.rows = table.rows.filter((r) => String(r.seq_no) !== '2');

    const gapRes = await verifyPart11Chain(
      { scope: 'GLOBAL' },
      { principal: { accountId: '712020:auditor-1' } }
    );
    expect(gapRes).toMatchObject({
      ok: true,
      code: 'OK',
      data: {
        chainStatus: 'LEDGER_TAMPER_DETECTED',
        firstMismatchSeqNo: 3,
        tamperDetail: {
          seqNo: 3,
          reason: 'SEQ_GAP',
          expected: 2,
          actual: 3,
        },
      },
    });
  });

  // Verify `ISSUE` scope compares live Jira issue fields against the latest signed snapshot digest.
  it('detects POST_SIGN_MODIFICATION_DETECTED when live Jira fields drift after sign-off and CHAIN_VALID when untouched', async () => {
    const { verifyPart11Chain, part11LedgerConsumer } = await import('../../src/index');
    const { Queue } = await import('@forge/events');
    const { drainQueue } = await import('../harness/forgeMocks');

    // Step 1: Seed CLIN-401 and record a `Reviewed` signature.
    state.jiraIssues.set('CLIN-401', {
      id: '10401',
      key: 'CLIN-401',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] ONC-302 / Site-014 — Signed Investigation',
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Root cause documented.' }] }],
        },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        reporter: { accountId: '712020:system-reporter' },
        labels: ['clinguard-capa'],
        attachment: [],
      },
    });

    const queue = new Queue({ key: 'part11-ledger-queue' });
    await queue.push({
      body: {
        requestId: randomUUID(),
        issueKey: 'CLIN-401',
        issueId: '10401',
        signerAccountId: '712020:qa-reviewer-1',
        signerDisplayName: 'QA Reviewer 1',
        signerRole: 'QA Reviewer',
        meaningOfSignature: 'Reviewed',
        requestedAtUtc: '2026-12-07T11:00:00.000Z',
      },
      concurrency: { key: 'part11-ledger-global', limit: 1 },
    });
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Step 2: Untouched issue verifies as `CHAIN_VALID` with `postSignModified: false`.
    const validScoped = await verifyPart11Chain(
      { scope: 'ISSUE', issueKey: 'CLIN-401' },
      { principal: { accountId: '712020:auditor-1' } }
    );
    expect(validScoped).toMatchObject({
      ok: true,
      code: 'OK',
      data: {
        chainStatus: 'CHAIN_VALID',
        scope: 'ISSUE',
        issueKey: 'CLIN-401',
        issueEntriesChecked: 1,
        postSignModified: false,
        changedFields: [],
      },
    });

    // Step 3: Mutate Jira `summary` after sign-off -> `POST_SIGN_MODIFICATION_DETECTED` reporting `['summary']`.
    const issue = state.jiraIssues.get('CLIN-401')!;
    state.jiraIssues.set('CLIN-401', {
      ...issue,
      fields: {
        ...issue.fields,
        summary: '[Major CAPA] Tampered summary post sign-off',
      },
    });

    const driftedScoped = await verifyPart11Chain(
      { scope: 'ISSUE', issueKey: 'CLIN-401' },
      { principal: { accountId: '712020:auditor-1' } }
    );
    expect(driftedScoped).toMatchObject({
      ok: true,
      code: 'OK',
      data: {
        chainStatus: 'POST_SIGN_MODIFICATION_DETECTED',
        scope: 'ISSUE',
        issueKey: 'CLIN-401',
        issueEntriesChecked: 1,
        postSignModified: true,
        changedFields: ['summary'],
      },
    });
  });

  // Verify unauthenticated or unauthorized callers are rejected with `UNAUTHORIZED`.
  it('enforces authenticated context.accountId and BROWSE_PROJECTS permission', async () => {
    const { verifyPart11Chain } = await import('../../src/index');

    await expect(verifyPart11Chain({ scope: 'GLOBAL' }, {})).resolves.toMatchObject({
      ok: false,
      code: 'UNAUTHORIZED',
      error: { code: 'UNAUTHORIZED' },
    });

    state.userPermissions.BROWSE_PROJECTS = false;
    await expect(
      verifyPart11Chain({ scope: 'GLOBAL' }, { principal: { accountId: '712020:auditor-1' } })
    ).resolves.toMatchObject({
      ok: false,
      code: 'UNAUTHORIZED',
      error: {
        code: 'UNAUTHORIZED',
        message: expect.stringMatching(/BROWSE_PROJECTS/),
      },
    });
  });

  // Verify `issuePanelResolver` surfaces `chainVerification` on load and on-demand `verifyIssuePart11Chain`.
  it('exposes chainVerification in issuePanelResolver getIssueComplianceState and verifyIssuePart11Chain on-demand re-verification', async () => {
    const { issuePanelResolver, part11LedgerConsumer } = await import('../../src/index');
    const { Queue } = await import('@forge/events');
    const { drainQueue } = await import('../harness/forgeMocks');

    // Step 1: Seed CLIN-402 and record an initial `Reviewed` signature.
    state.jiraIssues.set('CLIN-402', {
      id: '10402',
      key: 'CLIN-402',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] ONC-302 / Site-014',
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Initial text.' }] }],
        },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        reporter: { accountId: '712020:system-reporter' },
        labels: ['clinguard-capa'],
        attachment: [],
      },
    });

    const queue = new Queue({ key: 'part11-ledger-queue' });
    await queue.push({
      body: {
        requestId: randomUUID(),
        issueKey: 'CLIN-402',
        issueId: '10402',
        signerAccountId: '712020:qa-reviewer-1',
        signerDisplayName: 'QA Reviewer 1',
        signerRole: 'QA Reviewer',
        meaningOfSignature: 'Reviewed',
        requestedAtUtc: '2026-12-07T11:00:00.000Z',
      },
      concurrency: { key: 'part11-ledger-global', limit: 1 },
    });
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Step 2: Load issue panel state -> confirms `CHAIN_VALID` (overriding spoofed context accountId).
    const invokePanel = (functionKey: string, payload: Record<string, unknown>, accountId = '712020:auditor-1') =>
      issuePanelResolver(
        {
          call: { functionKey, payload },
          context: { accountId: '712020:spoofed' },
        },
        {
          installContext: 'ari:cloud:jira::site/test-site',
          principal: { accountId },
        }
      );

    const complianceState = (await invokePanel('getIssueComplianceState', {
      issueKey: 'CLIN-402',
    })) as { chainVerification?: Record<string, unknown> };
    expect(complianceState.chainVerification).toMatchObject({
      status: 'CHAIN_VALID',
      issueKey: 'CLIN-402',
      issueEntriesChecked: 1,
      postSignModified: false,
    });

    // Step 3: Drift Jira status manually and re-verify via `verifyIssuePart11Chain` -> reports `['status']`.
    const issue = state.jiraIssues.get('CLIN-402')!;
    state.jiraIssues.set('CLIN-402', {
      ...issue,
      fields: {
        ...issue.fields,
        status: { name: 'Done', statusCategory: { key: 'done', name: 'Done' } },
      },
    });

    const reverified = (await invokePanel('verifyIssuePart11Chain', {
      issueKey: 'CLIN-402',
      scope: 'ISSUE',
    })) as Record<string, unknown>;
    expect(reverified).toMatchObject({
      status: 'POST_SIGN_MODIFICATION_DETECTED',
      issueKey: 'CLIN-402',
      postSignModified: true,
      changedFields: ['status'],
    });
  });
});

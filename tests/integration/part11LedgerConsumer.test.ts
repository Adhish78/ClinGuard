import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for `part11LedgerConsumer` (`src/handlers/part11LedgerConsumer.ts`)
 * and `Electronic Signature` persistence per ADR-0001.
 *
 * Verifies single-writer `part11-ledger-global` queue serialization (`limit: 1`),
 * fork-free global SHA-256 hash chaining (`seq_no = 1, 2, 3...`), `request_id`
 * retry idempotency, `SIGN_OFF_REJECTED` realtime notification on superseded jobs,
 * `promotion-blocked` clearance and stale-`Reviewed` invalidation after SUP
 * `CAPA Closed`, `sod_override` stamping, and `RESUMED_SYNC` recovery after
 * transient Jira transition failures.
 */

const state: ForgeMockState = createForgeMockState();

/** Invokes `issuePanelResolver` with an explicit server-side `principal.accountId`. */
function invokeIssuePanel(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  payload: Record<string, unknown>,
  accountId: string
) {
  return resolverFn(
    { call: { functionKey, payload }, context: {} },
    { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId } }
  );
}

describe('part11LedgerConsumer serialized SHA-256 chain, idempotency, Jira sync & stale-Reviewed (integration)', () => {
  // Reset mocks, apply migrations, and seed an anchor `EHR Build Change` before each test.
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T12:00:00.000Z');
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();

    state.jiraIssues.set('CLIN-500', {
      id: '10500',
      key: 'CLIN-500',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'EHR Build Change' },
        summary: 'Epic Q4 Order Set Release',
        description: 'EHR config promotion request.',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        reporter: { accountId: '712020:ehr-requester' },
        labels: [],
        attachment: [],
      },
    });
  });

  // Verify concurrent sign-off submissions serialize onto one unbroken installation-wide chain from genesis.
  it('serializes concurrent sign-offs across issues into one global SHA-256 chain from genesis without forks', async () => {
    state.jiraIssues.set('CLIN-401', {
      id: '10401',
      key: 'CLIN-401',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: 'CAPA 401',
        description: 'Root cause analysis',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        reporter: { accountId: '712020:bot' },
        labels: ['clinguard-capa', 'sla-overdue'],
        attachment: [],
      },
    });

    const { issuePanelResolver, part11LedgerConsumer } = await import('../../src/index');

    // Step 1: Enroll Sign-Off PINs for QA Reviewer and PI / Change Lead.
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '482910' }, '712020:qa-1');
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '739104' }, '712020:pi-1');

    // Step 2: Enqueue two `Reviewed` sign-offs concurrently across different issues before draining.
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-401', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:qa-1'
    );
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-500', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:qa-1'
    );

    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    expect(state.maxConcurrentSeenByKey.get('part11-ledger-global')).toBe(1);

    // Step 3: Now PI signs `CAPA Closed` on CLIN-401 (transitioning Jira issue to `Done`).
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-401', meaningOfSignature: 'CAPA Closed', pin: '739104' },
      '712020:pi-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Step 4: Verify contiguous `seq_no` 1 -> 2 -> 3, hash chaining from genesis, `SYNCED` status, and Jira cleanup.
    const { executeQuery } = await import('../../src/db/sqlClient');
    const rows = await executeQuery<{
      seq_no: string;
      prev_hash: string;
      entry_hash: string;
      issue_key: string;
      meaning_of_signature: string;
      jira_sync_status: string;
      sod_override: number;
    }>(`SELECT seq_no, prev_hash, entry_hash, issue_key, meaning_of_signature, jira_sync_status, sod_override FROM part11_ledger ORDER BY seq_no ASC`);

    expect(rows).toHaveLength(3);
    expect(rows.map((r) => Number(r.seq_no))).toEqual([1, 2, 3]);
    expect(rows[0].prev_hash).toBe('0'.repeat(64));
    expect(rows[1].prev_hash).toBe(rows[0].entry_hash);
    expect(rows[2].prev_hash).toBe(rows[1].entry_hash);
    expect(rows.every((r) => r.jira_sync_status === 'SYNCED')).toBe(true);
    expect(rows.every((r) => Number(r.sod_override) === 0)).toBe(true);

    // Major CAPA transitioned to Done and `sla-overdue` removed.
    const capaIssue = state.jiraIssues.get('CLIN-401')!;
    expect((capaIssue.fields.status as { name?: string })?.name).toBe('Done');
    expect(capaIssue.fields.labels).not.toContain('sla-overdue');
    expect(state.realtimePublishes.some((p) => p.kind === 'global')).toBe(true);
  });

  // Verify duplicate queue deliveries are no-ops and quarantined issues fail closed inside the consumer.
  it('handles request_id retry idempotency and emits SIGN_OFF_REJECTED if superseded before consumer execution', async () => {
    const { issuePanelResolver, part11LedgerConsumer } = await import('../../src/index');

    // Step 1: Enroll PIN, enqueue `Reviewed`, snapshot the raw queue job, and drain once.
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '482910' }, '712020:qa-1');
    const enqueued = (await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-500', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:qa-1'
    )) as { requestId: string };

    const queuedCopy = structuredClone(state.queues.get('part11-ledger-queue')![0]);
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Step 2: Simulate queue delivery retry of the exact same `request_id` -> must not insert a duplicate row.
    state.queues.get('part11-ledger-queue')!.push(queuedCopy);
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    const { executeQuery } = await import('../../src/db/sqlClient');
    const rowsAfterRetry = await executeQuery<{ request_id: string }>(
      `SELECT request_id FROM part11_ledger WHERE request_id = ?`,
      [enqueued.requestId]
    );
    expect(rowsAfterRetry).toHaveLength(1);

    // Step 3: Enqueue a valid `Reviewed`, then quarantine the issue BEFORE consumer runs -> emits `SIGN_OFF_REJECTED`.
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-500', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:qa-1'
    );
    state.jiraIssueProperties.set('CLIN-500', new Map([['clinguard.quarantined', true]]));

    const rtBefore = state.realtimePublishes.length;
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    const newPublishes = state.realtimePublishes.slice(rtBefore);
    expect(
      newPublishes.some(
        (p) => (p.payload as { eventType?: string })?.eventType === 'SIGN_OFF_REJECTED'
      )
    ).toBe(true);
    const totalRows = await executeQuery<{ id: string }>(`SELECT id FROM part11_ledger`);
    expect(totalRows).toHaveLength(1);
  });

  // Verify SUP `CAPA Closed` releases `promotion-blocked`, requires a fresh `Reviewed`, and records `sod_override`.
  it('clears promotion-blocked on CAPA Closed, invalidates stale Reviewed after SUP CAPA Closed, and stamps sod_override on Demo Override', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const {
      escalationConsumer,
      issuePanelResolver,
      part11LedgerConsumer,
    } = await import('../../src/index');

    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '482910' }, '712020:qa-1');
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '739104' }, '712020:pi-1');

    // Step 1: Record an early `Reviewed` on CLIN-500 BEFORE SUP failure/closure.
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-500', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:qa-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Step 2: Trigger `SUP FAILED` -> opens SUP Major CAPA and sets `promotion-blocked` on CLIN-500.
    const escQueue = new Queue({ key: 'escalation-queue' });
    await escQueue.push({
      body: {
        kind: 'EHR_VALIDATION',
        record: {
          validationId: 'EHR-VAL-SUP-FAIL-20',
          sourceSystem: 'EHR',
          changeId: 'EPIC-REL-500',
          ehrVendor: 'Epic',
          sourceEnv: 'SUP',
          targetEnv: 'PROD',
          checkStatus: 'FAILED',
          anchorChangeKey: 'CLIN-500',
          title: 'SUP FAILED',
          summary: 'SUP staging validation failed.',
          occurredAt: now.toISOString(),
        },
      },
      concurrency: { key: 'ehr:EPIC-REL-500', limit: 1 },
    });
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const supCapaKey = Array.from(state.jiraIssues.values()).find(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    )!.key;

    expect(state.jiraIssues.get('CLIN-500')!.fields.labels).toContain('promotion-blocked');

    // Step 3: Sign `Reviewed` + `CAPA Closed` on the SUP Major CAPA using Demo SoD Override for single-operator test.
    state.kvs.set('config:demo-sod-override', true);
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: supCapaKey, meaningOfSignature: 'Reviewed', pin: '739104' },
      '712020:pi-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: supCapaKey, meaningOfSignature: 'CAPA Closed', pin: '739104' },
      '712020:pi-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // `promotion-blocked` hold cleared on CLIN-500!
    expect(state.jiraIssues.get('CLIN-500')!.fields.labels).not.toContain('promotion-blocked');
    const ehrGate = state.jiraIssueProperties.get('CLIN-500')?.get('clinguard.ehrGate') as {
      promotionBlocked?: boolean;
      activeSupCapaKey?: string | null;
    };
    expect(ehrGate.promotionBlocked).toBe(false);
    expect(ehrGate.activeSupCapaKey).toBeNull();

    // Step 4: Stale `Reviewed` recorded before SUP `CAPA Closed` must NOT allow `Approved for Prod EHR`.
    state.kvs.set('config:demo-sod-override', false);
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-500', meaningOfSignature: 'Approved for Prod EHR', pin: '739104' },
        '712020:pi-1'
      )
    ).rejects.toThrow(/MISSING_FRESH_REVIEWED/);

    // Step 5: Fresh `Reviewed` after SUP `CAPA Closed` allows `Approved for Prod EHR` (with `sod_override = 0`).
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-500', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:qa-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-500', meaningOfSignature: 'Approved for Prod EHR', pin: '739104' },
      '712020:pi-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    const { executeQuery } = await import('../../src/db/sqlClient');
    const supCloseRows = await executeQuery<{ sod_override: number }>(
      `SELECT sod_override FROM part11_ledger WHERE issue_key = ? AND meaning_of_signature = ?`,
      [supCapaKey, 'CAPA Closed']
    );
    expect(Number(supCloseRows[0].sod_override)).toBe(1);

    const prodRows = await executeQuery<{ meaning_of_signature: string; sod_override: number }>(
      `SELECT meaning_of_signature, sod_override FROM part11_ledger WHERE issue_key = ? AND meaning_of_signature = ?`,
      ['CLIN-500', 'Approved for Prod EHR']
    );
    expect(prodRows).toHaveLength(1);
    expect(Number(prodRows[0].sod_override)).toBe(0);
  });

  // Verify retry after transient Jira transition 500 resumes `jira_sync_status` to `SYNCED` without duplicating the ledger row.
  it('keeps jira_sync_status PENDING if Jira transition fails and completes RESUMED_SYNC on retry without duplicating rows', async () => {
    state.jiraIssues.set('CLIN-601', {
      id: '10601',
      key: 'CLIN-601',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: 'CAPA 601',
        description: 'Retry sync recovery test',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        reporter: { accountId: '712020:bot' },
        labels: ['clinguard-capa'],
        attachment: [],
      },
    });

    const { issuePanelResolver, part11LedgerConsumer } = await import('../../src/index');
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '482910' }, '712020:qa-1');
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '739104' }, '712020:pi-1');

    // Step 1: Record prerequisite `Reviewed` signature on CLIN-601.
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-601', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:qa-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Step 2: Inject a transient 500 on the first `POST /transitions` call so `drainQueue` retries once.
    let failTransitionOnce = true;
    state.apiHandlers.push({
      match: (req) => req.path.includes('/rest/api/3/issue/CLIN-601/transitions') && req.method === 'POST',
      handle: () => {
        if (failTransitionOnce) {
          failTransitionOnce = false;
          return { status: 500, body: { errorMessages: ['Transient Jira failure'] } };
        }
        state.jiraIssues.get('CLIN-601')!.fields.status = {
          name: 'Done',
          statusCategory: { key: 'done', name: 'Done' },
        };
        return { status: 204, body: {} };
      },
    });

    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-601', meaningOfSignature: 'CAPA Closed', pin: '739104' },
      '712020:pi-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Step 3: Verify only 2 ledger rows exist (`Reviewed` + `CAPA Closed`) and `CAPA Closed` is `SYNCED`.
    const { executeQuery } = await import('../../src/db/sqlClient');
    const rows = await executeQuery<{
      seq_no: string;
      meaning_of_signature: string;
      jira_sync_status: string;
    }>(
      `SELECT seq_no, meaning_of_signature, jira_sync_status FROM part11_ledger WHERE issue_key = ? ORDER BY seq_no ASC`,
      ['CLIN-601']
    );

    expect(rows).toHaveLength(2);
    expect(rows[1].meaning_of_signature).toBe('CAPA Closed');
    expect(rows[1].jira_sync_status).toBe('SYNCED');
    expect((state.jiraIssues.get('CLIN-601')!.fields.status as { name?: string })?.name).toBe('Done');
  });
});

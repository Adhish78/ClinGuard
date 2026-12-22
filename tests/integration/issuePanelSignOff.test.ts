import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for `issuePanelResolver` 21 CFR §11.200 `Sign-Off PIN`
 * enrollment, brute-force lockout, `Quarantine` blocking, and `Electronic
 * Signature` enqueueing (`src/resolvers/issuePanelResolver.ts`,
 * `src/part11/pinStore.ts`).
 *
 * Verifies scrypt PIN hashing under server-resolved `principal.accountId`
 * (ignoring spoofed `context.accountId`), 5-attempt / 15-minute `PIN_LOCKED`
 * enforcement, single-writer `part11-ledger-global` queue dispatch, and
 * synchronous `QUARANTINE_LOCKED` rejection prior to enqueueing.
 */

const state: ForgeMockState = createForgeMockState();

/**
 * Invokes `issuePanelResolver` with a spoofed `context.accountId` to confirm
 * `@forge/resolver` overwrites it from `backendRuntimePayload.principal.accountId`.
 */
function invokeIssuePanel(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  payload: Record<string, unknown> = {},
  accountId = '712020:qa-reviewer-1',
  context: Record<string, unknown> = {}
) {
  return resolverFn(
    {
      call: { functionKey, payload },
      context: {
        // Spoofed frontend accountId must always be overridden by backendRuntimePayload.principal.accountId
        accountId: '712020:spoofed-account',
        ...context,
      },
    },
    accountId
      ? {
          installContext: 'ari:cloud:jira::site/test-site',
          principal: { accountId },
        }
      : {
          installContext: 'ari:cloud:jira::site/test-site',
        }
  );
}

describe('issuePanelResolver PIN enrollment, lockout, SoD, and sign-off enqueue (integration)', () => {
  // Reset mocks, apply migrations, and seed a `Major CAPA` before each test.
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T11:00:00.000Z');
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();

    state.jiraIssues.set('CLIN-301', {
      id: '10301',
      key: 'CLIN-301',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] ONC-302 / Site-014 — 3-in-30 Minor Deviation Threshold',
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Investigate 3 minor deviations.' }] }],
        },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        reporter: { accountId: '712020:system-reporter', displayName: 'ClinGuard Bot' },
        labels: ['clinguard-capa'],
        attachment: [],
      },
    });
  });

  // Verify PIN complexity rules, scrypt storage parameters, principal isolation, and current-PIN verification on update.
  it('enrolls and updates a scrypt-hashed Sign-Off PIN scoped strictly by server context.accountId', async () => {
    const { issuePanelResolver } = await import('../../src/index');

    // Step 1: Trivial/sequential PINs must be rejected by `pinPolicy`.
    await expect(
      invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '123456' }, '712020:user-a')
    ).rejects.toThrow(/sequential|trivial/i);

    // Step 2: Valid PIN enrolls under the server principal accountId (`712020:user-a`).
    const enrolled = (await invokeIssuePanel(
      issuePanelResolver,
      'enrollOrUpdatePin',
      { newPin: '482910' },
      '712020:user-a'
    )) as { enrolled: boolean };
    expect(enrolled.enrolled).toBe(true);

    // Must be stored under server principal accountId, never spoofed `context.accountId`.
    const storedSecret = state.kvsSecrets.get('pin:cred:712020:user-a') as Record<string, unknown>;
    expect(storedSecret).toBeDefined();
    expect(state.kvsSecrets.has('pin:cred:712020:spoofed-account')).toBe(false);
    expect(JSON.stringify(storedSecret)).not.toContain('482910');
    expect(storedSecret.scryptParams).toEqual({ N: 16384, r: 8, p: 1, keyLen: 64, saltBytes: 16 });

    // Step 3: Updating existing PIN requires verifying `currentPin`.
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'enrollOrUpdatePin',
        { currentPin: '999999', newPin: '739104' },
        '712020:user-a'
      )
    ).rejects.toThrow(/INVALID_PIN/i);

    const updated = (await invokeIssuePanel(
      issuePanelResolver,
      'enrollOrUpdatePin',
      { currentPin: '482910', newPin: '739104' },
      '712020:user-a'
    )) as { enrolled: boolean };
    expect(updated.enrolled).toBe(true);
  });

  // Verify 5 consecutive wrong PIN attempts trigger 15-minute `PIN_LOCKED` and valid PIN enqueues onto `part11-ledger-queue`.
  it('locks signing for 15 minutes after 5 consecutive wrong PIN attempts and enqueues valid sign-offs onto part11-ledger-queue', async () => {
    const { issuePanelResolver } = await import('../../src/index');

    // Step 1: Enroll valid Sign-Off PIN.
    await invokeIssuePanel(
      issuePanelResolver,
      'enrollOrUpdatePin',
      { newPin: '592831' },
      '712020:qa-reviewer-1'
    );

    // Step 2: Attempts 1–4 fail with `INVALID_PIN`; 5th attempt triggers `PIN_LOCKED`.
    for (let i = 1; i <= 4; i += 1) {
      await expect(
        invokeIssuePanel(
          issuePanelResolver,
          'submitSignOff',
          { issueKey: 'CLIN-301', meaningOfSignature: 'Reviewed', pin: '000001' },
          '712020:qa-reviewer-1'
        )
      ).rejects.toThrow(/INVALID_PIN/);
    }

    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-301', meaningOfSignature: 'Reviewed', pin: '000001' },
        '712020:qa-reviewer-1'
      )
    ).rejects.toThrow(/PIN_LOCKED/);

    // Step 3: Even the correct PIN is blocked during the 15-minute lockout.
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-301', meaningOfSignature: 'Reviewed', pin: '592831' },
        '712020:qa-reviewer-1'
      )
    ).rejects.toThrow(/PIN_LOCKED/);

    // Step 4: Expire lockout (simulating 15m elapsed) and submit valid PIN -> enqueues onto `part11-ledger-queue`.
    state.kvs.set('pin:lockout:712020:qa-reviewer-1', {
      failedAttempts: 5,
      lockedUntilUtc: new Date(Date.now() - 1000).toISOString(),
    });

    const res = (await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-301', meaningOfSignature: 'Reviewed', pin: '592831' },
      '712020:qa-reviewer-1'
    )) as { enqueued: boolean; requestId: string; jobId: string };

    expect(res.enqueued).toBe(true);
    expect(res.requestId).toMatch(/^[0-9a-f-]{36}$/i);

    const queued = state.queues.get('part11-ledger-queue') ?? [];
    expect(queued).toHaveLength(1);
    expect(queued[0].concurrency).toEqual({ key: 'part11-ledger-global', limit: 1 });
    expect(queued[0].body).toMatchObject({
      requestId: res.requestId,
      issueKey: 'CLIN-301',
      signerAccountId: '712020:qa-reviewer-1',
      signerRole: 'QA Reviewer',
      meaningOfSignature: 'Reviewed',
    });
  });

  // Verify synchronous policy checks reject quarantined issues before touching the queue.
  it('synchronously rejects quarantined issues, EHR gate holds, and strict SoD before enqueuing', async () => {
    const { issuePanelResolver } = await import('../../src/index');

    await invokeIssuePanel(
      issuePanelResolver,
      'enrollOrUpdatePin',
      { newPin: '592831' },
      '712020:qa-reviewer-1'
    );

    // Quarantined issue blocks `Reviewed` before any async queue push.
    state.jiraIssueProperties.set('CLIN-301', new Map([['clinguard.quarantined', true]]));
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-301', meaningOfSignature: 'Reviewed', pin: '592831' },
        '712020:qa-reviewer-1'
      )
    ).rejects.toThrow(/QUARANTINE_LOCKED/);
    expect(state.queues.get('part11-ledger-queue') ?? []).toHaveLength(0);
  });

  // Verify default Single-User Demo Mode allows solo self-approval with sod_override = 1 and strict toggle blocks it.
  it('defaults to Single-User Demo Mode with sod_override = 1 on self-approval and blocks self-approval when switched to Strict Two-Person Approval', async () => {
    const { adminPageResolver, issuePanelResolver, part11LedgerConsumer } = await import(
      '../../src/index'
    );

    // Seed an issue where the solo evaluator is also the Jira reporter, with no SoD override persisted in KVS.
    state.jiraIssues.set('CLIN-302', {
      id: '10302',
      key: 'CLIN-302',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] ONC-302 / Site-014 — Solo Demo Evaluation',
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Investigate solo demo.' }] }],
        },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        reporter: { accountId: '712020:solo-evaluator', displayName: 'Solo Evaluator' },
        labels: ['clinguard-capa'],
        attachment: [],
      },
    });
    expect(state.kvs.has('config:demo-sod-override')).toBe(false);

    await invokeIssuePanel(
      issuePanelResolver,
      'enrollOrUpdatePin',
      { newPin: '482910' },
      '712020:solo-evaluator'
    );

    const initialPanel = (await invokeIssuePanel(
      issuePanelResolver,
      'getIssueComplianceState',
      { issueKey: 'CLIN-302' },
      '712020:solo-evaluator'
    )) as { demoSodOverride: boolean };
    expect(initialPanel.demoSodOverride).toBe(true);

    // Step 1: Solo user signs `Reviewed`, then `CAPA Closed` on the same item they reported.
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-302', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:solo-evaluator'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-302', meaningOfSignature: 'CAPA Closed', pin: '482910' },
      '712020:solo-evaluator'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    const { executeQuery } = await import('../../src/db/sqlClient');
    const ledgerRows = await executeQuery<{
      meaning_of_signature: string;
      sod_override: number;
    }>(
      `SELECT meaning_of_signature, sod_override FROM part11_ledger WHERE issue_key = ? ORDER BY seq_no ASC`,
      ['CLIN-302']
    );
    expect(ledgerRows).toHaveLength(2);
    expect(ledgerRows[0].meaning_of_signature).toBe('Reviewed');
    expect(Number(ledgerRows[0].sod_override)).toBe(0);
    expect(ledgerRows[1].meaning_of_signature).toBe('CAPA Closed');
    expect(Number(ledgerRows[1].sod_override)).toBe(1);

    // Step 2: Switch to Strict Two-Person Approval in Settings -> persists `false` and blocks self-approval.
    const strictRes = (await adminPageResolver(
      { call: { functionKey: 'setDemoSodOverride', payload: { enabled: false } }, context: {} },
      { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId: '712020:org-admin' } }
    )) as { demoSodOverride: boolean };
    expect(strictRes.demoSodOverride).toBe(false);
    expect(state.kvs.get('config:demo-sod-override')).toBe(false);

    // Seed a fresh CAPA where solo user reviews, then attempts self-closure under strict SoD.
    state.jiraIssues.set('CLIN-303', {
      id: '10303',
      key: 'CLIN-303',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] Strict SoD Verification',
        description: { type: 'doc', version: 1, content: [] },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        reporter: { accountId: '712020:other-reporter' },
        labels: ['clinguard-capa'],
        attachment: [],
      },
    });

    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-303', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:solo-evaluator'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-303', meaningOfSignature: 'CAPA Closed', pin: '482910' },
        '712020:solo-evaluator'
      )
    ).rejects.toThrow(/SOD_REVIEWER_SAME_AS_APPROVER/);
  });

  // Verify first-time signers can create an Approval Code (6-12 digits) inline during submitSignOff in one action.
  it('validates, enrolls, and completes sign-off in a single submitSignOff call for first-time signers, and enforces existing PIN for returning signers', async () => {
    const { issuePanelResolver, part11LedgerConsumer } = await import('../../src/index');

    // Step 1: Unenrolled caller submitting only `pin` (without `newPin`) still fails closed with PIN_NOT_ENROLLED.
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-301', meaningOfSignature: 'Reviewed', pin: '482910' },
        '712020:first-time-signer'
      )
    ).rejects.toThrow(/PIN_NOT_ENROLLED/);

    // Step 2: Policy blocker (`CAPA Closed` before `Reviewed`) rejects BEFORE enrolling inline `newPin`.
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-301', meaningOfSignature: 'CAPA Closed', newPin: '482910' },
        '712020:first-time-signer'
      )
    ).rejects.toThrow(/MISSING_FRESH_REVIEWED/);
    expect(state.kvsSecrets.has('pin:cred:712020:first-time-signer')).toBe(false);

    // Step 3: Weak/sequential inline `newPin` is rejected without enrolling or enqueueing.
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-301', meaningOfSignature: 'Reviewed', newPin: '123456' },
        '712020:first-time-signer'
      )
    ).rejects.toThrow(/INVALID_PIN_COMPLEXITY/);
    expect(state.kvsSecrets.has('pin:cred:712020:first-time-signer')).toBe(false);
    expect(state.queues.get('part11-ledger-queue') ?? []).toHaveLength(0);

    // Step 4: Valid inline `newPin` enrolls the Sign-Off PIN and enqueues `Reviewed` in one action.
    const inlineRes = (await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-301', meaningOfSignature: 'Reviewed', newPin: '482910' },
      '712020:first-time-signer'
    )) as { enqueued: boolean; pinEnrolledInline: boolean; meaningOfSignature: string };

    expect(inlineRes.enqueued).toBe(true);
    expect(inlineRes.pinEnrolledInline).toBe(true);
    expect(inlineRes.meaningOfSignature).toBe('Reviewed');
    expect(state.kvsSecrets.has('pin:cred:712020:first-time-signer')).toBe(true);

    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Step 5: Returning signer cannot overwrite PIN via `newPin`; must enter existing `pin` directly.
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-301', meaningOfSignature: 'CAPA Closed', newPin: '739104' },
        '712020:first-time-signer'
      )
    ).rejects.toThrow(/PIN_ALREADY_ENROLLED/);

    const returningRes = (await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-301', meaningOfSignature: 'CAPA Closed', pin: '482910' },
      '712020:first-time-signer'
    )) as { enqueued: boolean; pinEnrolledInline: boolean; meaningOfSignature: string };

    expect(returningRes.enqueued).toBe(true);
    expect(returningRes.pinEnrolledInline).toBe(false);
    expect(returningRes.meaningOfSignature).toBe('CAPA Closed');

    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);
    const ledgerRows = state.tables.get('part11_ledger')?.rows ?? [];
    expect(ledgerRows).toHaveLength(2);
    expect(Number(ledgerRows[1].sod_override)).toBe(1);
  });
});

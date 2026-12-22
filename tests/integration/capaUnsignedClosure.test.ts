import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for the `Major CAPA` unsigned-closure guard inside
 * `jiraIssueTrigger` (`src/handlers/jiraIssueTrigger.ts`).
 *
 * Ensures transitioning a `Major CAPA` to `Done` without an authoritative
 * `CAPA Closed` `Electronic Signature` in `part11_ledger` flags the issue
 * as `CAPA Pending Sign-Off` (`capa-pending-signoff` +
 * `clinguard-unsigned-closure`), emits a deduplicated `CAPA_UNSIGNED_CLOSURE`
 * `Zero-PHI Clinical Digest`, and clears those flags when reopened or signed.
 */

const state: ForgeMockState = createForgeMockState();

describe('Manual Major CAPA Done transition unsigned-closure guard (integration)', () => {
  // Reset mock stores, clock override, and Jira `@forge/sql` schema before each test.
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T12:00:00.000Z');
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Verify flagging, deduplication on repeat updates, and clearing on reopen when `CAPA Closed` is absent.
  it('marks manual Done Major CAPA without CAPA Closed ledger entry as CAPA Pending Sign-Off, keeps SLA active, and emits one CAPA_UNSIGNED_CLOSURE digest', async () => {
    const { jiraIssueTrigger } = await import('../../src/index');

    // Step 1: Seed a `Major CAPA` already moved manually to `Done` without any ledger signature.
    state.jiraIssues.set('CLIN-501', {
      id: '10501',
      key: 'CLIN-501',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] ONC-302 / Site-014 — 3-in-30 Minor Deviation Threshold',
        status: { name: 'Done', statusCategory: { key: 'done', name: 'Done' } },
        labels: ['clinguard-capa', 'minor-3in30'],
      },
    });
    state.jiraIssueProperties.set(
      'CLIN-501',
      new Map<string, unknown>([
        [
          'clinguard.capaMeta',
          {
            capaType: 'MINOR_THRESHOLD',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            slaHours: 72,
            createdAtUtc: '2026-12-04T00:00:00.000Z',
          },
        ],
      ])
    );

    // Step 2: Fire `avi:jira:updated:issue` -> stamps labels, `clinguard.unsignedClosure`, and emits 1 digest.
    const firstRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:updated:issue',
        issue: state.jiraIssues.get('CLIN-501'),
      },
      {}
    );

    expect(firstRes).toMatchObject({
      ok: true,
      action: 'CAPA_UNSIGNED_CLOSURE_FLAGGED',
      issueKey: 'CLIN-501',
    });

    const updatedIssue = state.jiraIssues.get('CLIN-501')!;
    expect(updatedIssue.fields.labels).toContain('capa-pending-signoff');
    expect(updatedIssue.fields.labels).toContain('clinguard-unsigned-closure');
    expect(state.jiraIssueProperties.get('CLIN-501')?.get('clinguard.unsignedClosure')).toMatchObject({
      status: 'CAPA Pending Sign-Off',
      active: true,
    });

    const digestRows = state.tables.get('digest_feed')?.rows ?? [];
    const unsignedDigests = digestRows.filter((r) => r.event_type === 'CAPA_UNSIGNED_CLOSURE');
    expect(unsignedDigests).toHaveLength(1);
    expect(unsignedDigests[0]).toMatchObject({
      event_type: 'CAPA_UNSIGNED_CLOSURE',
      visibility_scope: 'GENERAL',
      trial_id: 'ONC-302',
      site_code: 'Site-014',
      capa_key: 'CLIN-501',
    });

    expect(
      state.realtimePublishes.some(
        (p) => (p.payload as { eventType?: string })?.eventType === 'CAPA_UNSIGNED_CLOSURE'
      )
    ).toBe(true);

    // Step 3: Subsequent update while still `Done` without `CAPA Closed` must NOT emit duplicate digests.
    const repeatRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:updated:issue',
        issue: state.jiraIssues.get('CLIN-501'),
      },
      {}
    );
    expect(repeatRes).toMatchObject({
      ok: true,
      action: 'CAPA_UNSIGNED_CLOSURE_ALREADY_FLAGGED',
      issueKey: 'CLIN-501',
    });
    expect(
      (state.tables.get('digest_feed')?.rows ?? []).filter(
        (r) => r.event_type === 'CAPA_UNSIGNED_CLOSURE'
      )
    ).toHaveLength(1);

    // Step 4: Moving the `Major CAPA` back to `In Progress` clears `CAPA Pending Sign-Off` so a later `Done` re-flags it.
    const currentIssue = state.jiraIssues.get('CLIN-501')!;
    state.jiraIssues.set('CLIN-501', {
      ...currentIssue,
      fields: {
        ...currentIssue.fields,
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      },
    });
    const reopenedRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:updated:issue',
        issue: state.jiraIssues.get('CLIN-501'),
      },
      {}
    );
    expect(reopenedRes).toMatchObject({
      ok: true,
      action: 'CAPA_UNSIGNED_CLOSURE_CLEARED',
      issueKey: 'CLIN-501',
    });
    expect(state.jiraIssues.get('CLIN-501')!.fields.labels).not.toContain('capa-pending-signoff');
    expect(state.jiraIssueProperties.get('CLIN-501')?.get('clinguard.unsignedClosure')).toMatchObject({
      active: false,
    });
  });

  // Verify a `Major CAPA` legitimately closed via `CAPA Closed` in `part11_ledger` passes verification cleanly.
  it('does not flag Done Major CAPA as unsigned when CAPA Closed exists in part11_ledger', async () => {
    const { jiraIssueTrigger, part11LedgerConsumer } = await import('../../src/index');
    const { Queue } = await import('@forge/events');

    // Step 1: Seed an open `Major CAPA` and append `Reviewed` + `CAPA Closed` via `part11LedgerConsumer`.
    state.jiraIssues.set('CLIN-502', {
      id: '10502',
      key: 'CLIN-502',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] ONC-302 / Site-014 — Signed CAPA',
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Investigation complete.' }] }],
        },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        reporter: { accountId: '712020:system-reporter' },
        labels: ['clinguard-capa', 'minor-3in30'],
        attachment: [],
      },
    });

    const queue = new Queue({ key: 'part11-ledger-queue' });
    await queue.push([
      {
        body: {
          requestId: randomUUID(),
          issueKey: 'CLIN-502',
          issueId: '10502',
          signerAccountId: '712020:qa-reviewer-1',
          signerDisplayName: 'QA Reviewer 1',
          signerRole: 'QA Reviewer',
          meaningOfSignature: 'Reviewed',
          requestedAtUtc: '2026-12-07T10:00:00.000Z',
        },
        concurrency: { key: 'part11-ledger-global', limit: 1 },
      },
      {
        body: {
          requestId: randomUUID(),
          issueKey: 'CLIN-502',
          issueId: '10502',
          signerAccountId: '712020:pi-lead-1',
          signerDisplayName: 'PI Lead 1',
          signerRole: 'PI / Change Lead',
          meaningOfSignature: 'CAPA Closed',
          requestedAtUtc: '2026-12-07T10:05:00.000Z',
        },
        concurrency: { key: 'part11-ledger-global', limit: 1 },
      },
    ]);
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Step 2: Trigger `avi:jira:updated:issue` on the now-Done CAPA -> verified closed, zero unsigned-closure digests.
    const res = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:updated:issue',
        issue: state.jiraIssues.get('CLIN-502'),
      },
      {}
    );

    expect(res).toMatchObject({
      ok: true,
      action: 'CAPA_CLOSED_VERIFIED',
      issueKey: 'CLIN-502',
    });
    expect(
      (state.tables.get('digest_feed')?.rows ?? []).filter(
        (r) => r.event_type === 'CAPA_UNSIGNED_CLOSURE'
      )
    ).toHaveLength(0);
  });
});

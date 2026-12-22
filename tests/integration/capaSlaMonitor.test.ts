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
 * Integration tests for the hourly `slaCheck` scheduled trigger and
 * `slaMonitor` evaluation loop (`src/handlers/lifecycle.ts`,
 * `src/escalation/slaMonitor.ts`).
 *
 * Verifies 24h (`IRB-Reportable Deviation` and `EHR Build Validation` SUP
 * failure) and 72h (3-in-30 `Minor Deviation` threshold) SLA breach detection,
 * `clinguard-unsigned-closure` continued SLA monitoring, `CAPA_OVERDUE` digest
 * deduplication across hourly runs, and flag cleanup upon `CAPA Closed`.
 */

const state: ForgeMockState = createForgeMockState();

/** Seeds a mock `Major CAPA` Jira issue and `clinguard.capaMeta` property for SLA evaluation. */
function seedMajorCapa(params: {
  key: string;
  id: string;
  capaType: 'IRB_REPORTABLE' | 'EHR_SUP_FAILURE' | 'MINOR_THRESHOLD';
  slaHours: number;
  createdAtUtc: string;
  statusName?: string;
  statusCategoryKey?: string;
  labels?: string[];
  trialId?: string | null;
  siteCode?: string | null;
}) {
  const typeLabel =
    params.capaType === 'IRB_REPORTABLE'
      ? 'irb-reportable'
      : params.capaType === 'EHR_SUP_FAILURE'
        ? 'ehr-sup-failure'
        : 'minor-3in30';

  state.jiraIssues.set(params.key, {
    id: params.id,
    key: params.key,
    fields: {
      project: { key: 'CLIN' },
      issuetype: { name: 'Major CAPA' },
      summary: `[Major CAPA] ${params.key}`,
      description: {
        type: 'doc',
        version: 1,
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Investigate CAPA.' }] }],
      },
      status: {
        name: params.statusName ?? 'In Progress',
        statusCategory: {
          key: params.statusCategoryKey ?? 'indeterminate',
          name: params.statusName ?? 'In Progress',
        },
      },
      reporter: { accountId: '712020:system-reporter' },
      created: params.createdAtUtc,
      labels: params.labels ?? ['clinguard-capa', typeLabel],
      attachment: [],
    },
  });

  state.jiraIssueProperties.set(
    params.key,
    new Map<string, unknown>([
      [
        'clinguard.capaMeta',
        {
          capaType: params.capaType,
          trialId: params.trialId ?? 'ONC-302',
          siteCode: params.siteCode ?? 'Site-014',
          slaHours: params.slaHours,
          createdAtUtc: params.createdAtUtc,
        },
      ],
    ])
  );
}

describe('Hourly CAPA SLA Monitor (slaCheck scheduledTrigger integration)', () => {
  // Reset mock stores, pin timestamp, and migrate Jira `@forge/sql` tables before each test.
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T12:00:00.000Z');
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Verify SLA breach detection at 24h and 72h thresholds and idempotent `CAPA_OVERDUE` digest emission.
  it('stamps sla-overdue on breached 24h (IRB & SUP) and 72h (3-in-30) open and unsigned-closed CAPAs, deduplicating CAPA_OVERDUE across hourly runs', async () => {
    vi.useFakeTimers();
    try {
      const now = new Date('2026-12-07T12:00:00.000Z');
      vi.setSystemTime(now);
      state.sqlNowOverride = now;

      // Step 1: Seed 4 Major CAPAs spanning breached 24h, unsigned-closed 24h, under-SLA 71h, and breached 73h.
      // 1a. IRB CAPA created 25h ago (breached 24h SLA).
      seedMajorCapa({
        key: 'CLIN-601',
        id: '10601',
        capaType: 'IRB_REPORTABLE',
        slaHours: 24,
        createdAtUtc: '2026-12-06T11:00:00.000Z',
      });

      // 1b. SUP FAILED CAPA manually moved to Done without `CAPA Closed`, created 24h ago (unsigned-closed, breached 24h SLA).
      seedMajorCapa({
        key: 'CLIN-602',
        id: '10602',
        capaType: 'EHR_SUP_FAILURE',
        slaHours: 24,
        createdAtUtc: '2026-12-06T12:00:00.000Z',
        statusName: 'Done',
        statusCategoryKey: 'done',
        labels: ['clinguard-capa', 'ehr-sup-failure', 'capa-pending-signoff', 'clinguard-unsigned-closure'],
        trialId: null,
        siteCode: null,
      });

      // 1c. Minor 3-in-30 CAPA created 71h ago (NOT breached yet at 72h SLA).
      seedMajorCapa({
        key: 'CLIN-603',
        id: '10603',
        capaType: 'MINOR_THRESHOLD',
        slaHours: 72,
        createdAtUtc: '2026-12-04T13:00:00.000Z',
      });

      // 1d. Minor 3-in-30 CAPA created 73h ago (breached 72h SLA).
      seedMajorCapa({
        key: 'CLIN-604',
        id: '10604',
        capaType: 'MINOR_THRESHOLD',
        slaHours: 72,
        createdAtUtc: '2026-12-04T11:00:00.000Z',
      });

      const { slaCheck } = await import('../../src/index');

      // Step 2: Run first hourly check -> CLIN-601, CLIN-602, and CLIN-604 are stamped `sla-overdue`.
      const firstRun = (await slaCheck({}, {})) as Record<string, unknown>;
      expect(firstRun.migrationCheck).toMatchObject({ enqueued: false, schemaVersion: 4 });
      expect(firstRun.slaResult).toMatchObject({
        checkedCount: 4,
        newlyBreachedKeys: ['CLIN-601', 'CLIN-602', 'CLIN-604'],
      });

      expect(state.jiraIssues.get('CLIN-601')!.fields.labels).toContain('sla-overdue');
      expect(state.jiraIssues.get('CLIN-602')!.fields.labels).toContain('sla-overdue');
      expect(state.jiraIssues.get('CLIN-603')!.fields.labels).not.toContain('sla-overdue');
      expect(state.jiraIssues.get('CLIN-604')!.fields.labels).toContain('sla-overdue');

      const overdueDigests1 = (state.tables.get('digest_feed')?.rows ?? []).filter(
        (r) => r.event_type === 'CAPA_OVERDUE'
      );
      expect(overdueDigests1.map((r) => r.capa_key).sort()).toEqual([
        'CLIN-601',
        'CLIN-602',
        'CLIN-604',
      ]);

      // Step 3: Advance 2 hours -> CLIN-603 crosses 72h SLA; CLIN-601/602/604 must NOT re-emit `CAPA_OVERDUE`.
      const later = new Date('2026-12-07T14:00:00.000Z');
      vi.setSystemTime(later);
      state.sqlNowOverride = later;

      const secondRun = (await slaCheck({}, {})) as Record<string, unknown>;
      expect(secondRun.slaResult).toMatchObject({
        checkedCount: 4,
        newlyBreachedKeys: ['CLIN-603'],
      });

      const overdueDigests2 = (state.tables.get('digest_feed')?.rows ?? []).filter(
        (r) => r.event_type === 'CAPA_OVERDUE'
      );
      expect(overdueDigests2).toHaveLength(4);
      expect(overdueDigests2.filter((r) => r.capa_key === 'CLIN-601')).toHaveLength(1);
      expect(overdueDigests2.filter((r) => r.capa_key === 'CLIN-602')).toHaveLength(1);
      expect(overdueDigests2.filter((r) => r.capa_key === 'CLIN-603')).toHaveLength(1);
      expect(overdueDigests2.filter((r) => r.capa_key === 'CLIN-604')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Verify `CAPA Closed` Electronic Signature clears overdue/unsigned-closure markers and excludes the CAPA from future scans.
  it('clears sla-overdue and unsigned-closure flags on CAPA Closed and skips closed CAPAs on subsequent slaCheck runs', async () => {
    vi.useFakeTimers();
    try {
      const now = new Date('2026-12-07T12:00:00.000Z');
      vi.setSystemTime(now);
      state.sqlNowOverride = now;

      // Step 1: Seed an unsigned-closed, SLA-breached Major CAPA and let `slaCheck` flag `sla-overdue`.
      seedMajorCapa({
        key: 'CLIN-605',
        id: '10605',
        capaType: 'IRB_REPORTABLE',
        slaHours: 24,
        createdAtUtc: '2026-12-06T00:00:00.000Z',
        statusName: 'Done',
        statusCategoryKey: 'done',
        labels: ['clinguard-capa', 'irb-reportable', 'capa-pending-signoff', 'clinguard-unsigned-closure'],
      });

      const { slaCheck, part11LedgerConsumer } = await import('../../src/index');
      const { Queue } = await import('@forge/events');

      await slaCheck({}, {});
      expect(state.jiraIssues.get('CLIN-605')!.fields.labels).toContain('sla-overdue');

      // Step 2: Append sequential `Reviewed` (QA Reviewer) and `CAPA Closed` (PI / Change Lead) signatures via `part11LedgerConsumer`.
      const queue = new Queue({ key: 'part11-ledger-queue' });
      await queue.push([
        {
          body: {
            requestId: randomUUID(),
            issueKey: 'CLIN-605',
            issueId: '10605',
            signerAccountId: '712020:qa-reviewer-1',
            signerDisplayName: 'QA Reviewer 1',
            signerRole: 'QA Reviewer',
            meaningOfSignature: 'Reviewed',
            requestedAtUtc: now.toISOString(),
          },
          concurrency: { key: 'part11-ledger-global', limit: 1 },
        },
        {
          body: {
            requestId: randomUUID(),
            issueKey: 'CLIN-605',
            issueId: '10605',
            signerAccountId: '712020:pi-lead-1',
            signerDisplayName: 'PI Lead 1',
            signerRole: 'PI / Change Lead',
            meaningOfSignature: 'CAPA Closed',
            requestedAtUtc: now.toISOString(),
          },
          concurrency: { key: 'part11-ledger-global', limit: 1 },
        },
      ]);
      await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

      // Step 3: Verify `sla-overdue`, `capa-pending-signoff`, and `clinguard-unsigned-closure` are cleared and next `slaCheck` skips it.
      const updatedLabels = state.jiraIssues.get('CLIN-605')!.fields.labels as string[];
      expect(updatedLabels).not.toContain('sla-overdue');
      expect(updatedLabels).not.toContain('capa-pending-signoff');
      expect(updatedLabels).not.toContain('clinguard-unsigned-closure');
      expect(state.jiraIssueProperties.get('CLIN-605')?.get('clinguard.slaBreach')).toMatchObject({
        overdue: false,
      });

      const afterCloseRun = (await slaCheck({}, {})) as Record<string, unknown>;
      expect(afterCloseRun.slaResult).toMatchObject({
        checkedCount: 0,
        newlyBreachedKeys: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

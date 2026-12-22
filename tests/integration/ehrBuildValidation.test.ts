import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for the HealthIT `EHR Build Validation` gate inside
 * `escalationConsumer` (`src/handlers/escalationConsumer.ts`,
 * `src/escalation/escalationPolicy.ts`).
 *
 * Covers the two-tier environment promotion model:
 * - `TST` `FAILED` / `PASSED`: toggles `tst-failed` on the anchor `EHR Build Change`
 *   without opening a `Major CAPA`, and deduplicates repeat `PASSED` digests.
 * - `SUP` `FAILED` / `PASSED`: opens at most one active `Major CAPA` per `changeId`
 *   linked to `SOP-EHR-02`, creates a `Blocks` link, sets `promotion-blocked`,
 *   and holds the gate until `CAPA Closed` is recorded in `part11_ledger`.
 */

const state: ForgeMockState = createForgeMockState();

/** Seeds an anchor `EHR Build Change` Jira issue for validation gate assertions. */
function seedAnchorEhrChangeIssue(issueKey = 'CLIN-EHR-402', labels: string[] = []) {
  state.jiraIssues.set(issueKey, {
    id: '10402',
    key: issueKey,
    fields: {
      project: { key: 'CLIN' },
      issuetype: { name: 'EHR Build Change' },
      summary: 'Epic Q4 Order Set Build EPIC-REL-402',
      labels,
      status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
    },
  });
}

describe('HealthIT EHR Build Validation Gate (escalationConsumer integration)', () => {
  // Reset mocks, run schema migrations, and seed the anchor `EHR Build Change` before each test.
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T12:00:00.000Z');
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
    seedAnchorEhrChangeIssue();
  });

  // Verify `TST` failures flag the anchor `EHR Build Change` without escalating and clear cleanly on `TST PASSED`.
  it('TST FAILED stamps tst-failed and emits EHR_VALIDATION_FAILED without CAPA; subsequent TST PASSED clears tst-failed and emits EHR_VALIDATION_CLEARED', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer } = await import('../../src/index');

    // Step 1: Enqueue `TST FAILED` -> stamps `tst-failed` and emits `EHR_VALIDATION_FAILED` without CAPA.
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push({
      body: {
        kind: 'EHR_VALIDATION',
        record: {
          validationId: 'EHR-VAL-402-TST-FAIL',
          sourceSystem: 'EHR',
          changeId: 'EPIC-REL-402',
          ehrVendor: 'Epic',
          sourceEnv: 'TST',
          targetEnv: 'SUP',
          checkStatus: 'FAILED',
          anchorChangeKey: 'CLIN-EHR-402',
          title: 'EPIC-REL-402 TST FAILED EHR Build Validation',
          summary: 'Epic TST order-set build validation FAILED for EPIC-REL-402.',
          occurredAt: new Date(now.getTime() - 60_000).toISOString(),
        },
      },
      concurrency: { key: 'ehr:EPIC-REL-402', limit: 1 },
    });

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const anchorAfterFail = state.jiraIssues.get('CLIN-EHR-402')!;
    expect(anchorAfterFail.fields.labels).toContain('tst-failed');
    expect(anchorAfterFail.fields.labels).not.toContain('promotion-blocked');

    const capasAfterTstFail = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(capasAfterTstFail).toHaveLength(0);

    const digestsAfterFail = state.tables.get('digest_feed')?.rows ?? [];
    expect(digestsAfterFail).toHaveLength(1);
    expect(digestsAfterFail[0].event_type).toBe('EHR_VALIDATION_FAILED');
    expect(digestsAfterFail[0].issue_key).toBe('CLIN-EHR-402');

    // Step 2: Subsequent `TST PASSED` clears `tst-failed` and emits `EHR_VALIDATION_CLEARED`.
    await queue.push({
      body: {
        kind: 'EHR_VALIDATION',
        record: {
          validationId: 'EHR-VAL-402-TST-PASS',
          sourceSystem: 'EHR',
          changeId: 'EPIC-REL-402',
          ehrVendor: 'Epic',
          sourceEnv: 'TST',
          targetEnv: 'SUP',
          checkStatus: 'PASSED',
          anchorChangeKey: 'CLIN-EHR-402',
          title: 'EPIC-REL-402 TST PASSED EHR Build Validation',
          summary: 'Epic TST order-set build validation PASSED for EPIC-REL-402.',
          occurredAt: now.toISOString(),
        },
      },
      concurrency: { key: 'ehr:EPIC-REL-402', limit: 1 },
    });

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const anchorAfterPass = state.jiraIssues.get('CLIN-EHR-402')!;
    expect(anchorAfterPass.fields.labels).not.toContain('tst-failed');
    expect(
      Array.from(state.jiraIssues.values()).filter(
        (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
      )
    ).toHaveLength(0);

    const digestsAfterPass = state.tables.get('digest_feed')?.rows ?? [];
    expect(digestsAfterPass.map((d) => d.event_type)).toEqual([
      'EHR_VALIDATION_FAILED',
      'EHR_VALIDATION_CLEARED',
    ]);

    // Step 3: A second `TST PASSED` (when `tst-failed` is already cleared) must not re-emit `EHR_VALIDATION_CLEARED`.
    await queue.push({
      body: {
        kind: 'EHR_VALIDATION',
        record: {
          validationId: 'EHR-VAL-402-TST-PASS-2',
          sourceSystem: 'EHR',
          changeId: 'EPIC-REL-402',
          ehrVendor: 'Epic',
          sourceEnv: 'TST',
          targetEnv: 'SUP',
          checkStatus: 'PASSED',
          anchorChangeKey: 'CLIN-EHR-402',
          title: 'EPIC-REL-402 TST PASSED #2',
          summary: 'Second TST validation passed.',
          occurredAt: new Date(now.getTime() + 60_000).toISOString(),
        },
      },
      concurrency: { key: 'ehr:EPIC-REL-402', limit: 1 },
    });

    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect((state.tables.get('digest_feed')?.rows ?? []).map((d) => d.event_type)).toEqual([
      'EHR_VALIDATION_FAILED',
      'EHR_VALIDATION_CLEARED',
    ]);
  });

  // Verify `SUP FAILED` opens a single `Major CAPA` per `changeId`, blocks promotion, and links `SOP-EHR-02`.
  it('SUP FAILED opens at most one active Major CAPA per changeId, links SOP-EHR-02, creates Blocks link, sets promotion-blocked, and emits CAPA_TRIGGERED', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer } = await import('../../src/index');

    // Step 1: First `SUP FAILED` opens Major CAPA, links `SOP-EHR-02`, creates `Blocks` link, and sets `promotion-blocked`.
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push({
      body: {
        kind: 'EHR_VALIDATION',
        record: {
          validationId: 'EHR-VAL-402-SUP-FAIL-1',
          sourceSystem: 'EHR',
          changeId: 'EPIC-REL-402',
          ehrVendor: 'Epic',
          sourceEnv: 'SUP',
          targetEnv: 'PROD',
          checkStatus: 'FAILED',
          anchorChangeKey: 'CLIN-EHR-402',
          title: 'EPIC-REL-402 SUP FAILED EHR Build Validation',
          summary: 'Epic SUP staging validation FAILED for EPIC-REL-402.',
          occurredAt: new Date(now.getTime() - 120_000).toISOString(),
        },
      },
      concurrency: { key: 'ehr:EPIC-REL-402', limit: 1 },
    });

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const capas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(capas).toHaveLength(1);
    const capaKey = capas[0].key;

    expect(state.jiraIssueProperties.get(capaKey)?.get('clinguard.escalationKey')).toBe(
      'ehr:EPIC-REL-402'
    );

    const remoteLinks = state.jiraRemoteLinks.filter((r) => r.issueKey === capaKey);
    expect(remoteLinks).toHaveLength(1);
    expect(String(remoteLinks[0].object.title)).toContain('SOP-EHR-02');

    expect(
      state.jiraIssueLinks.some(
        (l) =>
          l.type === 'Blocks' &&
          l.outwardIssue === capaKey &&
          l.inwardIssue === 'CLIN-EHR-402'
      )
    ).toBe(true);

    expect(state.jiraIssues.get('CLIN-EHR-402')!.fields.labels).toContain('promotion-blocked');

    const digests = state.tables.get('digest_feed')?.rows ?? [];
    expect(digests).toHaveLength(1);
    expect(digests[0].event_type).toBe('CAPA_TRIGGERED');
    expect(digests[0].capa_key).toBe(capaKey);

    // Step 2: Second `SUP FAILED` for the same `changeId` must NOT open a second `Major CAPA` or duplicate `Blocks` link.
    await queue.push({
      body: {
        kind: 'EHR_VALIDATION',
        record: {
          validationId: 'EHR-VAL-402-SUP-FAIL-2',
          sourceSystem: 'EHR',
          changeId: 'EPIC-REL-402',
          ehrVendor: 'Epic',
          sourceEnv: 'SUP',
          targetEnv: 'PROD',
          checkStatus: 'FAILED',
          anchorChangeKey: 'CLIN-EHR-402',
          title: 'EPIC-REL-402 SUP FAILED #2',
          summary: 'Second SUP failure while CAPA still open.',
          occurredAt: now.toISOString(),
        },
      },
      concurrency: { key: 'ehr:EPIC-REL-402', limit: 1 },
    });

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const capasAfterSecondFail = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(capasAfterSecondFail).toHaveLength(1);
    expect(capasAfterSecondFail[0].key).toBe(capaKey);
    expect(
      state.apiCalls.filter((c) => c.method === 'POST' && c.path === '/rest/api/3/issueLink')
    ).toHaveLength(1);
  });

  // Verify `SUP PASSED` records status while keeping `promotion-blocked` active until `CAPA Closed`.
  it('SUP PASSED updates latest validation status while keeping open SUP Major CAPA and promotion-blocked active until CAPA Closed', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer } = await import('../../src/index');

    // Step 1: Trigger `SUP FAILED` to open the active SUP Major CAPA and set `promotion-blocked`.
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push({
      body: {
        kind: 'EHR_VALIDATION',
        record: {
          validationId: 'EHR-VAL-402-SUP-FAIL',
          sourceSystem: 'EHR',
          changeId: 'EPIC-REL-402',
          ehrVendor: 'Epic',
          sourceEnv: 'SUP',
          targetEnv: 'PROD',
          checkStatus: 'FAILED',
          anchorChangeKey: 'CLIN-EHR-402',
          title: 'EPIC-REL-402 SUP FAILED',
          summary: 'SUP validation failed.',
          occurredAt: new Date(now.getTime() - 60_000).toISOString(),
        },
      },
      concurrency: { key: 'ehr:EPIC-REL-402', limit: 1 },
    });
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const capaKey = Array.from(state.jiraIssues.values()).find(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    )!.key;

    // Step 2: Subsequent `SUP PASSED` arrives BEFORE `CAPA Closed` is signed.
    await queue.push({
      body: {
        kind: 'EHR_VALIDATION',
        record: {
          validationId: 'EHR-VAL-402-SUP-PASS',
          sourceSystem: 'EHR',
          changeId: 'EPIC-REL-402',
          ehrVendor: 'Epic',
          sourceEnv: 'SUP',
          targetEnv: 'PROD',
          checkStatus: 'PASSED',
          anchorChangeKey: 'CLIN-EHR-402',
          title: 'EPIC-REL-402 SUP PASSED',
          summary: 'SUP validation passed after hotfix.',
          occurredAt: now.toISOString(),
        },
      },
      concurrency: { key: 'ehr:EPIC-REL-402', limit: 1 },
    });
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Step 3: Latest validation status updates to `PASSED` in `clinguard.ehrGate`, while hold remains active.
    const ehrGateProp = state.jiraIssueProperties
      .get('CLIN-EHR-402')
      ?.get('clinguard.ehrGate') as { supStatus?: string; promotionBlocked?: boolean; activeSupCapaKey?: string };
    expect(ehrGateProp?.supStatus).toBe('PASSED');
    expect(ehrGateProp?.promotionBlocked).toBe(true);
    expect(ehrGateProp?.activeSupCapaKey).toBe(capaKey);

    // Step 4: `promotion-blocked` hold and open SUP Major CAPA remain active until `CAPA Closed`.
    expect(state.jiraIssues.get('CLIN-EHR-402')!.fields.labels).toContain('promotion-blocked');
    expect(
      state.tables
        .get('digest_feed')
        ?.rows.some((r) => r.event_type === 'EHR_VALIDATION_CLEARED')
    ).toBe(false);

    // Step 5: Once `CAPA Closed` is recorded in `part11_ledger`, the active SUP CAPA lookup returns null.
    const { executeUpdate } = await import('../../src/db/sqlClient');
    const capaIssue = state.jiraIssues.get(capaKey)!;
    await executeUpdate(
      `INSERT INTO part11_ledger (id, request_id, seq_no, prev_hash, entry_hash, issue_key, issue_id, signer_account_id, signer_display_name, signer_role, meaning_of_signature, signed_at_utc, old_value_digest, new_value_digest, snapshot_json, sod_override, jira_sync_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        '00000000-0000-4000-8000-000000000111',
        '00000000-0000-4000-8000-000000000112',
        1,
        '0'.repeat(64),
        'e'.repeat(64),
        capaKey,
        capaIssue.id,
        'pi-user-1',
        'PI Lead',
        'PI / Change Lead',
        'CAPA Closed',
        now.toISOString(),
        'b'.repeat(64),
        'c'.repeat(64),
        '{}',
        0,
        'SYNCED',
      ]
    );

    const { findActiveCapaByEscalationKey } = await import(
      '../../src/escalation/jiraEscalationClient'
    );
    expect(await findActiveCapaByEscalationKey('ehr:EPIC-REL-402')).toBeNull();
  });
});

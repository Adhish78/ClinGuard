import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for the deterministic CAPA Escalation Engine
 * (`src/handlers/escalationConsumer.ts`, `src/escalation/escalationPolicy.ts`,
 * `src/escalation/jiraEscalationClient.ts`).
 *
 * Exercises trailing 30-day `(Trial ID, Site Code)` 3-in-30 threshold grouping,
 * retry idempotency across Jira vs. SQL lag, consolidation of 4th+ minor deviations
 * while a CAPA remains open (until `CAPA Closed` in `part11_ledger`), immediate
 * `IRB-Reportable Deviation` isolation with custom `Controlled SOP` mapping, and
 * JQL label fallback when `issue.property` indexing is unavailable.
 */

const state: ForgeMockState = createForgeMockState();

/** Returns an ISO-8601 timestamp offset backward by `days` from `now`. */
function daysAgoIso(now: Date, days: number): string {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

describe('CAPA Escalation Engine (escalationConsumer integration)', () => {
  // Freeze Date, reset mock stores, and run Jira `@forge/sql` migrations before each test.
  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date'] });
    const fixedNow = new Date('2026-12-07T12:00:00.000Z');
    vi.setSystemTime(fixedNow);
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = fixedNow;
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Restore real Date timers after each test to keep Vitest cleanup deterministic.
  afterEach(() => {
    vi.useRealTimers();
  });

  // Verify 3-in-30 window boundaries, trial/site partitioning, SOP fallback, and Zero-PHI Clinical Digest output.
  it('opens one unified Major CAPA with Controlled SOP remote link at 3-in-30 by (Trial ID, Site Code), isolating -31d and other trials', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer } = await import('../../src/index');

    // Step 1: Seed a manual Jira Protocol Deviation issue for ONC-302 / Site-014.
    state.jiraIssues.set('CLIN-12', {
      id: '10012',
      key: 'CLIN-12',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Protocol Deviation' },
        summary: 'Manual PD delayed lab draw',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });

    // Step 2: Enqueue -31d out-of-window, cross-trial ONC-401, and 2 valid in-window ONC-302 events.
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push([
      // Excluded: -31d outside trailing 30-day window
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-OLD-31D',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-001',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'Old deviation',
            summary: 'Old deviation at -31d',
            occurredAt: daysAgoIso(now, 31),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
      // Excluded from ONC-302: different Trial ID ONC-401 at the SAME Site-014
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-OTHER-TRIAL',
            sourceSystem: 'EDC',
            trialId: 'ONC-401',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-002',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'Other trial deviation',
            summary: 'Trial ONC-401 at Site-014',
            occurredAt: daysAgoIso(now, 3),
          },
        },
        concurrency: { key: 'trial:ONC-401:site:Site-014', limit: 1 },
      },
      // 1st in window for ONC-302 / Site-014 (-30d exact boundary)
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-2026-001',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-089',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'Minor 1',
            summary: 'First minor deviation at exact -30d boundary',
            occurredAt: daysAgoIso(now, 30),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
      // 2nd in window for ONC-302 / Site-014 (-4d)
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-2026-002',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-104',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'DELAYED_LAB_SHIPMENT',
            title: 'Minor 2',
            summary: 'Second minor deviation',
            occurredAt: daysAgoIso(now, 4),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
    ]);

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Still below 3 eligible events for ONC-302 / Site-014 -> no Major CAPA or digest yet.
    expect(state.jiraIssues.size).toBe(1);
    expect(state.tables.get('digest_feed')?.rows ?? []).toHaveLength(0);

    // Step 3: Enqueue 3rd in-window event (manual Jira Protocol Deviation with unmapped category -> SOP fallback).
    await queue.push({
      body: {
        kind: 'JIRA_DEVIATION',
        record: {
          issueKey: 'CLIN-12',
          issueId: '10012',
          trialId: 'ONC-302',
          siteCode: 'Site-014',
          severity: 'MINOR_DEVIATION',
          deviationCategory: 'UNMAPPED_CUSTOM_CATEGORY',
          occurredAt: daysAgoIso(now, 1),
          quarantined: false,
        },
      },
      concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
    });

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Step 4: Verify unified Major CAPA, issue property, issue link, Controlled SOP remote link, SQL stamps, and digest.
    const createdCapas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(createdCapas).toHaveLength(1);
    const capaKey = createdCapas[0].key;

    // Deterministic clinguard.escalationKey property stamped
    expect(state.jiraIssueProperties.get(capaKey)?.get('clinguard.escalationKey')).toBe(
      'trial:ONC-302:site:Site-014'
    );

    // Triggering Jira issue linked to Major CAPA
    expect(
      state.jiraIssueLinks.some(
        (l) =>
          (l.inwardIssue === capaKey && l.outwardIssue === 'CLIN-12') ||
          (l.inwardIssue === 'CLIN-12' && l.outwardIssue === capaKey)
      )
    ).toBe(true);

    // Controlled SOP fallback attached via Remote Issue Link
    const remoteLinks = state.jiraRemoteLinks.filter((r) => r.issueKey === capaKey);
    expect(remoteLinks).toHaveLength(1);
    expect(String(remoteLinks[0].object.title)).toContain('SOP-GCP-04');
    expect(String(remoteLinks[0].object.title)).toContain('v3.2');

    // Only the 3 eligible ONC-302 / Site-014 rows within -30d are stamped with escalated_capa_key
    const devRows = state.tables.get('deviation_events')?.rows ?? [];
    const stamped = devRows.filter((r) => r.escalated_capa_key === capaKey);
    expect(stamped.map((r) => r.external_record_id).sort()).toEqual([
      'CLIN-12',
      'EDC-2026-001',
      'EDC-2026-002',
    ]);
    const oldRow = devRows.find((r) => r.external_record_id === 'EDC-OLD-31D');
    expect(oldRow?.escalated_capa_key).toBeNull();
    const otherTrialRow = devRows.find((r) => r.external_record_id === 'EDC-OTHER-TRIAL');
    expect(otherTrialRow?.escalated_capa_key).toBeNull();

    // CAPA_TRIGGERED Zero-PHI digest persisted and published to realtime
    const digestRows = state.tables.get('digest_feed')?.rows ?? [];
    expect(digestRows).toHaveLength(1);
    expect(digestRows[0].event_type).toBe('CAPA_TRIGGERED');
    expect(digestRows[0].capa_key).toBe(capaKey);
    expect(state.realtimePublishes.some((p) => p.channel === 'clinguard:digests:general')).toBe(true);
  });

  // Verify Jira-level deduplication and SQL idempotency when a queue retry fires after partial failure.
  it('prevents duplicate CAPA creation across retries even if SQL stamping lagged behind Jira creation', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer } = await import('../../src/index');

    // Step 1: Seed 2 minor deviations (below threshold).
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push([
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-R1',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-001',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'R1',
            summary: 'R1',
            occurredAt: daysAgoIso(now, 5),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-R2',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-002',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'R2',
            summary: 'R2',
            occurredAt: daysAgoIso(now, 3),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
    ]);
    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(state.jiraIssues.size).toBe(0);

    // Step 2: Pre-create an open Major CAPA with `clinguard.escalationKey` (simulating Jira creation before SQL stamp).
    state.jiraIssues.set('CLIN-150', {
      id: '10150',
      key: 'CLIN-150',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: 'Existing threshold CAPA',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });
    state.jiraIssueProperties.set(
      'CLIN-150',
      new Map([['clinguard.escalationKey', 'trial:ONC-302:site:Site-014']])
    );

    await queue.push({
      body: {
        kind: 'EDC_DEVIATION',
        record: {
          recordId: 'EDC-R3',
          sourceSystem: 'EDC',
          trialId: 'ONC-302',
          siteCode: 'Site-014',
          subjectToken: 'SUBJ-014-003',
          severity: 'MINOR_DEVIATION',
          deviationCategory: 'OUT_OF_WINDOW_VISIT',
          title: 'R3',
          summary: 'R3',
          occurredAt: daysAgoIso(now, 1),
        },
      },
      concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
    });

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Step 3: Must reuse CLIN-150 without calling POST /rest/api/3/issue to create a duplicate Major CAPA.
    const createdCapas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(createdCapas).toHaveLength(1);
    expect(createdCapas[0].key).toBe('CLIN-150');
    expect(
      state.apiCalls.some((c) => c.method === 'POST' && c.path === '/rest/api/3/issue')
    ).toBe(false);

    // Step 4: Replay exact same 3rd event -> strictly deduplicated, no extra digest emitted.
    await queue.push({
      body: {
        kind: 'EDC_DEVIATION',
        record: {
          recordId: 'EDC-R3',
          sourceSystem: 'EDC',
          trialId: 'ONC-302',
          siteCode: 'Site-014',
          subjectToken: 'SUBJ-014-003',
          severity: 'MINOR_DEVIATION',
          deviationCategory: 'OUT_OF_WINDOW_VISIT',
          title: 'R3',
          summary: 'R3',
          occurredAt: daysAgoIso(now, 1),
        },
      },
      concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
    });
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const digests = state.tables.get('digest_feed')?.rows ?? [];
    expect(digests).toHaveLength(1);
    expect(digests[0].event_type).toBe('CAPA_TRIGGERED');
  });

  // Verify 4th+ minor deviations attach to the open Major CAPA and a fresh 3-in-30 cycle starts only after `CAPA Closed`.
  it('consolidates 4th+ minor deviations while open and resets counter after CAPA Closed', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer } = await import('../../src/index');

    const queue = new Queue({ key: 'escalation-queue' });

    /** Helper to enqueue a Minor Deviation EDC event for ONC-302 / Site-014. */
    const pushEdc = (id: string, daysAgo: number) =>
      queue.push({
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: id,
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: `SUBJ-${id}`,
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: id,
            summary: id,
            occurredAt: daysAgoIso(now, daysAgo),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      });

    // Step 1 (Cycle 1): 3 events -> opens Major CAPA #1.
    await pushEdc('EDC-C1-1', 10);
    await pushEdc('EDC-C1-2', 8);
    await pushEdc('EDC-C1-3', 6);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const firstCapas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(firstCapas).toHaveLength(1);
    const capa1Key = firstCapas[0].key;

    // Step 2: 4th event while CAPA #1 is open -> attaches to CAPA #1, updates `linkedDeviationCount`, emits `CAPA_UPDATED`.
    await pushEdc('EDC-C1-4', 4);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    expect(
      Array.from(state.jiraIssues.values()).filter(
        (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
      )
    ).toHaveLength(1);
    expect(
      (state.jiraIssueProperties.get(capa1Key)?.get('clinguard.capaMeta') as { linkedDeviationCount?: number })
        ?.linkedDeviationCount
    ).toBe(4);

    const devRowsAfter4th = state.tables.get('deviation_events')?.rows ?? [];
    expect(devRowsAfter4th.find((r) => r.external_record_id === 'EDC-C1-4')?.escalated_capa_key).toBe(
      capa1Key
    );
    const digestsAfter4th = state.tables.get('digest_feed')?.rows ?? [];
    expect(digestsAfter4th.map((d) => d.event_type)).toEqual(['CAPA_TRIGGERED', 'CAPA_UPDATED']);

    // Step 3: Manual Jira transition to Done WITHOUT `CAPA Closed` in `part11_ledger` keeps CAPA #1 active.
    const capa1 = state.jiraIssues.get(capa1Key)!;
    state.jiraIssues.set(capa1Key, {
      ...capa1,
      fields: {
        ...capa1.fields,
        status: { name: 'Done', statusCategory: { key: 'done', name: 'Done' } },
      },
    });
    await pushEdc('EDC-C1-5', 3);
    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(
      (state.jiraIssueProperties.get(capa1Key)?.get('clinguard.capaMeta') as { linkedDeviationCount?: number })
        ?.linkedDeviationCount
    ).toBe(5);

    // Step 4: Authoritative `CAPA Closed` in `part11_ledger` closes CAPA #1 -> cycle resets; 2 new events must NOT open CAPA #2.
    const { executeUpdate } = await import('../../src/db/sqlClient');
    await executeUpdate(
      `INSERT INTO part11_ledger (id, request_id, seq_no, prev_hash, entry_hash, issue_key, issue_id, signer_account_id, signer_display_name, signer_role, meaning_of_signature, signed_at_utc, old_value_digest, new_value_digest, snapshot_json, sod_override, jira_sync_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        1,
        '0'.repeat(64),
        'a'.repeat(64),
        capa1Key,
        capa1.id,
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

    await pushEdc('EDC-C2-1', 2);
    await pushEdc('EDC-C2-2', 2);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    expect(
      Array.from(state.jiraIssues.values()).filter(
        (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
      )
    ).toHaveLength(1);

    // Step 5: 3rd fresh event in Cycle 2 opens Major CAPA #2, leaving 5 rows on CAPA #1 and 3 rows on CAPA #2.
    await pushEdc('EDC-C2-3', 1);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const allCapas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(allCapas).toHaveLength(2);
    const capa2Key = allCapas.find((c) => c.key !== capa1Key)!.key;

    const devRowsFinal = state.tables.get('deviation_events')?.rows ?? [];
    expect(devRowsFinal.filter((r) => r.escalated_capa_key === capa1Key)).toHaveLength(5);
    expect(devRowsFinal.filter((r) => r.escalated_capa_key === capa2Key)).toHaveLength(3);
  });

  // Verify IRB-Reportable Deviation bypasses minor threshold grouping and resolves custom Controlled SOP mappings.
  it('immediately opens a dedicated Major CAPA for IRB-Reportable Deviation isolated from minor CAPAs and uses custom SOP mapping', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer } = await import('../../src/index');

    // Step 1: Configure custom Controlled SOP mapping for INFORMED_CONSENT_MISSING in `@forge/kvs`.
    state.kvs.set('config:sop-mappings', {
      INFORMED_CONSENT_MISSING: {
        sopCode: 'SOP-IRB-99',
        sopVersion: 'v4.1',
        title: 'Controlled SOP: Custom IRB Consent Escalation',
        pageId: '990011',
        relativeUrl: '/wiki/spaces/CLIN/pages/990011',
      },
    });

    // Step 2: Seed a pre-existing open minor-threshold CAPA for ONC-302 / Site-014 (must not absorb IRB event).
    state.jiraIssues.set('CLIN-110', {
      id: '10110',
      key: 'CLIN-110',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: 'Existing minor threshold CAPA',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });
    state.jiraIssueProperties.set(
      'CLIN-110',
      new Map([['clinguard.escalationKey', 'trial:ONC-302:site:Site-014']])
    );

    // Step 3: Push IRB-Reportable Deviation with dedicated `irb:EDC:<id>` concurrency key.
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push({
      body: {
        kind: 'EDC_DEVIATION',
        record: {
          recordId: 'EDC-IRB-001',
          sourceSystem: 'EDC',
          trialId: 'ONC-302',
          siteCode: 'Site-014',
          subjectToken: 'SUBJ-014-777',
          severity: 'IRB_REPORTABLE',
          deviationCategory: 'INFORMED_CONSENT_MISSING',
          title: 'Missed informed consent',
          summary: 'IRB-Reportable consent deviation',
          occurredAt: now.toISOString(),
        },
      },
      concurrency: { key: 'irb:EDC:EDC-IRB-001', limit: 1 },
    });

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Step 4: Verify a separate IRB Major CAPA was opened and linked to SOP-IRB-99 v4.1.
    const irbCapas = Array.from(state.jiraIssues.values()).filter(
      (i) => i.key !== 'CLIN-110' && (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(irbCapas).toHaveLength(1);
    const irbCapaKey = irbCapas[0].key;
    expect(state.jiraIssueProperties.get(irbCapaKey)?.get('clinguard.escalationKey')).toBe(
      'irb:EDC:EDC-IRB-001'
    );

    const remoteLinks = state.jiraRemoteLinks.filter((r) => r.issueKey === irbCapaKey);
    expect(remoteLinks).toHaveLength(1);
    expect(String(remoteLinks[0].object.title)).toContain('SOP-IRB-99 v4.1');
    expect(String(remoteLinks[0].object.url)).toBe(
      'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/990011'
    );
  });

  // Verify JQL label search rescues deduplication if `issue.property` JQL fails and `@forge/kvs` cache is cold.
  it('uses JQL label fallback to prevent duplicate CAPAs if issue.property JQL fails and KVS cache is cold', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { buildEscalationJqlLabel } = await import('../../src/escalation/escalationPolicy');
    const { escalationConsumer } = await import('../../src/index');

    const escKey = 'trial:ONC-302:site:Site-014';
    const escLabel = buildEscalationJqlLabel(escKey);

    // Step 1: Seed existing Major CAPA carrying only the deterministic escalation JQL label.
    state.jiraIssues.set('CLIN-180', {
      id: '10180',
      key: 'CLIN-180',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: 'Existing threshold CAPA via label',
        labels: ['clinguard-capa', 'minor-3in30', escLabel],
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });

    // Step 2: Simulate `issue.property` JQL returning 400 while label JQL succeeds.
    state.apiHandlers.push({
      match: (req) =>
        req.path === '/rest/api/3/search/jql' &&
        typeof req.body === 'string' &&
        req.body.includes('issue.property'),
      handle: () => ({ status: 400, body: { errorMessages: ['issue.property index unavailable'] } }),
    });

    // Step 3: Push 3 minor deviations; consumer must discover and reuse CLIN-180 via label fallback.
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push([
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-FB-1',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-001',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'FB1',
            summary: 'FB1',
            occurredAt: daysAgoIso(now, 5),
          },
        },
        concurrency: { key: escKey, limit: 1 },
      },
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-FB-2',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-002',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'FB2',
            summary: 'FB2',
            occurredAt: daysAgoIso(now, 3),
          },
        },
        concurrency: { key: escKey, limit: 1 },
      },
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-FB-3',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-003',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'FB3',
            summary: 'FB3',
            occurredAt: daysAgoIso(now, 1),
          },
        },
        concurrency: { key: escKey, limit: 1 },
      },
    ]);

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const capas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(capas).toHaveLength(1);
    expect(capas[0].key).toBe('CLIN-180');
  });
});

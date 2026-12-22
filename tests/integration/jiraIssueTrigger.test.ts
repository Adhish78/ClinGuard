import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for `jiraIssueTrigger` manual Protocol Deviation ingestion
 * and escalation routing (`src/handlers/jiraIssueTrigger.ts` ->
 * `src/handlers/escalationConsumer.ts`).
 *
 * Verifies loop prevention on non-`Protocol Deviation` issues (e.g. `Major CAPA`),
 * graceful skipping when Trial ID / Site Code fields are incomplete at creation,
 * `customFieldsStatus: 'OMITTED'` REST hydration on update, and immediate
 * `IRB-Reportable Deviation` upgrade escalation even after minor-threshold stamping.
 */

const state: ForgeMockState = createForgeMockState();

/** Returns an ISO-8601 timestamp offset backward by `days` from `now`. */
function daysAgoIso(now: Date, days: number): string {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

describe('jiraIssueTrigger manual Protocol Deviation escalation (integration)', () => {
  // Reset module caches, deterministic clock, and Jira `@forge/sql` schema before each test.
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T12:00:00.000Z');
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Ensure app-created `Major CAPA` issues are ignored by the trigger so escalation cannot recurse.
  it('ignores non-Protocol Deviation issues such as Major CAPA to prevent self-triggering loops', async () => {
    const { jiraIssueTrigger } = await import('../../src/index');

    const res = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        issue: {
          id: '10200',
          key: 'CLIN-200',
          fields: {
            issuetype: { name: 'Major CAPA' },
            summary: '[Major CAPA] ONC-302 / Site-014',
          },
        },
      },
      {}
    );

    expect(res).toMatchObject({ ok: true, action: 'IGNORED_ISSUE_TYPE' });
    expect(state.queues.get('escalation-queue') ?? []).toHaveLength(0);
  });

  // Verify deferred escalation when Trial ID / Site Code are missing on create and hydrated later on update.
  it('skips missing Trial ID / Site Code on creation and triggers escalation once populated via updated trigger (including OMITTED hydration)', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer, jiraIssueTrigger } = await import('../../src/index');

    // Step 1: Seed 2 existing Minor Deviation EDC events in `deviation_events` for ONC-302 / Site-014.
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push([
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
            summary: 'Minor 1',
            occurredAt: daysAgoIso(now, 10),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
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
            summary: 'Minor 2',
            occurredAt: daysAgoIso(now, 4),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
    ]);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Step 2: Create manual Protocol Deviation with missing Site Code -> gracefully skipped, no error.
    state.jiraIssues.set('CLIN-55', {
      id: '10055',
      key: 'CLIN-55',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Protocol Deviation' },
        summary: 'Manual deviation missing site',
        created: now.toISOString(),
        customfield_10100: 'ONC-302',
        customfield_10101: '',
        customfield_10102: { value: 'Minor Deviation' },
        customfield_10103: 'OUT_OF_WINDOW_VISIT',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });

    const createRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-55'),
      },
      {}
    );
    expect(createRes).toMatchObject({ ok: true, action: 'SKIPPED_MISSING_FIELDS' });
    expect(state.queues.get('escalation-queue') ?? []).toHaveLength(0);

    // Step 3: User populates Site Code; trigger receives `customFieldsStatus: 'OMITTED'` -> hydrates via REST & enqueues.
    const existing = state.jiraIssues.get('CLIN-55')!;
    state.jiraIssues.set('CLIN-55', {
      ...existing,
      fields: {
        ...existing.fields,
        customfield_10101: 'Site-014',
      },
    });

    const updateRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:updated:issue',
        customFieldsStatus: 'OMITTED',
        issue: {
          id: '10055',
          key: 'CLIN-55',
          fields: {
            issuetype: { name: 'Protocol Deviation' },
            created: now.toISOString(),
          },
        },
      },
      {}
    );
    expect(updateRes).toMatchObject({
      ok: true,
      action: 'ENQUEUED',
      concurrencyKey: 'trial:ONC-302:site:Site-014',
    });

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Step 4: Confirm the 3rd event (manual Protocol Deviation) breached 3-in-30 and stamped all 3 rows.
    const capas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(capas).toHaveLength(1);
    const devRows = state.tables.get('deviation_events')?.rows ?? [];
    expect(devRows.filter((r) => r.escalated_capa_key === capas[0].key)).toHaveLength(3);
  });

  // Verify severity upgrade from Minor Deviation to IRB-Reportable Deviation uses a per-issue `irb:JIRA:<key>` escalation key.
  it('immediately opens a dedicated Major CAPA when a manual Minor Deviation is upgraded to IRB-Reportable Deviation', async () => {
    const now = state.sqlNowOverride!;
    const { escalationConsumer, jiraIssueTrigger } = await import('../../src/index');

    // Step 1: Log initial Minor Deviation for CLIN-77 (count = 1, below 3-in-30 threshold).
    state.jiraIssues.set('CLIN-77', {
      id: '10077',
      key: 'CLIN-77',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Protocol Deviation' },
        summary: 'Protocol deviation initially minor',
        created: now.toISOString(),
        customfield_10100: 'ONC-302',
        customfield_10101: 'Site-014',
        customfield_10102: { value: 'Minor Deviation' },
        customfield_10103: 'INFORMED_CONSENT_MISSING',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });

    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-77'),
      },
      {}
    );
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Only 1 Minor Deviation event exists so far -> no Major CAPA opened yet.
    expect(
      Array.from(state.jiraIssues.values()).filter(
        (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
      )
    ).toHaveLength(0);

    // Step 2: Upgrade severity from Minor Deviation -> IRB-Reportable Deviation and re-fire update trigger.
    const prev = state.jiraIssues.get('CLIN-77')!;
    state.jiraIssues.set('CLIN-77', {
      ...prev,
      fields: {
        ...prev.fields,
        customfield_10102: { value: 'IRB-Reportable Deviation' },
      },
    });

    const upgradeRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:updated:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-77'),
      },
      {}
    );
    expect(upgradeRes).toMatchObject({
      ok: true,
      action: 'ENQUEUED',
      concurrencyKey: 'irb:JIRA:CLIN-77',
    });

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Confirm a dedicated IRB Major CAPA was created with `irb:JIRA:CLIN-77`.
    const capas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(capas).toHaveLength(1);
    expect(state.jiraIssueProperties.get(capas[0].key)?.get('clinguard.escalationKey')).toBe(
      'irb:JIRA:CLIN-77'
    );
  });

  // Verify an IRB-Reportable upgrade still opens a dedicated Major CAPA even if the issue already participated in a minor-threshold CAPA.
  it('opens a dedicated IRB Major CAPA even when upgrading a manual Minor Deviation already stamped into a minor threshold CAPA', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer, jiraIssueTrigger } = await import('../../src/index');

    // Step 1: 2 EDC Minor Deviations + 1 manual Jira Minor Deviation -> opens 1 minor-threshold Major CAPA.
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push([
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-UPG-1',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-010',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'U1',
            summary: 'U1',
            occurredAt: daysAgoIso(now, 6),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-UPG-2',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-011',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'U2',
            summary: 'U2',
            occurredAt: daysAgoIso(now, 3),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
    ]);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Step 2: Create and process the 3rd minor deviation (CLIN-88), opening the minor-threshold Major CAPA.
    state.jiraIssues.set('CLIN-88', {
      id: '10088',
      key: 'CLIN-88',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Protocol Deviation' },
        summary: '3rd minor PD later upgraded to IRB',
        created: now.toISOString(),
        customfield_10100: 'ONC-302',
        customfield_10101: 'Site-014',
        customfield_10102: { value: 'Minor Deviation' },
        customfield_10103: 'INFORMED_CONSENT_MISSING',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });

    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-88'),
      },
      {}
    );
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const minorCapas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(minorCapas).toHaveLength(1);
    const minorCapaKey = minorCapas[0].key;

    // Step 3: Upgrade CLIN-88 to IRB-Reportable Deviation -> must still open a dedicated IRB Major CAPA.
    const existing = state.jiraIssues.get('CLIN-88')!;
    state.jiraIssues.set('CLIN-88', {
      ...existing,
      fields: {
        ...existing.fields,
        customfield_10102: { value: 'IRB-Reportable Deviation' },
      },
    });

    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:updated:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-88'),
      },
      {}
    );
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Confirm both the earlier minor-threshold Major CAPA and the new IRB Major CAPA exist.
    const allCapas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(allCapas).toHaveLength(2);
    const irbCapa = allCapas.find((c) => c.key !== minorCapaKey)!;
    expect(state.jiraIssueProperties.get(irbCapa.key)?.get('clinguard.escalationKey')).toBe(
      'irb:JIRA:CLIN-88'
    );
  });
});

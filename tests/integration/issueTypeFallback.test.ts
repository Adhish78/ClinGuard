import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for standard Jira issue-type fallback (`Task` -> `Bug` ->
 * first non-subtask), `clinguard.issueRole` + label resolution across JQL, SLA,
 * Part 11 signing, SOP byline, 1-click **Track with ClinGuard** onboarding, and
 * site-wide untracked PHI **Quarantine** scanning.
 */

const state: ForgeMockState = createForgeMockState();

function daysAgoIso(now: Date, days: number): string {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

describe('Standard issue-type fallback & 1-click Track with ClinGuard (integration)', () => {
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

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates Major CAPA and EHR Build Change using Task -> Bug -> first non-subtask fallback, stamps clinguard.issueRole + labels, and deduplicates via JQL without custom issue types', async () => {
    const now = state.sqlNowOverride!;
    state.jiraProjects = [{ id: '10010', key: 'OPS', name: 'Operations' }];
    // Project OPS has standard types only (no Major CAPA / EHR Build Change); Task is preferred over Bug.
    state.jiraProjectIssueTypes.set('OPS', [
      { id: '10099', name: 'Sub-task', subtask: true },
      { id: '10002', name: 'Bug', subtask: false },
      { id: '10001', name: 'Task', subtask: false },
    ]);

    const { Queue } = await import('@forge/events');
    const { escalationConsumer } = await import('../../src/index');
    const {
      createAnchorEhrChangeIssue,
      findActiveCapaByEscalationKey,
    } = await import('../../src/escalation/jiraEscalationClient');
    const { buildEscalationKey } = await import('../../src/escalation/escalationPolicy');

    // Step 1: Ingest 3 minor deviations to trigger Major CAPA creation on a site without custom issue types.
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
            title: 'M1',
            summary: 'M1',
            occurredAt: daysAgoIso(now, 6),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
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
            title: 'M2',
            summary: 'M2',
            occurredAt: daysAgoIso(now, 4),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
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
            title: 'M3',
            summary: 'M3',
            occurredAt: daysAgoIso(now, 2),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
    ]);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const createdIssues = Array.from(state.jiraIssues.values());
    expect(createdIssues).toHaveLength(1);
    const capaIssue = createdIssues[0];
    expect(capaIssue.key).toMatch(/^OPS-\d+$/);
    expect((capaIssue.fields.issuetype as { name?: string })?.name).toBe('Task');
    expect(capaIssue.fields.labels).toContain('clinguard-capa');
    expect(state.jiraIssueProperties.get(capaIssue.key)?.get('clinguard.issueRole')).toBe(
      'MAJOR_CAPA'
    );

    // Step 2: Clear KVS active-CAPA pointer & strip clinguard.escalationKey property to force JQL label fallback.
    const escKey = buildEscalationKey({
      kind: 'MINOR_THRESHOLD',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
    });
    state.kvs.delete(`esc:active-capa:${escKey}`);
    state.jiraIssueProperties.get(capaIssue.key)?.delete('clinguard.escalationKey');

    const dedupKey = await findActiveCapaByEscalationKey(escKey);
    expect(dedupKey).toBe(capaIssue.key);

    // Step 3: Verify Bug fallback and first non-subtask fallback for EHR Build Change creation.
    state.jiraProjectIssueTypes.set('OPS', [
      { id: '10099', name: 'Sub-task', subtask: true },
      { id: '10002', name: 'Bug', subtask: false },
      { id: '10003', name: 'Story', subtask: false },
    ]);
    const bugEhr = await createAnchorEhrChangeIssue('EPIC-REL-501', now);
    const bugIssue = state.jiraIssues.get(bugEhr.key)!;
    expect((bugIssue.fields.issuetype as { name?: string })?.name).toBe('Bug');
    expect(bugIssue.fields.labels).toContain('clinguard-ehr-change');
    expect(state.jiraIssueProperties.get(bugEhr.key)?.get('clinguard.issueRole')).toBe(
      'EHR_BUILD_CHANGE'
    );

    state.jiraProjectIssueTypes.set('OPS', [
      { id: '10099', name: 'Sub-task', subtask: true },
      { id: '10003', name: 'Incident', subtask: false },
    ]);
    const incidentEhr = await createAnchorEhrChangeIssue('EPIC-REL-502', now);
    const incidentIssue = state.jiraIssues.get(incidentEhr.key)!;
    expect((incidentIssue.fields.issuetype as { name?: string })?.name).toBe('Incident');
    expect(incidentIssue.fields.labels).toContain('clinguard-ehr-change');
    expect(state.jiraIssueProperties.get(incidentEhr.key)?.get('clinguard.issueRole')).toBe(
      'EHR_BUILD_CHANGE'
    );
  });

  it('runs hourly SLA sweeps and Confluence SOP byline REST fallback against fallback Task CAPAs on sites without custom issue types', async () => {
    state.jiraProjects = [{ id: '10010', key: 'OPS', name: 'Operations' }];
    state.jiraProjectIssueTypes.set('OPS', [{ id: '10001', name: 'Task', subtask: false }]);
    state.kvs.set('config:jira-project-key', 'OPS');

    // Seed an overdue fallback Task Major CAPA (created 80h ago, 72h SLA) and link it to SOP-GCP-04 (991001).
    state.jiraIssues.set('OPS-201', {
      id: '10201',
      key: 'OPS-201',
      fields: {
        project: { key: 'OPS' },
        issuetype: { name: 'Task' },
        summary: '[Major CAPA] ONC-302 / Site-014 — Fallback Task',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        created: '2026-12-04T04:00:00.000Z',
        labels: ['clinguard-capa', 'minor-3in30'],
      },
    });
    state.jiraIssueProperties.set(
      'OPS-201',
      new Map<string, unknown>([
        ['clinguard.issueRole', 'MAJOR_CAPA'],
        [
          'clinguard.capaMeta',
          {
            capaType: 'MINOR_THRESHOLD',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            slaHours: 72,
            createdAtUtc: '2026-12-04T04:00:00.000Z',
          },
        ],
      ])
    );
    state.jiraRemoteLinks.push({
      issueKey: 'OPS-201',
      globalId: 'clinguard:sop:SOP-GCP-04:v3.2',
      object: {
        url: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/991001',
        title: 'SOP-GCP-04 v3.2 — Controlled SOP: GCP Protocol Deviation & CAPA Management',
      },
    });

    // Confluence page & empty TWG response so sopBylineResolver uses Jira REST fallback.
    state.apiHandlers.push(
      {
        match: (req) => req.product === 'confluence' && req.path === '/wiki/api/v2/pages/991001',
        handle: () => ({
          status: 200,
          body: {
            id: '991001',
            title: 'SOP-GCP-04 v3.2 — Controlled SOP',
            status: 'current',
            spaceId: '12345',
            _links: { webui: '/spaces/CLIN/pages/991001' },
          },
        }),
      },
      {
        match: (req) =>
          req.product === 'confluence' && req.path.startsWith('/wiki/api/v2/pages/991001/properties'),
        handle: () => ({ status: 200, body: { results: [] } }),
      },
      {
        match: (req) => req.product === 'teamwork-graph',
        handle: () => ({ status: 200, body: { data: { teamworkGraph: { customQuery: { edges: [] } } } } }),
      }
    );

    const { slaCheck, sopBylineResolver } = await import('../../src/index');

    // 1. Hourly SLA check must find OPS-201 via clinguard-capa label fallback and flag it overdue.
    const slaRes = (await slaCheck({}, { installContext: 'ari:cloud:jira::site/test-site' })) as {
      slaResult?: { newlyBreachedKeys: string[] };
    };
    expect(slaRes.slaResult?.newlyBreachedKeys).toContain('OPS-201');
    expect(state.jiraIssues.get('OPS-201')?.fields.labels).toContain('sla-overdue');

    // 2. Confluence SOP byline REST fallback must find OPS-201 without `Major CAPA` issue type existing.
    const bylineRes = (await sopBylineResolver(
      {
        call: { functionKey: 'getSopBylineState', payload: { pageId: '991001' } },
        context: {},
      },
      {
        installContext: 'ari:cloud:confluence::site/test-site',
        principal: { accountId: '712020:sop-reader' },
      }
    )) as { linkedCapas: Array<{ issueKey: string; source: string }> };

    expect(bylineRes.linkedCapas).toHaveLength(1);
    expect(bylineRes.linkedCapas[0]).toMatchObject({
      issueKey: 'OPS-201',
      source: 'JIRA_REST',
    });
  });

  it('resolves clinguard.issueRole in signing/ledger snapshots, flags unsigned closure on fallback Task CAPAs, and quarantines PHI on untracked Tasks', async () => {
    state.jiraProjects = [{ id: '10010', key: 'OPS', name: 'Operations' }];
    state.jiraProjectIssueTypes.set('OPS', [{ id: '10001', name: 'Task', subtask: false }]);
    state.kvs.set('config:jira-project-key', 'OPS');

    // Seed a Task governed strictly via `clinguard.issueRole = 'MAJOR_CAPA'` (no custom issue type or role label).
    state.jiraIssues.set('OPS-301', {
      id: '10301',
      key: 'OPS-301',
      fields: {
        project: { key: 'OPS' },
        issuetype: { name: 'Task' },
        summary: 'Fallback CAPA governed by issueRole property',
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Clean RCA description.' }] }],
        },
        status: { name: 'Done', statusCategory: { key: 'done', name: 'Done' } },
        reporter: { accountId: '712020:system-bot' },
        labels: [],
        attachment: [],
      },
    });
    state.jiraIssueProperties.set(
      'OPS-301',
      new Map<string, unknown>([['clinguard.issueRole', 'MAJOR_CAPA']])
    );

    const { issuePanelResolver, jiraIssueTrigger, part11LedgerConsumer } = await import(
      '../../src/index'
    );

    // 1. Unsigned manual Done transition on fallback Task CAPA must be flagged.
    const unsignedRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:updated:issue',
        issue: state.jiraIssues.get('OPS-301'),
      },
      {}
    );
    expect(unsignedRes).toMatchObject({
      ok: true,
      action: 'CAPA_UNSIGNED_CLOSURE_FLAGGED',
      issueKey: 'OPS-301',
    });

    // Reopen OPS-301 back to In Progress before signing.
    const reopened = state.jiraIssues.get('OPS-301')!;
    state.jiraIssues.set('OPS-301', {
      ...reopened,
      fields: {
        ...reopened.fields,
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      },
    });
    await jiraIssueTrigger(
      { eventType: 'avi:jira:updated:issue', issue: state.jiraIssues.get('OPS-301') },
      {}
    );

    // 2. Enroll PINs for reviewer & approver and execute Reviewed -> CAPA Closed on the Task.
    const invokePanel = (functionKey: string, payload: Record<string, unknown>, accountId: string) =>
      issuePanelResolver(
        { call: { functionKey, payload }, context: {} },
        { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId } }
      );

    const panelState = (await invokePanel(
      'getIssueComplianceState',
      { issueKey: 'OPS-301' },
      '712020:qa-1'
    )) as { supportedIssueType: string | null; availableActions: Array<{ meaningOfSignature: string }> };
    expect(panelState.supportedIssueType).toBe('Major CAPA');
    expect(panelState.availableActions.map((a) => a.meaningOfSignature)).toEqual([
      'Reviewed',
      'CAPA Closed',
    ]);

    await invokePanel('enrollOrUpdatePin', { newPin: '482910' }, '712020:qa-1');
    await invokePanel('enrollOrUpdatePin', { newPin: '739104' }, '712020:pi-1');

    await invokePanel(
      'submitSignOff',
      { issueKey: 'OPS-301', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:qa-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    await invokePanel(
      'submitSignOff',
      { issueKey: 'OPS-301', meaningOfSignature: 'CAPA Closed', pin: '739104' },
      '712020:pi-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Ledger snapshot must record canonical `Major CAPA` role name, and chain verification must pass.
    const ledgerRows = state.tables.get('part11_ledger')?.rows ?? [];
    expect(ledgerRows).toHaveLength(2);
    const closedSnapshot = JSON.parse(String(ledgerRows[1].snapshot_json)) as { issueType: string };
    expect(closedSnapshot.issueType).toBe('Major CAPA');
    expect((state.jiraIssues.get('OPS-301')?.fields.status as { name?: string })?.name).toBe('Done');

    const chainRes = (await invokePanel(
      'verifyIssuePart11Chain',
      { scope: 'ISSUE', issueKey: 'OPS-301' },
      '712020:qa-1'
    )) as { status: string };
    expect(chainRes.status).toBe('CHAIN_VALID');

    // 3. Untracked standard Task with PHI in a comment must still be quarantined globally.
    state.jiraIssues.set('OPS-400', {
      id: '10400',
      key: 'OPS-400',
      fields: {
        project: { key: 'OPS' },
        issuetype: { name: 'Task' },
        summary: 'Routine untracked task',
        description: { type: 'doc', version: 1, content: [] },
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
        labels: [],
      },
    });
    const quarantineRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:commented:issue',
        issue: state.jiraIssues.get('OPS-400'),
        comment: {
          id: 'c-400',
          body: 'Patient MRN-88421 DOB 1984-07-19 needs follow-up.',
        },
      },
      {}
    );
    expect(quarantineRes).toMatchObject({
      ok: true,
      action: 'QUARANTINED_PHI',
      issueKey: 'OPS-400',
    });
    expect(state.jiraIssues.get('OPS-400')?.fields.labels).toContain('clinguard-quarantined');
    expect(state.jiraIssueProperties.get('OPS-400')?.get('clinguard.quarantined')).toBe(true);
  });

  it('supports 1-click Track with ClinGuard onboarding on untracked standard Tasks (default MAJOR_CAPA and EHR_BUILD_CHANGE option)', async () => {
    state.jiraProjects = [{ id: '10010', key: 'OPS', name: 'Operations' }];
    state.jiraProjectIssueTypes.set('OPS', [{ id: '10001', name: 'Task', subtask: false }]);
    state.kvs.set('config:jira-project-key', 'OPS');

    // Untracked Task #1 (default MAJOR_CAPA tracking).
    state.jiraIssues.set('OPS-501', {
      id: '10501',
      key: 'OPS-501',
      fields: {
        project: { key: 'OPS' },
        issuetype: { name: 'Task' },
        summary: 'Existing operations task needing CAPA governance',
        description: { type: 'doc', version: 1, content: [] },
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
        reporter: { accountId: '712020:requester' },
        labels: ['ops-urgent'],
        attachment: [],
      },
    });

    // Untracked Task #2 (already quarantined for PHI, then tracked as EHR_BUILD_CHANGE).
    state.jiraIssues.set('OPS-502', {
      id: '10502',
      key: 'OPS-502',
      fields: {
        project: { key: 'OPS' },
        issuetype: { name: 'Task' },
        summary: 'EHR config task',
        description: { type: 'doc', version: 1, content: [] },
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
        reporter: { accountId: '712020:requester' },
        labels: ['clinguard-quarantined'],
        attachment: [],
      },
    });
    state.jiraIssueProperties.set(
      'OPS-502',
      new Map<string, unknown>([['clinguard.quarantined', true]])
    );

    const { issuePanelResolver } = await import('../../src/index');
    const invokePanel = (functionKey: string, payload: Record<string, unknown>, accountId = '712020:qa-lead') =>
      issuePanelResolver(
        { call: { functionKey, payload }, context: {} },
        { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId } }
      );

    // 1. Untracked Task reports supportedIssueType: null and no signing actions.
    const initial = (await invokePanel('getIssueComplianceState', { issueKey: 'OPS-501' })) as {
      issueType: string;
      supportedIssueType: string | null;
      availableActions: unknown[];
    };
    expect(initial.issueType).toBe('Task');
    expect(initial.supportedIssueType).toBeNull();
    expect(initial.availableActions).toEqual([]);

    // 2. Requires EDIT_ISSUES and rejects invalid role names.
    state.userPermissions.EDIT_ISSUES = false;
    await expect(invokePanel('trackIssueWithClinGuard', { issueKey: 'OPS-501' })).rejects.toThrow(
      /EDIT_ISSUES|FORBIDDEN/i
    );
    state.userPermissions.EDIT_ISSUES = true;

    await expect(
      invokePanel('trackIssueWithClinGuard', { issueKey: 'OPS-501', issueRole: 'BOGUS_ROLE' })
    ).rejects.toThrow(/INVALID_PAYLOAD/i);

    // 3. Default 1-click tracking stamps MAJOR_CAPA + clinguard-tracked + clinguard-capa and transitions directly into compliance workflow.
    const trackedCapa = (await invokePanel('trackIssueWithClinGuard', {
      issueKey: 'OPS-501',
    })) as {
      tracked: boolean;
      trackedRole: string;
      supportedIssueType: string | null;
      issueRole: string | null;
      availableActions: Array<{ meaningOfSignature: string; allowed: boolean }>;
    };

    expect(trackedCapa.tracked).toBe(true);
    expect(trackedCapa.trackedRole).toBe('MAJOR_CAPA');
    expect(trackedCapa.supportedIssueType).toBe('Major CAPA');
    expect(trackedCapa.issueRole).toBe('MAJOR_CAPA');
    expect(trackedCapa.availableActions.map((a) => a.meaningOfSignature)).toEqual([
      'Reviewed',
      'CAPA Closed',
    ]);
    expect(trackedCapa.availableActions[0].allowed).toBe(true);

    expect(state.jiraIssueProperties.get('OPS-501')?.get('clinguard.issueRole')).toBe('MAJOR_CAPA');
    expect(state.jiraIssues.get('OPS-501')?.fields.labels).toEqual([
      'ops-urgent',
      'clinguard-tracked',
      'clinguard-capa',
    ]);

    // 4. Option for EHR_BUILD_CHANGE preserves existing quarantine hold and opens Quarantine Cleared flow.
    const trackedEhr = (await invokePanel('trackIssueWithClinGuard', {
      issueKey: 'OPS-502',
      issueRole: 'EHR_BUILD_CHANGE',
    })) as {
      trackedRole: string;
      supportedIssueType: string | null;
      quarantined: boolean;
      quarantineClearanceEligibility: { allowed: boolean };
      availableActions: Array<{ meaningOfSignature: string }>;
    };

    expect(trackedEhr.trackedRole).toBe('EHR_BUILD_CHANGE');
    expect(trackedEhr.supportedIssueType).toBe('EHR Build Change');
    expect(trackedEhr.quarantined).toBe(true);
    expect(trackedEhr.quarantineClearanceEligibility.allowed).toBe(true);
    expect(trackedEhr.availableActions.map((a) => a.meaningOfSignature)).toEqual([
      'Reviewed',
      'Approved for Prod EHR',
    ]);
    expect(state.jiraIssueProperties.get('OPS-502')?.get('clinguard.issueRole')).toBe(
      'EHR_BUILD_CHANGE'
    );
    expect(state.jiraIssues.get('OPS-502')?.fields.labels).toEqual([
      'clinguard-quarantined',
      'clinguard-tracked',
      'clinguard-ehr-change',
    ]);

    // 5. Reject role reassignment after Electronic Signatures exist even when tracked via label/native type without clinguard.issueRole.
    state.jiraIssues.set('OPS-503', {
      id: '10503',
      key: 'OPS-503',
      fields: {
        project: { key: 'OPS' },
        issuetype: { name: 'Task' },
        summary: 'Signed label-only CAPA',
        description: { type: 'doc', version: 1, content: [] },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        reporter: { accountId: '712020:requester' },
        labels: ['clinguard-capa'],
        attachment: [],
      },
    });
    const { part11LedgerConsumer } = await import('../../src/index');
    await invokePanel('enrollOrUpdatePin', { newPin: '482910' }, '712020:qa-lead');
    await invokePanel(
      'submitSignOff',
      { issueKey: 'OPS-503', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:qa-lead'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    await expect(
      invokePanel('trackIssueWithClinGuard', { issueKey: 'OPS-503', issueRole: 'EHR_BUILD_CHANGE' })
    ).rejects.toThrow(/CONFLICT/i);
  });
});

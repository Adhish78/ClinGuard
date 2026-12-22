import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for Live Jira PHI Quarantine and PIN-verified Clearance
 * (`src/handlers/jiraIssueTrigger.ts`, `src/privacy/jiraQuarantineClient.ts`,
 * `src/resolvers/issuePanelResolver.ts`, `src/handlers/part11LedgerConsumer.ts`,
 * `src/resolvers/adminPageResolver.ts`).
 *
 * Verifies OMITTED custom-field hydration, scan-before-escalate ordering,
 * comment scanning (ignoring ADF `@mention` nodes), `QA Quarantine — PHI Flagged`
 * security-level mapping and graceful fallback, exclusion of quarantined
 * `deviation_events` rows from 3-in-30 threshold counts, paginated comment
 * re-scan, fail-closed `part11LedgerConsumer` re-verification, `Reviewed`
 * freshness invalidation, and `QA_ONLY` Quarantine Log visibility.
 */

const state: ForgeMockState = createForgeMockState();

/** Computes an ISO-8601 UTC timestamp `days` earlier than `now`. */
function daysAgoIso(now: Date, days: number): string {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

/** Invokes `issuePanelResolver` with an explicit verified `backendRuntimePayload.principal.accountId`. */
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

describe('Live Jira PHI Quarantine & Clearance (integration)', () => {
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T12:00:00.000Z');
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Scan-before-escalate must hydrate omitted custom fields, quarantine tainted issues, and skip escalation/SQL writes.
  it('hydrates OMITTED custom fields, quarantines tainted Protocol Deviation before CAPA escalation, and never inserts raw PHI or deviation_events', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer, jiraIssueTrigger } = await import('../../src/index');

    // Step 1: Seed 2 existing Minor Deviation EDC events for ONC-302 / Site-014.
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push([
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-Q-1',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-089',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'Minor 1',
            summary: 'Minor 1',
            occurredAt: daysAgoIso(now, 8),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-Q-2',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-104',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'DELAYED_LAB_SHIPMENT',
            title: 'Minor 2',
            summary: 'Minor 2',
            occurredAt: daysAgoIso(now, 3),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
    ]);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Step 2: Create 3rd Protocol Deviation in Jira with PHI in ADF description + non-allowlisted custom field.
    state.jiraIssues.set('CLIN-91', {
      id: '10091',
      key: 'CLIN-91',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Protocol Deviation' },
        summary: 'Out-of-window lab draw at Site-014 for ONC-302',
        description: {
          type: 'doc',
          version: 1,
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'Patient: Alice Henderson missed visit; chart MRN-88421.' },
              ],
            },
          ],
        },
        created: now.toISOString(),
        customfield_10100: 'ONC-302',
        customfield_10101: 'Site-014',
        customfield_10102: { value: 'Minor Deviation' },
        customfield_10103: 'OUT_OF_WINDOW_VISIT',
        customfield_10999: 'Coordinator note SSN 123-45-6789',
        security: { id: '10000', name: 'Default' },
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });

    // Trigger arrives with `customFieldsStatus: 'OMITTED'` so handler must hydrate full issue fields via Jira REST.
    const triggerRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'OMITTED',
        issue: {
          id: '10091',
          key: 'CLIN-91',
          fields: {
            issuetype: { name: 'Protocol Deviation' },
            summary: 'Out-of-window lab draw at Site-014 for ONC-302',
          },
        },
      },
      {}
    );

    expect(triggerRes).toMatchObject({
      ok: true,
      action: 'QUARANTINED_PHI',
      issueKey: 'CLIN-91',
    });

    // Step 3: Scan-before-escalate: never enqueued to escalation-queue, never entered deviation_events, no Major CAPA opened.
    expect(state.queues.get('escalation-queue') ?? []).toHaveLength(0);
    const devRows = state.tables.get('deviation_events')?.rows ?? [];
    expect(devRows.some((r) => r.external_record_id === 'CLIN-91')).toBe(false);
    expect(
      Array.from(state.jiraIssues.values()).filter(
        (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
      )
    ).toHaveLength(0);

    // Step 4: `scrub_audit_log` ACTIVE row stores redacted excerpt and matched rule IDs with zero raw PHI.
    const scrubRows = state.tables.get('scrub_audit_log')?.rows ?? [];
    expect(scrubRows).toHaveLength(1);
    const auditRow = scrubRows[0];
    expect(auditRow.target_ref).toBe('CLIN-91');
    expect(auditRow.status).toBe('ACTIVE');
    expect(String(auditRow.matched_rule_ids)).toContain('HIPAA_01_PATIENT_NAME');
    expect(String(auditRow.matched_rule_ids)).toContain('HIPAA_08_MRN');
    expect(String(auditRow.matched_rule_ids)).toContain('HIPAA_07_SSN');
    const serializedAudit = JSON.stringify(auditRow);
    expect(serializedAudit).not.toContain('Alice Henderson');
    expect(serializedAudit).not.toContain('MRN-88421');
    expect(serializedAudit).not.toContain('123-45-6789');

    // Step 5: `clinguard.quarantined = true`, `QA Quarantine — PHI Flagged` security level (`10099`), notice comment, and `QA_ONLY` digest.
    expect(state.jiraIssueProperties.get('CLIN-91')?.get('clinguard.quarantined')).toBe(true);
    expect((state.jiraIssues.get('CLIN-91')!.fields.security as { id?: string })?.id).toBe('10099');

    // Generic non-PHI notice comment posted
    const comments = state.jiraComments.get('CLIN-91') ?? [];
    expect(comments).toHaveLength(1);
    const commentText = JSON.stringify(comments[0].body);
    expect(commentText).toContain('Quarantine');
    expect(commentText).not.toContain('Alice Henderson');
    expect(commentText).not.toContain('MRN-88421');
    expect(commentText).not.toContain('123-45-6789');

    // QA_ONLY QUARANTINE_RAISED digest emitted
    const digestRows = state.tables.get('digest_feed')?.rows ?? [];
    const raised = digestRows.find((r) => r.event_type === 'QUARANTINE_RAISED');
    expect(raised).toBeDefined();
    expect(raised!.visibility_scope).toBe('QA_ONLY');
    expect(raised!.issue_key).toBe('CLIN-91');
    expect(JSON.stringify(raised)).not.toContain('Alice Henderson');
  });

  // Verify comment triggers ignore `@mention` nodes, quarantine dirty comments without security levels, and exclude quarantined rows from threshold counts.
  it('scans avi:jira:commented:issue (omitting @mentions), quarantines PHI comments even when security level is unmapped, and excludes prior deviation_events rows from threshold counts', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer, jiraIssueTrigger } = await import('../../src/index');

    // Step 1: Seed 1 clean manual Protocol Deviation first so it enters `deviation_events` with `quarantined = 0`.
    state.jiraIssues.set('CLIN-92', {
      id: '10092',
      key: 'CLIN-92',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Protocol Deviation' },
        summary: 'Clean minor deviation ONC-302 Site-014 SUBJ-014-200',
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Routine out-of-window visit.' }] }],
        },
        created: daysAgoIso(now, 1),
        customfield_10100: 'ONC-302',
        customfield_10101: 'Site-014',
        customfield_10102: { value: 'Minor Deviation' },
        customfield_10103: 'OUT_OF_WINDOW_VISIT',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });
    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-92'),
      },
      {}
    );
    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(
      state.tables.get('deviation_events')?.rows.find((r) => r.external_record_id === 'CLIN-92')?.quarantined
    ).toBe(0);

    // Step 2: Clean comment with ADF `@mention` (whose text looks like a name) must NOT trigger quarantine.
    const cleanCommentRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:commented:issue',
        issue: state.jiraIssues.get('CLIN-92'),
        comment: {
          id: '701',
          body: {
            type: 'doc',
            version: 1,
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'mention', attrs: { id: '712020:dr-jones', text: '@Dr. Jane Jones' } },
                  { type: 'text', text: ' please review SOP-GCP-04 v3.2 for Site-014.' },
                ],
              },
            ],
          },
        },
      },
      {}
    );
    expect(cleanCommentRes).toMatchObject({ ok: true, action: 'CLEAN_COMMENT_NOOP', issueKey: 'CLIN-92' });

    // Step 3: Remove security levels from Jira to test graceful fallback when QA Quarantine — PHI Flagged is unmapped.
    state.jiraSecurityLevels = [];

    // Tainted comment with email/phone triggers quarantine and marks the existing `deviation_events` row `quarantined = 1`.
    const dirtyCommentRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:commented:issue',
        issue: state.jiraIssues.get('CLIN-92'),
        comment: {
          id: '702',
          body: {
            type: 'doc',
            version: 1,
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: 'Reach patient at alice.patient@example.org or (617) 555-0194.' }],
              },
            ],
          },
        },
      },
      {}
    );

    expect(dirtyCommentRes).toMatchObject({
      ok: true,
      action: 'QUARANTINED_PHI',
      issueKey: 'CLIN-92',
    });
    expect(state.jiraIssueProperties.get('CLIN-92')?.get('clinguard.quarantined')).toBe(true);
    // Existing deviation_events row is marked quarantined = 1 so threshold counts exclude it
    expect(
      state.tables.get('deviation_events')?.rows.find((r) => r.external_record_id === 'CLIN-92')?.quarantined
    ).toBe(1);

    // Step 4: Adding 2 more clean EDC events at ONC-302 / Site-014 must NOT reach 3-in-30 threshold while CLIN-92 is quarantined.
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push([
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-EXCL-1',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-201',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'E1',
            summary: 'E1',
            occurredAt: now.toISOString(),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-EXCL-2',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-202',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'E2',
            summary: 'E2',
            occurredAt: now.toISOString(),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
    ]);
    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(
      Array.from(state.jiraIssues.values()).filter(
        (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
      )
    ).toHaveLength(0);
  });

  // Verify issue-panel quarantine UI state, sign-off locking, paginated re-scan before PIN verify, and QA Reviewer + SoD guards.
  it('surfaces active quarantine details, locks non-quarantine sign-offs, rejects dirty re-scans without burning PIN attempts, and enforces QA Reviewer + SoD + PIN on clean re-scan', async () => {
    const now = state.sqlNowOverride!;
    const { issuePanelResolver, jiraIssueTrigger } = await import('../../src/index');

    // Step 1: Create and quarantine a Major CAPA (`CLIN-95`) containing a patient phone number and attachment.
    state.jiraIssues.set('CLIN-95', {
      id: '10095',
      key: 'CLIN-95',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: 'CAPA with patient phone (617) 555-0194',
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Clean description.' }] }],
        },
        created: now.toISOString(),
        reporter: { accountId: '712020:qa-reporter' },
        attachment: [{ id: 'att-1', filename: 'scan.pdf' }],
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      },
    });

    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-95'),
      },
      {}
    );

    // Add a second PHI comment (>50 total comments to verify pagination during re-scan).
    const commentList = state.jiraComments.get('CLIN-95') ?? [];
    for (let i = 0; i < 51; i += 1) {
      commentList.push({
        id: `clean-${i}`,
        body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: `Routine QA note ${i}` }] }] },
        created: now.toISOString(),
      });
    }
    commentList.push({
      id: '999',
      body: {
        type: 'doc',
        version: 1,
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Follow-up SSN 123-45-6789' }] }],
      },
      created: now.toISOString(),
    });
    state.jiraComments.set('CLIN-95', commentList);

    // Step 2: Enroll PINs for QA Reviewer, Reporter, and non-QA CRC.
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '482910' }, '712020:qa-reviewer-2');
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '593821' }, '712020:qa-reporter');
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '647291' }, '712020:crc-only');
    state.kvs.set('acl:qa-reviewers', { accountIds: ['712020:qa-reviewer-2', '712020:qa-reporter'] });
    state.kvs.set('acl:crc-analysts', { accountIds: ['712020:crc-only'] });

    // Step 3: `getIssueComplianceState` returns redacted quarantine records, `attachmentCount`, and `isQaReviewer`.
    const panelState = (await invokeIssuePanel(
      issuePanelResolver,
      'getIssueComplianceState',
      { issueKey: 'CLIN-95' },
      '712020:qa-reviewer-2'
    )) as {
      quarantined: boolean;
      attachmentCount: number;
      isQaReviewer: boolean;
      activeQuarantineRecords: Array<{ fieldLocation: string; matchedRuleIds: string[]; redactedExcerpt: string }>;
    };
    expect(panelState.quarantined).toBe(true);
    expect(panelState.attachmentCount).toBe(1);
    expect(panelState.isQaReviewer).toBe(true);
    expect(panelState.activeQuarantineRecords).toHaveLength(1);
    expect(panelState.activeQuarantineRecords[0].fieldLocation).toBe('summary');
    expect(panelState.activeQuarantineRecords[0].matchedRuleIds).toContain('HIPAA_04_PHONE');
    expect(panelState.activeQuarantineRecords[0].redactedExcerpt).not.toContain('555-0194');

    // Step 4: Non-quarantine Electronic Signatures and direct `submitSignOff('Quarantine Cleared')` are blocked.
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-95', meaningOfSignature: 'Reviewed', pin: '482910' },
        '712020:qa-reviewer-2'
      )
    ).rejects.toThrow(/QUARANTINE_LOCKED/);

    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-95', meaningOfSignature: 'Quarantine Cleared', pin: '482910' },
        '712020:qa-reviewer-2'
      )
    ).rejects.toThrow(/QUARANTINE_CLEARANCE_REQUIRES_RESCAN/);

    // Step 5: Clean summary, but leave PHI in paginated comment #999 -> Re-Scan must reject before PIN verify.
    state.jiraIssues.get('CLIN-95')!.fields.summary = 'CAPA for Site-014 ONC-302';
    const precheck = (await invokeIssuePanel(
      issuePanelResolver,
      'rescanIssueForQuarantine',
      { issueKey: 'CLIN-95' },
      '712020:qa-reviewer-2'
    )) as { clean: boolean; fieldLocations: string[]; matchedRuleIds: string[] };
    expect(precheck.clean).toBe(false);
    expect(precheck.fieldLocations).toContain('comment.999.body');
    expect(precheck.matchedRuleIds).toContain('HIPAA_07_SSN');

    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'rescanAndClearQuarantine',
        { issueKey: 'CLIN-95', pin: '000001' },
        '712020:qa-reviewer-2'
      )
    ).rejects.toThrow(/comment\.999\.body.*HIPAA_07_SSN|HIPAA_07_SSN.*comment\.999\.body/);
    // Re-scan failure must NOT consume a PIN lockout attempt
    expect(state.kvs.get('pin:lockout:712020:qa-reviewer-2')).toBeUndefined();

    // Step 6: Remove PHI from comment #999 and verify Role + SoD + valid clearance enqueue.
    const sanitizedComments = (state.jiraComments.get('CLIN-95') ?? []).filter((c) => c.id !== '999');
    state.jiraComments.set('CLIN-95', sanitizedComments);

    // Non-QA Reviewer blocked
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'rescanAndClearQuarantine',
        { issueKey: 'CLIN-95', pin: '647291' },
        '712020:crc-only'
      )
    ).rejects.toThrow(/ROLE_NOT_AUTHORIZED/);

    // Reporter blocked when Strict Two-Person Approval (SoD) is enabled
    state.kvs.set('config:demo-sod-override', false);
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'rescanAndClearQuarantine',
        { issueKey: 'CLIN-95', pin: '593821' },
        '712020:qa-reporter'
      )
    ).rejects.toThrow(/SOD_REPORTER_CANNOT_APPROVE/);
    state.kvs.delete('config:demo-sod-override');

    // Valid QA Reviewer + valid PIN enqueues Quarantine Cleared onto part11-ledger-queue
    const clearRes = (await invokeIssuePanel(
      issuePanelResolver,
      'rescanAndClearQuarantine',
      { issueKey: 'CLIN-95', pin: '482910' },
      '712020:qa-reviewer-2'
    )) as { enqueued: boolean; meaningOfSignature: string; requestId: string };
    expect(clearRes.enqueued).toBe(true);
    expect(clearRes.meaningOfSignature).toBe('Quarantine Cleared');
    expect(state.queues.get('part11-ledger-queue') ?? []).toHaveLength(1);
  });

  // Verify consumer-side re-scan fail-closed guard, security restore, `Reviewed` freshness invalidation, chain validity, and PD re-escalation.
  it('completes PIN-verified Quarantine Cleared in part11LedgerConsumer, restores security, invalidates prior Reviewed freshness, keeps chain CHAIN_VALID, and re-enqueues Protocol Deviation for CAPA escalation', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const {
      escalationConsumer,
      issuePanelResolver,
      jiraIssueTrigger,
      part11LedgerConsumer,
    } = await import('../../src/index');

    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '482910' }, '712020:qa-reviewer-1');
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '739104' }, '712020:pi-1');
    state.kvs.set('acl:qa-reviewers', { accountIds: ['712020:qa-reviewer-1'] });
    state.kvs.set('acl:pi-change-leads', { accountIds: ['712020:pi-1'] });

    // 1. Major CAPA CLIN-120 receives a Reviewed signature BEFORE being quarantined
    state.jiraIssues.set('CLIN-120', {
      id: '10120',
      key: 'CLIN-120',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] ONC-302 / Site-014',
        description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Initial clean CAPA.' }] }] },
        created: now.toISOString(),
        reporter: { accountId: '712020:bot' },
        security: { id: '10000', name: 'Default' },
        labels: ['clinguard-capa'],
        attachment: [],
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      },
    });
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-120', meaningOfSignature: 'Reviewed', pin: '482910' },
      '712020:qa-reviewer-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // 2. PHI is added to CLIN-120 -> quarantined under 10099
    state.jiraIssues.get('CLIN-120')!.fields.description = {
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Patient: Bob Smith DOB 1981-03-15' }] }],
    };
    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:updated:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-120'),
      },
      {}
    );
    expect((state.jiraIssues.get('CLIN-120')!.fields.security as { id?: string })?.id).toBe('10099');

    // 3. Remediate PHI, enqueue Quarantine Cleared, but test fail-closed consumer re-check if PHI is re-injected before consumer runs
    state.jiraIssues.get('CLIN-120')!.fields.description = {
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Sanitized CAPA root cause.' }] }],
    };
    await invokeIssuePanel(
      issuePanelResolver,
      'rescanAndClearQuarantine',
      { issueKey: 'CLIN-120', pin: '482910' },
      '712020:qa-reviewer-1'
    );
    state.jiraIssues.get('CLIN-120')!.fields.description = {
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Sneaked MRN-99112 back in.' }] }],
    };
    const rtBefore = state.realtimePublishes.length;
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);
    expect(
      state.realtimePublishes
        .slice(rtBefore)
        .some((p) => (p.payload as { eventType?: string })?.eventType === 'SIGN_OFF_REJECTED')
    ).toBe(true);
    expect(state.jiraIssueProperties.get('CLIN-120')?.get('clinguard.quarantined')).toBe(true);

    // 4. Remove sneaked PHI and execute Quarantine Cleared cleanly
    state.jiraIssues.get('CLIN-120')!.fields.description = {
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Sanitized CAPA root cause.' }] }],
    };
    await invokeIssuePanel(
      issuePanelResolver,
      'rescanAndClearQuarantine',
      { issueKey: 'CLIN-120', pin: '482910' },
      '712020:qa-reviewer-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Security restored to 10000, clinguard.quarantined cleared, scrub_audit_log CLEARED, QUARANTINE_CLEARED emitted
    expect((state.jiraIssues.get('CLIN-120')!.fields.security as { id?: string })?.id).toBe('10000');
    expect(state.jiraIssueProperties.get('CLIN-120')?.get('clinguard.quarantined')).toBe(false);
    expect(state.jiraIssues.get('CLIN-120')!.fields.labels).not.toContain('clinguard-quarantined');

    const scrubRow = (state.tables.get('scrub_audit_log')?.rows ?? []).find(
      (r) => r.target_ref === 'CLIN-120'
    )!;
    expect(scrubRow.status).toBe('CLEARED');
    expect(scrubRow.cleared_by_account_id).toBe('712020:qa-reviewer-1');
    expect(scrubRow.cleared_ledger_id).toMatch(/^[0-9a-f-]{36}$/i);

    const clearedDigest = (state.tables.get('digest_feed')?.rows ?? []).find(
      (r) => r.event_type === 'QUARANTINE_CLEARED' && r.issue_key === 'CLIN-120'
    );
    expect(clearedDigest).toBeDefined();
    expect(clearedDigest!.visibility_scope).toBe('QA_ONLY');

    // Prior Reviewed freshness invalidated -> CAPA Closed blocked until fresh Reviewed is signed
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-120', meaningOfSignature: 'CAPA Closed', pin: '739104' },
        '712020:pi-1'
      )
    ).rejects.toThrow(/MISSING_FRESH_REVIEWED/);

    // Part 11 chain remains CHAIN_VALID after Quarantine Cleared
    const chainCheck = (await invokeIssuePanel(
      issuePanelResolver,
      'verifyIssuePart11Chain',
      { scope: 'ISSUE', issueKey: 'CLIN-120' },
      '712020:qa-reviewer-1'
    )) as { status: string };
    expect(chainCheck.status).toBe('CHAIN_VALID');

    // 5. Cleared Protocol Deviation re-enqueues for CAPA evaluation and triggers 3-in-30 Major CAPA
    const escQueue = new Queue({ key: 'escalation-queue' });
    await escQueue.push([
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-CLR-1',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-301',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'C1',
            summary: 'C1',
            occurredAt: daysAgoIso(now, 5),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
      {
        body: {
          kind: 'EDC_DEVIATION',
          record: {
            recordId: 'EDC-CLR-2',
            sourceSystem: 'EDC',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            subjectToken: 'SUBJ-014-302',
            severity: 'MINOR_DEVIATION',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
            title: 'C2',
            summary: 'C2',
            occurredAt: daysAgoIso(now, 2),
          },
        },
        concurrency: { key: 'trial:ONC-302:site:Site-014', limit: 1 },
      },
    ]);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    state.jiraIssues.set('CLIN-121', {
      id: '10121',
      key: 'CLIN-121',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Protocol Deviation' },
        summary: 'Patient: Carol Danvers MRN-44120 out-of-window visit',
        created: now.toISOString(),
        reporter: { accountId: '712020:crc-1' },
        customfield_10100: 'ONC-302',
        customfield_10101: 'Site-014',
        customfield_10102: { value: 'Minor Deviation' },
        customfield_10103: 'OUT_OF_WINDOW_VISIT',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });
    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-121'),
      },
      {}
    );
    expect(
      (state.tables.get('deviation_events')?.rows ?? []).some(
        (r) => r.external_record_id === 'CLIN-121'
      )
    ).toBe(false);

    // Remediate and clear quarantine on CLIN-121 -> re-enqueues onto escalation-queue -> opens Major CAPA
    state.jiraIssues.get('CLIN-121')!.fields.summary = 'Out-of-window visit ONC-302 Site-014 SUBJ-014-303';
    await invokeIssuePanel(
      issuePanelResolver,
      'rescanAndClearQuarantine',
      { issueKey: 'CLIN-121', pin: '482910' },
      '712020:qa-reviewer-1'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    expect((state.queues.get('escalation-queue') ?? []).length).toBeGreaterThanOrEqual(1);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const newCapas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA' && i.key !== 'CLIN-120'
    );
    expect(newCapas).toHaveLength(1);
    const devRow121 = (state.tables.get('deviation_events')?.rows ?? []).find(
      (r) => r.external_record_id === 'CLIN-121'
    );
    expect(devRow121?.escalated_capa_key).toBe(newCapas[0].key);
  });

  // `adminPageResolver.getQuarantineLog` requires both `ADMINISTER_PROJECTS` and QA Reviewer authorization, never returning raw PHI.
  it('exposes Quarantine Log in adminPageResolver gated by ADMINISTER_PROJECTS and QA Reviewer allowlist with zero raw PHI', async () => {
    const now = state.sqlNowOverride!;
    const {
      adminPageResolver,
      issuePanelResolver,
      jiraIssueTrigger,
      part11LedgerConsumer,
    } = await import('../../src/index');

    // Step 1: Quarantine `CLIN-130` via trigger, then remediate and clear via QA Reviewer.
    state.jiraIssues.set('CLIN-130', {
      id: '10130',
      key: 'CLIN-130',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Protocol Deviation' },
        summary: 'Patient: Dana Scully MRN-77312 missed visit',
        created: now.toISOString(),
        reporter: { accountId: '712020:crc-1' },
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });
    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-130'),
      },
      {}
    );

    // Also clear it via QA Reviewer to verify CLEARED rows appear alongside ACTIVE/REJECTED_PRE_INGEST
    state.jiraIssues.get('CLIN-130')!.fields.summary = 'Clean ONC-302 Site-014 SUBJ-014-777';
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '482910' }, '712020:qa-admin');
    await invokeIssuePanel(
      issuePanelResolver,
      'rescanAndClearQuarantine',
      { issueKey: 'CLIN-130', pin: '482910' },
      '712020:qa-admin'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    // Step 2: Authorized QA Admin receives redacted CLEARED row with zero raw PHI.
    const logRes = (await adminPageResolver(
      { call: { functionKey: 'getQuarantineLog', payload: { statusFilter: 'ALL' } }, context: {} },
      { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId: '712020:qa-admin' } }
    )) as {
      authorized: boolean;
      items: Array<{ targetRef: string; status: string; redactedExcerpt: string; matchedRuleIds: string[] }>;
    };

    expect(logRes.authorized).toBe(true);
    expect(logRes.items).toHaveLength(1);
    expect(logRes.items[0].targetRef).toBe('CLIN-130');
    expect(logRes.items[0].status).toBe('CLEARED');
    expect(logRes.items[0].matchedRuleIds).toContain('HIPAA_01_PATIENT_NAME');
    expect(JSON.stringify(logRes.items)).not.toContain('Dana Scully');
    expect(JSON.stringify(logRes.items)).not.toContain('MRN-77312');

    // Step 3: Non-QA admin sees authorized: false and empty items when allowlist excludes them.
    state.kvs.set('acl:qa-reviewers', { accountIds: ['712020:other-qa'] });
    const withheldRes = (await adminPageResolver(
      { call: { functionKey: 'getQuarantineLog', payload: { statusFilter: 'ALL' } }, context: {} },
      { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId: '712020:qa-admin' } }
    )) as { authorized: boolean; items: unknown[] };
    expect(withheldRes.authorized).toBe(false);
    expect(withheldRes.items).toEqual([]);

    // Step 4: Non-admin caller rejected with FORBIDDEN.
    state.userPermissions.ADMINISTER_PROJECTS = false;
    await expect(
      adminPageResolver(
        { call: { functionKey: 'getQuarantineLog', payload: {} }, context: {} },
        { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId: '712020:other-qa' } }
      )
    ).rejects.toThrow(/FORBIDDEN/);
  });

  // Fail closed on Jira comment fetch errors during re-scan and avoid unneeded `PUT fields.security` when quarantine security level was never mapped.
  it('fails closed if Jira comment fetch errors during re-scan and skips security PUT when unmapped on quarantine clearance', async () => {
    const now = state.sqlNowOverride!;
    const {
      issuePanelResolver,
      jiraIssueTrigger,
      part11LedgerConsumer,
    } = await import('../../src/index');

    // Step 1: Quarantine CLIN-140 while security levels are unmapped.
    state.jiraSecurityLevels = [];
    state.jiraIssues.set('CLIN-140', {
      id: '10140',
      key: 'CLIN-140',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: 'CAPA with Patient: Jane Doe',
        created: now.toISOString(),
        reporter: { accountId: '712020:crc-1' },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      },
    });
    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-140'),
      },
      {}
    );

    // Step 2: Non-QA caller does not receive `scrub_audit_log` rows.
    state.kvs.set('acl:qa-reviewers', { accountIds: ['712020:qa-only'] });
    const nonQaState = (await invokeIssuePanel(
      issuePanelResolver,
      'getIssueComplianceState',
      { issueKey: 'CLIN-140' },
      '712020:crc-1'
    )) as { isQaReviewer: boolean; activeQuarantineRecords: unknown[] };
    expect(nonQaState.isQaReviewer).toBe(false);
    expect(nonQaState.activeQuarantineRecords).toEqual([]);

    // Step 3: Remediate summary, but simulate transient 500 on `/comment` GET -> re-scan must fail closed.
    state.jiraIssues.get('CLIN-140')!.fields.summary = 'Sanitized CAPA for ONC-302 Site-014';
    await invokeIssuePanel(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '482910' }, '712020:qa-only');
    state.apiHandlers.push({
      match: (req) => req.path.includes('/rest/api/3/issue/CLIN-140/comment') && req.method === 'GET',
      handle: () => ({ status: 500, body: { errorMessages: ['Comment API unavailable'] } }),
    });

    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'rescanAndClearQuarantine',
        { issueKey: 'CLIN-140', pin: '482910' },
        '712020:qa-only'
      )
    ).rejects.toThrow(/COMMENT_FETCH_FAILED/);
    expect(state.queues.get('part11-ledger-queue') ?? []).toHaveLength(0);

    // Step 4: Clear simulated failure, clear quarantine, and verify no `PUT` with `fields.security` was issued.
    state.apiHandlers = [];
    const apiCountBefore = state.apiCalls.length;
    await invokeIssuePanel(
      issuePanelResolver,
      'rescanAndClearQuarantine',
      { issueKey: 'CLIN-140', pin: '482910' },
      '712020:qa-only'
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    const securityPutCalls = state.apiCalls
      .slice(apiCountBefore)
      .filter(
        (c) =>
          c.method === 'PUT' &&
          c.path === '/rest/api/3/issue/CLIN-140' &&
          c.body &&
          typeof c.body === 'object' &&
          'fields' in (c.body as Record<string, unknown>) &&
          'security' in ((c.body as { fields?: Record<string, unknown> }).fields ?? {})
      );
    expect(securityPutCalls).toHaveLength(0);
    expect(state.jiraIssueProperties.get('CLIN-140')?.get('clinguard.quarantined')).toBe(false);
  });

  // Verify first-time QA Reviewer can create an Approval Code inline inside rescanAndClearQuarantine in one submission.
  it('supports single-step inline Approval Code creation and Quarantine unlock in rescanAndClearQuarantine without prior PIN enrollment', async () => {
    const now = state.sqlNowOverride!;
    const { issuePanelResolver, jiraIssueTrigger, part11LedgerConsumer } = await import(
      '../../src/index'
    );

    state.jiraIssues.set('CLIN-141', {
      id: '10141',
      key: 'CLIN-141',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: 'CAPA with Patient MRN-88421',
        created: now.toISOString(),
        reporter: { accountId: '712020:crc-1' },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      },
    });
    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get('CLIN-141'),
      },
      {}
    );

    const qaId = '712020:first-time-qa';
    expect(state.kvsSecrets.has(`pin:cred:${qaId}`)).toBe(false);

    // 1. Dirty issue rejects with QUARANTINE_PHI_REMAINS before enrolling inline PIN.
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'rescanAndClearQuarantine',
        { issueKey: 'CLIN-141', newPin: '482910' },
        qaId
      )
    ).rejects.toThrow(/QUARANTINE_PHI_REMAINS/);
    expect(state.kvsSecrets.has(`pin:cred:${qaId}`)).toBe(false);

    // 2. Clean issue with weak inline PIN fails complexity validation without enrolling.
    state.jiraIssues.get('CLIN-141')!.fields.summary = 'Sanitized CAPA for ONC-302 Site-014';
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'rescanAndClearQuarantine',
        { issueKey: 'CLIN-141', newPin: '123456' },
        qaId
      )
    ).rejects.toThrow(/INVALID_PIN_COMPLEXITY/);
    expect(state.kvsSecrets.has(`pin:cred:${qaId}`)).toBe(false);

    // 3. Clean issue with valid inline Approval Code enrolls PIN and enqueues Quarantine Cleared in one call.
    const clearRes = (await invokeIssuePanel(
      issuePanelResolver,
      'rescanAndClearQuarantine',
      { issueKey: 'CLIN-141', newPin: '482910' },
      qaId
    )) as { enqueued: boolean; pinEnrolledInline: boolean; meaningOfSignature: string };

    expect(clearRes.enqueued).toBe(true);
    expect(clearRes.pinEnrolledInline).toBe(true);
    expect(clearRes.meaningOfSignature).toBe('Quarantine Cleared');
    expect(state.kvsSecrets.has(`pin:cred:${qaId}`)).toBe(true);

    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);
    expect(state.jiraIssueProperties.get('CLIN-141')?.get('clinguard.quarantined')).toBe(false);

    // 4. Returning QA Reviewer cannot overwrite PIN with `newPin` during subsequent unlock/sign-off.
    await expect(
      invokeIssuePanel(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: 'CLIN-141', meaningOfSignature: 'Reviewed', newPin: '739104' },
        qaId
      )
    ).rejects.toThrow(/PIN_ALREADY_ENROLLED/);
  });

  // Verify getIssueComplianceState view-model transitions from clean -> Reviewed -> locked -> Quarantine Cleared -> Reviewed -> CAPA Closed.
  it('drives consolidated issue panel viewModel through clean, Privacy Lock, Quarantine Cleared recovery, and 2-step completion', async () => {
    const now = state.sqlNowOverride!;
    const { issuePanelResolver, jiraIssueTrigger, part11LedgerConsumer } = await import(
      '../../src/index'
    );

    state.jiraIssues.set('CLIN-142', {
      id: '10142',
      key: 'CLIN-142',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Task' },
        summary: '[Major CAPA] ONC-302 / Site-014 — Clean Investigation',
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Clean CAPA.' }] }],
        },
        created: now.toISOString(),
        reporter: { accountId: '712020:solo-qa' },
        labels: ['clinguard-tracked', 'clinguard-capa'],
        attachment: [],
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      },
    });
    state.jiraIssueProperties.set(
      'CLIN-142',
      new Map<string, unknown>([['clinguard.issueRole', 'MAJOR_CAPA']])
    );

    const qaId = '712020:solo-qa';
    type PanelDto = {
      quarantined: boolean;
      activeQuarantineRecords: unknown[];
      ledgerEntries: Array<{ meaningOfSignature: string }>;
      chainVerification: { status: string };
      viewModel: {
        stages: Array<{ label: string; status: string }>;
        nextStepMeaning: string | null;
        nextStepButtonLabel: string | null;
        workflowComplete: boolean;
      };
    };

    // 1. Clean initial state: unlocked, Step 1 next.
    const cleanInitial = (await invokeIssuePanel(
      issuePanelResolver,
      'getIssueComplianceState',
      { issueKey: 'CLIN-142' },
      qaId
    )) as PanelDto;
    expect(cleanInitial.quarantined).toBe(false);
    expect(cleanInitial.activeQuarantineRecords).toEqual([]);
    expect(cleanInitial.ledgerEntries).toHaveLength(0);
    expect(cleanInitial.viewModel.stages.map((s) => s.label)).toEqual([
      'Privacy Check Ready',
      'Reviewed',
      'Approved & Closed (CAPA Closed)',
    ]);
    expect(cleanInitial.viewModel.nextStepMeaning).toBe('Reviewed');
    expect(cleanInitial.viewModel.nextStepButtonLabel).toBe('Sign Step 1: Reviewed');

    // 2. Sign Step 1 inline -> advances to Step 2.
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-142', meaningOfSignature: 'Reviewed', newPin: '482910' },
      qaId
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    const afterReview = (await invokeIssuePanel(
      issuePanelResolver,
      'getIssueComplianceState',
      { issueKey: 'CLIN-142' },
      qaId
    )) as PanelDto;
    expect(afterReview.viewModel.nextStepMeaning).toBe('CAPA Closed');
    expect(afterReview.viewModel.nextStepButtonLabel).toBe('Sign Step 2: Approved & Closed');

    // 3. PHI comment locks issue -> Patient-Data Lock Active, nextStepMeaning cleared.
    state.jiraComments.set('CLIN-142', [
      {
        id: 'c-phi-1',
        created: now.toISOString(),
        body: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Patient MRN-88421 DOB 1984-07-19' }] }],
        },
      },
    ]);
    await jiraIssueTrigger(
      {
        eventType: 'avi:jira:commented:issue',
        issue: state.jiraIssues.get('CLIN-142'),
        comment: state.jiraComments.get('CLIN-142')![0],
      },
      {}
    );

    const lockedState = (await invokeIssuePanel(
      issuePanelResolver,
      'getIssueComplianceState',
      { issueKey: 'CLIN-142' },
      qaId
    )) as PanelDto;
    expect(lockedState.quarantined).toBe(true);
    expect(lockedState.activeQuarantineRecords).toHaveLength(1);
    expect(lockedState.viewModel.stages[0].label).toBe('Patient-Data Lock Active');
    expect(lockedState.viewModel.nextStepMeaning).toBeNull();

    // 4. Remove PHI and unlock via rescanAndClearQuarantine -> expires prior Reviewed, restores Step 1.
    state.jiraComments.set('CLIN-142', []);
    await invokeIssuePanel(
      issuePanelResolver,
      'rescanAndClearQuarantine',
      { issueKey: 'CLIN-142', pin: '482910' },
      qaId
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    const unlockedState = (await invokeIssuePanel(
      issuePanelResolver,
      'getIssueComplianceState',
      { issueKey: 'CLIN-142' },
      qaId
    )) as PanelDto;
    expect(unlockedState.quarantined).toBe(false);
    expect(unlockedState.ledgerEntries.map((e) => e.meaningOfSignature)).toEqual([
      'Reviewed',
      'Quarantine Cleared',
    ]);
    expect(unlockedState.viewModel.nextStepMeaning).toBe('Reviewed');
    expect(unlockedState.viewModel.nextStepButtonLabel).toBe('Sign Step 1: Reviewed');

    // 5. Complete fresh Step 1 + Step 2 -> workflowComplete & CHAIN_VALID.
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-142', meaningOfSignature: 'Reviewed', pin: '482910' },
      qaId
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);
    await invokeIssuePanel(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-142', meaningOfSignature: 'CAPA Closed', pin: '482910' },
      qaId
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    const completedState = (await invokeIssuePanel(
      issuePanelResolver,
      'getIssueComplianceState',
      { issueKey: 'CLIN-142' },
      qaId
    )) as PanelDto;
    expect(completedState.viewModel.workflowComplete).toBe(true);
    expect(completedState.viewModel.nextStepMeaning).toBeNull();
    expect(completedState.chainVerification.status).toBe('CHAIN_VALID');
  });
});

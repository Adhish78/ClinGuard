import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for the JSM `portalRequestDetailPanel` resolver
 * (`src/resolvers/portalPanelResolver.ts`, `src/resolvers/portalViewModel.ts`).
 *
 * Verifies `BROWSE_PROJECTS` authorization, read-only user-context Jira queries
 * (zero mutations, zero Teamwork Graph calls), `TST`/`SUP` `EHR Build Validation`
 * status derivation and `promotion-blocked` -> `Approved for Prod EHR` progression
 * (including SQL fallback if `clinguard.ehrGate` is absent), plain-English labels,
 * and strict omission of internal `Major CAPA` keys, `Quarantine` state,
 * `scrub_audit_log` excerpts, and Rovo hooks.
 */

const state: ForgeMockState = createForgeMockState();

/** Invokes `portalPanelResolver` with a customer/user `principal.accountId`. */
function invokePortalResolver(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  payload: Record<string, unknown> = {},
  context: Record<string, unknown> = {},
  accountId = '712020:jsm-portal-user'
) {
  return resolverFn(
    { call: { functionKey, payload }, context },
    { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId } }
  );
}

describe('JSM portalRequestDetailPanel resolver & surface isolation (integration)', () => {
  // Reset mocks, migrate SQL tables, and seed an anchor `EHR Build Change` before each test.
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T12:00:00.000Z');
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();

    state.jiraIssues.set('CLIN-EHR-402', {
      id: '10402',
      key: 'CLIN-EHR-402',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'EHR Build Change' },
        summary: 'Epic Q4 Order Set Build',
        labels: [],
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      },
    });
  });

  // Verify `BROWSE_PROJECTS` enforcement before reading issue state.
  it('requires BROWSE_PROJECTS permission and valid issueKey', async () => {
    state.userPermissions.BROWSE_PROJECTS = false;
    // Step 2: Confirm serialized resolver output contains zero quarantine terms, rule IDs, or excerpt tokens.
    const { portalPanelResolver } = await import('../../src/index');

    await expect(
      invokePortalResolver(portalPanelResolver, 'getPortalReleaseStatus', {
        issueKey: 'CLIN-EHR-402',
      })
    ).rejects.toThrow(/FORBIDDEN/);
  });

  // Verify all 4 hold states (`AWAITING_PROD_SIGNOFF`, `TST_FAILED`, `PROMOTION_BLOCKED`, `APPROVED_FOR_PROD_EHR`), plain-English labels, and SQL fallback with strictly read-only user API calls.
  it('returns plain-English TST/SUP and all hold states without mutating, leaking CAPA keys, or calling Rovo/TWG', async () => {
    const now = state.sqlNowOverride!;
    const { Queue } = await import('@forge/events');
    const { escalationConsumer, portalPanelResolver } = await import('../../src/index');

    // Step 0: Initial clean state -> `AWAITING_PROD_SIGNOFF` with `Not Run` checks.
    const awaitingStatus = (await invokePortalResolver(
      portalPanelResolver,
      'getPortalReleaseStatus',
      {},
      { extension: { request: { key: 'CLIN-EHR-402' } } }
    )) as {
      holdState: string;
      holdLabel: string;
      sectionTitle: string;
      summaryText: string;
      tstStatus: string;
      supStatus: string;
      tstStatusLabel: string;
      supStatusLabel: string;
    };

    expect(awaitingStatus.holdState).toBe('AWAITING_PROD_SIGNOFF');
    expect(awaitingStatus.holdLabel).toBe('Awaiting Approval (Part 11 Sign-Off)');
    expect(awaitingStatus.sectionTitle).toBe('Awaiting Approval (Part 11 Sign-Off)');
    expect(awaitingStatus.tstStatus).toBe('NOT_RUN');
    expect(awaitingStatus.supStatus).toBe('NOT_RUN');
    expect(awaitingStatus.tstStatusLabel).toBe('Not Run');
    expect(awaitingStatus.supStatusLabel).toBe('Not Run');
    expect(awaitingStatus.summaryText).toContain('Approved for Prod EHR');

    // Step 0b: Enqueue `TST FAILED` -> `TST_FAILED` (`Test Warning (TST Failed)`), then `TST PASSED`.
    const queue = new Queue({ key: 'escalation-queue' });
    async function pushAndDrainValidation(
      validationId: string,
      sourceEnv: 'TST' | 'SUP',
      checkStatus: 'PASSED' | 'FAILED',
      offsetMs: number
    ) {
      await queue.push({
        body: {
          kind: 'EHR_VALIDATION',
          record: {
            validationId,
            sourceSystem: 'EHR',
            changeId: 'EPIC-REL-402',
            ehrVendor: 'Epic',
            sourceEnv,
            targetEnv: 'PROD',
            checkStatus,
            anchorChangeKey: 'CLIN-EHR-402',
            title: `${sourceEnv} ${checkStatus}`,
            summary: `${sourceEnv} validation ${checkStatus.toLowerCase()}.`,
            occurredAt: new Date(now.getTime() - offsetMs).toISOString(),
          },
        },
        concurrency: { key: 'ehr:EPIC-REL-402', limit: 1 },
      });
      await drainQueue(state, 'escalation-queue', escalationConsumer);
    }

    await pushAndDrainValidation('EHR-VAL-PORTAL-TST-FAIL', 'TST', 'FAILED', 240_000);

    const tstFailedStatus = (await invokePortalResolver(
      portalPanelResolver,
      'getPortalReleaseStatus',
      { issueKey: 'CLIN-EHR-402' }
    )) as {
      holdState: string;
      holdLabel: string;
      sectionTitle: string;
      summaryText: string;
      tstStatus: string;
      supStatus: string;
      tstStatusLabel: string;
      supStatusLabel: string;
      tstFailed: boolean;
    };

    expect(tstFailedStatus.holdState).toBe('TST_FAILED');
    expect(tstFailedStatus.holdLabel).toBe('Test Warning (TST Failed)');
    expect(tstFailedStatus.sectionTitle).toBe('Test Warning (TST Failed)');
    expect(tstFailedStatus.tstStatus).toBe('FAILED');
    expect(tstFailedStatus.supStatus).toBe('NOT_RUN');
    expect(tstFailedStatus.tstStatusLabel).toBe('Failed');
    expect(tstFailedStatus.supStatusLabel).toBe('Not Run');
    expect(tstFailedStatus.tstFailed).toBe(true);
    expect(tstFailedStatus.summaryText).not.toContain('tst-failed');

    await pushAndDrainValidation('EHR-VAL-PORTAL-TST-PASS', 'TST', 'PASSED', 180_000);

    // Step 1: Enqueue `SUP FAILED` to open a SUP Major CAPA and activate `PROMOTION_BLOCKED`.
    await pushAndDrainValidation('EHR-VAL-PORTAL-SUP-FAIL', 'SUP', 'FAILED', 120_000);

    // Step 2: Subsequent `SUP PASSED` keeps `PROMOTION_BLOCKED` active until `CAPA Closed`.
    await pushAndDrainValidation('EHR-VAL-PORTAL-SUP-PASS', 'SUP', 'PASSED', 60_000);

    // Step 3: Portal resolver reads `PROMOTION_BLOCKED` via `extension.request.key` and never leaks internal Major CAPA key.
    const capaKey = Array.from(state.jiraIssues.values()).find(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    )!.key;

    const apiCallsBeforePortal = state.apiCalls.length;
    const blockedStatus = (await invokePortalResolver(
      portalPanelResolver,
      'getPortalReleaseStatus',
      {},
      { extension: { request: { key: 'CLIN-EHR-402' } } }
    )) as {
      holdState: string;
      holdLabel: string;
      sectionTitle: string;
      summaryText: string;
      tstStatus: string;
      supStatus: string;
      tstStatusLabel: string;
      supStatusLabel: string;
      promotionBlocked: boolean;
      approvedForProdEhr: boolean;
    };

    expect(blockedStatus.holdState).toBe('PROMOTION_BLOCKED');
    expect(blockedStatus.holdLabel).toBe('Blocked (Promotion Blocked)');
    expect(blockedStatus.sectionTitle).toBe('Blocked (Promotion Blocked)');
    expect(blockedStatus.tstStatus).toBe('PASSED');
    expect(blockedStatus.supStatus).toBe('PASSED');
    expect(blockedStatus.tstStatusLabel).toBe('Passed');
    expect(blockedStatus.supStatusLabel).toBe('Passed');
    expect(blockedStatus.promotionBlocked).toBe(true);
    expect(blockedStatus.approvedForProdEhr).toBe(false);
    expect(blockedStatus.summaryText).not.toContain('promotion-blocked');
    expect(JSON.stringify(blockedStatus)).not.toContain(capaKey);

    // Step 4: Portal SQL fallback still preserves `PROMOTION_BLOCKED` even if `clinguard.ehrGate` property is absent.
    state.jiraIssueProperties.get('CLIN-EHR-402')?.delete('clinguard.ehrGate');
    const fallbackBlockedStatus = (await invokePortalResolver(
      portalPanelResolver,
      'getPortalReleaseStatus',
      { issueKey: 'CLIN-EHR-402' }
    )) as {
      holdState: string;
      holdLabel: string;
      promotionBlocked: boolean;
      supStatus: string;
      supStatusLabel: string;
    };
    expect(fallbackBlockedStatus.holdState).toBe('PROMOTION_BLOCKED');
    expect(fallbackBlockedStatus.holdLabel).toBe('Blocked (Promotion Blocked)');
    expect(fallbackBlockedStatus.promotionBlocked).toBe(true);
    expect(fallbackBlockedStatus.supStatus).toBe('PASSED');
    expect(fallbackBlockedStatus.supStatusLabel).toBe('Passed');
    expect(JSON.stringify(fallbackBlockedStatus)).not.toContain(capaKey);

    // Step 5: Portal calls must be strictly user-context read-only Jira calls (zero TWG, zero mutations).
    const portalApiCalls = state.apiCalls.slice(apiCallsBeforePortal);
    expect(portalApiCalls.every((c) => c.actor === 'user' && c.method === 'GET')).toBe(true);
    expect(portalApiCalls.some((c) => c.product === 'teamwork-graph')).toBe(false);

    // Step 6: Simulate `CAPA Closed` + `Approved for Prod EHR` and clearing `promotion-blocked` label -> `APPROVED_FOR_PROD_EHR`.
    const capaIssue = state.jiraIssues.get(capaKey)!;
    const ehrIssue = state.jiraIssues.get('CLIN-EHR-402')!;
    ehrIssue.fields.labels = [];
    const gateProp = state.jiraIssueProperties.get('CLIN-EHR-402')?.get('clinguard.ehrGate') as Record<
      string,
      unknown
    >;
    state.jiraIssueProperties.get('CLIN-EHR-402')?.set('clinguard.ehrGate', {
      ...gateProp,
      promotionBlocked: false,
      activeSupCapaKey: null,
    });

    const { executeUpdate } = await import('../../src/db/sqlClient');
    await executeUpdate(
      `INSERT INTO part11_ledger (id, request_id, seq_no, prev_hash, entry_hash, issue_key, issue_id, signer_account_id, signer_display_name, signer_role, meaning_of_signature, signed_at_utc, old_value_digest, new_value_digest, snapshot_json, sod_override, jira_sync_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        '00000000-0000-4000-8000-000000000201',
        '00000000-0000-4000-8000-000000000202',
        1,
        '0'.repeat(64),
        '1'.repeat(64),
        capaKey,
        capaIssue.id,
        'pi-1',
        'PI',
        'PI / Change Lead',
        'CAPA Closed',
        now.toISOString(),
        '2'.repeat(64),
        '3'.repeat(64),
        '{}',
        0,
        'SYNCED',
      ]
    );
    await executeUpdate(
      `INSERT INTO part11_ledger (id, request_id, seq_no, prev_hash, entry_hash, issue_key, issue_id, signer_account_id, signer_display_name, signer_role, meaning_of_signature, signed_at_utc, old_value_digest, new_value_digest, snapshot_json, sod_override, jira_sync_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        '00000000-0000-4000-8000-000000000203',
        '00000000-0000-4000-8000-000000000204',
        2,
        '1'.repeat(64),
        '4'.repeat(64),
        'CLIN-EHR-402',
        ehrIssue.id,
        'pi-1',
        'PI',
        'PI / Change Lead',
        'Approved for Prod EHR',
        now.toISOString(),
        '5'.repeat(64),
        '6'.repeat(64),
        '{}',
        0,
        'SYNCED',
      ]
    );

    const approvedStatus = (await invokePortalResolver(
      portalPanelResolver,
      'getPortalReleaseStatus',
      { issueKey: 'CLIN-EHR-402' }
    )) as {
      holdState: string;
      holdLabel: string;
      sectionTitle: string;
      tstStatusLabel: string;
      supStatusLabel: string;
      approvedForProdEhr: boolean;
      promotionBlocked: boolean;
    };

    expect(approvedStatus.holdState).toBe('APPROVED_FOR_PROD_EHR');
    expect(approvedStatus.holdLabel).toBe('Approved for Production (Prod EHR)');
    expect(approvedStatus.sectionTitle).toBe('Approved for Production (Prod EHR)');
    expect(approvedStatus.tstStatusLabel).toBe('Passed');
    expect(approvedStatus.supStatusLabel).toBe('Passed');
    expect(approvedStatus.approvedForProdEhr).toBe(true);
    expect(approvedStatus.promotionBlocked).toBe(false);
  });

  // Verify customer-facing portal never leaks `Quarantine` markers, `scrub_audit_log` rules, or Rovo/TWG APIs.
  it('strictly omits internal Quarantine state, scrub_audit_log excerpts, and Rovo/TWG calls', async () => {
    const now = state.sqlNowOverride!;
    const ehrIssue = state.jiraIssues.get('CLIN-EHR-402')!;

    // Step 1: Mark issue quarantined and insert an active `scrub_audit_log` row with a redacted excerpt token.
    ehrIssue.fields.labels = ['clinguard-quarantined', 'tst-failed'];
    state.jiraIssueProperties.set(
      'CLIN-EHR-402',
      new Map([['clinguard.quarantined', true]])
    );

    const { executeUpdate } = await import('../../src/db/sqlClient');
    await executeUpdate(
      `INSERT INTO scrub_audit_log (id, source_surface, target_ref, field_location, matched_rule_ids, payload_sha256, redacted_excerpt, status, cleared_by_account_id, cleared_ledger_id, created_at, cleared_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        '00000000-0000-4000-8000-000000000301',
        'JIRA_ISSUE',
        'CLIN-EHR-402',
        'description',
        'HIPAA_08_MRN',
        '9'.repeat(64),
        'REDACTED_PHI_EXCERPT_TOKEN',
        'ACTIVE',
        null,
        null,
        now.toISOString(),
        null,
      ]
    );

    // Step 2: Confirm serialized resolver output contains zero quarantine terms, rule IDs, or excerpt tokens.
    const { portalPanelResolver } = await import('../../src/index');
    const result = await invokePortalResolver(portalPanelResolver, 'getPortalReleaseStatus', {
      issueKey: 'CLIN-EHR-402',
    });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/quarantine/i);
    expect(serialized).not.toContain('HIPAA_08_MRN');
    expect(serialized).not.toContain('REDACTED_PHI_EXCERPT_TOKEN');

    expect(
      state.apiCalls.some(
        (c) => c.path.includes('clinguard.quarantined') || c.product === 'teamwork-graph'
      )
    ).toBe(false);
  });
});

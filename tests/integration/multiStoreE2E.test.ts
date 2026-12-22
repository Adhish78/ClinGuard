import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Full multi-store end-to-end regression suite exercising ClinGuard across
 * `@forge/kvs`, `@forge/teamwork-graph`, `@forge/sql`, `@forge/events`,
 * `@forge/realtime`, Jira/JSM REST APIs, UI Kit resolvers, and Rovo/MCP actions.
 *
 * Organized as six sequential acts inside a single installation lifecycle:
 * - Act 1: App install schema migrations, role/SOP/PIN setup, and baseline sync
 * - Act 2: 3-in-30 Minor Deviation escalation and Zero-PHI Clinical Digest
 * - Act 3: SUP FAILED EHR Build Validation and JSM Portal release hold
 * - Act 4: Live Jira PHI Quarantine and PIN-verified Quarantine Clearance
 * - Act 5: Two-step Electronic Signatures, Chain Verifier, and Rovo/MCP tools
 * - Act 6: Full Sandbox Reset and clean replay from seq_no = 1
 */

const state: ForgeMockState = createForgeMockState();

/** Invokes a UI Kit resolver passing `backendRuntimePayload.principal.accountId` and optional UI extension context. */
function invokeResolver(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  payload: Record<string, unknown> = {},
  accountId = '712020:admin-user',
  extension?: Record<string, unknown>
) {
  return resolverFn(
    { call: { functionKey, payload }, context: extension ? { extension } : {} },
    { installContext: 'ari:cloud:jira::site/e2e-site', principal: { accountId } }
  );
}

describe('ClinGuard Full Multi-Store End-to-End Regression Suite', () => {
  // Pin wall-clock SQL timestamp so trailing 30-day deviation windows remain deterministic.
  beforeEach(() => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T12:00:00.000Z');
  });

  // End-to-end six-act regression covering every major ClinGuard subsystem and cross-store invariant.
  it('exercises connector ingestion -> 3-in-30 escalation -> SUP FAILED JSM hold -> PHI Quarantine & PIN clearance -> Part 11 sign-offs -> chain verify -> Rovo/MCP -> Reset Sandbox Baseline -> clean replay', async () => {
    const {
      appLifecycleTrigger,
      migrationConsumer,
      onConnectionChange,
      adminPageResolver,
      escalationConsumer,
      jiraIssueTrigger,
      issuePanelResolver,
      portalPanelResolver,
      realtimeBgResolver,
      part11LedgerConsumer,
      classifyDeviation,
      checkSiteThreshold,
      verifyPart11Chain,
      generateNtfDraft,
    } = await import('../../src/index');

    const crcUser = '712020:crc-user';
    const qaUser = '712020:qa-user';
    const piUser = '712020:pi-user';
    const requesterUser = '712020:requester-user';
    const connectionId = 'conn-e2e-001';

    // =========================================================================
    // ACT 1: App install schema migration, role/SOP/PIN setup & connector sync
    // =========================================================================
    await appLifecycleTrigger({ eventType: 'avi:forge:installed:app' }, {});
    await drainQueue(state, 'schema-migration-queue', migrationConsumer);
    expect(state.kvs.get('sql:schemaVersion')).toBe(4);
    expect(state.tables.size).toBe(4);

    // Configure strict role separation, custom SOP mapping, and Sign-Off PINs
    await invokeResolver(
      adminPageResolver,
      'saveRoleAllowlists',
      {
        crcAnalysts: { accountIds: [crcUser], groupNames: [], groupIds: [] },
        qaReviewers: { accountIds: [qaUser], groupNames: [], groupIds: [] },
        piChangeLeads: { accountIds: [piUser], groupNames: [], groupIds: [] },
      },
      piUser
    );
    await invokeResolver(
      adminPageResolver,
      'saveSopMappings',
      {
        mappings: {
          OUT_OF_WINDOW_VISIT: {
            sopCode: 'SOP-GCP-04',
            sopVersion: 'v3.3',
            pageId: 'sop-gcp-04-v33',
            title: 'Controlled SOP: GCP Protocol Deviation & CAPA Management',
            relativeUrl: '/wiki/spaces/CLIN/pages/sop-gcp-04-v33',
          },
          EHR_SUP_FAILURE: {
            sopCode: 'SOP-EHR-02',
            sopVersion: 'v1.4',
            pageId: 'sop-ehr-02',
            title: 'Controlled SOP: Non-Prod EHR Build Validation & Release Hold',
            relativeUrl: '/wiki/spaces/CLIN/pages/sop-ehr-02',
          },
        },
      },
      piUser
    );

    await invokeResolver(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '246813' }, crcUser);
    await invokeResolver(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '357924' }, qaUser);
    await invokeResolver(issuePanelResolver, 'enrollOrUpdatePin', { newPin: '468135' }, piUser);
    state.kvs.set('pin:lockout:712020:locked-user', {
      failedAttempts: 5,
      lockedUntilUtc: '2099-01-01T00:00:00.000Z',
    });

    // Verify token-gated @forge/realtime channel permissions
    const crcTokens = (await invokeResolver(
      realtimeBgResolver,
      'getRealtimeChannelTokens',
      {},
      crcUser
    )) as { authorized: boolean; channels: Array<{ channel: string }> };
    expect(crcTokens.authorized).toBe(true);
    expect(crcTokens.channels.map((c) => c.channel)).toEqual(['clinguard:digests:general']);

    const qaTokens = (await invokeResolver(
      realtimeBgResolver,
      'getRealtimeChannelTokens',
      {},
      qaUser
    )) as { authorized: boolean; channels: Array<{ channel: string }> };
    expect(qaTokens.channels.map((c) => c.channel)).toEqual([
      'clinguard:digests:general',
      'clinguard:digests:qa-quarantine',
    ]);

    // Seed anchor EHR Build Change issue CLIN-EHR-402
    state.jiraIssues.set('CLIN-EHR-402', {
      id: '20402',
      key: 'CLIN-EHR-402',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'EHR Build Change' },
        summary: 'Epic Q3 Orderset Promotion',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        labels: ['ehr-change'],
        reporter: { accountId: requesterUser },
      },
    });

    const connRes = await onConnectionChange({
      action: 'CREATED',
      connectionId,
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });
    expect(connRes.success).toBe(true);
    expect(state.graphObjects.size).toBe(4);
    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(state.tables.get('deviation_events')?.rows ?? []).toHaveLength(3); // 2 baseline EDC + 1 TST PASSED
    expect(state.kvs.get('sim:createdJiraKeys')).toBeUndefined();

    // =========================================================================
    // ACT 2: 3-in-30 Minor Deviation escalation & Zero-PHI Clinical Digest
    // =========================================================================
    await invokeResolver(adminPageResolver, 'injectThirdMinorDeviation', {}, piUser);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const createdAfter3in30 = (state.kvs.get('sim:createdJiraKeys') as string[]) ?? [];
    expect(createdAfter3in30).toHaveLength(1);
    const trialCapaKey = createdAfter3in30[0];
    expect(
      state.jiraRemoteLinks.some(
        (l) => l.issueKey === trialCapaKey && l.globalId === 'clinguard:sop:SOP-GCP-04:v3.3'
      )
    ).toBe(true);
    expect(
      state.realtimePublishes.some(
        (p) =>
          p.channel === 'clinguard:digests:general' &&
          (p.payload as { eventType?: string; capaKey?: string }).eventType === 'CAPA_TRIGGERED' &&
          (p.payload as { capaKey?: string }).capaKey === trialCapaKey
      )
    ).toBe(true);

    // =========================================================================
    // ACT 3: SUP FAILED EHR Build Validation & JSM Portal Hold
    // =========================================================================
    await invokeResolver(adminPageResolver, 'injectSupValidationFailure', {}, piUser);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const createdAfterSup = (state.kvs.get('sim:createdJiraKeys') as string[]) ?? [];
    expect(createdAfterSup).toHaveLength(2);
    const supCapaKey = createdAfterSup[1];
    expect(
      state.jiraIssueLinks.some(
        (l) => l.type === 'Blocks' && l.outwardIssue === supCapaKey && l.inwardIssue === 'CLIN-EHR-402'
      )
    ).toBe(true);

    // JSM portal panel must expose promotion hold while omitting internal Major CAPA keys (`activeSupCapaKey`).
    const portalBlocked = (await invokeResolver(
      portalPanelResolver,
      'getPortalReleaseStatus',
      { issueKey: 'CLIN-EHR-402' },
      crcUser
    )) as {
      tstStatus: string;
      supStatus: string;
      promotionBlocked: boolean;
      approvedForProdEhr: boolean;
      holdState: string;
      activeSupCapaKey?: unknown;
    };
    expect(portalBlocked).toMatchObject({
      tstStatus: 'PASSED',
      supStatus: 'FAILED',
      promotionBlocked: true,
      approvedForProdEhr: false,
      holdState: 'PROMOTION_BLOCKED',
    });
    expect(portalBlocked.activeSupCapaKey).toBeUndefined();

    // =========================================================================
    // ACT 4: Live Jira PHI Quarantine & PIN-verified Clearance
    // =========================================================================
    const pdKey = 'CLIN-501';
    state.jiraIssues.set(pdKey, {
      id: '20501',
      key: pdKey,
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Protocol Deviation' },
        summary: 'Manual deviation for patient SSN 123-45-6789',
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Out-of-window visit' }] }],
        },
        customfield_10100: 'ONC-302',
        customfield_10101: 'Site-014',
        customfield_10102: 'Minor Deviation',
        customfield_10103: 'OUT_OF_WINDOW_VISIT',
        customfield_10104: 'SUBJ-014-777',
        reporter: { accountId: crcUser },
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });

    const triggerQuarantineRes = await jiraIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        customFieldsStatus: 'INCLUDED',
        issue: state.jiraIssues.get(pdKey),
      },
      {}
    );
    expect(triggerQuarantineRes.action).toBe('QUARANTINED_PHI');
    expect(state.jiraIssueProperties.get(pdKey)?.get('clinguard.quarantined')).toBe(true);
    expect(
      (state.tables.get('scrub_audit_log')?.rows ?? []).some(
        (r) => r.target_ref === pdKey && r.status === 'ACTIVE'
      )
    ).toBe(true);

    // Non-quarantine sign-offs are locked while quarantined
    await expect(
      invokeResolver(
        issuePanelResolver,
        'submitSignOff',
        { issueKey: pdKey, meaningOfSignature: 'Reviewed', pin: '246813' },
        crcUser
      )
    ).rejects.toThrow(/QUARANTINE/i);

    // Remediate PHI in Jira summary, then QA Reviewer runs PIN-verified Re-Scan & Clear Quarantine
    const pdIssue = state.jiraIssues.get(pdKey)!;
    state.jiraIssues.set(pdKey, {
      ...pdIssue,
      fields: {
        ...pdIssue.fields,
        summary: 'Manual deviation for Trial ONC-302 Site-014 (SUBJ-014-777)',
      },
    });

    await invokeResolver(
      issuePanelResolver,
      'rescanAndClearQuarantine',
      { issueKey: pdKey, pin: '357924' },
      qaUser
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    expect(state.jiraIssueProperties.get(pdKey)?.get('clinguard.quarantined')).toBe(false);
    expect(
      (state.tables.get('part11_ledger')?.rows ?? []).some(
        (r) => r.issue_key === pdKey && r.meaning_of_signature === 'Quarantine Cleared'
      )
    ).toBe(true);

    // =========================================================================
    // ACT 5: Two-Step Electronic Signatures, Chain Verifier & Rovo/MCP Checks
    // =========================================================================
    // 1. Close 3-in-30 Major CAPA (CRC Reviewed -> PI CAPA Closed)
    await invokeResolver(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: trialCapaKey, meaningOfSignature: 'Reviewed', pin: '246813' },
      crcUser
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);
    await invokeResolver(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: trialCapaKey, meaningOfSignature: 'CAPA Closed', pin: '468135' },
      piUser
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);
    expect(
      (state.jiraIssues.get(trialCapaKey)?.fields.status as { name?: string })?.name
    ).toBe('Done');

    // 2. Close SUP Major CAPA -> lifts promotion-blocked on CLIN-EHR-402
    await invokeResolver(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: supCapaKey, meaningOfSignature: 'Reviewed', pin: '246813' },
      crcUser
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);
    await invokeResolver(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: supCapaKey, meaningOfSignature: 'CAPA Closed', pin: '468135' },
      piUser
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);
    expect(
      (state.jiraIssues.get('CLIN-EHR-402')?.fields.labels as string[]) ?? []
    ).not.toContain('promotion-blocked');

    // 3. Approve CLIN-EHR-402 for Prod EHR (CRC Reviewed -> PI Approved for Prod EHR)
    await invokeResolver(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-EHR-402', meaningOfSignature: 'Reviewed', pin: '246813' },
      crcUser
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);
    await invokeResolver(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: 'CLIN-EHR-402', meaningOfSignature: 'Approved for Prod EHR', pin: '468135' },
      piUser
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    const portalReady = (await invokeResolver(
      portalPanelResolver,
      'getPortalReleaseStatus',
      { issueKey: 'CLIN-EHR-402' },
      crcUser
    )) as { approvedForProdEhr: boolean; promotionBlocked: boolean; holdState: string };
    expect(portalReady.promotionBlocked).toBe(false);
    expect(portalReady.approvedForProdEhr).toBe(true);
    expect(portalReady.holdState).toBe('APPROVED_FOR_PROD_EHR');

    // 4. Chain integrity verification via Issue Panel + Rovo/MCP actions
    const issueChainRes = (await invokeResolver(
      issuePanelResolver,
      'verifyIssuePart11Chain',
      { issueKey: 'CLIN-EHR-402' },
      qaUser
    )) as { status: string; totalEntriesChecked: number };
    expect(issueChainRes.status).toBe('CHAIN_VALID');
    expect(issueChainRes.totalEntriesChecked).toBe(7);

    const rovoCtx = {
      installContext: 'ari:cloud:jira::site/e2e-site',
      principal: { accountId: qaUser },
    };
    const rovoClassify = await classifyDeviation(
      { deviationCategory: 'INFORMED_CONSENT_MISSING' },
      rovoCtx
    );
    expect(rovoClassify.ok).toBe(true);
    expect(rovoClassify.data?.classification).toBe('IRB-Reportable Deviation');
    expect(rovoClassify.data?.recommendedSopCode).toBe('SOP-IRB-01');

    const rovoThreshold = await checkSiteThreshold(
      { trialId: 'ONC-302', siteCode: 'Site-014', includeClosedCapas: true },
      rovoCtx
    );
    expect(rovoThreshold.ok).toBe(true);
    expect(rovoThreshold.data?.closedMajorCapas).toContain(trialCapaKey);

    const rovoVerify = await verifyPart11Chain({ scope: 'GLOBAL' }, rovoCtx);
    expect(rovoVerify.ok).toBe(true);
    expect(rovoVerify.data?.chainStatus).toBe('CHAIN_VALID');
    expect(rovoVerify.data?.totalEntriesChecked).toBe(7);

    const rovoNtf = await generateNtfDraft(
      { issueKey: trialCapaKey, ntfPurpose: 'CAPA_ROOT_CAUSE' },
      rovoCtx
    );
    expect(rovoNtf.ok).toBe(true);
    expect(rovoNtf.data).toMatchObject({
      sopCode: 'SOP-GCP-04',
      sopVersion: 'v3.3',
      scrubVerified: true,
    });
    for (const env of [rovoClassify, rovoThreshold, rovoVerify, rovoNtf]) {
      const serialized = JSON.stringify(env);
      expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(256 * 1024);
      expect(serialized).not.toContain('123-45-6789');
    }

    // =========================================================================
    // ACT 6: Reset Sandbox Baseline, Preservation Checks & Clean Replay
    // =========================================================================
    state.queues.set('escalation-queue', []);
    state.sqlStatements = [];

    const resetRes = (await invokeResolver(
      adminPageResolver,
      'resetSandboxBaseline',
      { confirmed: true, includeJiraAndLedgerCleanup: true },
      piUser
    )) as {
      reset: boolean;
      deletedSqlTables: string[];
      cleanedJiraKeys: string[];
      clearedAnchorChangeKey: string | null;
      status: { fixtures: { edcCount: number; ehrCount: number; docCount: number } };
    };

    expect(resetRes.reset).toBe(true);
    expect(resetRes.deletedSqlTables).toEqual([
      'digest_feed',
      'scrub_audit_log',
      'deviation_events',
      'part11_ledger',
    ]);
    expect(resetRes.cleanedJiraKeys).toEqual([trialCapaKey, supCapaKey]);
    expect(resetRes.clearedAnchorChangeKey).toBe('CLIN-EHR-402');
    expect(resetRes.status.fixtures).toMatchObject({ edcCount: 2, ehrCount: 1, docCount: 1 });
    expect(state.tables.get('digest_feed')?.rows ?? []).toHaveLength(0);
    expect(state.tables.get('scrub_audit_log')?.rows ?? []).toHaveLength(0);
    expect(state.tables.get('deviation_events')?.rows ?? []).toHaveLength(0);
    expect(state.tables.get('part11_ledger')?.rows ?? []).toHaveLength(0);

    // Verify PINs, role allowlists, SOP mappings, connectionId, and schemaVersion survived reset
    expect(state.kvs.get('connector:activeConnectionId')).toBe(connectionId);
    expect(state.kvs.get('sql:schemaVersion')).toBe(4);
    expect(state.kvsSecrets.get(`pin:cred:${crcUser}`)).toBeDefined();
    expect(state.kvsSecrets.get(`pin:cred:${qaUser}`)).toBeDefined();
    expect(state.kvsSecrets.get(`pin:cred:${piUser}`)).toBeDefined();
    expect(state.kvs.get('pin:lockout:712020:locked-user')).toBeDefined();
    expect((state.kvs.get('acl:crc-analysts') as { accountIds: string[] }).accountIds).toEqual([
      crcUser,
    ]);
    expect(
      (state.kvs.get('config:sop-mappings') as Record<string, { sopVersion: string }>)
        .OUT_OF_WINDOW_VISIT.sopVersion
    ).toBe('v3.3');

    // Verify deleted CAPAs & cleared CLIN-EHR-402 holds/links
    expect(state.jiraIssues.has(trialCapaKey)).toBe(false);
    expect(state.jiraIssues.has(supCapaKey)).toBe(false);
    expect(
      state.jiraIssueLinks.some(
        (l) =>
          l.type === 'Blocks' &&
          (l.inwardIssue === 'CLIN-EHR-402' || l.outwardIssue === 'CLIN-EHR-402')
      )
    ).toBe(false);

    // Replay: drain baseline re-ingestion, trigger 3-in-30 again, and sign Reviewed with preserved PIN
    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(state.tables.get('deviation_events')?.rows ?? []).toHaveLength(3);

    await invokeResolver(adminPageResolver, 'injectThirdMinorDeviation', {}, piUser);
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const replayedKeys = (state.kvs.get('sim:createdJiraKeys') as string[]) ?? [];
    expect(replayedKeys).toHaveLength(1);
    const replayedCapaKey = replayedKeys[0];
    expect(replayedCapaKey).not.toBe(trialCapaKey);
    expect(
      state.jiraRemoteLinks.some(
        (l) => l.issueKey === replayedCapaKey && l.globalId === 'clinguard:sop:SOP-GCP-04:v3.3'
      )
    ).toBe(true);

    await invokeResolver(
      issuePanelResolver,
      'submitSignOff',
      { issueKey: replayedCapaKey, meaningOfSignature: 'Reviewed', pin: '246813' },
      crcUser
    );
    await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

    const replayedChain = await verifyPart11Chain({ scope: 'GLOBAL' }, rovoCtx);
    expect(replayedChain.ok).toBe(true);
    expect(replayedChain.data?.chainStatus).toBe('CHAIN_VALID');
    expect(replayedChain.data?.totalEntriesChecked).toBe(1);
    expect(replayedChain.data?.recentSignatures[0]).toMatchObject({
      seqNo: 1,
      issueKey: replayedCapaKey,
    });
  });
});

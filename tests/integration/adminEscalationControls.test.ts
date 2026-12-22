import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for `adminPageResolver` simulator escalation injectors and
 * Controlled SOP mapping endpoints (`src/resolvers/adminPageResolver.ts`,
 * `src/escalation/sopMappingStore.ts`, `src/handlers/escalationConsumer.ts`).
 *
 * Covers `ADMINISTER_PROJECTS` authorization, the 3-in-30 Minor Deviation
 * injector (`EDC-2026-003`), `IRB_REPORTABLE` / `TST_FAILED` / `TST_PASSED` / `SUP_PASSED`
 * presets, `injectSupValidationFailure`, and KVS-backed Controlled SOP mapping
 * attachment onto newly escalated Major CAPA issues.
 */

const state: ForgeMockState = createForgeMockState();

/** Invokes an `@forge/resolver` endpoint with an explicit verified admin principal. */
function invokeResolver(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  payload: Record<string, unknown> = {},
  accountId = 'admin-acct-1'
) {
  return resolverFn(
    { call: { functionKey, payload }, context: {} },
    { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId } }
  );
}

describe('adminPageResolver escalation simulator controls & SOP mappings (integration)', () => {
  // Pin `sqlNowOverride` so 30-day trailing window queries evaluate deterministically.
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T12:00:00.000Z');
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Non-admin callers must be blocked from simulator triggers and SOP mapping management.
  it('enforces ADMINISTER_PROJECTS on new escalation and SOP mapping endpoints', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = false;
    const { adminPageResolver } = await import('../../src/index');

    await expect(invokeResolver(adminPageResolver, 'injectThirdMinorDeviation')).rejects.toThrow(
      /FORBIDDEN/
    );
    await expect(
      invokeResolver(adminPageResolver, 'injectSimulatorPreset', { preset: 'IRB_REPORTABLE' })
    ).rejects.toThrow(/FORBIDDEN/);
    await expect(invokeResolver(adminPageResolver, 'injectSupValidationFailure')).rejects.toThrow(
      /FORBIDDEN/
    );
    await expect(invokeResolver(adminPageResolver, 'getSopMappings')).rejects.toThrow(/FORBIDDEN/);
    await expect(
      invokeResolver(adminPageResolver, 'saveSopMappings', { mappings: {} })
    ).rejects.toThrow(/FORBIDDEN/);
  });

  // `injectThirdMinorDeviation` seeds baseline 2 Minor Deviations + appends `EDC-2026-003` to breach 3-in-30.
  it('injectThirdMinorDeviation seeds baseline, appends EDC-2026-003, syncs, and triggers 3-in-30 Major CAPA', async () => {
    state.kvs.set('connector:activeConnectionId', 'conn-admin-esc-1');
    const { adminPageResolver, escalationConsumer } = await import('../../src/index');

    // Step 1: Inject 3rd Minor Deviation and verify simulator fixture count + queue enqueue.
    const res = (await invokeResolver(adminPageResolver, 'injectThirdMinorDeviation')) as {
      injectedRecord: { recordId: string; siteCode: string };
      alreadyEscalatedCapaKey: string | null;
      ingestion: { enqueuedCount: number };
      status: { fixtures: { edcCount: number } };
    };

    expect(res.injectedRecord.recordId).toBe('EDC-2026-003');
    expect(res.injectedRecord.siteCode).toBe('Site-014');
    expect(res.alreadyEscalatedCapaKey).toBeNull();
    expect(res.status.fixtures.edcCount).toBe(3);
    expect(res.ingestion.enqueuedCount).toBeGreaterThanOrEqual(3);

    // Step 2: Drain `escalation-queue` and confirm one deduplicated Major CAPA is opened for ONC-302/Site-014.
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const capas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(capas).toHaveLength(1);
    expect(state.jiraIssueProperties.get(capas[0].key)?.get('clinguard.escalationKey')).toBe(
      'trial:ONC-302:site:Site-014'
    );

    // Step 3: Re-injecting before Reset Sandbox Baseline surfaces the prior CAPA key cleanly
    // and skips re-enqueuing records already persisted in deviation_events.
    const repeatRes = (await invokeResolver(adminPageResolver, 'injectThirdMinorDeviation')) as {
      alreadyEscalatedCapaKey: string | null;
      ingestion: { enqueuedCount: number };
    };
    expect(repeatRes.alreadyEscalatedCapaKey).toBe(capas[0].key);
    expect(repeatRes.ingestion.enqueuedCount).toBe(0);
  });

  // On a warm baseline (syncSimulatorBaseline already drained), injectThirdMinorDeviation enqueues only EDC-2026-003.
  it('injectThirdMinorDeviation skips already-persisted baseline rows on warm DB and enqueues only EDC-2026-003', async () => {
    state.kvs.set('connector:activeConnectionId', 'conn-admin-esc-warm');
    const { adminPageResolver, escalationConsumer } = await import('../../src/index');

    await invokeResolver(adminPageResolver, 'syncSimulatorBaseline');
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const warmInject = (await invokeResolver(adminPageResolver, 'injectThirdMinorDeviation')) as {
      alreadyEscalatedCapaKey: string | null;
      ingestion: { enqueuedCount: number };
    };
    expect(warmInject.alreadyEscalatedCapaKey).toBeNull();
    expect(warmInject.ingestion.enqueuedCount).toBe(1);

    await drainQueue(state, 'escalation-queue', escalationConsumer);
    const capas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(capas).toHaveLength(1);
    expect(state.tables.get('digest_feed')?.rows ?? []).toHaveLength(1);
  });

  // `IRB_REPORTABLE` preset must immediately open a dedicated Major CAPA keyed by `irb:EDC:<recordId>`.
  it('injectSimulatorPreset (IRB_REPORTABLE) injects IRB-Reportable Deviation and opens dedicated Major CAPA', async () => {
    state.kvs.set('connector:activeConnectionId', 'conn-admin-esc-2');
    const { adminPageResolver, escalationConsumer } = await import('../../src/index');

    const res = (await invokeResolver(adminPageResolver, 'injectSimulatorPreset', {
      preset: 'IRB_REPORTABLE',
    })) as {
      preset: string;
      injectedRecord: { recordId: string; severity: string };
    };

    expect(res.preset).toBe('IRB_REPORTABLE');
    expect(res.injectedRecord.severity).toBe('IRB_REPORTABLE');

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const capas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(capas).toHaveLength(1);
    expect(state.jiraIssueProperties.get(capas[0].key)?.get('clinguard.escalationKey')).toBe(
      `irb:EDC:${res.injectedRecord.recordId}`
    );
  });

  // Custom Controlled SOP mappings saved to `@forge/kvs` must override defaults on subsequent escalations.
  it('reads and updates Controlled SOP category mappings in @forge/kvs and applies them on escalation', async () => {
    const { adminPageResolver, escalationConsumer } = await import('../../src/index');
    const { Queue } = await import('@forge/events');

    // Step 1: Verify built-in defaults before customization.
    const initial = (await invokeResolver(adminPageResolver, 'getSopMappings')) as {
      mappings: Record<string, { sopCode: string; sopVersion: string }>;
      defaultFallback: { sopCode: string; sopVersion: string };
    };
    expect(initial.defaultFallback.sopCode).toBe('SOP-GCP-04');
    expect(initial.mappings.INFORMED_CONSENT_MISSING.sopCode).toBe('SOP-IRB-01');

    // Step 2: Override `INFORMED_CONSENT_MISSING` with `SOP-IRB-77 v5.0`.
    const saved = (await invokeResolver(adminPageResolver, 'saveSopMappings', {
      mappings: {
        ...initial.mappings,
        INFORMED_CONSENT_MISSING: {
          sopCode: 'SOP-IRB-77',
          sopVersion: 'v5.0',
          title: 'Controlled SOP: Updated IRB Consent Directive',
          pageId: '777001',
          relativeUrl: '/wiki/spaces/CLIN/pages/777001',
        },
      },
    })) as {
      mappings: Record<string, { sopCode: string; sopVersion: string }>;
    };
    expect(saved.mappings.INFORMED_CONSENT_MISSING.sopCode).toBe('SOP-IRB-77');

    // Step 3: Trigger an IRB escalation and verify the newly saved SOP mapping is attached as a Remote Link.
    const queue = new Queue({ key: 'escalation-queue' });
    await queue.push({
      body: {
        kind: 'EDC_DEVIATION',
        record: {
          recordId: 'EDC-SOP-TEST-1',
          sourceSystem: 'EDC',
          trialId: 'ONC-302',
          siteCode: 'Site-014',
          subjectToken: 'SUBJ-014-555',
          severity: 'IRB_REPORTABLE',
          deviationCategory: 'INFORMED_CONSENT_MISSING',
          title: 'Consent missing',
          summary: 'Consent missing',
          occurredAt: state.sqlNowOverride!.toISOString(),
        },
      },
      concurrency: { key: 'irb:EDC:EDC-SOP-TEST-1', limit: 1 },
    });
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    expect(
      state.jiraRemoteLinks.some((r) => String(r.object.title).includes('SOP-IRB-77 v5.0'))
    ).toBe(true);
  });

  // Exercise `TST_FAILED`, `SUP_FAILED`, `SUP_PASSED`, and `TST_PASSED` against the anchored `EHR Build Change` (`CLIN-EHR-402`).
  it('injectSupValidationFailure and TST_FAILED / TST_PASSED / SUP_PASSED presets drive EHR validation gates via simulator sync', async () => {
    state.kvs.set('connector:activeConnectionId', 'conn-admin-ehr-1');
    state.jiraIssues.set('CLIN-EHR-402', {
      id: '10402',
      key: 'CLIN-EHR-402',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'EHR Build Change' },
        summary: 'Epic Order Set Build',
        labels: [],
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      },
    });

    const { adminPageResolver, escalationConsumer } = await import('../../src/index');

    // Step 1: `TST_FAILED` flags the EHR Build Change with `tst-failed` without opening a Major CAPA.
    const tstRes = (await invokeResolver(adminPageResolver, 'injectSimulatorPreset', {
      preset: 'TST_FAILED',
    })) as {
      preset: string;
      injectedRecord: { sourceEnv: string; checkStatus: string };
    };
    expect(tstRes.preset).toBe('TST_FAILED');
    expect(tstRes.injectedRecord.sourceEnv).toBe('TST');
    expect(tstRes.injectedRecord.checkStatus).toBe('FAILED');

    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(state.jiraIssues.get('CLIN-EHR-402')!.fields.labels).toContain('tst-failed');

    // Step 2: `SUP FAILED` sets `promotion-blocked` on `CLIN-EHR-402` and opens a blocking Major CAPA.
    const supFailRes = (await invokeResolver(
      adminPageResolver,
      'injectSupValidationFailure'
    )) as {
      injectedRecord: { sourceEnv: string; checkStatus: string; changeId: string };
    };
    expect(supFailRes.injectedRecord.sourceEnv).toBe('SUP');
    expect(supFailRes.injectedRecord.checkStatus).toBe('FAILED');
    expect(supFailRes.injectedRecord.changeId).toBe('EPIC-REL-402');

    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(state.jiraIssues.get('CLIN-EHR-402')!.fields.labels).toContain('promotion-blocked');
    const supCapas = Array.from(state.jiraIssues.values()).filter(
      (i) => (i.fields.issuetype as { name?: string })?.name === 'Major CAPA'
    );
    expect(supCapas).toHaveLength(1);

    // Step 3: `SUP_PASSED` updates status, but hold remains active until the SUP Major CAPA receives `CAPA Closed`.
    const supPassRes = (await invokeResolver(adminPageResolver, 'injectSimulatorPreset', {
      preset: 'SUP_PASSED',
    })) as {
      preset: string;
      injectedRecord: { sourceEnv: string; checkStatus: string };
    };
    expect(supPassRes.preset).toBe('SUP_PASSED');
    expect(supPassRes.injectedRecord.sourceEnv).toBe('SUP');
    expect(supPassRes.injectedRecord.checkStatus).toBe('PASSED');

    await drainQueue(state, 'escalation-queue', escalationConsumer);
    // Hold remains active while SUP Major CAPA lacks CAPA Closed
    expect(state.jiraIssues.get('CLIN-EHR-402')!.fields.labels).toContain('promotion-blocked');

    // Step 4: `TST_PASSED` clears `tst-failed` and updates `clinguard.ehrGate`, while keeping `promotion-blocked` intact.
    const tstPassRes = (await invokeResolver(adminPageResolver, 'injectSimulatorPreset', {
      preset: 'TST_PASSED',
    })) as {
      preset: string;
      injectedRecord: { sourceEnv: string; checkStatus: string };
    };
    expect(tstPassRes.preset).toBe('TST_PASSED');
    expect(tstPassRes.injectedRecord.sourceEnv).toBe('TST');
    expect(tstPassRes.injectedRecord.checkStatus).toBe('PASSED');

    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(state.jiraIssues.get('CLIN-EHR-402')!.fields.labels).not.toContain('tst-failed');
    expect(state.jiraIssues.get('CLIN-EHR-402')!.fields.labels).toContain('promotion-blocked');
    const ehrGateProp = state.jiraIssueProperties.get('CLIN-EHR-402')?.get('clinguard.ehrGate') as
      | { tstStatus?: string; tstFailed?: boolean; promotionBlocked?: boolean }
      | undefined;
    expect(ehrGateProp?.tstStatus).toBe('PASSED');
    expect(ehrGateProp?.tstFailed).toBe(false);
    expect(ehrGateProp?.promotionBlocked).toBe(true);
    const clearedDigest = state.realtimePublishes.some((p) => {
      const msg = p.payload as { eventType?: string; ehrEnv?: string; checkStatus?: string };
      return (
        msg?.eventType === 'EHR_VALIDATION_CLEARED' &&
        msg?.ehrEnv === 'TST' &&
        msg?.checkStatus === 'PASSED'
      );
    });
    expect(clearedDigest).toBe(true);
  });

  // When default placeholder `CLIN-EHR-402` does not exist in Jira, `injectSupValidationFailure` auto-provisions a real `EHR Build Change`.
  it('auto-provisions a real Jira EHR Build Change when CLIN-EHR-402 is missing during SUP failure injection', async () => {
    state.kvs.set('connector:activeConnectionId', 'conn-admin-ehr-auto');
    const { adminPageResolver, escalationConsumer } = await import('../../src/index');

    const supRes = (await invokeResolver(
      adminPageResolver,
      'injectSupValidationFailure'
    )) as {
      provisionedAnchorKey: string | null;
      injectedRecord: { anchorChangeKey: string };
      status: { syncHealth: { anchorChangeKey: string } };
    };

    expect(supRes.provisionedAnchorKey).toBe('CLIN-101');
    expect(supRes.injectedRecord.anchorChangeKey).toBe('CLIN-101');
    expect(supRes.status.syncHealth.anchorChangeKey).toBe('CLIN-101');
    expect(state.kvs.get('sim:anchorChangeKey')).toBe('CLIN-101');

    const provisionedIssue = state.jiraIssues.get('CLIN-101');
    expect(provisionedIssue).toBeDefined();
    expect((provisionedIssue!.fields.issuetype as { name?: string })?.name).toBe('EHR Build Change');

    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(state.jiraIssues.get('CLIN-101')!.fields.labels).toContain('promotion-blocked');
    expect(
      state.jiraIssueLinks.some((l) => l.type === 'Blocks' && l.inwardIssue === 'CLIN-101')
    ).toBe(true);
  });

  // `provisionAnchorEhrChange` creates once and is idempotent; `setAnchorChangeKey` validates and rebinds KVS + SQL.
  it('provisionAnchorEhrChange and setAnchorChangeKey manage real Jira/JSM anchor keys safely', async () => {
    const { adminPageResolver, escalationConsumer } = await import('../../src/index');

    // Step 1: Non-admin callers are rejected.
    state.userPermissions.ADMINISTER_PROJECTS = false;
    await expect(invokeResolver(adminPageResolver, 'provisionAnchorEhrChange')).rejects.toThrow(
      /FORBIDDEN/
    );
    await expect(
      invokeResolver(adminPageResolver, 'setAnchorChangeKey', { anchorChangeKey: 'JSM-12' })
    ).rejects.toThrow(/FORBIDDEN/);
    state.userPermissions.ADMINISTER_PROJECTS = true;

    // Step 2: `provisionAnchorEhrChange` creates `CLIN-101` when `CLIN-EHR-402` is absent, then reuses it idempotently.
    const firstProvision = (await invokeResolver(
      adminPageResolver,
      'provisionAnchorEhrChange'
    )) as { anchorChangeKey: string; created: boolean };
    expect(firstProvision).toMatchObject({ anchorChangeKey: 'CLIN-101', created: true });

    const secondProvision = (await invokeResolver(
      adminPageResolver,
      'provisionAnchorEhrChange'
    )) as { anchorChangeKey: string; created: boolean };
    expect(secondProvision).toMatchObject({ anchorChangeKey: 'CLIN-101', created: false });

    // Step 3: `setAnchorChangeKey` rejects invalid formats and non-existent Jira issues.
    await expect(
      invokeResolver(adminPageResolver, 'setAnchorChangeKey', { anchorChangeKey: 'not-a-key' })
    ).rejects.toThrow(/INVALID_PAYLOAD/);
    await expect(
      invokeResolver(adminPageResolver, 'setAnchorChangeKey', { anchorChangeKey: 'JSM-999' })
    ).rejects.toThrow(/ISSUE_NOT_FOUND/);

    // Step 4: Seed an existing JSM request `JSM-12`, bind it, and verify KVS + SQL rebinding.
    state.jiraIssues.set('JSM-12', {
      id: '20012',
      key: 'JSM-12',
      fields: {
        project: { key: 'JSM' },
        issuetype: { name: 'EHR Build Change' },
        summary: 'Epic Order Set Release (JSM)',
        labels: [],
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });

    await invokeResolver(adminPageResolver, 'syncSimulatorBaseline');
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const bindRes = (await invokeResolver(adminPageResolver, 'setAnchorChangeKey', {
      anchorChangeKey: 'jsm-12',
    })) as {
      anchorChangeKey: string;
      status: {
        syncHealth: { anchorChangeKey: string };
        fixtures: { ehrValidations: Array<{ anchorChangeKey: string }> };
      };
    };

    expect(bindRes.anchorChangeKey).toBe('JSM-12');
    expect(bindRes.status.syncHealth.anchorChangeKey).toBe('JSM-12');
    expect(bindRes.status.fixtures.ehrValidations[0].anchorChangeKey).toBe('JSM-12');
    const devRows = state.tables.get('deviation_events')?.rows ?? [];
    expect(
      devRows.some((r) => r.source_system === 'EHR' && r.jira_issue_key === 'JSM-12')
    ).toBe(true);
  });
});

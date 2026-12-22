import { describe, expect, it } from 'vitest';
import {
  buildEscalationKey,
  EHR_CAPA_SLA_HOURS,
  evaluateEhrValidationGate,
} from '../../src/escalation/escalationPolicy';
import { buildPortalReleaseStatus } from '../../src/resolvers/portalViewModel';

/**
 * Pure unit tests for HealthIT EHR Build Validation gates (`escalationPolicy.ts`)
 * and the JSM Customer Portal release-status view-model (`portalViewModel.ts`).
 *
 * Ensures `TST` failures flag without opening a CAPA, `SUP` failures open at most
 * one 24h Major CAPA (`ehr:<changeId>`) and preserve `promotion-blocked` across
 * subsequent `SUP PASSED` events until CAPA closure, and portal projection strips
 * internal quarantine/CAPA details.
 */
describe('EHR Build Validation Gate & Portal View-Model (pure unit)', () => {
  // Confirm `ehr:<changeId>` deduplication key and 24-hour HealthIT CAPA SLA constant.
  it('derives deterministic ehr:<changeId> escalation keys and 24h SLA', () => {
    expect(EHR_CAPA_SLA_HOURS).toBe(24);
    expect(
      buildEscalationKey({
        kind: 'EHR_SUP_FAILURE',
        changeId: 'EPIC-REL-402',
      })
    ).toBe('ehr:EPIC-REL-402');
  });

  // `TST` is non-blocking: `FAILED` sets `tst-failed` and `PASSED` clears it without creating a Major CAPA.
  it('evaluates TST FAILED / PASSED transitions without opening a Major CAPA', () => {
    const failed = evaluateEhrValidationGate({
      sourceEnv: 'TST',
      checkStatus: 'FAILED',
      changeId: 'EPIC-REL-402',
      activeSupCapaKey: null,
    });
    expect(failed).toEqual({
      action: 'FLAG_TST_FAILED',
      tstFailed: true,
      openCapa: false,
      escalationKey: null,
      existingCapaKey: null,
      slaHours: null,
    });

    const passed = evaluateEhrValidationGate({
      sourceEnv: 'TST',
      checkStatus: 'PASSED',
      changeId: 'EPIC-REL-402',
      activeSupCapaKey: null,
    });
    expect(passed).toEqual({
      action: 'CLEAR_TST_FAILED',
      tstFailed: false,
      openCapa: false,
      escalationKey: null,
      existingCapaKey: null,
      slaHours: null,
    });
  });

  // `SUP FAILED` enforces single-active-CAPA idempotency and keeps `promotion-blocked` active even after `SUP PASSED` until `CAPA Closed`.
  it('opens at most one active Major CAPA on SUP FAILED and preserves hold across SUP PASSED until CAPA Closed', () => {
    const firstSupFail = evaluateEhrValidationGate({
      sourceEnv: 'SUP',
      checkStatus: 'FAILED',
      changeId: 'EPIC-REL-402',
      activeSupCapaKey: null,
    });
    expect(firstSupFail).toEqual({
      action: 'OPEN_SUP_CAPA_AND_HOLD',
      promotionBlocked: true,
      openCapa: true,
      escalationKey: 'ehr:EPIC-REL-402',
      existingCapaKey: null,
      slaHours: 24,
    });

    const secondSupFail = evaluateEhrValidationGate({
      sourceEnv: 'SUP',
      checkStatus: 'FAILED',
      changeId: 'EPIC-REL-402',
      activeSupCapaKey: 'CLIN-201',
    });
    expect(secondSupFail).toEqual({
      action: 'HOLD_WITH_EXISTING_SUP_CAPA',
      promotionBlocked: true,
      openCapa: false,
      escalationKey: 'ehr:EPIC-REL-402',
      existingCapaKey: 'CLIN-201',
      slaHours: 24,
    });

    const supPassedWhileOpen = evaluateEhrValidationGate({
      sourceEnv: 'SUP',
      checkStatus: 'PASSED',
      changeId: 'EPIC-REL-402',
      activeSupCapaKey: 'CLIN-201',
    });
    expect(supPassedWhileOpen).toEqual({
      action: 'RECORD_SUP_PASSED_HOLD_ACTIVE',
      promotionBlocked: true,
      openCapa: false,
      escalationKey: 'ehr:EPIC-REL-402',
      existingCapaKey: 'CLIN-201',
      slaHours: null,
    });

    const supPassedAfterClose = evaluateEhrValidationGate({
      sourceEnv: 'SUP',
      checkStatus: 'PASSED',
      changeId: 'EPIC-REL-402',
      activeSupCapaKey: null,
    });
    expect(supPassedAfterClose).toEqual({
      action: 'RECORD_SUP_PASSED_NO_HOLD',
      promotionBlocked: false,
      openCapa: false,
      escalationKey: 'ehr:EPIC-REL-402',
      existingCapaKey: null,
      slaHours: null,
    });
  });

  // External JSM portal view must suppress quarantine flags and internal Major CAPA keys (`CLIN-201`) while surfacing plain-English labels.
  it('projects compact read-only portal release status in plain English and strips any quarantine/CAPA internals', () => {
    const blockedAfterSupPass = buildPortalReleaseStatus({
      issueKey: 'CLIN-EHR-402',
      changeId: 'EPIC-REL-402',
      labels: ['promotion-blocked', 'clinguard-quarantined'],
      tstStatus: 'PASSED',
      supStatus: 'PASSED',
      activeSupCapaKey: 'CLIN-201',
      approvedForProdAtUtc: '2026-12-07T09:00:00.000Z',
      latestValidationAtUtc: '2026-12-07T10:00:00.000Z',
    });

    expect(blockedAfterSupPass.holdState).toBe('PROMOTION_BLOCKED');
    expect(blockedAfterSupPass.holdLabel).toBe('Blocked (Promotion Blocked)');
    expect(blockedAfterSupPass.sectionTitle).toBe('Blocked (Promotion Blocked)');
    expect(blockedAfterSupPass.tstStatus).toBe('PASSED');
    expect(blockedAfterSupPass.supStatus).toBe('PASSED');
    expect(blockedAfterSupPass.tstStatusLabel).toBe('Passed');
    expect(blockedAfterSupPass.supStatusLabel).toBe('Passed');
    expect(blockedAfterSupPass.promotionBlocked).toBe(true);
    expect(blockedAfterSupPass.approvedForProdEhr).toBe(false);
    expect(blockedAfterSupPass.sectionAppearance).toBe('error');
    expect(blockedAfterSupPass.summaryText).not.toContain('promotion-blocked');
    const serializedBlocked = JSON.stringify(blockedAfterSupPass);
    expect(serializedBlocked).not.toMatch(/quarantine/i);
    expect(serializedBlocked).not.toMatch(/CLIN-201/);

    const approved = buildPortalReleaseStatus({
      issueKey: 'CLIN-EHR-402',
      changeId: 'EPIC-REL-402',
      labels: [],
      tstStatus: 'PASSED',
      supStatus: 'PASSED',
      activeSupCapaKey: null,
      approvedForProdAtUtc: '2026-12-07T11:00:00.000Z',
      latestValidationAtUtc: '2026-12-07T10:00:00.000Z',
    });

    expect(approved.holdState).toBe('APPROVED_FOR_PROD_EHR');
    expect(approved.holdLabel).toBe('Approved for Production (Prod EHR)');
    expect(approved.sectionTitle).toBe('Approved for Production (Prod EHR)');
    expect(approved.tstStatusLabel).toBe('Passed');
    expect(approved.supStatusLabel).toBe('Passed');
    expect(approved.approvedForProdEhr).toBe(true);
    expect(approved.sectionAppearance).toBe('success');

    const tstFailed = buildPortalReleaseStatus({
      issueKey: 'CLIN-EHR-402',
      changeId: 'EPIC-REL-402',
      labels: ['tst-failed'],
      tstStatus: 'FAILED',
      supStatus: 'NOT_RUN',
      activeSupCapaKey: null,
      approvedForProdAtUtc: null,
      latestValidationAtUtc: '2026-12-07T10:00:00.000Z',
    });
    expect(tstFailed.holdState).toBe('TST_FAILED');
    expect(tstFailed.holdLabel).toBe('Test Warning (TST Failed)');
    expect(tstFailed.sectionTitle).toBe('Test Warning (TST Failed)');
    expect(tstFailed.tstStatus).toBe('FAILED');
    expect(tstFailed.supStatus).toBe('NOT_RUN');
    expect(tstFailed.tstStatusLabel).toBe('Failed');
    expect(tstFailed.supStatusLabel).toBe('Not Run');
    expect(tstFailed.tstFailed).toBe(true);
    expect(tstFailed.sectionAppearance).toBe('warning');
    expect(tstFailed.summaryText).not.toContain('tst-failed');

    const awaitingApproval = buildPortalReleaseStatus({
      issueKey: 'CLIN-EHR-402',
      changeId: 'EPIC-REL-402',
      labels: [],
      tstStatus: 'PASSED',
      supStatus: 'NOT_RUN',
      activeSupCapaKey: null,
      approvedForProdAtUtc: null,
      latestValidationAtUtc: '2026-12-07T10:00:00.000Z',
    });
    expect(awaitingApproval.holdState).toBe('AWAITING_PROD_SIGNOFF');
    expect(awaitingApproval.holdLabel).toBe('Awaiting Approval (Part 11 Sign-Off)');
    expect(awaitingApproval.sectionTitle).toBe('Awaiting Approval (Part 11 Sign-Off)');
    expect(awaitingApproval.tstStatusLabel).toBe('Passed');
    expect(awaitingApproval.supStatusLabel).toBe('Not Run');
    expect(awaitingApproval.sectionAppearance).toBe('information');

    const blockedNotRun = buildPortalReleaseStatus({
      issueKey: 'CLIN-EHR-402',
      changeId: 'EPIC-REL-402',
      labels: ['promotion-blocked'],
      tstStatus: 'NOT_RUN',
      supStatus: 'NOT_RUN',
      activeSupCapaKey: null,
      approvedForProdAtUtc: null,
      latestValidationAtUtc: null,
    });
    expect(blockedNotRun.holdState).toBe('PROMOTION_BLOCKED');
    expect(blockedNotRun.supStatusLabel).toBe('Not Run');
    expect(blockedNotRun.summaryText).not.toContain('Staging Check (SUP) failed');
  });
});

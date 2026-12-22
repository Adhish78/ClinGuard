import { describe, expect, it } from 'vitest';
import {
  buildEscalationKey,
  computeTrailing30DayCutoff,
  evaluateDeviationEscalation,
  evaluateMinorThreshold,
  normalizeDeviationSeverity,
  resolveControlledSop,
} from '../../src/escalation/escalationPolicy';

/**
 * Unit tests for `src/escalation/escalationPolicy.ts`.
 *
 * Verifies deterministic severity normalization, idempotent `escalation_key`
 * construction, trailing 30-day `(Trial ID, Site Code)` 3-in-30 threshold
 * evaluation, Controlled SOP fallback mapping, and IRB-Reportable isolation.
 */
describe('CAPA Escalation Policy & Controlled SOP Resolution', () => {
  // Confirm both enum tokens and Jira display labels normalize cleanly and produce deterministic keys.
  it('normalizes clinical deviation severities and derives deterministic escalation keys', () => {
    expect(normalizeDeviationSeverity('MINOR_DEVIATION')).toBe('MINOR_DEVIATION');
    expect(normalizeDeviationSeverity('Minor Deviation')).toBe('MINOR_DEVIATION');
    expect(normalizeDeviationSeverity('MINOR')).toBe('MINOR_DEVIATION');
    expect(normalizeDeviationSeverity('IRB_REPORTABLE')).toBe('IRB_REPORTABLE');
    expect(normalizeDeviationSeverity('IRB-Reportable Deviation')).toBe('IRB_REPORTABLE');
    expect(normalizeDeviationSeverity('EHR_TST_FAILED')).toBeNull();

    expect(
      buildEscalationKey({
        kind: 'MINOR_THRESHOLD',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
      })
    ).toBe('trial:ONC-302:site:Site-014');

    expect(
      buildEscalationKey({
        kind: 'IRB_REPORTABLE',
        sourceSystem: 'EDC',
        externalRecordId: 'EDC-IRB-001',
      })
    ).toBe('irb:EDC:EDC-IRB-001');
  });

  // Test boundary timestamps (-30d inclusive vs -31d exclusive), cross-trial isolation, and open-CAPA consolidation.
  it('includes -30d boundary events, excludes -31d events, isolates separate trials at the same site, and skips missing fields', () => {
    const now = new Date('2026-12-07T12:00:00.000Z');
    const exactMinus30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const minus31d = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000).toISOString();
    const minus5d = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000).toISOString();

    expect(computeTrailing30DayCutoff(now).toISOString()).toBe('2026-11-07T12:00:00.000Z');

    // Missing Trial ID or Site Code skips threshold grouping gracefully
    const missingFields = evaluateMinorThreshold({
      trialId: 'ONC-302',
      siteCode: null,
      now,
      events: [],
      openCapaKey: null,
    });
    expect(missingFields.decision).toBe('SKIP_MISSING_FIELDS');

    const mixedEvents = [
      // Included: exact -30d for ONC-302 / Site-014
      {
        id: '1',
        sourceSystem: 'EDC' as const,
        externalRecordId: 'EDC-1',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
        severity: 'MINOR_DEVIATION' as const,
        deviationCategory: 'OUT_OF_WINDOW_VISIT',
        occurredAt: exactMinus30d,
        escalatedCapaKey: null,
        quarantined: false,
      },
      // Excluded: -31d outside window
      {
        id: '2',
        sourceSystem: 'EDC' as const,
        externalRecordId: 'EDC-2',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
        severity: 'MINOR_DEVIATION' as const,
        deviationCategory: 'OUT_OF_WINDOW_VISIT',
        occurredAt: minus31d,
        escalatedCapaKey: null,
        quarantined: false,
      },
      // Excluded: different trial ONC-401 at the same Site-014
      {
        id: '3',
        sourceSystem: 'EDC' as const,
        externalRecordId: 'EDC-3',
        trialId: 'ONC-401',
        siteCode: 'Site-014',
        severity: 'MINOR_DEVIATION' as const,
        deviationCategory: 'OUT_OF_WINDOW_VISIT',
        occurredAt: minus5d,
        escalatedCapaKey: null,
        quarantined: false,
      },
      // Excluded: already escalated
      {
        id: '4',
        sourceSystem: 'EDC' as const,
        externalRecordId: 'EDC-4',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
        severity: 'MINOR_DEVIATION' as const,
        deviationCategory: 'OUT_OF_WINDOW_VISIT',
        occurredAt: minus5d,
        escalatedCapaKey: 'CLIN-99',
        quarantined: false,
      },
      // Excluded: quarantined
      {
        id: '5',
        sourceSystem: 'JIRA' as const,
        externalRecordId: 'CLIN-12',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
        severity: 'MINOR_DEVIATION' as const,
        deviationCategory: 'OUT_OF_WINDOW_VISIT',
        occurredAt: minus5d,
        escalatedCapaKey: null,
        quarantined: true,
      },
      // Included: -5d for ONC-302 / Site-014 (count = 2 so far)
      {
        id: '6',
        sourceSystem: 'JIRA' as const,
        externalRecordId: 'CLIN-15',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
        severity: 'MINOR_DEVIATION' as const,
        deviationCategory: 'DELAYED_LAB_SHIPMENT',
        occurredAt: minus5d,
        escalatedCapaKey: null,
        quarantined: false,
      },
    ];

    const belowThreshold = evaluateMinorThreshold({
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      now,
      events: mixedEvents,
      openCapaKey: null,
    });
    expect(belowThreshold.decision).toBe('BELOW_THRESHOLD');
    expect(belowThreshold.eligibleEvents.map((e) => e.id)).toEqual(['1', '6']);

    // Adding a 3rd eligible ONC-302 / Site-014 event triggers OPEN_THRESHOLD_CAPA
    const thirdEvent = {
      id: '7',
      sourceSystem: 'EDC' as const,
      externalRecordId: 'EDC-7',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      severity: 'MINOR_DEVIATION' as const,
      deviationCategory: 'OUT_OF_WINDOW_VISIT',
      occurredAt: now.toISOString(),
      escalatedCapaKey: null,
      quarantined: false,
    };

    const triggered = evaluateMinorThreshold({
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      now,
      events: [...mixedEvents, thirdEvent],
      openCapaKey: null,
    });
    expect(triggered.decision).toBe('OPEN_THRESHOLD_CAPA');
    expect(triggered.eligibleEvents.map((e) => e.id)).toEqual(['1', '6', '7']);

    // 4th arrival while threshold Major CAPA is open consolidates into open CAPA
    const consolidated = evaluateMinorThreshold({
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      now,
      events: [...mixedEvents, thirdEvent],
      openCapaKey: 'CLIN-101',
    });
    expect(consolidated.decision).toBe('CONSOLIDATE_INTO_OPEN_CAPA');
    expect(consolidated.openCapaKey).toBe('CLIN-101');
  });

  // Verify category-specific SOP lookup with deterministic fallback to `OUT_OF_WINDOW_VISIT` (`SOP-GCP-04`).
  it('resolves Controlled SOP category mappings with deterministic default fallback', () => {
    const mappings = {
      OUT_OF_WINDOW_VISIT: {
        sopCode: 'SOP-GCP-04',
        sopVersion: 'v3.2',
        title: 'Controlled SOP: GCP Visit Window & Monitoring',
        pageId: '1002003',
        relativeUrl: '/wiki/spaces/CLIN/pages/1002003',
      },
      INFORMED_CONSENT_MISSING: {
        sopCode: 'SOP-IRB-01',
        sopVersion: 'v2.0',
        title: 'Controlled SOP: Immediate IRB Safety & Consent Reporting',
        pageId: '1002004',
        relativeUrl: '/wiki/spaces/CLIN/pages/1002004',
      },
    };

    expect(resolveControlledSop('INFORMED_CONSENT_MISSING', mappings).sopCode).toBe('SOP-IRB-01');
    const fallback = resolveControlledSop('UNKNOWN_CATEGORY', mappings);
    expect(fallback.sopCode).toBe('SOP-GCP-04');
    expect(fallback.sopVersion).toBe('v3.2');
  });

  // IRB-Reportable Deviations open their own 24h Major CAPA (`irb:<source>:<id>`) even when a minor threshold CAPA is open.
  it('routes IRB-Reportable deviations to a dedicated CAPA isolated from minor-threshold CAPAs', () => {
    const decision = evaluateDeviationEscalation({
      sourceSystem: 'JIRA',
      externalRecordId: 'CLIN-77',
      severity: 'IRB-Reportable Deviation',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      quarantined: false,
      eventsInWindow: [],
      openMinorCapaKey: 'CLIN-101',
      existingIrbCapaKey: null,
    });

    expect(decision.action).toBe('OPEN_IRB_CAPA');
    expect(decision.escalationKey).toBe('irb:JIRA:CLIN-77');
    expect(decision.slaHours).toBe(24);

    const retryIrb = evaluateDeviationEscalation({
      sourceSystem: 'JIRA',
      externalRecordId: 'CLIN-77',
      severity: 'IRB_REPORTABLE',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      quarantined: false,
      eventsInWindow: [],
      openMinorCapaKey: 'CLIN-101',
      existingIrbCapaKey: 'CLIN-155',
    });
    expect(retryIrb.action).toBe('ALREADY_ESCALATED');
    expect(retryIrb.existingCapaKey).toBe('CLIN-155');
  });
});

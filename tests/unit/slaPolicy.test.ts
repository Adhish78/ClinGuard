import { describe, expect, it } from 'vitest';
import {
  evaluateCapaSlaBreach,
  resolveCapaSlaHours,
} from '../../src/escalation/slaMonitor';

/**
 * Unit tests for `src/escalation/slaMonitor.ts`.
 *
 * Verifies deterministic Major CAPA SLA hour resolution (24h for IRB-Reportable and
 * EHR SUP failures vs. 72h for 3-in-30 Minor Threshold CAPAs) and exact boundary
 * breach detection.
 */
describe('CAPA SLA policy (unit)', () => {
  // Accept either explicit `capaType` metadata or Jira issue labels, defaulting to 72h.
  it('resolves 24h SLA for IRB_REPORTABLE and EHR_SUP_FAILURE and 72h for MINOR_THRESHOLD', () => {
    expect(resolveCapaSlaHours({ capaType: 'IRB_REPORTABLE' })).toBe(24);
    expect(resolveCapaSlaHours({ capaType: 'EHR_SUP_FAILURE' })).toBe(24);
    expect(resolveCapaSlaHours({ capaType: 'MINOR_THRESHOLD' })).toBe(72);

    expect(resolveCapaSlaHours({ labels: ['clinguard-capa', 'irb-reportable'] })).toBe(24);
    expect(resolveCapaSlaHours({ labels: ['clinguard-capa', 'ehr-sup-failure'] })).toBe(24);
    expect(resolveCapaSlaHours({ labels: ['clinguard-capa', 'minor-3in30'] })).toBe(72);
    expect(resolveCapaSlaHours({ labels: ['clinguard-capa'] })).toBe(72);
  });

  // Verify 1 second before SLA deadline is not overdue, while exact deadline (`elapsedHours === slaHours`) triggers breach.
  it('evaluates exact 24h and 72h breach boundaries from creation timestamp', () => {
    const createdAtUtc = '2026-12-01T00:00:00.000Z';

    expect(
      evaluateCapaSlaBreach({
        createdAtUtc,
        slaHours: 24,
        now: new Date('2026-12-01T23:59:59.000Z'),
      })
    ).toMatchObject({ overdue: false, slaHours: 24 });

    expect(
      evaluateCapaSlaBreach({
        createdAtUtc,
        slaHours: 24,
        now: new Date('2026-12-02T00:00:00.000Z'),
      })
    ).toMatchObject({ overdue: true, slaHours: 24, elapsedHours: 24 });

    expect(
      evaluateCapaSlaBreach({
        createdAtUtc,
        slaHours: 72,
        now: new Date('2026-12-03T23:59:59.000Z'),
      })
    ).toMatchObject({ overdue: false, slaHours: 72 });

    expect(
      evaluateCapaSlaBreach({
        createdAtUtc,
        slaHours: 72,
        now: new Date('2026-12-04T00:00:00.000Z'),
      })
    ).toMatchObject({ overdue: true, slaHours: 72, elapsedHours: 72 });
  });
});

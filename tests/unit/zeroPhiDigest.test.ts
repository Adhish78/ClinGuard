import { describe, expect, it } from 'vitest';
import {
  buildZeroPhiDigest,
  DIGEST_EVENT_TYPES,
  DIGEST_VISIBILITY_SCOPES,
} from '../../src/digests/zeroPhiDigest';

/**
 * Unit tests for `src/digests/zeroPhiDigest.ts`.
 *
 * Verifies the two-layer Zero-PHI Clinical Digest defense-in-depth contract
 * (ADR-0002): (1) closed allowlist DTO construction that drops free-text Jira
 * fields (`summary`, `description`, `comment.body`), and (2) fail-closed second
 * Safe-Harbor scrub across every allowlisted field and `digestId`.
 */
describe('Zero-PHI Clinical Digest closed DTO builder & second Safe-Harbor gate', () => {
  // Ensure untyped callers passing raw Jira/simulator fields cannot leak PHI into the closed digest DTO.
  it('constructs a closed allowlisted DTO and strips forbidden free-text Jira/simulator fields', () => {
    const dirtySourceInput = {
      eventType: 'CAPA_TRIGGERED',
      visibilityScope: 'GENERAL',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      issueKey: 'CLIN-12',
      capaKey: 'CLIN-88',
      changeKey: null,
      thresholdTrigger: '3x Minor Deviation in 30d',
      deviationCategory: 'OUT_OF_WINDOW_VISIT',
      ehrEnv: null,
      checkStatus: null,
      sopCode: 'SOP-GCP-04',
      sopVersion: 'v3.2',
      slaHours: 72,
      actionRequired: 'PI Sign-Off Due in 72h',
      // Forbidden unstructured fields that an untyped caller might pass:
      summary: 'Patient: Alice Henderson MRN-88421 missed visit',
      description: 'SSN 123-45-6789 DOB 1940-02-14',
      'comment.body': 'Call 617-555-0194',
      rawNote: '742 Evergreen Terrace ZIP 02139',
      customfield_10099: 'alice@example.org',
    };

    const result = buildZeroPhiDigest(
      dirtySourceInput as Parameters<typeof buildZeroPhiDigest>[0]
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.digest.digestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    expect(DIGEST_EVENT_TYPES).toContain(result.digest.eventType);
    expect(DIGEST_VISIBILITY_SCOPES).toContain(result.digest.visibilityScope);
    expect(result.digest.trialId).toBe('ONC-302');
    expect(result.digest.siteCode).toBe('Site-014');
    expect(result.digest.capaKey).toBe('CLIN-88');

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('Alice Henderson');
    expect(serialized).not.toContain('MRN-88421');
    expect(serialized).not.toContain('123-45-6789');
    expect(serialized).not.toContain('Evergreen');
    expect(serialized).not.toContain('alice@example.org');
    expect((result.digest as unknown as Record<string, unknown>).summary).toBeUndefined();
    expect((result.digest as unknown as Record<string, unknown>).description).toBeUndefined();
    expect((result.digest as unknown as Record<string, unknown>).rawNote).toBeUndefined();
    expect(result.summaryLine).toContain('ONC-302');
    expect(result.summaryLine).toContain('Site-014');
    expect(result.summaryLine).toContain('CLIN-88');
    expect(result.summaryLine).toContain('SOP-GCP-04 v3.2');
  });

  // Even allowlisted fields (including `digestId`) must pass the second 18-identifier Safe-Harbor check.
  it('fails closed on the second Safe-Harbor gate if any allowlisted field is tainted with PHI', () => {
    const tainted = buildZeroPhiDigest({
      eventType: 'CAPA_UPDATED',
      visibilityScope: 'GENERAL',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      capaKey: 'CLIN-88',
      thresholdTrigger: 'Patient: John Doe MRN-88421',
      actionRequired: 'Review immediately at 192.168.1.50',
    });

    expect(tainted.ok).toBe(false);
    if (tainted.ok) return;

    expect(tainted.code).toBe('DIGEST_PHI_BLOCKED');
    expect(tainted.matchedRuleIds).toContain('HIPAA_08_MRN');
    expect(tainted.matchedRuleIds).toContain('HIPAA_15_IP_ADDRESS');
    expect(tainted.fieldLocations).toContain('thresholdTrigger');
    expect(tainted.fieldLocations).toContain('actionRequired');

    const taintedId = buildZeroPhiDigest({
      digestId: 'MRN-88421',
      eventType: 'CAPA_UPDATED',
      visibilityScope: 'GENERAL',
    });
    expect(taintedId.ok).toBe(false);
    if (!taintedId.ok) {
      expect(taintedId.fieldLocations).toContain('digestId');
    }
  });

  // Closed-set enums prevent arbitrary event types or public visibility scopes from bypassing routing.
  it('rejects unknown eventType or invalid visibilityScope fail-closed', () => {
    expect(() =>
      buildZeroPhiDigest({
        eventType: 'UNKNOWN_EVENT' as never,
        visibilityScope: 'GENERAL',
      })
    ).toThrow(/Invalid digest eventType/i);

    expect(() =>
      buildZeroPhiDigest({
        eventType: 'QUARANTINE_RAISED',
        visibilityScope: 'PUBLIC' as never,
      })
    ).toThrow(/Invalid digest visibilityScope/i);
  });
});

import { describe, expect, it } from 'vitest';
import { DIGEST_EVENT_TYPES } from '../../src/digests/digestConstants';
import {
  buildShowFlagOptions,
  CLINGUARD_DIGEST_EVENT,
  digestEventLabel,
  digestScopeLabel,
  formatDigestDescription,
  parseRealtimeDigestPayload,
  REALTIME_REPLAY_SECONDS,
} from '../../src/digests/digestViewModel';

/**
 * Unit tests for `src/digests/digestViewModel.ts`.
 *
 * Covers client-side parsing of `@forge/realtime` Zero-PHI Clinical Digest
 * payloads (JSON string or object), plain-English toast/badge labels, and
 * `@forge/bridge` `showFlag` formatting (`isAutoDismiss: false` and
 * `appearance: undefined` on `QUARANTINE_RAISED`).
 */
describe('realtime digest view-model & showFlag formatting', () => {
  // Reject malformed JSON or non-digest shapes while accepting both serialized strings and parsed objects.
  it('parses both JSON string and object payloads from realtime.subscribeGlobal preserving canonical eventType', () => {
    const sample = {
      digestId: '11111111-1111-4111-8111-111111111111',
      eventType: 'CAPA_TRIGGERED',
      visibilityScope: 'GENERAL',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      issueKey: 'CLIN-12',
      capaKey: 'CLIN-88',
      changeKey: null,
      thresholdTrigger: '3x Minor Deviation in 30d',
      deviationCategory: null,
      ehrEnv: null,
      checkStatus: null,
      sopCode: 'SOP-GCP-04',
      sopVersion: 'v3.2',
      slaHours: 72,
      actionRequired: 'PI Sign-Off Due in 72h',
      createdAtUtc: '2026-12-07T00:00:00.000Z',
      summaryLine: '[Trial ONC-302 | Site-014 | Major CLIN-88 | CAPA_TRIGGERED]',
    };

    expect(parseRealtimeDigestPayload(JSON.stringify(sample))?.digestId).toBe(sample.digestId);
    expect(parseRealtimeDigestPayload(sample)?.eventType).toBe('CAPA_TRIGGERED');
    expect(parseRealtimeDigestPayload(sample)?.capaKey).toBe('CLIN-88');
    expect(parseRealtimeDigestPayload('not-json')).toBeNull();
    expect(parseRealtimeDigestPayload({ foo: 'bar' })).toBeNull();
  });

  // Every canonical DigestEventType maps to a plain-English badge label and scopes map cleanly.
  it('maps every canonical eventType and visibilityScope to plain-English labels', () => {
    for (const eventType of DIGEST_EVENT_TYPES) {
      const label = digestEventLabel(eventType);
      expect(label).toBeTruthy();
      expect(label).not.toContain('_');
    }
    expect(digestEventLabel('CAPA_TRIGGERED')).toBe('Investigation Opened');
    expect(digestEventLabel('QUARANTINE_RAISED')).toBe('Patient Info Caught');
    expect(digestScopeLabel('GENERAL')).toBe('General Alert');
    expect(digestScopeLabel('QA_ONLY')).toBe('Privacy Lock (QA Only)');
  });

  // Persistent `QUARANTINE_RAISED` alerts omit `appearance` and use plain-English titles/descriptions.
  it('formats plain-English persistent warning flags for QUARANTINE_RAISED and auto-dismiss info flags for GENERAL digests', () => {
    expect(REALTIME_REPLAY_SECONDS).toBe(300);
    expect(CLINGUARD_DIGEST_EVENT).toBe('clinguard:digest-received');

    const quarantineDigest = {
      digestId: '22222222-2222-4222-8222-222222222222',
      eventType: 'QUARANTINE_RAISED' as const,
      visibilityScope: 'QA_ONLY' as const,
      trialId: null,
      siteCode: null,
      issueKey: 'CLIN-42',
      capaKey: null,
      changeKey: null,
      thresholdTrigger: null,
      deviationCategory: null,
      ehrEnv: null,
      checkStatus: null,
      sopCode: null,
      sopVersion: null,
      slaHours: null,
      actionRequired: 'QA remediation required',
      createdAtUtc: '2026-12-07T00:00:00.000Z',
      summaryLine: '[CLIN-42 | QUARANTINE_RAISED | Action: QA remediation required]',
    };
    const quarantineFlag = buildShowFlagOptions(quarantineDigest);

    expect(quarantineFlag.id).toBe('22222222-2222-4222-8222-222222222222');
    expect(quarantineFlag.title).toBe('ClinGuard Privacy Lock: Patient Info Caught');
    expect(quarantineFlag.description).toContain('CLIN-42');
    expect(quarantineFlag.description).toContain('QA remediation required');
    expect(quarantineFlag.description).not.toContain('QUARANTINE_RAISED');
    expect(quarantineFlag.type).toBe('warning');
    expect(quarantineFlag.appearance).toBeUndefined();
    expect(quarantineFlag.isAutoDismiss).toBe(false);

    const generalDigest = {
      digestId: '33333333-3333-4333-8333-333333333333',
      eventType: 'CAPA_TRIGGERED' as const,
      visibilityScope: 'GENERAL' as const,
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      issueKey: null,
      capaKey: 'CLIN-88',
      changeKey: null,
      thresholdTrigger: '3x Minor Deviation in 30d',
      deviationCategory: null,
      ehrEnv: null,
      checkStatus: null,
      sopCode: 'SOP-GCP-04',
      sopVersion: 'v3.2',
      slaHours: 72,
      actionRequired: 'PI Sign-Off Due in 72h',
      createdAtUtc: '2026-12-07T00:00:00.000Z',
      summaryLine: '[Trial ONC-302 | Site-014 | Major CAPA CLIN-88 | CAPA_TRIGGERED]',
    };
    const generalFlag = buildShowFlagOptions(generalDigest);

    expect(generalFlag.title).toBe('ClinGuard Alert: Investigation Opened');
    expect(generalFlag.description).toContain('Trial ONC-302 (Site-014)');
    expect(generalFlag.description).toContain('Investigation CLIN-88');
    expect(generalFlag.description).not.toContain('CAPA_TRIGGERED');
    expect(formatDigestDescription(generalDigest)).toBe(generalFlag.description);
    expect(generalFlag.type).toBe('info');
    expect(generalFlag.isAutoDismiss).toBe(true);
  });
});

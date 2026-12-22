import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for the Zero-PHI Clinical Digest pipeline
 * (`src/digests/digestPublisher.ts`, `src/digests/zeroPhiDigest.ts`).
 *
 * Verifies ADR-0002 parallel in-app digest persistence to `@forge/sql`
 * `digest_feed`, token-signed `@forge/realtime` `publishGlobal()` delivery with
 * matching `claims` (`GENERAL` vs. `QA_ONLY`), and fail-closed Safe-Harbor
 * blocking before database insert or realtime broadcast.
 */

const state: ForgeMockState = createForgeMockState();

describe('Zero-PHI Clinical Digest persistence & @forge/realtime publication', () => {
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Clean GENERAL digests persist to `digest_feed` and publish via `publishGlobal()` with `{ scope: 'GENERAL' }`.
  it('persists clean GENERAL digest to digest_feed and publishes via token-gated clinguard:digests:general', async () => {
    const { emitZeroPhiDigest, REALTIME_GENERAL_CHANNEL } = await import(
      '../../src/digests/digestPublisher'
    );

    const res = await emitZeroPhiDigest({
      eventType: 'CAPA_TRIGGERED',
      visibilityScope: 'GENERAL',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      capaKey: 'CLIN-88',
      thresholdTrigger: '3x Minor Deviation in 30d',
      sopCode: 'SOP-GCP-04',
      sopVersion: 'v3.2',
      slaHours: 72,
      actionRequired: 'PI Sign-Off Due in 72h',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.persisted).toBe(true);
    expect(res.published).toBe(true);
    expect(res.channel).toBe(REALTIME_GENERAL_CHANNEL);

    // Verify SQL persistence in `digest_feed`.
    const rows = state.tables.get('digest_feed')?.rows ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('CAPA_TRIGGERED');
    expect(rows[0].visibility_scope).toBe('GENERAL');
    expect(rows[0].trial_id).toBe('ONC-302');
    expect(rows[0].site_code).toBe('Site-014');
    expect(rows[0].capa_key).toBe('CLIN-88');

    // Verify `signRealtimeToken` and `publishGlobal()` use matching channel and claims.
    expect(state.signedRealtimeTokens).toContainEqual({
      channel: 'clinguard:digests:general',
      claims: { scope: 'GENERAL' },
      permissions: ['publish'],
    });
    expect(state.realtimePublishes).toHaveLength(1);
    expect(state.realtimePublishes[0].kind).toBe('global');
    expect(state.realtimePublishes[0].channel).toBe('clinguard:digests:general');
    expect(state.realtimePublishes[0].options).toEqual({
      token: expect.stringContaining('mock-rt-token:clinguard:digests:general'),
    });
  });

  // Quarantine digests must route strictly to `clinguard:digests:qa-quarantine` with `QA_ONLY` scope.
  it('routes QA_ONLY quarantine digests strictly to clinguard:digests:qa-quarantine', async () => {
    const { emitZeroPhiDigest, REALTIME_QA_QUARANTINE_CHANNEL } = await import(
      '../../src/digests/digestPublisher'
    );

    const res = await emitZeroPhiDigest({
      eventType: 'QUARANTINE_RAISED',
      issueKey: 'CLIN-42',
      actionRequired: 'QA Reviewer remediation required',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.channel).toBe(REALTIME_QA_QUARANTINE_CHANNEL);
    const rows = state.tables.get('digest_feed')?.rows ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0].visibility_scope).toBe('QA_ONLY');

    expect(state.signedRealtimeTokens).toContainEqual({
      channel: 'clinguard:digests:qa-quarantine',
      claims: { scope: 'QA_ONLY' },
      permissions: ['publish'],
    });
    expect(state.realtimePublishes[0].channel).toBe('clinguard:digests:qa-quarantine');
  });

  // Second-gate Safe-Harbor scan on assembled digest text must abort before DB insert or realtime publish.
  it('fails closed before digest_feed insert and publishGlobal if second Safe-Harbor gate detects PHI', async () => {
    const { emitZeroPhiDigest } = await import('../../src/digests/digestPublisher');

    const res = await emitZeroPhiDigest({
      eventType: 'CAPA_UPDATED',
      visibilityScope: 'GENERAL',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      actionRequired: 'Contact Patient: Jane Doe MRN-88421',
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;

    expect(res.code).toBe('DIGEST_PHI_BLOCKED');
    expect(res.persisted).toBe(false);
    expect(res.published).toBe(false);
    expect(res.matchedRuleIds).toContain('HIPAA_08_MRN');
    expect(state.tables.get('digest_feed')?.rows ?? []).toHaveLength(0);
    expect(state.realtimePublishes).toHaveLength(0);
  });
});

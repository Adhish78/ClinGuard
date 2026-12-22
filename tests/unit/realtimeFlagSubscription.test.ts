import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockInvoke = vi.fn();
const mockSubscribeGlobal = vi.fn();
const mockShowFlag = vi.fn();
const mockEventsEmit = vi.fn();

vi.mock('@forge/bridge', () => ({
  invoke: mockInvoke,
  realtime: {
    subscribeGlobal: mockSubscribeGlobal,
  },
  showFlag: mockShowFlag,
  events: {
    emit: mockEventsEmit,
  },
}));

/**
 * Unit tests for `src/digests/realtimeFlagSubscription.ts`.
 *
 * Verifies shared `seenDigestIds` deduplication across `@forge/realtime` and
 * fallback `digest_feed` polling, `showFlag()` invocation, and `onStatus` reporting.
 */
describe('startDigestFlagSubscriptions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEventsEmit.mockResolvedValue(undefined);
  });

  it('subscribes, surfaces showFlag once per digestId using shared seenDigestIds, and reports connected', async () => {
    const unsubscribe = vi.fn().mockResolvedValue(undefined);
    let capturedCallback: ((payload: unknown, err?: Error) => void) | undefined;

    mockInvoke.mockResolvedValue({
      authorized: true,
      channels: [{ channel: 'clinguard:digests:general', token: 'tok-1' }],
    });
    mockSubscribeGlobal.mockImplementation(async (_channel, cb) => {
      capturedCallback = cb;
      return { unsubscribe };
    });

    const { startDigestFlagSubscriptions } = await import(
      '../../src/digests/realtimeFlagSubscription'
    );

    const sharedSeen = new Set<string>(['already-seen-id']);
    const received: string[] = [];
    const statuses: Array<{ state: string }> = [];

    const stop = startDigestFlagSubscriptions({
      seenDigestIds: sharedSeen,
      onDigest: (digest) => received.push(digest.digestId),
      onStatus: (status) => statuses.push(status),
    });

    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'connected')).toBe(true);
    });

    const samplePayload = {
      digestId: 'digest-new-1',
      eventType: 'CAPA_TRIGGERED',
      visibilityScope: 'GENERAL',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      issueKey: null,
      capaKey: 'CLIN-44',
      changeKey: null,
      thresholdTrigger: '3x Minor Deviation in 30d',
      deviationCategory: 'OUT_OF_WINDOW_VISIT',
      ehrEnv: null,
      checkStatus: null,
      sopCode: 'SOP-GCP-04',
      sopVersion: 'v3.2',
      slaHours: 72,
      actionRequired: 'PI Sign-Off Due in 72h',
      createdAtUtc: '2026-12-09T13:00:00.000Z',
      summaryLine: '[Trial ONC-302 | Site-014 | Major CAPA CLIN-44]',
    };

    // Pre-seen ID via external poller is ignored.
    capturedCallback?.({ ...samplePayload, digestId: 'already-seen-id' });
    expect(mockShowFlag).not.toHaveBeenCalled();

    // Fresh digest pops showFlag once and records into sharedSeen.
    capturedCallback?.(JSON.stringify(samplePayload));
    capturedCallback?.(samplePayload);

    expect(mockShowFlag).toHaveBeenCalledTimes(1);
    expect(mockShowFlag).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'digest-new-1',
        title: 'ClinGuard Alert: Investigation Opened',
      })
    );
    expect(mockShowFlag.mock.calls[0]?.[0]?.description).not.toContain('CAPA_TRIGGERED');
    expect(sharedSeen.has('digest-new-1')).toBe(true);
    expect(received).toEqual(['digest-new-1']);

    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('reports unauthorized and error statuses instead of silently dropping failures', async () => {
    const { startDigestFlagSubscriptions } = await import(
      '../../src/digests/realtimeFlagSubscription'
    );

    mockInvoke.mockResolvedValueOnce({ authorized: false, channels: [] });
    const unauthStatuses: Array<{ state: string }> = [];
    const stop1 = startDigestFlagSubscriptions({
      onStatus: (status) => unauthStatuses.push(status),
    });

    await vi.waitFor(() => {
      expect(unauthStatuses).toEqual([
        expect.objectContaining({ state: 'unauthorized' }),
      ]);
    });
    stop1();

    mockInvoke.mockResolvedValueOnce({
      authorized: true,
      channels: [{ channel: 'clinguard:digests:general', token: 'tok-2' }],
    });
    mockSubscribeGlobal.mockRejectedValueOnce(new Error('realtime bridge unavailable'));
    const errorStatuses: Array<{ state: string; message?: string }> = [];
    const stop2 = startDigestFlagSubscriptions({
      onStatus: (status) => errorStatuses.push(status),
    });

    await vi.waitFor(() => {
      expect(errorStatuses).toEqual([
        { state: 'error', message: 'realtime bridge unavailable' },
      ]);
    });
    stop2();
  });
});

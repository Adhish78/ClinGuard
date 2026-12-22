/**
 * Shared frontend `@forge/realtime` global channel subscriber (`ADR-0002`).
 *
 * Used by both `realtime-bg.jsx` (Jira issue views) and `admin-page.jsx`
 * (Simulator Cockpit / Admin global page) so `publishGlobal()` always has an active
 * subscriber and surfaces Zero-PHI Clinical Digest `showFlag()` banners immediately.
 */
import { events, invoke, realtime, showFlag } from '@forge/bridge';
import type { PublishedDigestPayload } from './digestPublisher';
import {
  buildShowFlagOptions,
  CLINGUARD_DIGEST_EVENT,
  parseRealtimeDigestPayload,
  REALTIME_REPLAY_SECONDS,
} from './digestViewModel';

interface RealtimeChannelTokenEntry {
  channel?: string;
  token?: string;
}

interface RealtimeTokenResponseShape {
  authorized?: boolean;
  channels?: RealtimeChannelTokenEntry[];
}

export type RealtimeSubscriptionStatus =
  | { readonly state: 'connected'; readonly channels: string[] }
  | { readonly state: 'unauthorized'; readonly reason: string }
  | { readonly state: 'error'; readonly message: string };

export interface DigestSubscriptionOptions {
  /** Optional shared deduplication set so feed pollers and realtime never pop duplicate flags. */
  seenDigestIds?: Set<string>;
  /** Optional hook invoked after a valid, deduplicated digest banner is shown. */
  onDigest?: (digest: PublishedDigestPayload) => void;
  /** Optional hook reporting subscription readiness or silent-failure diagnostics. */
  onStatus?: (status: RealtimeSubscriptionStatus) => void;
}

/**
 * Subscribes to authorized `@forge/realtime` global digest channels, deduplicates
 * replays by `digestId`, raises allowlisted `showFlag()` banners, and returns a
 * cleanup callback suitable for `useEffect()`.
 */
export function startDigestFlagSubscriptions(options: DigestSubscriptionOptions = {}): () => void {
  let cancelled = false;
  const subscriptions: Array<{ unsubscribe: () => Promise<void> }> = [];
  const seenDigestIds = options.seenDigestIds ?? new Set<string>();

  const start = async () => {
    try {
      const tokenResponse = (await invoke('getRealtimeChannelTokens')) as RealtimeTokenResponseShape;
      if (cancelled) {
        return;
      }
      if (
        !tokenResponse?.authorized ||
        !Array.isArray(tokenResponse.channels) ||
        tokenResponse.channels.length === 0
      ) {
        options.onStatus?.({
          state: 'unauthorized',
          reason: 'No authorized realtime digest channels were granted for this session.',
        });
        return;
      }

      const connectedChannels: string[] = [];
      for (const entry of tokenResponse.channels) {
        if (cancelled || !entry?.channel || !entry?.token) {
          continue;
        }

        const subscription = await realtime.subscribeGlobal(
          entry.channel,
          (rawPayload, err) => {
            if (cancelled) {
              return;
            }
            if (err) {
              const message = err instanceof Error ? err.message : String(err);
              console.warn('[clinguard-realtime] channel subscription callback error', {
                channel: entry.channel,
                message,
              });
              options.onStatus?.({ state: 'error', message });
              return;
            }

            const digest = parseRealtimeDigestPayload(rawPayload);
            if (!digest || seenDigestIds.has(digest.digestId)) {
              return;
            }
            seenDigestIds.add(digest.digestId);

            showFlag(buildShowFlagOptions(digest));
            events.emit(CLINGUARD_DIGEST_EVENT, digest).catch(() => undefined);
            options.onDigest?.(digest);
          },
          {
            replaySeconds: REALTIME_REPLAY_SECONDS,
            token: entry.token,
          }
        );

        if (cancelled) {
          subscription.unsubscribe().catch(() => undefined);
        } else {
          subscriptions.push(subscription);
          connectedChannels.push(entry.channel);
        }
      }

      if (!cancelled) {
        options.onStatus?.({ state: 'connected', channels: connectedChannels });
      }
    } catch (err) {
      if (!cancelled) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn('[clinguard-realtime] failed to start digest subscriptions', message);
        options.onStatus?.({ state: 'error', message });
      }
    }
  };

  void start();

  return () => {
    cancelled = true;
    for (const sub of subscriptions) {
      sub.unsubscribe().catch(() => undefined);
    }
  };
}

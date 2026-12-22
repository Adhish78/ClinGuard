/**
 * Invisible `jira:issueViewBackgroundScript` UI Kit entrypoint (`render: native`).
 *
 * Architecture & Callers:
 * - Declared in `manifest.yml` under `jira:issueViewBackgroundScript` (`clinguard-realtime-bg`,
 *   resource `frontend/realtimeBg`, bound to `realtimeBgResolverFn`).
 * - Implements the client side of ClinGuard's Zero-PHI real-time notification pipeline
 *   (`ADR-0002`, `ADR-0004`): fetches channel-scoped `@forge/realtime` subscribe tokens from
 *   `src/resolvers/realtimeBgResolver.ts`, subscribes to global channels with replay, raises
 *   allowlisted `@forge/bridge` `showFlag()` banners, and relays events to `issue-panel.jsx`
 *   via `@forge/bridge` `events.emit(CLINGUARD_DIGEST_EVENT, ...)`.
 */
import React, { useEffect } from 'react';
import ForgeReconciler from '@forge/react';
import { startDigestFlagSubscriptions } from '../digests/realtimeFlagSubscription';

// -----------------------------------------------------------------------------
// Background Realtime Subscription Component
// -----------------------------------------------------------------------------

/**
 * Invisible `jira:issueViewBackgroundScript` (`render: native`).
 * Acquires channel-scoped `@forge/realtime` subscribe tokens from `realtimeBgResolver`,
 * subscribes via `realtime.subscribeGlobal(..., { replaySeconds: 300 })`, surfaces
 * Zero-PHI `@forge/bridge` `showFlag()` banners, and forwards events to open issue panels.
 */
const RealtimeBackground = () => {
  // Mount one background subscription lifecycle per Jira issue view session and tear down on unmount.
  useEffect(() => startDigestFlagSubscriptions(), []);

  // Background scripts must return `null` because `jira:issueViewBackgroundScript` renders no visible UI.
  return null;
};

// -----------------------------------------------------------------------------
// Forge UI Kit Mount Point
// -----------------------------------------------------------------------------

ForgeReconciler.render(
  <React.StrictMode>
    <RealtimeBackground />
  </React.StrictMode>
);

/**
 * Isolated resolver for `jira:issueViewBackgroundScript` (`clinguard-realtime-bg`).
 *
 * Architecture & Callers:
 * - Mounted in `manifest.yml` (`jira:issueViewBackgroundScript` -> `realtimeBgResolverFn`)
 *   and exported via `src/index.ts`.
 * - Invoked from `src/frontend/realtime-bg.jsx` to obtain channel-scoped `@forge/realtime`
 *   subscribe tokens matching the `publishGlobal()` channels used by `digestPublisher.ts`
 *   (ADR-0002).
 * - Enforces least-privilege visibility: general digests require Jira `BROWSE_PROJECTS`,
 *   while `QA_ONLY` quarantine alerts require the `@forge/kvs` QA Reviewer allowlist.
 * - Tested in `tests/integration/realtimeTokens.test.ts`.
 */
import Resolver from '@forge/resolver';
import {
  authorizeAndMintRealtimeTokens,
  type RealtimeChannelToken,
  type RealtimeTokenResponse,
} from '../digests/realtimeChannelAuth';

export type { RealtimeChannelToken, RealtimeTokenResponse };

// -----------------------------------------------------------------------------
// Forge Resolver Definitions
// -----------------------------------------------------------------------------

const resolver = new Resolver();

/**
 * Mints authorized `@forge/realtime` subscribe tokens for the active Jira session user.
 *
 * Security invariants:
 * - Requires both an authenticated `context.accountId` (populated by `@forge/resolver` from
 *   the Forge runtime principal) and user-context `BROWSE_PROJECTS` permission.
 * - Never exposes `clinguard:digests:qa-quarantine` tokens unless `isAuthorizedQaReviewer()`
 *   succeeds, preventing non-QA users from subscribing to **Quarantine** notifications.
 */
resolver.define('getRealtimeChannelTokens', async ({ context }): Promise<RealtimeTokenResponse> => {
  return authorizeAndMintRealtimeTokens(context);
});

/** Exported Forge function handler bound to `realtimeBgResolverFn` in `manifest.yml`. */
export const realtimeBgResolver = resolver.getDefinitions();

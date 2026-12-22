/**
 * Shared backend `@forge/realtime` subscribe-token authorization (`ADR-0002`).
 *
 * Used by both `realtimeBgResolver.ts` (`jira:issueViewBackgroundScript`) and
 * `adminPageResolver.ts` (`jira:adminPage` / `jira:globalPage`) so live Zero-PHI
 * Clinical Digest flags arrive whether the user is viewing a Jira issue or the
 * ClinGuard Admin / Simulator Cockpit.
 */
import { signRealtimeToken } from '@forge/realtime';
import { getUserJiraPermissions, isAuthorizedQaReviewer } from '../auth/qaReviewerAuth';
import type { DigestVisibilityScope } from './digestConstants';
import { REALTIME_GENERAL_CHANNEL, REALTIME_QA_QUARANTINE_CHANNEL } from './digestPublisher';

/** Signed `@forge/realtime` channel subscription descriptor returned to UI surfaces. */
export interface RealtimeChannelToken {
  readonly channel: string;
  readonly scope: DigestVisibilityScope;
  readonly token: string;
  readonly expiresAt: number | null;
}

/** Authorization verdict and channel token bundle returned by `getRealtimeChannelTokens`. */
export interface RealtimeTokenResponse {
  readonly authorized: boolean;
  readonly channels: RealtimeChannelToken[];
}

/**
 * Signs a single read-only (`['subscribe']`) `@forge/realtime` channel token.
 * The `{ scope }` claims object MUST match the `claims` passed to `publishGlobal()`
 * in `digestPublisher.ts` (`{ scope: 'GENERAL' }` or `{ scope: 'QA_ONLY' }`).
 */
async function mintSubscribeToken(
  channel: string,
  scope: DigestVisibilityScope
): Promise<RealtimeChannelToken | null> {
  const signed = await signRealtimeToken(channel, { scope }, ['subscribe']);
  if (!signed?.token || signed.errors?.length) {
    return null;
  }

  return {
    channel,
    scope,
    token: signed.token,
    expiresAt: typeof signed.expiresAt === 'number' ? signed.expiresAt : null,
  };
}

/**
 * Authorizes the active Forge session (`context.accountId` + `BROWSE_PROJECTS`) and
 * mints `@forge/realtime` subscribe tokens for `GENERAL` (and `QA_ONLY` for QA Reviewers).
 */
export async function authorizeAndMintRealtimeTokens(
  context: Record<string, unknown> | undefined
): Promise<RealtimeTokenResponse> {
  const accountId = typeof context?.accountId === 'string' ? context.accountId.trim() : '';
  if (!accountId) {
    return { authorized: false, channels: [] };
  }

  const permissions = await getUserJiraPermissions();
  if (!permissions.browseProjects) {
    return { authorized: false, channels: [] };
  }

  const channels: RealtimeChannelToken[] = [];
  const generalToken = await mintSubscribeToken(REALTIME_GENERAL_CHANNEL, 'GENERAL');
  if (generalToken) {
    channels.push(generalToken);
  }

  const isQaReviewer = await isAuthorizedQaReviewer(accountId, permissions);
  if (isQaReviewer) {
    const qaToken = await mintSubscribeToken(REALTIME_QA_QUARANTINE_CHANNEL, 'QA_ONLY');
    if (qaToken) {
      channels.push(qaToken);
    }
  }

  return {
    authorized: channels.length > 0,
    channels,
  };
}

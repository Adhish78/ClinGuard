/**
 * Dual-gate Zero-PHI Clinical Digest persistence (`@forge/sql` `digest_feed`) and
 * token-gated `@forge/realtime` global channel publisher.
 *
 * Architecture & Callers:
 * - Implements `ADR-0002` parallel in-app digest delivery: every outbound notification
 *   passes `buildZeroPhiDigest` (closed DTO + Safe-Harbor scrub), writes to Jira's
 *   `digest_feed` table, and broadcasts via `publishGlobal()` with a server-signed
 *   `signRealtimeToken()` claim (`{ scope }`) matching `realtimeBgResolver.ts`.
 * - `escalationConsumer.ts`, `slaMonitor.ts`, `jiraIssueTrigger.ts`,
 *   `jiraQuarantineClient.ts`, and `ingestionPipeline.ts` call `emitZeroPhiDigest`.
 * - `part11LedgerConsumer.ts` calls `publishZeroPhiRealtimeNotification` for live
 *   `SIGN_OFF_RECORDED` / `SIGN_OFF_REJECTED` feedback without duplicating ledger entries in `digest_feed`.
 * - `adminPageResolver.ts` calls `listDigestFeed` and `realtimeBgResolver.ts` imports
 *   `channelForScope`.
 */
import { publishGlobal, signRealtimeToken } from '@forge/realtime';
import {
  clampSqlLimit,
  executeQuery,
  executeUpdate,
  isTableMissingError,
  parseSqlUtcDateTime,
  toSqlUtcDateTime,
  type SqlPrimitive,
} from '../db/sqlClient';
import type { SafeHarborRuleId } from '../privacy/safeHarborScrubber';
import {
  buildZeroPhiDigest,
  type DigestEventType,
  type DigestVisibilityScope,
  type ZeroPhiDigestDto,
  type ZeroPhiDigestInput,
} from './zeroPhiDigest';

// -----------------------------------------------------------------------------
// Realtime Channels & Result Contracts
// -----------------------------------------------------------------------------

/** Global `@forge/realtime` channel for non-PHI operational **Zero-PHI Clinical Digests**. */
export const REALTIME_GENERAL_CHANNEL = 'clinguard:digests:general';

/** Restricted `@forge/realtime` channel for `QA_ONLY` **Quarantine** lifecycle digests. */
export const REALTIME_QA_QUARANTINE_CHANNEL = 'clinguard:digests:qa-quarantine';

/** Wire payload persisted in `digest_feed.payload_json` and broadcast over `@forge/realtime`. */
export interface PublishedDigestPayload extends ZeroPhiDigestDto {
  readonly summaryLine: string;
}

/** Result of `emitZeroPhiDigest`: distinguishes PHI-blocked rejection from SQL/realtime outcome. */
export type EmitZeroPhiDigestResult =
  | {
      readonly ok: true;
      readonly persisted: true;
      readonly published: boolean;
      readonly channel: string;
      readonly digest: ZeroPhiDigestDto;
      readonly summaryLine: string;
      readonly eventId?: string | null;
      readonly publishError?: string;
    }
  | {
      readonly ok: false;
      readonly code: 'DIGEST_PHI_BLOCKED';
      readonly persisted: false;
      readonly published: false;
      readonly matchedRuleIds: SafeHarborRuleId[];
      readonly fieldLocations: string[];
    };

/** Maps a digest `visibilityScope` to its corresponding `@forge/realtime` global channel name. */
export function channelForScope(scope: DigestVisibilityScope): string {
  return scope === 'QA_ONLY' ? REALTIME_QA_QUARANTINE_CHANNEL : REALTIME_GENERAL_CHANNEL;
}

// -----------------------------------------------------------------------------
// Realtime Token Signing & Global Publishing Helpers
// -----------------------------------------------------------------------------

/** Constructs a non-fatal result when SQL persistence succeeded but `@forge/realtime` failed. */
function buildPublishFailure(
  channel: string,
  digest: ZeroPhiDigestDto,
  summaryLine: string,
  publishError: string
): EmitZeroPhiDigestResult {
  return {
    ok: true,
    persisted: true,
    published: false,
    channel,
    digest,
    summaryLine,
    publishError,
  };
}

/**
 * Mints a `publish` token scoped with `{ scope: digest.visibilityScope }` and broadcasts
 * via `publishGlobal()` (required instead of `publish()` inside `@forge/events` consumers).
 */
async function publishToRealtimeChannel(
  channel: string,
  digest: ZeroPhiDigestDto,
  payload: PublishedDigestPayload
): Promise<{ published: true; eventId: string | null } | { published: false; publishError: string }> {
  // Claims object `{ scope }` must match subscriber tokens signed in `realtimeBgResolver.ts`.
  const tokenResult = await signRealtimeToken(
    channel,
    { scope: digest.visibilityScope },
    ['publish']
  );

  if (!tokenResult?.token || (Array.isArray(tokenResult.errors) && tokenResult.errors.length > 0)) {
    console.warn('[clinguard-digest] signRealtimeToken failed', {
      channel,
      errors: tokenResult?.errors,
    });
    return { published: false, publishError: 'Failed to mint realtime publish token.' };
  }

  const publishResult = await publishGlobal(
    channel,
    payload as unknown as Record<string, unknown>,
    { token: tokenResult.token }
  );

  if (publishResult?.errors && publishResult.errors.length > 0) {
    console.warn('[clinguard-digest] publishGlobal returned errors', {
      channel,
      errors: publishResult.errors,
    });
    return { published: false, publishError: String(publishResult.errors[0]) };
  }

  if (!publishResult?.eventId) {
    console.info('[clinguard-digest] publishGlobal delivered with no active subscribers', {
      channel,
      digestId: digest.digestId,
      eventType: digest.eventType,
    });
  }

  return { published: true, eventId: publishResult?.eventId ?? null };
}

// -----------------------------------------------------------------------------
// Public Digest Emission & Feed Query API
// -----------------------------------------------------------------------------

/**
 * Validates the digest through the closed DTO + second Safe-Harbor scan, persists it to
 * `digest_feed`, and publishes via token-gated `@forge/realtime` `publishGlobal()`.
 */
export async function emitZeroPhiDigest(
  input: ZeroPhiDigestInput
): Promise<EmitZeroPhiDigestResult> {
  // Step 1: Fail closed before any SQL write or realtime publish if Safe-Harbor detects PHI.
  const built = buildZeroPhiDigest(input);
  if (!built.ok) {
    return {
      ok: false,
      code: 'DIGEST_PHI_BLOCKED',
      persisted: false,
      published: false,
      matchedRuleIds: built.matchedRuleIds,
      fieldLocations: built.fieldLocations,
    };
  }

  const { digest, summaryLine } = built;
  const payload: PublishedDigestPayload = { ...digest, summaryLine };
  const channel = channelForScope(digest.visibilityScope);

  // Step 2: Persist the verified Zero-PHI payload to Jira's `@forge/sql` `digest_feed` table.
  await executeUpdate(
    `INSERT INTO digest_feed (id, event_type, visibility_scope, trial_id, site_code, issue_key, capa_key, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      digest.digestId,
      digest.eventType,
      digest.visibilityScope,
      digest.trialId,
      digest.siteCode,
      digest.issueKey,
      digest.capaKey,
      JSON.stringify(payload),
      toSqlUtcDateTime(digest.createdAtUtc),
    ]
  );

  // Step 3: Broadcast via `@forge/realtime`; keep `persisted: true` even if realtime delivery fails.
  const rtResult = await publishToRealtimeChannel(channel, digest, payload);
  if (!rtResult.published) {
    return buildPublishFailure(channel, digest, summaryLine, rtResult.publishError);
  }

  return {
    ok: true,
    persisted: true,
    published: true,
    channel,
    digest,
    summaryLine,
    eventId: rtResult.eventId,
  };
}

/**
 * Validates a closed Zero-PHI payload and notifies connected clients via `@forge/realtime`
 * `publishGlobal()` without persisting a `digest_feed` row (used for interactive sign-off feedback).
 */
export async function publishZeroPhiRealtimeNotification(
  input: ZeroPhiDigestInput
): Promise<{ published: boolean; channel?: string; eventId?: string | null }> {
  const built = buildZeroPhiDigest(input);
  if (!built.ok) {
    return { published: false };
  }
  const { digest, summaryLine } = built;
  const payload: PublishedDigestPayload = { ...digest, summaryLine };
  const channel = channelForScope(digest.visibilityScope);
  const rtResult = await publishToRealtimeChannel(channel, digest, payload);
  return rtResult.published
    ? { published: true, channel, eventId: rtResult.eventId }
    : { published: false, channel };
}

/** Normalized digest record returned to the Admin Page Digest Feed UI. */
export interface DigestFeedItem {
  readonly digestId: string;
  readonly eventType: DigestEventType;
  readonly visibilityScope: DigestVisibilityScope;
  readonly trialId: string | null;
  readonly siteCode: string | null;
  readonly issueKey: string | null;
  readonly capaKey: string | null;
  readonly summaryLine: string;
  readonly payload: PublishedDigestPayload;
  readonly createdAtUtc: string;
}

/** Raw SQL row projection from `@forge/sql` `digest_feed`. */
interface DigestFeedRow {
  id: string;
  event_type: string;
  visibility_scope: string;
  trial_id: string | null;
  site_code: string | null;
  issue_key: string | null;
  capa_key: string | null;
  payload_json: string;
  created_at: string;
}

/**
 * Reads persisted Zero-PHI digests from `@forge/sql` `digest_feed`, enforcing
 * `visibility_scope` filtering so `QA_ONLY` rows are only returned when permitted.
 */
export async function listDigestFeed(options: {
  includeQaOnly: boolean;
  scopeFilter?: 'ALL' | DigestVisibilityScope;
  limit?: number;
}): Promise<DigestFeedItem[]> {
  // Step 1: Clamp feed page size to [1, 200] (default 50) and enforce QA_ONLY authorization.
  const limit = clampSqlLimit(options.limit, 50, 200);
  const requestedScope = options.scopeFilter ?? 'ALL';

  if (requestedScope === 'QA_ONLY' && !options.includeQaOnly) {
    return [];
  }

  // Step 2: Downgrade `ALL` to `GENERAL` whenever the caller lacks QA Reviewer authority.
  let effectiveScope: DigestVisibilityScope | null = null;
  if (requestedScope === 'GENERAL' || requestedScope === 'QA_ONLY') {
    effectiveScope = requestedScope;
  } else if (!options.includeQaOnly) {
    effectiveScope = 'GENERAL';
  }

  // Step 3: Query `digest_feed` with a single-predicate WHERE, single ORDER BY, and literal LIMIT (TiDB-safe).
  const whereClause = effectiveScope ? ' WHERE visibility_scope = ?' : '';
  const params: SqlPrimitive[] = effectiveScope ? [effectiveScope] : [];
  let rows: DigestFeedRow[];
  try {
    rows = await executeQuery<DigestFeedRow>(
      `SELECT id, event_type, visibility_scope, trial_id, site_code, issue_key, capa_key, payload_json, created_at FROM digest_feed${whereClause} ORDER BY created_at DESC LIMIT ${limit}`,
      params
    );
  } catch (error) {
    if (isTableMissingError(error)) {
      return [];
    }
    throw error;
  }

  // Step 4: Hydrate JSON payloads and convert TiDB UTC timestamps back to ISO-8601 strings.
  return rows.map((row) => {
    const parsed = JSON.parse(row.payload_json) as PublishedDigestPayload;
    return {
      digestId: row.id,
      eventType: row.event_type as DigestEventType,
      visibilityScope: row.visibility_scope as DigestVisibilityScope,
      trialId: row.trial_id,
      siteCode: row.site_code,
      issueKey: row.issue_key,
      capaKey: row.capa_key,
      summaryLine: parsed.summaryLine ?? `[${row.event_type}]`,
      payload: parsed,
      createdAtUtc: parseSqlUtcDateTime(row.created_at),
    };
  });
}

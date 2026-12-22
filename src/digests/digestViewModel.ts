/**
 * Pure-TS presentation helpers for `jira:issueViewBackgroundScript` and
 * `jira:adminPage` Zero-PHI Digest Feed surfaces.
 *
 * Architecture & Callers:
 * - Bridges backend `@forge/realtime` **Zero-PHI Clinical Digest** payloads (`ADR-0002`)
 *   into UI Kit `@forge/bridge` flag options and `@forge/react` `Lozenge` appearances
 *   without pulling backend-only SDKs into frontend bundles.
 * - `realtime-bg.jsx`: uses `REALTIME_REPLAY_SECONDS`, `CLINGUARD_DIGEST_EVENT`,
 *   `parseRealtimeDigestPayload`, and `buildShowFlagOptions` to validate live channel
 *   events, render `showFlag()` banners, and relay CustomEvents to the issue panel.
 * - `issue-panel.jsx`: listens for `CLINGUARD_DIGEST_EVENT` to refresh sign-off state.
 * - `admin-page.jsx`: uses `lozengeAppearanceForDigestEvent` in the Digest Feed table.
 */
import type { FlagOptions } from '@forge/bridge';
import type { PublishedDigestPayload } from './digestPublisher';
import {
  DIGEST_EVENT_TYPES,
  DIGEST_VISIBILITY_SCOPES,
  type DigestEventType,
  type DigestVisibilityScope,
} from './digestConstants';

/** Local alias for `@forge/bridge` `FlagOptions['appearance']` (not exported directly by the SDK). */
type FlagAppearance = NonNullable<FlagOptions['appearance']>;

/** 1-to-1 plain-English display labels for canonical `DigestEventType` enums. */
const PLAIN_ENGLISH_EVENT_LABELS: Record<DigestEventType, string> = {
  CAPA_TRIGGERED: 'Investigation Opened',
  CAPA_UPDATED: 'Investigation Updated',
  CAPA_OVERDUE: 'Investigation Overdue',
  CAPA_UNSIGNED_CLOSURE: 'Closed Without Approval',
  EHR_VALIDATION_FAILED: 'System Check Failed',
  EHR_VALIDATION_CLEARED: 'System Check Passed',
  QUARANTINE_RAISED: 'Patient Info Caught',
  QUARANTINE_CLEARED: 'Privacy Lock Cleared',
  NTF_DRAFT_READY: 'Memo Draft Ready',
  SIGN_OFF_RECORDED: 'Approval Signed',
  SIGN_OFF_REJECTED: 'Approval Blocked',
};

/** 1-to-1 plain-English display labels for canonical `DigestVisibilityScope` enums. */
const PLAIN_ENGLISH_SCOPE_LABELS: Record<DigestVisibilityScope, string> = {
  GENERAL: 'General Alert',
  QA_ONLY: 'Privacy Lock (QA Only)',
};

// -----------------------------------------------------------------------------
// Realtime Constants & Validation Sets
// -----------------------------------------------------------------------------

/** Replay window (in seconds) requested on `realtime.subscribeGlobal()` reconnects. */
export const REALTIME_REPLAY_SECONDS = 300;

/** Browser CustomEvent name dispatched by `realtime-bg.jsx` so `issue-panel.jsx` refreshes on digest arrival. */
export const CLINGUARD_DIGEST_EVENT = 'clinguard:digest-received';

// O(1) runtime allowlists used to validate untrusted realtime event payloads before rendering flags.
const EVENT_SET = new Set<string>(DIGEST_EVENT_TYPES);
const SCOPE_SET = new Set<string>(DIGEST_VISIBILITY_SCOPES);

// -----------------------------------------------------------------------------
// Payload Parsing & Presentation Mapping
// -----------------------------------------------------------------------------

/**
 * Safely parses an incoming `@forge/realtime` `subscribeGlobal` payload (string or object)
 * into a closed `PublishedDigestPayload`, returning `null` if malformed.
 */
export function parseRealtimeDigestPayload(rawPayload: unknown): PublishedDigestPayload | null {
  // Step 1: Parse JSON string payloads if `@forge/realtime` delivers a serialized frame.
  let candidate: unknown = rawPayload;
  if (typeof rawPayload === 'string') {
    try {
      candidate = JSON.parse(rawPayload);
    } catch {
      return null;
    }
  }

  // Step 2: Reject primitives, null, and arrays before inspecting DTO keys.
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }

  // Step 3: Validate required closed-DTO identity, eventType, visibilityScope, and summaryLine fields.
  const obj = candidate as Record<string, unknown>;
  if (
    typeof obj.digestId !== 'string' ||
    !obj.digestId ||
    typeof obj.eventType !== 'string' ||
    !EVENT_SET.has(obj.eventType) ||
    typeof obj.visibilityScope !== 'string' ||
    !SCOPE_SET.has(obj.visibilityScope) ||
    typeof obj.createdAtUtc !== 'string' ||
    typeof obj.summaryLine !== 'string'
  ) {
    return null;
  }

  return obj as unknown as PublishedDigestPayload;
}

/**
 * Maps a digest's `eventType` to a `@forge/bridge` `showFlag()` `type` and auto-dismiss
 * behavior. `QUARANTINE_RAISED` stays persistent (`isAutoDismiss: false`) so QA Reviewers
 * must acknowledge PHI **Quarantine** alerts manually.
 */
function appearanceForDigest(digest: PublishedDigestPayload): {
  type: FlagAppearance;
  isAutoDismiss: boolean;
} {
  // Persistent warning for newly raised PHI Quarantine holds.
  if (digest.eventType === 'QUARANTINE_RAISED') {
    return {
      type: 'warning',
      isAutoDismiss: false,
    };
  }

  // Auto-dismissing warnings for SLA breaches, unsigned closures, EHR gate failures, and rejected signatures.
  if (
    digest.eventType === 'CAPA_OVERDUE' ||
    digest.eventType === 'CAPA_UNSIGNED_CLOSURE' ||
    digest.eventType === 'EHR_VALIDATION_FAILED' ||
    digest.eventType === 'SIGN_OFF_REJECTED'
  ) {
    return {
      type: 'warning',
      isAutoDismiss: true,
    };
  }

  // Positive confirmation flags when Quarantine/EHR holds clear or Electronic Signatures commit.
  if (
    digest.eventType === 'QUARANTINE_CLEARED' ||
    digest.eventType === 'EHR_VALIDATION_CLEARED' ||
    digest.eventType === 'SIGN_OFF_RECORDED'
  ) {
    return {
      type: 'success',
      isAutoDismiss: true,
    };
  }

  return {
    type: 'info',
    isAutoDismiss: true,
  };
}

/**
 * Maps a **Zero-PHI Clinical Digest** `eventType` to an `@forge/react` `Lozenge`
 * appearance (`moved` = amber attention, `success` = green resolution, `default` = neutral).
 */
export function lozengeAppearanceForDigestEvent(
  eventType: PublishedDigestPayload['eventType']
): 'moved' | 'success' | 'default' {
  if (
    eventType === 'QUARANTINE_RAISED' ||
    eventType === 'CAPA_OVERDUE' ||
    eventType === 'CAPA_UNSIGNED_CLOSURE' ||
    eventType === 'EHR_VALIDATION_FAILED' ||
    eventType === 'SIGN_OFF_REJECTED'
  ) {
    return 'moved';
  }

  if (
    eventType === 'QUARANTINE_CLEARED' ||
    eventType === 'EHR_VALIDATION_CLEARED' ||
    eventType === 'SIGN_OFF_RECORDED'
  ) {
    return 'success';
  }

  return 'default';
}

/**
 * Maps a canonical **Zero-PHI Clinical Digest** `eventType` enum to a plain-English
 * UI/toast label while keeping backend payloads unchanged.
 */
export function digestEventLabel(eventType: DigestEventType): string {
  return PLAIN_ENGLISH_EVENT_LABELS[eventType] ?? eventType;
}

/**
 * Maps a canonical `visibilityScope` enum (`GENERAL` | `QA_ONLY`) to a plain-English badge label.
 */
export function digestScopeLabel(scope: DigestVisibilityScope): string {
  return PLAIN_ENGLISH_SCOPE_LABELS[scope] ?? scope;
}

/**
 * Formats a plain-English description from strictly allowlisted Zero-PHI digest fields
 * (avoiding raw enum identifiers in `showFlag()` toast descriptions and banners).
 */
export function formatDigestDescription(digest: PublishedDigestPayload): string {
  const parts: string[] = [];

  if (digest.trialId && digest.siteCode) {
    parts.push(`Trial ${digest.trialId} (${digest.siteCode})`);
  } else if (digest.trialId) {
    parts.push(`Trial ${digest.trialId}`);
  } else if (digest.siteCode) {
    parts.push(digest.siteCode);
  }

  if (digest.capaKey) {
    parts.push(`Investigation ${digest.capaKey}`);
  } else if (digest.issueKey) {
    parts.push(`Ticket ${digest.issueKey}`);
  }

  if (digest.changeKey && digest.changeKey !== digest.issueKey) {
    parts.push(`System Change ${digest.changeKey}`);
  }

  if (digest.thresholdTrigger) {
    parts.push(digest.thresholdTrigger);
  } else if (digest.ehrEnv && digest.checkStatus) {
    const checkLabel =
      digest.checkStatus === 'FAILED'
        ? 'Failed'
        : digest.checkStatus === 'PASSED'
          ? 'Passed'
          : digest.checkStatus;
    parts.push(`${digest.ehrEnv} Check ${checkLabel}`);
  }

  if (digest.sopCode) {
    parts.push(digest.sopVersion ? `Procedure ${digest.sopCode} ${digest.sopVersion}` : `Procedure ${digest.sopCode}`);
  }

  if (digest.actionRequired) {
    parts.push(`Next: ${digest.actionRequired}`);
  } else if (digest.slaHours !== null && digest.slaHours !== undefined) {
    parts.push(`Due in ${digest.slaHours}h`);
  }

  if (parts.length > 0) {
    return parts.join(' • ');
  }

  const label = digestEventLabel(digest.eventType);
  return digest.summaryLine
    ? digest.summaryLine.replace(digest.eventType, label)
    : label;
}

/**
 * Maps a validated Zero-PHI digest to `@forge/bridge` `showFlag()` options using
 * strictly allowlisted fields, plain-English titles/descriptions, and `digestId`
 * for replay deduplication.
 * Per `./clinguard/AGENTS.md`, `appearance` is intentionally omitted so persistent
 * `isAutoDismiss: false` flags retain a user close button.
 */
export function buildShowFlagOptions(digest: PublishedDigestPayload): FlagOptions {
  const { type, isAutoDismiss } = appearanceForDigest(digest);
  const titlePrefix =
    digest.visibilityScope === 'QA_ONLY'
      ? 'ClinGuard Privacy Lock'
      : 'ClinGuard Alert';

  return {
    id: digest.digestId,
    title: `${titlePrefix}: ${digestEventLabel(digest.eventType)}`,
    description: formatDigestDescription(digest),
    type,
    isAutoDismiss,
  };
}

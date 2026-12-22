/**
 * Closed-DTO Zero-PHI Clinical Digest builder and fail-closed second Safe-Harbor gate.
 * Strictly picks allowlisted structured metadata (never copying Jira summaries,
 * descriptions, comments, or simulator raw notes) and re-scans the assembled digest.
 *
 * Architecture & Callers:
 * - Implements the allowlist + second-line HIPAA Safe-Harbor gate required by `ADR-0002`
 *   before any alert enters `@forge/sql` (`digest_feed`) or `@forge/realtime`.
 * - `digestPublisher.ts`: invokes `buildZeroPhiDigest` prior to persistence and publish.
 * - `digestViewModel.ts`: imports `DIGEST_EVENT_TYPES` and `DIGEST_VISIBILITY_SCOPES` to
 *   validate realtime frames client-side.
 * - `adminPageResolver.ts` and `realtimeBgResolver.ts`: reference `DigestVisibilityScope`.
 */
import { randomUUID } from 'node:crypto';
import { scrubFields, type SafeHarborRuleId } from '../privacy/safeHarborScrubber';
import {
  DIGEST_EVENT_TYPES,
  DIGEST_VISIBILITY_SCOPES,
  type DigestEventType,
  type DigestVisibilityScope,
} from './digestConstants';

// Re-export closed event & scope constants so backend callers keep one import surface.
export {
  DIGEST_EVENT_TYPES,
  DIGEST_VISIBILITY_SCOPES,
  type DigestEventType,
  type DigestVisibilityScope,
};

// -----------------------------------------------------------------------------
// Closed Event Types, Scopes & DTO Contracts
// -----------------------------------------------------------------------------

/** Allowlisted input fields accepted by `buildZeroPhiDigest` (free-text Jira fields are excluded by type). */
export interface ZeroPhiDigestInput {
  readonly digestId?: string;
  readonly eventType: DigestEventType;
  readonly visibilityScope?: DigestVisibilityScope;
  readonly trialId?: string | null;
  readonly siteCode?: string | null;
  readonly issueKey?: string | null;
  readonly capaKey?: string | null;
  readonly changeKey?: string | null;
  readonly thresholdTrigger?: string | null;
  readonly deviationCategory?: string | null;
  readonly ehrEnv?: string | null;
  readonly checkStatus?: string | null;
  readonly sopCode?: string | null;
  readonly sopVersion?: string | null;
  readonly slaHours?: number | null;
  readonly actionRequired?: string | null;
  readonly createdAtUtc?: string;
}

/** Normalized, non-nullable-key closed DTO emitted to `digest_feed` and `@forge/realtime`. */
export interface ZeroPhiDigestDto {
  readonly digestId: string;
  readonly eventType: DigestEventType;
  readonly visibilityScope: DigestVisibilityScope;
  readonly trialId: string | null;
  readonly siteCode: string | null;
  readonly issueKey: string | null;
  readonly capaKey: string | null;
  readonly changeKey: string | null;
  readonly thresholdTrigger: string | null;
  readonly deviationCategory: string | null;
  readonly ehrEnv: string | null;
  readonly checkStatus: string | null;
  readonly sopCode: string | null;
  readonly sopVersion: string | null;
  readonly slaHours: number | null;
  readonly actionRequired: string | null;
  readonly createdAtUtc: string;
}

/** Discriminated return type: either a verified clean DTO + summary line, or a fail-closed PHI block. */
export type BuildZeroPhiDigestResult =
  | {
      readonly ok: true;
      readonly digest: ZeroPhiDigestDto;
      readonly summaryLine: string;
    }
  | {
      readonly ok: false;
      readonly code: 'DIGEST_PHI_BLOCKED';
      readonly matchedRuleIds: SafeHarborRuleId[];
      readonly fieldLocations: string[];
    };

// -----------------------------------------------------------------------------
// Normalization & Summary Formatting Helpers
// -----------------------------------------------------------------------------

/** Trims an optional string input to `null` when empty or non-string. */
function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Normalizes `slaHours` to a non-negative integer, returning `null` for invalid numbers. */
function normalizeSlaHours(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.round(value);
}

/** Defaults **Quarantine** lifecycle events to `QA_ONLY` and all other events to `GENERAL`. */
function defaultScopeForEvent(eventType: DigestEventType): DigestVisibilityScope {
  return eventType === 'QUARANTINE_RAISED' || eventType === 'QUARANTINE_CLEARED'
    ? 'QA_ONLY'
    : 'GENERAL';
}

/** Formats the single-line Zero-PHI banner description strictly from allowlisted DTO tokens. */
function formatZeroPhiSummaryLine(digest: ZeroPhiDigestDto): string {
  const parts: string[] = [];
  if (digest.trialId) {
    parts.push(`Trial ${digest.trialId}`);
  }
  if (digest.siteCode) {
    parts.push(digest.siteCode);
  }
  if (digest.capaKey) {
    parts.push(`Major CAPA ${digest.capaKey}`);
  } else if (digest.issueKey) {
    parts.push(digest.issueKey);
  }
  if (digest.changeKey) {
    parts.push(digest.changeKey);
  }

  const eventLabel = digest.thresholdTrigger
    ? `${digest.eventType}: ${digest.thresholdTrigger}`
    : digest.ehrEnv && digest.checkStatus
      ? `${digest.eventType}: ${digest.ehrEnv} ${digest.checkStatus}`
      : digest.eventType;
  parts.push(eventLabel);

  if (digest.sopCode) {
    parts.push(digest.sopVersion ? `${digest.sopCode} ${digest.sopVersion}` : digest.sopCode);
  }
  if (digest.actionRequired) {
    parts.push(`Action: ${digest.actionRequired}`);
  } else if (digest.slaHours !== null) {
    parts.push(`SLA: ${digest.slaHours}h`);
  }

  return `[${parts.join(' | ')}]`;
}

// -----------------------------------------------------------------------------
// Closed-DTO Builder & Second-Line Safe-Harbor Gate
// -----------------------------------------------------------------------------

/**
 * Builds a closed-DTO Zero-PHI Clinical Digest and enforces the fail-closed
 * second Safe-Harbor scan across all populated DTO fields and the rendered summary.
 */
export function buildZeroPhiDigest(input: ZeroPhiDigestInput): BuildZeroPhiDigestResult {
  // Step 1: Enforce closed `eventType` and `visibilityScope` sets; Quarantine digests cannot be GENERAL.
  if (!DIGEST_EVENT_TYPES.includes(input.eventType)) {
    throw new RangeError(`Invalid digest eventType: ${String(input.eventType)}`);
  }

  const visibilityScope = input.visibilityScope ?? defaultScopeForEvent(input.eventType);
  if (!DIGEST_VISIBILITY_SCOPES.includes(visibilityScope)) {
    throw new RangeError(`Invalid digest visibilityScope: ${String(visibilityScope)}`);
  }

  if (
    (input.eventType === 'QUARANTINE_RAISED' || input.eventType === 'QUARANTINE_CLEARED') &&
    visibilityScope !== 'QA_ONLY'
  ) {
    throw new RangeError(`${input.eventType} digests must use QA_ONLY visibilityScope.`);
  }

  // Step 2: Normalize timestamp and construct the strictly allowlisted DTO (dropping any excess keys).
  const createdAtDate = input.createdAtUtc ? new Date(input.createdAtUtc) : new Date();
  const createdAtUtc = Number.isNaN(createdAtDate.getTime())
    ? new Date().toISOString()
    : createdAtDate.toISOString();

  const digest: ZeroPhiDigestDto = {
    digestId: normalizeOptionalString(input.digestId) ?? randomUUID(),
    eventType: input.eventType,
    visibilityScope,
    trialId: normalizeOptionalString(input.trialId),
    siteCode: normalizeOptionalString(input.siteCode),
    issueKey: normalizeOptionalString(input.issueKey),
    capaKey: normalizeOptionalString(input.capaKey),
    changeKey: normalizeOptionalString(input.changeKey),
    thresholdTrigger: normalizeOptionalString(input.thresholdTrigger),
    deviationCategory: normalizeOptionalString(input.deviationCategory),
    ehrEnv: normalizeOptionalString(input.ehrEnv),
    checkStatus: normalizeOptionalString(input.checkStatus),
    sopCode: normalizeOptionalString(input.sopCode),
    sopVersion: normalizeOptionalString(input.sopVersion),
    slaHours: normalizeSlaHours(input.slaHours),
    actionRequired: normalizeOptionalString(input.actionRequired),
    createdAtUtc,
  };

  // Step 3: Render the summary line and run the second-line 18-identifier HIPAA Safe-Harbor scrubber.
  const summaryLine = formatZeroPhiSummaryLine(digest);

  const scrubCheck = scrubFields({
    digestId: digest.digestId,
    trialId: digest.trialId,
    siteCode: digest.siteCode,
    issueKey: digest.issueKey,
    capaKey: digest.capaKey,
    changeKey: digest.changeKey,
    thresholdTrigger: digest.thresholdTrigger,
    deviationCategory: digest.deviationCategory,
    ehrEnv: digest.ehrEnv,
    checkStatus: digest.checkStatus,
    sopCode: digest.sopCode,
    sopVersion: digest.sopVersion,
    actionRequired: digest.actionRequired,
    summaryLine,
  });

  // Step 4: Fail closed with rule IDs and field paths (never raw values) if any PHI pattern matches.
  if (!scrubCheck.clean) {
    return {
      ok: false,
      code: 'DIGEST_PHI_BLOCKED',
      matchedRuleIds: scrubCheck.matchedRuleIds,
      fieldLocations: scrubCheck.fieldLocations,
    };
  }

  return {
    ok: true,
    digest,
    summaryLine,
  };
}

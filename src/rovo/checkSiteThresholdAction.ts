/**
 * `check-site-capa-threshold` (`GET`) Rovo Agent & MCP action handler.
 *
 * Architecture & Callers:
 * - Exported via `src/index.ts` as `checkSiteThreshold` and wired in `manifest.yml`
 *   to `checkSiteThresholdFn` for `clinguard-qa-officer` and `clinguard-mcp`.
 * - Queries trailing 30-day `(Trial ID, Site Code)` **Deviation Event** rows in
 *   Jira-anchored `@forge/sql`, identifies open/closed **Major CAPA** keys across
 *   `part11_ledger` and `@forge/kvs`, resolves the governing **Controlled SOP**,
 *   and caps `recentEvents` at 10 inside a <= 256 KB envelope.
 */
import { kvs } from '@forge/kvs';
import {
  listEscalatedCapaKeysForTrialSite,
  listTrailing30DayEventsForTrialSite,
  listTrailing30DayUnescalatedMinorEvents,
} from '../db/deviationEventsRepo';
import { isCapaClosedInLedger } from '../db/part11LedgerRepo';
import {
  buildEscalationKey,
  MINOR_THRESHOLD_COUNT,
  normalizeNonEmptyString,
  TRAILING_WINDOW_DAYS,
  type ControlledSopRef,
} from '../escalation/escalationPolicy';
import { resolveControlledSopForCategory } from '../escalation/sopMappingStore';
import { scrubText } from '../privacy/safeHarborScrubber';
import {
  errorEnvelope,
  okEnvelope,
  readJiraIssueAsUser,
  requireRovoAuthorizedUser,
  type RovoActionEnvelope,
} from './rovoEnvelope';

/** Input payload for `check-site-capa-threshold`. */
export interface CheckSiteThresholdPayload {
  readonly trialId?: unknown;
  readonly siteCode?: unknown;
  readonly includeClosedCapas?: unknown;
}

/** De-identified projection of a trailing 30-day **Deviation Event** row. */
export interface SiteRecentEventSummary {
  readonly id: string;
  readonly externalRecordId: string;
  readonly sourceSystem: string;
  readonly severity: string;
  readonly deviationCategory: string;
  readonly occurredAt: string;
  readonly jiraIssueKey: string | null;
  readonly escalatedCapaKey: string | null;
}

/** Live Jira status pairing for an open **Major CAPA** linked to the queried site. */
export interface MajorCapaStatusSummary {
  readonly capaKey: string;
  readonly status: string;
}

/** Bounded response data returned by `checkSiteThresholdAction`. */
export interface CheckSiteThresholdData extends Record<string, unknown> {
  readonly trialId: string;
  readonly siteCode: string;
  readonly trailingWindowDays: number;
  readonly unescalatedMinorCount: number;
  readonly thresholdTarget: number;
  readonly remainingUntilThreshold: number;
  readonly thresholdReached: boolean;
  readonly openMajorCapas: readonly string[];
  readonly openMajorCapaDetails: readonly MajorCapaStatusSummary[];
  readonly closedMajorCapas: readonly string[];
  readonly controlledSop: ControlledSopRef;
  readonly totalRecentCount: number;
  readonly hasMore: boolean;
  readonly recentEvents: readonly SiteRecentEventSummary[];
}

/** Hard cap on `recentEvents` items returned to keep Rovo/MCP responses compact and well within 256 KB. */
const MAX_RECENT_EVENTS = 10;

/**
 * Evaluates a clinical site's 3-in-30 **Minor Deviation** escalation posture,
 * active **Major CAPA** links, and governing **Controlled SOP** for an authorized user.
 */
export async function checkSiteThresholdAction(
  payload: CheckSiteThresholdPayload | undefined,
  context: Record<string, unknown> | undefined
): Promise<RovoActionEnvelope<CheckSiteThresholdData>> {
  // 1. Enforce server-verified accountId + BROWSE_PROJECTS before any @forge/sql or @forge/kvs read.
  const auth = await requireRovoAuthorizedUser(context);
  if (!auth.ok) {
    return auth.envelope;
  }

  // 2. Require non-empty trialId and Site Code, and reject any PHI in query parameters.
  const trialId = normalizeNonEmptyString(payload?.trialId);
  const siteCode = normalizeNonEmptyString(payload?.siteCode);
  if (!trialId || !siteCode) {
    return errorEnvelope(
      'INVALID_INPUT',
      'Both trialId and siteCode are required.',
      'Provide non-empty trialId (e.g., ONC-302) and siteCode (e.g., Site-014).'
    );
  }

  const trialScrub = scrubText(trialId, 'trialId');
  const siteScrub = scrubText(siteCode, 'siteCode');
  if (!trialScrub.clean || !siteScrub.clean) {
    return errorEnvelope(
      'BLOCKED_PHI_DETECTED',
      'Potential PHI detected in trialId or siteCode input.',
      'Use only de-identified study and site identifiers (e.g., ONC-302, Site-014).'
    );
  }

  const includeClosedCapas = payload?.includeClosedCapas === true;

  // 3. Query trailing 30-day deviation_events metrics and the active KVS CAPA pointer in parallel.
  const [unescalatedMinor, allRecentEvents, capaKeysFromSql, activeKvsCapa] = await Promise.all([
    listTrailing30DayUnescalatedMinorEvents(trialId, siteCode),
    listTrailing30DayEventsForTrialSite(trialId, siteCode),
    listEscalatedCapaKeysForTrialSite(trialId, siteCode),
    kvs.get<string>(
      `esc:active-capa:${buildEscalationKey({ kind: 'MINOR_THRESHOLD', trialId, siteCode })}`
    ),
  ]);

  // Deduplicate candidate Major CAPA keys across SQL history and the active KVS pointer.
  const candidateCapaKeys = new Set<string>(capaKeysFromSql);
  if (typeof activeKvsCapa === 'string' && activeKvsCapa.trim()) {
    candidateCapaKeys.add(activeKvsCapa.trim());
  }

  // 4. Partition CAPAs into open vs. Part 11-closed and enrich open CAPAs with live Jira status.
  const openMajorCapas: string[] = [];
  const openMajorCapaDetails: MajorCapaStatusSummary[] = [];
  const closedMajorCapas: string[] = [];
  for (const capaKey of Array.from(candidateCapaKeys).sort()) {
    const closed = await isCapaClosedInLedger(capaKey);
    if (closed) {
      if (includeClosedCapas) {
        closedMajorCapas.push(capaKey);
      }
    } else {
      openMajorCapas.push(capaKey);
      let status = 'Open';
      try {
        const issueRes = await readJiraIssueAsUser(capaKey, 'status');
        if (issueRes.ok) {
          status =
            normalizeNonEmptyString(
              (issueRes.issue.fields.status as { name?: unknown } | undefined)?.name
            ) ?? 'Open';
        }
      } catch {
        // Default to Open when Jira lookup is unavailable
      }
      openMajorCapaDetails.push({ capaKey, status });
    }
  }

  // 5. Resolve the Controlled SOP using the most recent event's category (falling back to default).
  const primaryCategory =
    allRecentEvents[0]?.deviationCategory ?? unescalatedMinor[0]?.deviationCategory ?? null;
  const controlledSop = await resolveControlledSopForCategory(primaryCategory);

  // 6. Cap recentEvents at 10 rows and compute remaining count toward the 3-in-30 CAPA threshold.
  const totalRecentCount = allRecentEvents.length;
  const recentEvents: SiteRecentEventSummary[] = allRecentEvents
    .slice(0, MAX_RECENT_EVENTS)
    .map((evt) => ({
      id: evt.id,
      externalRecordId: evt.externalRecordId,
      sourceSystem: evt.sourceSystem,
      severity: evt.severity,
      deviationCategory: evt.deviationCategory,
      occurredAt: evt.occurredAt,
      jiraIssueKey: evt.jiraIssueKey,
      escalatedCapaKey: evt.escalatedCapaKey,
    }));

  const unescalatedMinorCount = unescalatedMinor.length;

  return okEnvelope({
    trialId,
    siteCode,
    trailingWindowDays: TRAILING_WINDOW_DAYS,
    unescalatedMinorCount,
    thresholdTarget: MINOR_THRESHOLD_COUNT,
    remainingUntilThreshold: Math.max(0, MINOR_THRESHOLD_COUNT - unescalatedMinorCount),
    thresholdReached: unescalatedMinorCount >= MINOR_THRESHOLD_COUNT,
    openMajorCapas,
    openMajorCapaDetails,
    closedMajorCapas,
    controlledSop,
    totalRecentCount,
    hasMore: totalRecentCount > MAX_RECENT_EVENTS,
    recentEvents,
  });
}

/**
 * Hourly SLA evaluator and deduplicated `CAPA_OVERDUE` alerter for open and
 * unsigned-closed (`CAPA Pending Sign-Off`) Major CAPA issues.
 *
 * Architecture & Callers:
 * - Invoked on schedule by `lifecycle.ts` (`hourly-sla-check` scheduledTrigger) and
 *   on demand by admin diagnostics (`adminPageResolver.ts`).
 * - Reads `part11_ledger` via `isCapaClosedInLedger()` so a Major CAPA manually moved
 *   to `Done` in Jira without a 21 CFR Part 11 `CAPA Closed` **Electronic Signature**
 *   continues to count toward SLA breach monitoring.
 * - Queries Jira `Major CAPA` issues via JQL, stamps `sla-overdue` and
 *   `clinguard.slaBreach` via `jiraEscalationClient.ts`, and emits one deduplicated
 *   `CAPA_OVERDUE` **Zero-PHI Clinical Digest** via `digestPublisher.ts`.
 */
import api, { route } from '@forge/api';
import { isCapaClosedInLedger } from '../db/part11LedgerRepo';
import { executeQuery } from '../db/sqlClient';
import { emitZeroPhiDigest } from '../digests/digestPublisher';
import {
  EHR_CAPA_SLA_HOURS,
  IRB_CAPA_SLA_HOURS,
  MINOR_CAPA_SLA_HOURS,
  normalizeNonEmptyString,
} from './escalationPolicy';
import {
  addIssueLabels,
  CAPA_META_PROPERTY,
  DEMO_CAPA_LABEL,
  escapeJqlString,
  MAJOR_CAPA_ISSUE_TYPE,
  readIssuePropertyValue,
  setIssueProperty,
  SLA_BREACH_PROPERTY,
  SLA_OVERDUE_LABEL,
} from './jiraEscalationClient';
import { getConfiguredJiraProjectKey } from './sopMappingStore';

// -----------------------------------------------------------------------------
// SLA Policies & Types
// -----------------------------------------------------------------------------

// Ordered SLA policy lookup table mapping CAPA types and Jira labels to SLA hours and digest trigger text.
const CAPA_SLA_POLICIES = [
  {
    capaType: 'IRB_REPORTABLE',
    label: 'irb-reportable',
    slaHours: IRB_CAPA_SLA_HOURS,
    thresholdTrigger: 'IRB-Reportable Deviation',
  },
  {
    capaType: 'EHR_SUP_FAILURE',
    label: 'ehr-sup-failure',
    slaHours: EHR_CAPA_SLA_HOURS,
    thresholdTrigger: 'SUP FAILED',
  },
  {
    capaType: 'MINOR_THRESHOLD',
    label: 'minor-3in30',
    slaHours: MINOR_CAPA_SLA_HOURS,
    thresholdTrigger: '3-in-30 Minor Deviation',
  },
] as const;

/**
 * Matches a CAPA SLA policy first by explicit `capaType` property and second by
 * Jira issue labels (`irb-reportable`, `ehr-sup-failure`, `minor-3in30`).
 */
function findCapaSlaPolicy(capaType?: string | null, labels?: readonly string[]) {
  const normalizedType = normalizeNonEmptyString(capaType)?.toUpperCase();
  if (normalizedType) {
    const byType = CAPA_SLA_POLICIES.find((p) => p.capaType === normalizedType);
    if (byType) {
      return byType;
    }
  }

  const labelSet = new Set((labels ?? []).map((l) => l.trim().toLowerCase()));
  return CAPA_SLA_POLICIES.find((p) => labelSet.has(p.label)) ?? null;
}

/**
 * Resolves the authoritative SLA window (in hours) for a **Major CAPA**:
 * policy match (24h for IRB/EHR SUP, 72h for 3-in-30 Minor) > explicit positive
 * `clinguard.slaHours` property > `MINOR_CAPA_SLA_HOURS` (72h) default.
 */
export function resolveCapaSlaHours(params: {
  readonly capaType?: string | null;
  readonly explicitSlaHours?: number | null;
  readonly labels?: readonly string[];
}): number {
  const policy = findCapaSlaPolicy(params.capaType, params.labels);
  if (policy) {
    return policy.slaHours;
  }

  if (
    typeof params.explicitSlaHours === 'number' &&
    Number.isFinite(params.explicitSlaHours) &&
    params.explicitSlaHours > 0
  ) {
    return params.explicitSlaHours;
  }

  return MINOR_CAPA_SLA_HOURS;
}

/** Structure persisted under the Jira issue property `clinguard.slaBreach`. */
export interface SlaBreachPropertyState {
  readonly overdue: boolean;
  readonly slaHours: number;
  readonly breachedAtUtc: string;
  readonly notified: boolean;
  readonly clearedAtUtc?: string;
}

/** Result of evaluating elapsed time since CAPA creation against its SLA target. */
export interface CapaSlaEvaluation {
  readonly overdue: boolean;
  readonly slaHours: number;
  readonly elapsedHours: number;
}

/** Summary telemetry returned by `runHourlyCapaSlaCheck` for scheduled logs and admin UI. */
export interface HourlySlaCheckResult {
  readonly checkedCount: number;
  readonly skippedClosedCount: number;
  readonly alreadyOverdueKeys: readonly string[];
  readonly newlyBreachedKeys: readonly string[];
  readonly checkedAtUtc: string;
}

/** Minimal Jira JQL search issue projection used during SLA sweeps. */
interface JqlMajorCapaIssue {
  readonly id?: string;
  readonly key?: string;
  readonly fields?: {
    readonly created?: unknown;
    readonly labels?: unknown;
    readonly status?: unknown;
  };
}

// -----------------------------------------------------------------------------
// Pure SLA Breach Calculation & Jira/SQL Helpers
// -----------------------------------------------------------------------------

/**
 * Pure time-delta check comparing `now - createdAtUtc` against `slaHours`.
 * Fails safely (`overdue: false`) if `createdAtUtc` is unparseable and clamps
 * negative clock skew to zero elapsed hours.
 */
export function evaluateCapaSlaBreach(params: {
  readonly createdAtUtc: string;
  readonly slaHours: number;
  readonly now?: Date;
}): CapaSlaEvaluation {
  const nowMs = (params.now ?? new Date()).getTime();
  const createdMs = Date.parse(params.createdAtUtc);
  if (!Number.isFinite(createdMs)) {
    return {
      overdue: false,
      slaHours: params.slaHours,
      elapsedHours: 0,
    };
  }

  const elapsedMs = Math.max(0, nowMs - createdMs);
  const elapsedHours = elapsedMs / (60 * 60 * 1000);
  const thresholdMs = params.slaHours * 60 * 60 * 1000;
  return {
    overdue: elapsedMs >= thresholdMs,
    slaHours: params.slaHours,
    elapsedHours,
  };
}

/**
 * Paginates across all native `Major CAPA` and fallback `clinguard-capa` issues in
 * the configured Jira project using `/rest/api/3/search/jql` (`nextPageToken`, bounded
 * to 200 pages / 10,000 issues). Falls back to `labels = "clinguard-capa"` if Jira
 * rejects `issuetype = "Major CAPA"` on sites without the custom issue type.
 */
async function listProjectMajorCapas(): Promise<JqlMajorCapaIssue[]> {
  const projectKey = await getConfiguredJiraProjectKey();
  const escapedProject = escapeJqlString(projectKey);
  const candidateJqls = [
    `project = "${escapedProject}" AND (issuetype = "${MAJOR_CAPA_ISSUE_TYPE}" OR labels = "${DEMO_CAPA_LABEL}") ORDER BY created ASC`,
    `project = "${escapedProject}" AND labels = "${DEMO_CAPA_LABEL}" ORDER BY created ASC`,
  ];

  for (const jql of candidateJqls) {
    const collected: JqlMajorCapaIssue[] = [];
    let nextPageToken: string | undefined;
    let rejectedOnFirstPage = false;

    // Bounded pagination loop prevents runaway JQL cursors in misbehaving sandboxes.
    for (let page = 0; page < 200; page += 1) {
      const response = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jql,
          fields: ['status', 'labels', 'created', 'issuetype'],
          maxResults: 50,
          ...(nextPageToken ? { nextPageToken } : {}),
        }),
      });
      if (!response.ok) {
        if (page === 0) {
          rejectedOnFirstPage = true;
        }
        break;
      }

      const data = (await response.json()) as {
        issues?: JqlMajorCapaIssue[];
        nextPageToken?: string;
      };
      if (Array.isArray(data.issues)) {
        collected.push(...data.issues);
      }

      if (!data.nextPageToken || !data.issues?.length) {
        break;
      }

      nextPageToken = data.nextPageToken;
    }

    if (!rejectedOnFirstPage) {
      return collected;
    }
  }

  return [];
}

/**
 * Checks `@forge/sql` `digest_feed` for an existing `CAPA_OVERDUE` record for `capaKey`
 * as a secondary deduplication guard alongside the `clinguard.slaBreach` Jira property.
 */
async function hasOverdueDigestAlreadyEmitted(capaKey: string): Promise<boolean> {
  try {
    // Flat single-table AND predicate compatible with TiDB and `forgeMocks.ts`.
    const rows = await executeQuery<{ id: string }>(
      `SELECT id FROM digest_feed WHERE event_type = ? AND capa_key = ? LIMIT 1`,
      ['CAPA_OVERDUE', capaKey]
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}

/** Maps a CAPA type or label set to a human-readable Zero-PHI threshold trigger label. */
function thresholdLabelForCapa(
  capaType: string | null,
  labels: readonly string[]
): string {
  return findCapaSlaPolicy(capaType, labels)?.thresholdTrigger ?? '3-in-30 Minor Deviation';
}

// -----------------------------------------------------------------------------
// Hourly SLA Sweep Orchestrator
// -----------------------------------------------------------------------------

/**
 * Scans every **Major CAPA** in the configured Jira project, skips those formally
 * closed with a `CAPA Closed` **Electronic Signature** in `part11_ledger`, labels
 * overdue issues with `sla-overdue`, and emits at most one `CAPA_OVERDUE`
 * **Zero-PHI Clinical Digest** per breached CAPA.
 */
export async function runHourlyCapaSlaCheck(
  now: Date = new Date()
): Promise<HourlySlaCheckResult> {
  const checkedAtUtc = now.toISOString();
  const issues = await listProjectMajorCapas();

  let checkedCount = 0;
  let skippedClosedCount = 0;
  const alreadyOverdueKeys: string[] = [];
  const newlyBreachedKeys: string[] = [];

  for (const issue of issues) {
    const issueKey = normalizeNonEmptyString(issue.key);
    if (!issueKey) {
      continue;
    }

    // Step 1: Respect Part 11 ledger closure only — Jira `Done` without `CAPA Closed` still counts.
    if (await isCapaClosedInLedger(issueKey)) {
      skippedClosedCount += 1;
      continue;
    }

    checkedCount += 1;
    const labels = Array.isArray(issue.fields?.labels)
      ? issue.fields!.labels.filter((l): l is string => typeof l === 'string')
      : [];

    // Step 2: Hydrate ClinGuard properties in parallel to recover creation timestamp and SLA target.
    const [capaMeta, slaBreachProp, propCapaType, propSlaHours, propCreatedAt] =
      await Promise.all([
        readIssuePropertyValue<{
          capaType?: string;
          trialId?: string | null;
          siteCode?: string | null;
          slaHours?: number;
          createdAtUtc?: string;
        }>(issueKey, CAPA_META_PROPERTY),
        readIssuePropertyValue<SlaBreachPropertyState>(issueKey, SLA_BREACH_PROPERTY),
        readIssuePropertyValue<string>(issueKey, 'clinguard.capaType'),
        readIssuePropertyValue<number>(issueKey, 'clinguard.slaHours'),
        readIssuePropertyValue<string>(issueKey, 'clinguard.createdAtUtc'),
      ]);

    const createdAtUtc =
      normalizeNonEmptyString(capaMeta?.createdAtUtc) ??
      normalizeNonEmptyString(propCreatedAt) ??
      normalizeNonEmptyString(issue.fields?.created);

    if (!createdAtUtc) {
      continue;
    }

    // Step 3: Resolve policy-driven SLA window and evaluate elapsed time.
    const capaType =
      normalizeNonEmptyString(capaMeta?.capaType) ?? normalizeNonEmptyString(propCapaType);
    const slaHours = resolveCapaSlaHours({
      capaType,
      explicitSlaHours: capaMeta?.slaHours ?? propSlaHours ?? null,
      labels,
    });

    const evaluation = evaluateCapaSlaBreach({
      createdAtUtc,
      slaHours,
      now,
    });

    if (!evaluation.overdue) {
      continue;
    }

    // Step 4: Ensure the `sla-overdue` Jira label is present (idempotent across hourly runs).
    const hasLabel = labels.some((l) => l.toLowerCase() === SLA_OVERDUE_LABEL);
    if (!hasLabel) {
      await addIssueLabels(issueKey, [SLA_OVERDUE_LABEL]);
    }

    // Step 5: Deduplicate `CAPA_OVERDUE` alerts across both Jira issue property and SQL `digest_feed`.
    const alreadyNotified =
      slaBreachProp?.notified === true || (await hasOverdueDigestAlreadyEmitted(issueKey));

    if (alreadyNotified) {
      alreadyOverdueKeys.push(issueKey);
      continue;
    }

    // Step 6: Publish Zero-PHI Clinical Digest and persist `clinguard.slaBreach` marker upon success.
    const digestResult = await emitZeroPhiDigest({
      eventType: 'CAPA_OVERDUE',
      visibilityScope: 'GENERAL',
      trialId: normalizeNonEmptyString(capaMeta?.trialId),
      siteCode: normalizeNonEmptyString(capaMeta?.siteCode),
      capaKey: issueKey,
      thresholdTrigger: thresholdLabelForCapa(capaType, labels),
      slaHours,
      actionRequired: `Major CAPA ${slaHours}h SLA breached`,
      createdAtUtc: checkedAtUtc,
    });

    if (digestResult.ok) {
      await setIssueProperty(issueKey, SLA_BREACH_PROPERTY, {
        overdue: true,
        slaHours,
        breachedAtUtc: checkedAtUtc,
        notified: true,
      } satisfies SlaBreachPropertyState);
      newlyBreachedKeys.push(issueKey);
    }
  }

  return {
    checkedCount,
    skippedClosedCount,
    alreadyOverdueKeys,
    newlyBreachedKeys,
    checkedAtUtc,
  };
}

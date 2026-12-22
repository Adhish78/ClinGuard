/**
 * Isolated read-only resolver for `jiraServiceManagement:portalRequestDetailPanel`
 * (`clinguard-portal-panel`).
 *
 * Architecture & Callers:
 * - Mounted in `manifest.yml` (`portalPanelResolverFn`) and exported via `src/index.ts`.
 * - Invoked from `src/frontend/portal-panel.jsx` to display non-production `TST` / `SUP`
 *   **EHR Build Validation** status and Part 11 release-hold state for an **EHR Build Change**.
 * - Enforces user-context Jira reads (`api.asUser()`) and strictly isolates the JSM portal
 *   from internal **Quarantine** records (`scrub_audit_log`), PHI excerpts, Rovo actions,
 *   and Teamwork Graph calls (projected cleanly via `buildPortalReleaseStatus` in
 *   `portalViewModel.ts`).
 * - Tested in `tests/integration/portalPanel.test.ts`.
 */
import api, { route } from '@forge/api';
import Resolver from '@forge/resolver';
import { getUserJiraPermissions } from '../auth/qaReviewerAuth';
import { listEhrValidationsForIssueOrChange } from '../db/deviationEventsRepo';
import {
  getLatestApprovedForProdTimestamp,
  isCapaClosedInLedger,
} from '../db/part11LedgerRepo';
import { normalizeNonEmptyString } from '../escalation/escalationPolicy';
import {
  EHR_GATE_PROPERTY,
  type EhrGatePropertyState,
} from '../escalation/jiraEscalationClient';
import {
  buildPortalReleaseStatus,
  type PortalEhrCheckStatus,
  type PortalReleaseStatusDto,
} from './portalViewModel';

// -----------------------------------------------------------------------------
// Context & User-Scoped Jira Gate Helpers
// -----------------------------------------------------------------------------

/**
 * Extracts the JSM portal request / Jira issue key from explicit payload or Forge
 * `context.extension.request.key` / `context.extension.issue.key`.
 */
function resolveIssueKey(
  payload: unknown,
  context: Record<string, unknown> | undefined
): string | null {
  const fromPayload = normalizeNonEmptyString((payload as { issueKey?: unknown } | undefined)?.issueKey);
  if (fromPayload) {
    return fromPayload;
  }

  // JSM portal panels populate `extension.request.key`, whereas Jira contexts use `extension.issue.key`.
  const ext = context?.extension as
    | {
        request?: { key?: unknown };
        issue?: { key?: unknown };
      }
    | undefined;

  return normalizeNonEmptyString(ext?.request?.key) ?? normalizeNonEmptyString(ext?.issue?.key);
}

/**
 * Reads only `fields.labels` and the ClinGuard `EHR_GATE_PROPERTY` entity property via
 * `api.asUser()`, ensuring JSM portal visibility honors native Jira/JSM issue permissions
 * and never fetches descriptions, comments, or quarantine security metadata.
 */
async function readUserVisibleEhrGate(issueKey: string): Promise<{
  labels: string[];
  gateProp: Partial<EhrGatePropertyState> | null;
}> {
  // 1. Fetch only `labels` via user-context Jira REST; fail closed if the user cannot view the request.
  const issueRes = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=labels`);
  if (!issueRes.ok) {
    throw new Error(`FORBIDDEN: Unable to read portal request ${issueKey}.`);
  }

  const issueData = (await issueRes.json()) as { fields?: { labels?: unknown } };
  const labels = Array.isArray(issueData.fields?.labels)
    ? issueData.fields!.labels.filter((l): l is string => typeof l === 'string')
    : [];

  // 2. Best-effort read of the structured EHR gate property maintained by `jiraEscalationClient.ts`.
  let gateProp: Partial<EhrGatePropertyState> | null = null;
  try {
    const propRes = await api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueKey}/properties/${EHR_GATE_PROPERTY}`);
    if (propRes.ok) {
      const propData = (await propRes.json()) as { value?: Partial<EhrGatePropertyState> };
      if (propData.value && typeof propData.value === 'object') {
        gateProp = propData.value;
      }
    }
  } catch {
    // Property may not exist before the first EHR validation event
  }

  return { labels, gateProp };
}

/**
 * Resolves the latest `TST` or `SUP` status from newest-first `deviation_events` rows,
 * falling back to the cached entity-property state or `'NOT_RUN'`.
 */
function resolveEnvStatusFromEvents(
  events: Awaited<ReturnType<typeof listEhrValidationsForIssueOrChange>>,
  env: 'TST' | 'SUP',
  fallback: PortalEhrCheckStatus | undefined
): PortalEhrCheckStatus {
  // `listEhrValidationsForIssueOrChange` returns newest-first, so `.find()` yields the latest run.
  const match = events.find((e) => e.severity === `${env}_PASSED` || e.severity === `${env}_FAILED`);
  if (match) {
    return match.severity.endsWith('_FAILED') ? 'FAILED' : 'PASSED';
  }
  return fallback ?? 'NOT_RUN';
}

// -----------------------------------------------------------------------------
// Forge Resolver Definitions
// -----------------------------------------------------------------------------

const resolver = new Resolver();

/**
 * Returns the closed `PortalReleaseStatusDto` for the active JSM portal request.
 *
 * Reconciles Jira labels/entity properties against `@forge/sql` (`deviation_events` and
 * `part11_ledger`) so stale approvals prior to a newer `SUP_FAILED` run never surface
 * as `Approved for Prod EHR`, and closed `SUP` **Major CAPA** entries release the block.
 */
resolver.define(
  'getPortalReleaseStatus',
  async ({ payload, context }): Promise<PortalReleaseStatusDto> => {
    // 1. Require an authenticated portal principal (`context.accountId`) and `BROWSE_PROJECTS`.
    const accountId = normalizeNonEmptyString(context?.accountId);
    if (!accountId) {
      throw new Error('FORBIDDEN: Authenticated portal session is required.');
    }

    const permissions = await getUserJiraPermissions();
    if (!permissions.browseProjects) {
      throw new Error('FORBIDDEN: BROWSE_PROJECTS permission is required.');
    }

    const issueKey = resolveIssueKey(payload, context);
    if (!issueKey) {
      throw new Error('INVALID_PAYLOAD: issueKey is required.');
    }

    // 2. Read user-visible Jira labels and cached EHR gate state before querying SQL.
    const { labels, gateProp } = await readUserVisibleEhrGate(issueKey);
    const changeId = normalizeNonEmptyString(gateProp?.changeId);

    // 3. Query EHR validation history and latest Part 11 `Approved for Prod EHR` timestamp in parallel.
    const [ehrEvents, rawApprovedAtUtc] = await Promise.all([
      listEhrValidationsForIssueOrChange(issueKey, changeId),
      getLatestApprovedForProdTimestamp(issueKey),
    ]);

    const resolvedChangeId = changeId ?? ehrEvents[0]?.ehrChangeId ?? null;
    const tstStatus = resolveEnvStatusFromEvents(ehrEvents, 'TST', gateProp?.tstStatus);
    const supStatus = resolveEnvStatusFromEvents(ehrEvents, 'SUP', gateProp?.supStatus);

    // 4. Determine whether an unclosed `SUP` Major CAPA still blocks promotion.
    // Search SUP_FAILED rows (not newer SUP_PASSED rows) when falling back to SQL for active CAPA key
    let activeSupCapaKey = normalizeNonEmptyString(gateProp?.activeSupCapaKey);
    if (!activeSupCapaKey) {
      const latestSupFailureWithCapa = ehrEvents.find(
        (e) => e.severity === 'SUP_FAILED' && Boolean(normalizeNonEmptyString(e.escalatedCapaKey))
      );
      activeSupCapaKey = normalizeNonEmptyString(latestSupFailureWithCapa?.escalatedCapaKey);
    }

    // Clear the CAPA reference once `part11_ledger` records a formal `CAPA Closed` signature.
    if (activeSupCapaKey && (await isCapaClosedInLedger(activeSupCapaKey))) {
      activeSupCapaKey = null;
    }

    // 5. Invalidate any earlier `Approved for Prod EHR` timestamp if a newer `SUP_FAILED` occurred after it.
    const latestSupFailureAtUtc = ehrEvents.find((e) => e.severity === 'SUP_FAILED')?.occurredAt;
    const approvedForProdAtUtc =
      rawApprovedAtUtc &&
      latestSupFailureAtUtc &&
      Date.parse(rawApprovedAtUtc) < Date.parse(latestSupFailureAtUtc)
        ? null
        : rawApprovedAtUtc;

    const latestValidationAtUtc =
      ehrEvents[0]?.occurredAt ?? normalizeNonEmptyString(gateProp?.latestValidationAtUtc);

    // 6. Project into the closed portal DTO, stripping internal CAPA keys and quarantine data.
    return buildPortalReleaseStatus({
      issueKey,
      changeId: resolvedChangeId,
      labels,
      tstStatus,
      supStatus,
      activeSupCapaKey,
      approvedForProdAtUtc,
      latestValidationAtUtc,
    });
  }
);

/** Exported Forge function handler bound to `portalPanelResolverFn` in `manifest.yml`. */
export const portalPanelResolver = resolver.getDefinitions();

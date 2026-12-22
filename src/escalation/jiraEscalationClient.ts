/**
 * Jira REST API client for Major CAPA creation, deterministic `clinguard.escalationKey`
 * + JQL fallback idempotency lookup, linked deviation count metadata, issue linking,
 * and Controlled SOP Remote Issue Link attachment.
 *
 * Architecture & Callers:
 * - Centralizes `api.asApp()` Jira REST v3 mutations (`issue`, `issueLink`, `remotelink`,
 *   `properties`, `transitions`, `search/jql`) and `@forge/kvs` active-CAPA pointer cache
 *   (`esc:active-capa:<escalationKey>`) for the escalation and Part 11 lifecycle.
 * - `escalationConsumer.ts`: looks up active CAPAs, creates **Major CAPA** issues, attaches
 *   **Controlled SOP** remote links, links **Protocol Deviations** / **EHR Build Changes**,
 *   and syncs `tst-failed` / `promotion-blocked` gates.
 * - `part11LedgerConsumer.ts`: calls `syncCapaClosedInJira` on `CAPA Closed` sign-off.
 * - `jiraIssueTrigger.ts`, `slaMonitor.ts`, `jiraQuarantineClient.ts`, `jiraSnapshot.ts`,
 *   `sandboxReset.ts`, `issuePanelResolver.ts`, `portalPanelResolver.ts`, and
 *   `generateNtfDraftAction.ts` import its property keys, labels, and REST helpers.
 */
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { isCapaClosedInLedger } from '../db/part11LedgerRepo';
import { buildEscalationJqlLabel, type ControlledSopRef } from './escalationPolicy';
import { getConfiguredJiraProjectKey, recordCreatedJiraCapaKey } from './sopMappingStore';

// -----------------------------------------------------------------------------
// Issue Types, Entity Property Keys & Compliance Labels
// -----------------------------------------------------------------------------

/** Jira issue type name for escalated **Major CAPA** work items. */
export const MAJOR_CAPA_ISSUE_TYPE = 'Major CAPA';

/** Jira issue type name for manually logged **Protocol Deviation** work items. */
export const PROTOCOL_DEVIATION_ISSUE_TYPE = 'Protocol Deviation';

/** Jira issue type name for tracked HealthIT **EHR Build Change** work items. */
export const EHR_BUILD_CHANGE_ISSUE_TYPE = 'EHR Build Change';

/** Jira issue property storing the canonical ClinGuard role (`MAJOR_CAPA`, `EHR_BUILD_CHANGE`, `PROTOCOL_DEVIATION`). */
export const ISSUE_ROLE_PROPERTY = 'clinguard.issueRole';

/** Jira issue property storing the natural idempotency key (`trial:...`, `irb:...`, `ehr:...`). */
export const ESCALATION_KEY_PROPERTY = 'clinguard.escalationKey';

/** Jira issue property storing structured CAPA metadata (`capaType`, `slaHours`, counts). */
export const CAPA_META_PROPERTY = 'clinguard.capaMeta';

/** Jira issue property storing `TST` / `SUP` **EHR Build Validation** gate state on an **EHR Build Change**. */
export const EHR_GATE_PROPERTY = 'clinguard.ehrGate';

/** Jira issue property flagging manual `Done` transitions made without a `CAPA Closed` **Electronic Signature**. */
export const UNSIGNED_CLOSURE_PROPERTY = 'clinguard.unsignedClosure';

/** Jira issue property tracking deduplicated **Major CAPA** SLA breach status and notification flag. */
export const SLA_BREACH_PROPERTY = 'clinguard.slaBreach';

/** Label applied by `slaMonitor.ts` when an unclosed **Major CAPA** exceeds its SLA window. */
export const SLA_OVERDUE_LABEL = 'sla-overdue';

/** Primary label applied when a **Major CAPA** is transitioned to `Done` without a `CAPA Closed` signature. */
export const UNSIGNED_CLOSURE_PENDING_LABEL = 'capa-pending-signoff';

/** Full set of unsigned-closure labels stamped on unapproved `Done` transitions and cleared on `CAPA Closed`. */
export const UNSIGNED_CLOSURE_LABELS = [
  UNSIGNED_CLOSURE_PENDING_LABEL,
  'clinguard-unsigned-closure',
] as const;

/** Label stamped on simulator/escalation-created **Major CAPA** tickets. */
export const DEMO_CAPA_LABEL = 'clinguard-capa';

/** Label stamped on simulator-created **EHR Build Change** anchor tickets. */
export const DEMO_EHR_CHANGE_LABEL = 'clinguard-ehr-change';

/** Label stamped when a standard Jira issue is brought under ClinGuard governance via 1-click tracking. */
export const TRACKED_ISSUE_LABEL = 'clinguard-tracked';

/** Label stamped on tracked standard Jira issues governed as a **Protocol Deviation**. */
export const PROTOCOL_DEVIATION_LABEL = 'clinguard-protocol-deviation';

/** Label stamped on standalone demo tickets created when Step 2 runs before Step 1. */
export const DEMO_LOCK_TEST_LABEL = 'clinguard-demo-lock';

/** Derives the `@forge/kvs` active-CAPA pointer key for a given natural `escalationKey`. */
function activeCapaKvsKey(escalationKey: string): string {
  return `esc:active-capa:${escalationKey}`;
}

// -----------------------------------------------------------------------------
// Data Transfer Interfaces & JQL Helpers
// -----------------------------------------------------------------------------

/** Identifier pair returned after creating a Jira **Major CAPA** issue. */
export interface CreatedMajorCapa {
  readonly id: string;
  readonly key: string;
}

/** Zero-PHI parameters required to create a new Jira **Major CAPA** work item. */
export interface CreateMajorCapaParams {
  readonly escalationKey: string;
  readonly capaType: 'MINOR_THRESHOLD' | 'IRB_REPORTABLE' | 'EHR_SUP_FAILURE';
  readonly trialId: string | null;
  readonly siteCode: string | null;
  readonly ehrChangeId?: string | null;
  readonly anchorChangeKey?: string | null;
  readonly deviationCategory: string;
  readonly slaHours: number;
  readonly sopRef: ControlledSopRef;
  readonly triggerRefs: readonly string[];
  readonly linkedDeviationCount: number;
  readonly nowIso: string;
}

/** Structured **EHR Build Validation** gate state persisted on `clinguard.ehrGate`. */
export interface EhrGatePropertyState {
  readonly changeId: string;
  readonly tstStatus: 'PASSED' | 'FAILED' | 'NOT_RUN';
  readonly supStatus: 'PASSED' | 'FAILED' | 'NOT_RUN';
  readonly tstFailed: boolean;
  readonly promotionBlocked: boolean;
  readonly activeSupCapaKey: string | null;
  readonly latestValidationAtUtc: string;
}

/** Minimal Jira `/rest/api/3/search/jql` result item used during CAPA lookups. */
export interface JqlSearchIssue {
  id: string;
  key: string;
  fields?: {
    status?: {
      name?: string;
      statusCategory?: { key?: string; name?: string };
    };
    labels?: unknown;
  };
}

/** Escapes backslashes and double quotes for safe interpolation into double-quoted JQL string literals. */
export function escapeJqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Wraps a plain Zero-PHI string in a minimal Atlassian Document Format (ADF) v1 paragraph. */
function buildZeroPhiAdfParagraph(text: string) {
  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text }],
      },
    ],
  };
}

interface JiraIssueTypeSummary {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly subtask?: unknown;
}

/**
 * Queries creatable issue types for `projectKey` (`createmeta` first, falling back to
 * `/rest/api/3/project/:key`), returning non-subtask issue type names in site order.
 */
async function listProjectNonSubtaskIssueTypes(projectKey: string): Promise<string[]> {
  const extractNames = (items: unknown): string[] => {
    if (!Array.isArray(items)) {
      return [];
    }
    return items
      .filter((item): item is JiraIssueTypeSummary => Boolean(item && typeof item === 'object'))
      .filter((item) => item.subtask !== true && typeof item.name === 'string' && item.name.trim())
      .map((item) => (item.name as string).trim());
  };

  try {
    const metaRes = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes?maxResults=50`);
    if (metaRes.ok) {
      const metaJson = (await metaRes.json()) as { values?: unknown; issueTypes?: unknown };
      const names = extractNames(metaJson.values ?? metaJson.issueTypes);
      if (names.length > 0) {
        return names;
      }
    }
  } catch {
    // Fall back to project detail endpoint below
  }

  try {
    const projectRes = await api.asApp().requestJira(route`/rest/api/3/project/${projectKey}`);
    if (projectRes.ok) {
      const projectJson = (await projectRes.json()) as { issueTypes?: unknown };
      return extractNames(projectJson.issueTypes);
    }
  } catch {
    // Fall back to preferred name if project metadata is unreadable
  }

  return [];
}

/**
 * Resolves the Jira issue type name to use when creating a governed work item in `projectKey`:
 * prefers `preferredName` if present, otherwise falls back in order to `Task`, `Bug`, or the
 * first non-subtask issue type available in the target project.
 */
export async function resolveProjectIssueTypeName(
  projectKey: string,
  preferredName: string
): Promise<string> {
  const available = await listProjectNonSubtaskIssueTypes(projectKey);
  if (available.length === 0) {
    return preferredName;
  }

  for (const candidate of [preferredName, 'Task', 'Bug']) {
    const match = available.find((name) => name.toLowerCase() === candidate.toLowerCase());
    if (match) {
      return match;
    }
  }

  return available[0];
}

/** Executes a single JQL search request, returning `ok` + `issues` so callers can detect 400 invalid-type rejections. */
async function executeJqlSearchRequest(
  jql: string,
  fields: readonly string[] = ['status', 'labels'],
  maxResults = 5,
  actor: 'app' | 'user' = 'app'
): Promise<{ readonly ok: boolean; readonly issues: JqlSearchIssue[] }> {
  try {
    const client = actor === 'user' ? api.asUser() : api.asApp();
    const response = await client.requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jql,
        fields,
        maxResults,
      }),
    });
    if (!response.ok) {
      return { ok: false, issues: [] };
    }
    const data = (await response.json()) as { issues?: JqlSearchIssue[] };
    return { ok: true, issues: data.issues ?? [] };
  } catch {
    return { ok: false, issues: [] };
  }
}

/** Executes a bounded `api.asApp()` JQL search, returning `[]` on error. */
export async function searchJiraIssuesByJql(
  jql: string,
  maxResults = 5
): Promise<JqlSearchIssue[]> {
  const result = await executeJqlSearchRequest(jql, ['status', 'labels'], maxResults, 'app');
  return result.issues;
}

/**
 * Runs `primaryJql` and falls back to `fallbackJql` when Jira rejects `primaryJql`
 * (for example, 400 when a site does not define the custom `Major CAPA` issue type).
 */
export async function searchJiraIssuesWithFallback(params: {
  readonly primaryJql: string;
  readonly fallbackJql: string;
  readonly fields?: readonly string[];
  readonly maxResults?: number;
  readonly actor?: 'app' | 'user';
}): Promise<JqlSearchIssue[]> {
  const fields = params.fields ?? ['status', 'labels'];
  const maxResults = params.maxResults ?? 5;
  const actor = params.actor ?? 'app';
  const primary = await executeJqlSearchRequest(params.primaryJql, fields, maxResults, actor);
  if (primary.ok) {
    return primary.issues;
  }
  const fallback = await executeJqlSearchRequest(params.fallbackJql, fields, maxResults, actor);
  return fallback.issues;
}

/** Checks via Jira REST whether an issue key cached in KVS still exists in Jira. */
async function verifyIssueExistsInJira(issueKey: string): Promise<boolean> {
  try {
    const response = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}?fields=status`);
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Searches Jira for existing **Major CAPA** issues matching `escalationKey`:
 * tries `issue.property[clinguard.escalationKey]` first, then falls back to the
 * deterministic SHA-256 label (`clinguard-esc-...`) matching both native `Major CAPA`
 * issues and `clinguard-capa` fallback issues.
 */
async function searchCapasByEscalationKey(escalationKey: string): Promise<JqlSearchIssue[]> {
  const escLabel = buildEscalationJqlLabel(escalationKey);
  const projectKey = await getConfiguredJiraProjectKey();
  const escapedProject = escapeJqlString(projectKey);
  const escapedEscLabel = escapeJqlString(escLabel);

  const [propIssues, labelIssues] = await Promise.all([
    searchJiraIssuesByJql(
      `issue.property[${ESCALATION_KEY_PROPERTY}] = "${escapeJqlString(escalationKey)}"`
    ),
    searchJiraIssuesWithFallback({
      primaryJql: `project = "${escapedProject}" AND (issuetype = "${MAJOR_CAPA_ISSUE_TYPE}" OR labels = "${DEMO_CAPA_LABEL}") AND labels = "${escapedEscLabel}"`,
      fallbackJql: `project = "${escapedProject}" AND labels = "${DEMO_CAPA_LABEL}" AND labels = "${escapedEscLabel}"`,
    }),
  ]);
  return propIssues.length > 0 ? propIssues : labelIssues;
}

// -----------------------------------------------------------------------------
// Active CAPA Idempotency Resolution & Creation
// -----------------------------------------------------------------------------

/**
 * Resolves an active Major CAPA for `escalationKey` using:
 * 1. `@forge/kvs` active-CAPA pointer (verified live in Jira + `part11_ledger`)
 * 2. `issue.property[clinguard.escalationKey]` JQL lookup
 * 3. Deterministic escalation-label JQL fallback
 *
 * Per `06-grilling-capa-escalation-rules.md`, a CAPA manually transitioned to `Done`
 * without a `CAPA Closed` entry in `part11_ledger` remains active until Part 11 closure.
 */
export async function findActiveCapaByEscalationKey(
  escalationKey: string
): Promise<string | null> {
  // Tier 1: Fast-path KVS pointer check, pruning stale/deleted/closed pointers.
  const kvsKey = activeCapaKvsKey(escalationKey);
  const cachedKey = await kvs.get<string>(kvsKey);
  if (cachedKey) {
    if ((await verifyIssueExistsInJira(cachedKey)) && !(await isCapaClosedInLedger(cachedKey))) {
      return cachedKey;
    }
    await kvs.delete(kvsKey);
  }

  // Tier 2/3: Property & label JQL scan, ignoring any CAPA already closed in `part11_ledger`.
  const candidates = await searchCapasByEscalationKey(escalationKey);
  for (const issue of candidates) {
    if (await isCapaClosedInLedger(issue.key)) {
      continue;
    }
    await kvs.set(kvsKey, issue.key);
    return issue.key;
  }
  return null;
}

/**
 * Queries Jira via `clinguard.escalationKey` property and JQL fallback for any
 * existing Major CAPA (open or closed) for an IRB-Reportable natural key.
 */
export async function findAnyCapaByEscalationKey(escalationKey: string): Promise<string | null> {
  const cachedKey = await kvs.get<string>(activeCapaKvsKey(escalationKey));
  if (cachedKey && (await verifyIssueExistsInJira(cachedKey))) {
    return cachedKey;
  }

  const candidates = await searchCapasByEscalationKey(escalationKey);
  return candidates[0]?.key ?? null;
}

/** Writes a JSON value to a Jira issue property via `api.asApp()`, throwing on non-2xx responses. */
export async function setIssueProperty(
  issueKey: string,
  propertyKey: string,
  value: unknown
): Promise<void> {
  const response = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    });
  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(
      `Failed to set Jira issue property ${propertyKey} on ${issueKey}: ${response.status} ${bodyText}`
    );
  }
}

/**
 * Merges an updated `linkedDeviationCount` and `lastUpdatedAtUtc` into `clinguard.capaMeta`
 * without clobbering existing CAPA metadata fields.
 */
export async function updateCapaLinkedCount(
  capaKey: string,
  linkedDeviationCount: number,
  updatedAtUtc: string
): Promise<void> {
  let existingMeta: Record<string, unknown> = {};
  try {
    const res = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${capaKey}/properties/${CAPA_META_PROPERTY}`);
    if (res.ok) {
      const data = (await res.json()) as { value?: Record<string, unknown> };
      if (data.value && typeof data.value === 'object') {
        existingMeta = data.value;
      }
    }
  } catch {
    // Proceed with minimal metadata update
  }

  await setIssueProperty(capaKey, CAPA_META_PROPERTY, {
    ...existingMeta,
    linkedDeviationCount,
    lastUpdatedAtUtc: updatedAtUtc,
  });
}

/**
 * Creates a Zero-PHI Jira **Major CAPA** issue with deterministic labels, inline issue
 * properties, explicit `clinguard.capaMeta` / `clinguard.escalationKey` writes, and
 * `@forge/kvs` active-CAPA + simulator-cleanup tracking.
 */
export async function createMajorCapaIssue(
  params: CreateMajorCapaParams
): Promise<CreatedMajorCapa> {
  // Step 1: Resolve project & fallback issue type (`Major CAPA` -> `Task` -> `Bug` -> first non-subtask) and assemble Zero-PHI fields.
  const projectKey = await getConfiguredJiraProjectKey();
  const issueTypeName = await resolveProjectIssueTypeName(projectKey, MAJOR_CAPA_ISSUE_TYPE);
  const contextLabel =
    params.capaType === 'EHR_SUP_FAILURE'
      ? [params.ehrChangeId, params.anchorChangeKey].filter(Boolean).join(' / ') || 'HealthIT EHR'
      : [params.trialId, params.siteCode].filter(Boolean).join(' / ') || 'Clinical Ops';
  const triggerLabel =
    params.capaType === 'IRB_REPORTABLE'
      ? `IRB-Reportable Deviation (${params.triggerRefs.join(', ') || 'Immediate'})`
      : params.capaType === 'EHR_SUP_FAILURE'
        ? `SUP EHR Build Validation Failed (${params.triggerRefs.join(', ') || 'Staging Gate'})`
        : '3-in-30 Minor Deviation Threshold';
  const typeLabel =
    params.capaType === 'IRB_REPORTABLE'
      ? 'irb-reportable'
      : params.capaType === 'EHR_SUP_FAILURE'
        ? 'ehr-sup-failure'
        : 'minor-3in30';

  const summary = `[Major CAPA] ${contextLabel} — ${triggerLabel}`;
  const descriptionText =
    `Deterministic Zero-PHI Major CAPA opened for ${contextLabel} (${triggerLabel}). ` +
    `Category: ${params.deviationCategory}. Governing SOP: ${params.sopRef.sopCode} ${params.sopRef.sopVersion}. ` +
    `SLA Target: ${params.slaHours}h. Trigger refs: ${params.triggerRefs.join(', ') || 'N/A'}.`;
  const escLabel = buildEscalationJqlLabel(params.escalationKey);

  // Step 2: Create the Jira issue via `api.asApp()`, seeding `clinguard.issueRole` and `clinguard.*` properties.
  const response = await api.asApp().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        project: { key: projectKey },
        issuetype: { name: issueTypeName },
        summary,
        description: buildZeroPhiAdfParagraph(descriptionText),
        labels: [DEMO_CAPA_LABEL, typeLabel, escLabel],
      },
      properties: [
        { key: ISSUE_ROLE_PROPERTY, value: 'MAJOR_CAPA' },
        { key: ESCALATION_KEY_PROPERTY, value: params.escalationKey },
        { key: 'clinguard.capaType', value: params.capaType },
        { key: 'clinguard.trialId', value: params.trialId ?? '' },
        { key: 'clinguard.siteCode', value: params.siteCode ?? '' },
        { key: 'clinguard.ehrChangeId', value: params.ehrChangeId ?? '' },
        { key: 'clinguard.anchorChangeKey', value: params.anchorChangeKey ?? '' },
        { key: 'clinguard.slaHours', value: params.slaHours },
        { key: 'clinguard.createdAtUtc', value: params.nowIso },
      ],
    }),
  });

  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(`Failed to create Major CAPA in Jira: ${response.status} ${bodyText}`);
  }

  const created = (await response.json()) as { id?: string; key?: string };
  if (!created.key || !created.id) {
    throw new Error('Jira issue creation returned missing id or key.');
  }

  // Step 3: Persist explicit properties (ensuring `forgeMocks` and Jira match) and update KVS pointers in parallel.
  await Promise.all([
    setIssueProperty(created.key, ISSUE_ROLE_PROPERTY, 'MAJOR_CAPA'),
    setIssueProperty(created.key, ESCALATION_KEY_PROPERTY, params.escalationKey),
    setIssueProperty(created.key, CAPA_META_PROPERTY, {
      capaType: params.capaType,
      trialId: params.trialId,
      siteCode: params.siteCode,
      slaHours: params.slaHours,
      linkedDeviationCount: params.linkedDeviationCount,
      createdAtUtc: params.nowIso,
      lastUpdatedAtUtc: params.nowIso,
    }),
    kvs.set(activeCapaKvsKey(params.escalationKey), created.key),
    recordCreatedJiraCapaKey(created.key),
  ]);
  return { id: created.id, key: created.key };
}

/**
 * Verifies whether a Jira/JSM issue exists and is readable by either the active user
 * (`api.asUser()`) or app (`api.asApp()`).
 */
export async function verifyJiraIssueExists(
  issueKey: string,
  actor: 'user' | 'app' = 'app'
): Promise<boolean> {
  const trimmed = issueKey.trim();
  if (!trimmed) {
    return false;
  }
  const client = actor === 'user' ? api.asUser() : api.asApp();
  const res = await client.requestJira(route`/rest/api/3/issue/${trimmed}?fields=issuetype,summary`);
  return res.ok;
}

/**
 * Creates a Zero-PHI Jira **EHR Build Change** issue in the configured project (`CLIN`)
 * to anchor simulated `TST` / `SUP` **EHR Build Validation** checks on a real Jira key.
 * Intentionally omitted from `sim:createdJiraKeys` so `Reset Sandbox Baseline` clears
 * holds/links on it without deleting the anchor change ticket itself.
 */
export async function createAnchorEhrChangeIssue(
  changeId = 'EPIC-REL-402',
  now: Date = new Date()
): Promise<CreatedMajorCapa> {
  const projectKey = await getConfiguredJiraProjectKey();
  const issueTypeName = await resolveProjectIssueTypeName(projectKey, EHR_BUILD_CHANGE_ISSUE_TYPE);
  const nowIso = now.toISOString();
  const initialGateState: EhrGatePropertyState = {
    changeId,
    tstStatus: 'NOT_RUN',
    supStatus: 'NOT_RUN',
    tstFailed: false,
    promotionBlocked: false,
    activeSupCapaKey: null,
    latestValidationAtUtc: nowIso,
  };

  const response = await api.asApp().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        project: { key: projectKey },
        issuetype: { name: issueTypeName },
        summary: `[EHR Build Change] ${changeId} — Epic Non-Prod Configuration Release`,
        description: buildZeroPhiAdfParagraph(
          `Tracked Zero-PHI EHR Build Change for ${changeId}. Non-production TST and SUP ` +
            `validation gates and 21 CFR Part 11 Approved for Prod EHR sign-offs bind to this work item.`
        ),
        labels: [DEMO_EHR_CHANGE_LABEL],
      },
      properties: [
        { key: ISSUE_ROLE_PROPERTY, value: 'EHR_BUILD_CHANGE' },
        { key: EHR_GATE_PROPERTY, value: initialGateState },
      ],
    }),
  });

  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(
      `Failed to create EHR Build Change in Jira project ${projectKey}: ${response.status} ${bodyText}`
    );
  }

  const created = (await response.json()) as { id?: string; key?: string };
  if (!created.key || !created.id) {
    throw new Error('Jira EHR Build Change creation returned missing id or key.');
  }

  await Promise.all([
    setIssueProperty(created.key, ISSUE_ROLE_PROPERTY, 'EHR_BUILD_CHANGE'),
    setIssueProperty(created.key, EHR_GATE_PROPERTY, initialGateState),
  ]);
  return { id: created.id, key: created.key };
}

/**
 * Creates a standalone Zero-PHI **Protocol Deviation** demo ticket in the configured project
 * so Step 2 (`testPatientDataLock`) can run independently when Step 1 has not opened a CAPA.
 * Labeled `clinguard-demo-lock` and tracked in `sim:createdJiraKeys` for Reset Demo cleanup.
 */
export async function createStandaloneLockDemoIssue(): Promise<CreatedMajorCapa> {
  const projectKey = await getConfiguredJiraProjectKey();
  const issueTypeName = await resolveProjectIssueTypeName(projectKey, PROTOCOL_DEVIATION_ISSUE_TYPE);

  const response = await api.asApp().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        project: { key: projectKey },
        issuetype: { name: issueTypeName },
        summary: '[Demo] Patient-Data Lock Test Ticket',
        description: buildZeroPhiAdfParagraph(
          'Standalone demo ticket created by the Guided Walkthrough so Patient-Data Lock ' +
            'can be tested independently without running Step 1 first.'
        ),
        labels: [DEMO_LOCK_TEST_LABEL, PROTOCOL_DEVIATION_LABEL],
      },
      properties: [{ key: ISSUE_ROLE_PROPERTY, value: 'PROTOCOL_DEVIATION' }],
    }),
  });

  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(
      `Failed to create standalone demo lock ticket in Jira project ${projectKey}: ${response.status} ${bodyText}`
    );
  }

  const created = (await response.json()) as { id?: string; key?: string };
  if (!created.key || !created.id) {
    throw new Error('Standalone demo lock ticket creation returned missing id or key.');
  }

  await Promise.all([
    setIssueProperty(created.key, ISSUE_ROLE_PROPERTY, 'PROTOCOL_DEVIATION'),
    recordCreatedJiraCapaKey(created.key),
  ]);
  return { id: created.id, key: created.key };
}

/**
 * Ensures the configured `sim:anchorChangeKey` points to an existing Jira issue.
 * If it already exists (e.g., an admin-configured Jira/JSM key or pre-seeded test issue),
 * returns it unchanged; otherwise creates a real **EHR Build Change** issue in `CLIN`.
 */
export async function ensureAnchorEhrChangeIssueExists(
  currentAnchorKey: string,
  changeId = 'EPIC-REL-402'
): Promise<{ readonly issueKey: string; readonly created: boolean }> {
  const trimmed = currentAnchorKey.trim();
  if (trimmed && (await verifyJiraIssueExists(trimmed, 'app'))) {
    return { issueKey: trimmed, created: false };
  }

  const created = await createAnchorEhrChangeIssue(changeId);
  return { issueKey: created.key, created: true };
}

// -----------------------------------------------------------------------------
// Issue Links, EHR Gate Sync & Controlled SOP Remote Links
// -----------------------------------------------------------------------------

/** Creates a Jira issue link (default `Relates`) from a triggering issue to `capaKey`. */
export async function linkIssueToCapa(
  triggerIssueKey: string,
  capaKey: string,
  linkTypeName = 'Relates'
): Promise<void> {
  const response = await api.asApp().requestJira(route`/rest/api/3/issueLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: { name: linkTypeName },
      inwardIssue: { key: capaKey },
      outwardIssue: { key: triggerIssueKey },
    }),
  });

  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(
      `Failed to link Jira issue ${triggerIssueKey} -> ${capaKey}: ${response.status} ${bodyText}`
    );
  }
}

/**
 * Creates a Jira `Blocks` link where `capaKey` blocks `anchorChangeKey`
 * (`outwardIssue` = blocker CAPA, `inwardIssue` = blocked EHR Build Change).
 */
export async function linkBlockingCapaToEhrChange(
  capaKey: string,
  anchorChangeKey: string
): Promise<boolean> {
  const issueRes = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${anchorChangeKey}?fields=issuelinks`);
  if (!issueRes.ok) {
    return false;
  }

  // Avoid duplicate `Blocks` links by inspecting existing issue links first.
  const issueData = (await issueRes.json()) as {
    fields?: {
      issuelinks?: Array<{
        type?: { name?: string };
        outwardIssue?: { key?: string };
        inwardIssue?: { key?: string };
      }>;
    };
  };
  const existingLinks = Array.isArray(issueData.fields?.issuelinks)
    ? issueData.fields!.issuelinks
    : [];
  const alreadyLinked = existingLinks.some(
    (link) =>
      link.type?.name === 'Blocks' &&
      (link.outwardIssue?.key === capaKey || link.inwardIssue?.key === capaKey)
  );
  if (alreadyLinked) {
    return true;
  }

  // Secondary check against `clinguard.ehrGate.activeSupCapaKey` in case `issuelinks` expansion lags.
  try {
    const propRes = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${anchorChangeKey}/properties/${EHR_GATE_PROPERTY}`);
    if (propRes.ok) {
      const propData = (await propRes.json()) as { value?: Partial<EhrGatePropertyState> };
      if (propData.value?.activeSupCapaKey === capaKey) {
        return true;
      }
    }
  } catch {
    // Property absent; proceed to create Blocks link
  }

  const response = await api.asApp().requestJira(route`/rest/api/3/issueLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: { name: 'Blocks' },
      outwardIssue: { key: capaKey },
      inwardIssue: { key: anchorChangeKey },
    }),
  });

  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(
      `Failed to create Blocks link ${capaKey} -> ${anchorChangeKey}: ${response.status} ${bodyText}`
    );
  }
  return true;
}

/**
 * Updates `tst-failed` / `promotion-blocked` labels and `clinguard.ehrGate` property
 * on the linked Jira/JSM `EHR Build Change` issue when present in Jira.
 */
export async function syncEhrChangeGateState(params: {
  readonly anchorChangeKey: string;
  readonly changeId: string;
  readonly tstStatus?: 'PASSED' | 'FAILED';
  readonly supStatus?: 'PASSED' | 'FAILED';
  readonly tstFailed?: boolean;
  readonly promotionBlocked?: boolean;
  readonly activeSupCapaKey?: string | null;
  readonly addLabels?: readonly string[];
  readonly removeLabels?: readonly string[];
  readonly occurredAtUtc: string;
}): Promise<{ readonly issueFound: boolean; readonly hadTstFailed: boolean }> {
  const issueRes = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${params.anchorChangeKey}?fields=labels`);
  if (!issueRes.ok) {
    return { issueFound: false, hadTstFailed: false };
  }

  const issueData = (await issueRes.json()) as { fields?: { labels?: unknown } };
  const currentLabels = Array.isArray(issueData.fields?.labels)
    ? issueData.fields!.labels.filter((l): l is string => typeof l === 'string')
    : [];

  // Load any prior `clinguard.ehrGate` property so TST and SUP fields are preserved across independent runs.
  let existingGate: Partial<EhrGatePropertyState> = {};
  try {
    const propRes = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${params.anchorChangeKey}/properties/${EHR_GATE_PROPERTY}`);
    if (propRes.ok) {
      const propData = (await propRes.json()) as { value?: Partial<EhrGatePropertyState> };
      if (propData.value && typeof propData.value === 'object') {
        existingGate = propData.value;
      }
    }
  } catch {
    // Property absent on first EHR validation event
  }

  const hadTstFailed =
    currentLabels.includes('tst-failed') || Boolean(existingGate.tstFailed);

  // Compute the updated label set without touching unrelated Jira labels.
  const removeSet = new Set(params.removeLabels ?? []);
  const nextLabels = currentLabels.filter((l) => !removeSet.has(l));
  for (const label of params.addLabels ?? []) {
    if (!nextLabels.includes(label)) {
      nextLabels.push(label);
    }
  }

  const labelsChanged =
    nextLabels.length !== currentLabels.length ||
    nextLabels.some((label, idx) => currentLabels[idx] !== label);

  if (labelsChanged) {
    await putIssueLabels(params.anchorChangeKey, nextLabels);
  }

  // Merge updated gate fields with prior state (`activeSupCapaKey: null` explicitly clears the hold).
  const nextGateState: EhrGatePropertyState = {
    changeId: params.changeId,
    tstStatus: params.tstStatus ?? existingGate.tstStatus ?? 'NOT_RUN',
    supStatus: params.supStatus ?? existingGate.supStatus ?? 'NOT_RUN',
    tstFailed: params.tstFailed ?? existingGate.tstFailed ?? nextLabels.includes('tst-failed'),
    promotionBlocked:
      params.promotionBlocked ??
      existingGate.promotionBlocked ??
      nextLabels.includes('promotion-blocked'),
    activeSupCapaKey:
      params.activeSupCapaKey !== undefined
        ? params.activeSupCapaKey
        : (existingGate.activeSupCapaKey ?? null),
    latestValidationAtUtc: params.occurredAtUtc,
  };

  await setIssueProperty(params.anchorChangeKey, EHR_GATE_PROPERTY, nextGateState);
  return { issueFound: true, hadTstFailed };
}

/** Looks up the Jira site base URL via `/rest/api/3/serverInfo` to build absolute Jira/Confluence links. */
export async function resolveAtlassianBaseUrl(): Promise<string> {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/serverInfo`);
    if (res.ok) {
      const data = (await res.json()) as { baseUrl?: string };
      if (typeof data.baseUrl === 'string' && data.baseUrl.startsWith('http')) {
        return data.baseUrl.replace(/\/+$/, '');
      }
    }
  } catch {
    // Fall back to relative URL normalization below
  }
  return '';
}

/** Builds a clickable Jira issue URL (`/browse/<key>` or `<baseUrl>/browse/<key>`). */
export function buildJiraIssueUrl(issueKey: string, baseUrl?: string | null): string {
  const cleanBase = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  const encodedKey = encodeURIComponent(issueKey.trim());
  return cleanBase ? `${cleanBase}/browse/${encodedKey}` : `/browse/${encodedKey}`;
}

/**
 * Posts a plain-text comment onto a Jira issue using the active user's context (`api.asUser()`)
 * and returns the created comment ID plus its ADF body.
 *
 * Note: Under Forge `filter.ignoreSelf: true`, app-originated mutations are tagged
 * `selfGenerated: true` for both `api.asApp()` and `api.asUser()` calls, so callers that need
 * immediate Safe-Harbor scanning must invoke `jiraIssueTrigger` directly with the returned body.
 */
export async function postUserJiraComment(
  issueKey: string,
  commentText: string
): Promise<{ readonly id: string; readonly body: ReturnType<typeof buildZeroPhiAdfParagraph> }> {
  const adfBody = buildZeroPhiAdfParagraph(commentText);
  const response = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: adfBody,
      }),
    });

  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(
      `Failed to post Jira comment on ${issueKey}: ${response.status} ${bodyText}`
    );
  }

  const created = (await response.json()) as { id?: string; body?: unknown };
  return {
    id: typeof created.id === 'string' ? created.id : '',
    body: (created.body as ReturnType<typeof buildZeroPhiAdfParagraph> | undefined) ?? adfBody,
  };
}

/** Builds the canonical Jira Remote Issue Link `globalId` used to deduplicate **Controlled SOP** links. */
export function buildControlledSopGlobalId(sopRef: Pick<ControlledSopRef, 'sopCode' | 'sopVersion'>): string {
  return `clinguard:sop:${sopRef.sopCode}:${sopRef.sopVersion}`;
}

/** Builds the canonical absolute URL for a **Controlled SOP** Jira Remote Issue Link. */
export function buildControlledSopRemoteLinkUrl(relativeUrl: string, baseUrl: string): string {
  if (/^https?:\/\//i.test(relativeUrl)) {
    return relativeUrl;
  }
  const normalizedPath = relativeUrl.startsWith('/') ? relativeUrl : `/${relativeUrl}`;
  return baseUrl ? `${baseUrl}${normalizedPath}` : `https://atlassian.net${normalizedPath}`;
}

/**
 * Attaches a Jira Remote Issue Link pointing to the governing Confluence **Controlled SOP**,
 * using a stable `globalId` (`clinguard:sop:<code>:<version>`) so Jira deduplicates updates.
 * Per ADR-0003, Teamwork Graph indexes this link for Confluence-to-Jira traceability.
 */
export async function attachControlledSopRemoteLink(
  capaKey: string,
  sopRef: ControlledSopRef
): Promise<void> {
  const isAbsolute = /^https?:\/\//i.test(sopRef.relativeUrl);
  const baseUrl = isAbsolute ? '' : await resolveAtlassianBaseUrl();
  const url = buildControlledSopRemoteLinkUrl(sopRef.relativeUrl, baseUrl);

  const response = await api.asApp().requestJira(route`/rest/api/3/issue/${capaKey}/remotelink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      globalId: buildControlledSopGlobalId(sopRef),
      relationship: 'governed by Controlled SOP',
      object: {
        url,
        title: `${sopRef.sopCode} ${sopRef.sopVersion} — ${sopRef.title}`,
        summary: 'Authoritative Confluence Controlled SOP governing this Major CAPA.',
      },
    }),
  });

  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(
      `Failed to attach Controlled SOP remote link on ${capaKey}: ${response.status} ${bodyText}`
    );
  }
}

// -----------------------------------------------------------------------------
// Part 11 CAPA Closure Sync
// -----------------------------------------------------------------------------

/**
 * Executes authoritative Jira post-closure sync when `CAPA Closed` is recorded in
 * `part11_ledger`: transitions the Major CAPA to `Done`, clears `sla-overdue` and
 * unsigned-closure labels, clears the KVS active-CAPA pointer, and lifts `promotion-blocked`
 * on linked `EHR Build Change` issues.
 */
export async function syncCapaClosedInJira(params: {
  readonly capaKey: string;
  readonly linkedEhrKeys: readonly string[];
  readonly signedAtUtc: string;
}): Promise<void> {
  const { capaKey } = params;
  const issueRes = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${capaKey}?fields=status,labels`);
  if (!issueRes.ok) {
    const bodyText = await issueRes.text();
    throw new Error(
      `Failed to load Major CAPA ${capaKey} for CAPA Closed sync: ${issueRes.status} ${bodyText}`
    );
  }

  // Step 1: Transition the Major CAPA to `Done` if it is not already there.
  const issueData = (await issueRes.json()) as {
    fields?: { status?: { name?: string }; labels?: unknown };
  };
  const currentStatus = issueData.fields?.status?.name ?? '';
  if (currentStatus.toLowerCase() !== 'done') {
    const transRes = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${capaKey}/transitions`);
    if (!transRes.ok) {
      const bodyText = await transRes.text();
      throw new Error(
        `Failed to fetch transitions for ${capaKey}: ${transRes.status} ${bodyText}`
      );
    }
    const transData = (await transRes.json()) as {
      transitions?: Array<{
        id?: string;
        name?: string;
        to?: { name?: string; statusCategory?: { key?: string } };
      }>;
    };
    const doneTransition = (transData.transitions ?? []).find(
      (t) =>
        t.to?.name?.toLowerCase() === 'done' ||
        t.name?.toLowerCase() === 'done' ||
        t.to?.statusCategory?.key === 'done'
    );
    if (!doneTransition?.id) {
      throw new Error(`No Done transition available on Major CAPA ${capaKey}.`);
    }
    const applyRes = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${capaKey}/transitions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transition: { id: doneTransition.id } }),
      });
    if (!applyRes.ok) {
      const bodyText = await applyRes.text();
      throw new Error(
        `Failed to transition ${capaKey} to Done: ${applyRes.status} ${bodyText}`
      );
    }
  }

  // Step 2: Strip overdue and unsigned-closure labels now that Part 11 closure is recorded.
  const currentLabels = Array.isArray(issueData.fields?.labels)
    ? issueData.fields!.labels.filter((l): l is string => typeof l === 'string')
    : [];
  const nextLabels = filterOutLabels(currentLabels, [SLA_OVERDUE_LABEL, ...UNSIGNED_CLOSURE_LABELS]);
  if (nextLabels.length !== currentLabels.length) {
    await putIssueLabels(capaKey, nextLabels);
  }

  // Step 3: Deactivate `clinguard.unsignedClosure` and `clinguard.slaBreach` audit properties with closure timestamp.
  const [existingUnsigned, existingSlaBreach] = await Promise.all([
    readIssuePropertyValue<Record<string, unknown>>(capaKey, UNSIGNED_CLOSURE_PROPERTY),
    readIssuePropertyValue<Record<string, unknown>>(capaKey, SLA_BREACH_PROPERTY),
  ]);
  if (existingUnsigned && existingUnsigned.active === true) {
    await setIssueProperty(capaKey, UNSIGNED_CLOSURE_PROPERTY, {
      ...existingUnsigned,
      active: false,
      clearedAtUtc: params.signedAtUtc,
    });
  }
  if (existingSlaBreach && existingSlaBreach.overdue === true) {
    await setIssueProperty(capaKey, SLA_BREACH_PROPERTY, {
      ...existingSlaBreach,
      overdue: false,
      clearedAtUtc: params.signedAtUtc,
    });
  }

  // Step 4: Delete the KVS active-CAPA pointer so future deviations open a fresh CAPA if needed.
  try {
    const propRes = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${capaKey}/properties/${ESCALATION_KEY_PROPERTY}`);
    if (propRes.ok) {
      const propData = (await propRes.json()) as { value?: unknown };
      if (typeof propData.value === 'string' && propData.value.trim()) {
        await kvs.delete(activeCapaKvsKey(propData.value.trim()));
      }
    }
  } catch {
    // Property optional on manually created Major CAPAs
  }

  // Step 5: Release `promotion-blocked` holds on every linked `EHR Build Change` issue.
  for (const ehrKey of params.linkedEhrKeys) {
    let changeId = ehrKey;
    try {
      const gateRes = await api
        .asApp()
        .requestJira(route`/rest/api/3/issue/${ehrKey}/properties/${EHR_GATE_PROPERTY}`);
      if (gateRes.ok) {
        const gateData = (await gateRes.json()) as { value?: Partial<EhrGatePropertyState> };
        if (typeof gateData.value?.changeId === 'string' && gateData.value.changeId.trim()) {
          changeId = gateData.value.changeId.trim();
        }
      }
    } catch {
      // Fall back to issue key as changeId if property absent
    }

    await syncEhrChangeGateState({
      anchorChangeKey: ehrKey,
      changeId,
      promotionBlocked: false,
      activeSupCapaKey: null,
      removeLabels: ['promotion-blocked'],
      occurredAtUtc: params.signedAtUtc,
    });
  }
}

// -----------------------------------------------------------------------------
// Generic Issue Property, Label & Sandbox Reset Helpers
// -----------------------------------------------------------------------------

/** Structure persisted under `clinguard.unsignedClosure` when a CAPA moves to `Done` unsigned. */
export interface UnsignedClosurePropertyState {
  readonly status: 'CAPA Pending Sign-Off';
  readonly active: boolean;
  readonly detectedAtUtc: string;
}

/** Reads a Jira issue property via `api.asApp()`, returning `null` if absent or unreadable. */
export async function readIssuePropertyValue<T = unknown>(
  issueKey: string,
  propertyKey: string
): Promise<T | null> {
  try {
    const res = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`);
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as { value?: T };
    return data.value ?? null;
  } catch {
    return null;
  }
}

/** Overwrites `fields.labels` on a Jira issue and throws on non-2xx responses. */
async function putIssueLabels(issueKey: string, nextLabels: readonly string[]): Promise<void> {
  const updateRes = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { labels: nextLabels } }),
  });
  if (!updateRes.ok) {
    const bodyText = await updateRes.text();
    throw new Error(`Failed to update labels on ${issueKey}: ${updateRes.status} ${bodyText}`);
  }
}

/** Case-insensitively strips `labelsToRemove` from `currentLabels` while preserving order. */
function filterOutLabels(
  currentLabels: readonly string[],
  labelsToRemove: readonly string[]
): string[] {
  const removeSet = new Set(labelsToRemove.map((l) => l.toLowerCase()));
  return currentLabels.filter((l) => !removeSet.has(l.toLowerCase()));
}

/**
 * Performs a read-modify-write label mutation (`add` and/or `remove`) on a Jira issue,
 * skipping the `PUT` call when the resulting label list is unchanged.
 */
async function mutateIssueLabels(
  issueKey: string,
  options: { readonly add?: readonly string[]; readonly remove?: readonly string[] }
): Promise<string[]> {
  const issueRes = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=labels`);
  if (!issueRes.ok) {
    const bodyText = await issueRes.text();
    throw new Error(`Failed to read labels for ${issueKey}: ${issueRes.status} ${bodyText}`);
  }
  const data = (await issueRes.json()) as { fields?: { labels?: unknown } };
  const currentLabels = Array.isArray(data.fields?.labels)
    ? data.fields!.labels.filter((l): l is string => typeof l === 'string')
    : [];
  const nextLabels = filterOutLabels(currentLabels, options.remove ?? []);
  for (const label of options.add ?? []) {
    if (!nextLabels.some((existing) => existing.toLowerCase() === label.toLowerCase())) {
      nextLabels.push(label);
    }
  }
  const changed =
    nextLabels.length !== currentLabels.length ||
    nextLabels.some((label, idx) => currentLabels[idx] !== label);
  if (changed) {
    await putIssueLabels(issueKey, nextLabels);
  }
  return nextLabels;
}

/** Adds one or more labels to a Jira issue idempotently (case-insensitive deduplication). */
export async function addIssueLabels(
  issueKey: string,
  labelsToAdd: readonly string[]
): Promise<string[]> {
  return mutateIssueLabels(issueKey, { add: labelsToAdd });
}

/** Removes one or more labels from a Jira issue idempotently (case-insensitive matching). */
export async function removeIssueLabels(
  issueKey: string,
  labelsToRemove: readonly string[]
): Promise<string[]> {
  return mutateIssueLabels(issueKey, { remove: labelsToRemove });
}

/** Deletes a Jira issue property, treating `404 Not Found` as already clean. */
async function deleteIssuePropertyIfPresent(
  issueKey: string,
  propertyKey: string
): Promise<void> {
  const res = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`, {
      method: 'DELETE',
    });
  if (!res.ok && res.status !== 404) {
    const bodyText = await res.text();
    throw new Error(
      `Failed to delete Jira issue property ${propertyKey} on ${issueKey}: ${res.status} ${bodyText}`
    );
  }
}

/** Bulk-deletes KVS active-CAPA pointer entries for the supplied escalation keys. */
export async function clearActiveCapaPointers(escalationKeys: readonly string[]): Promise<void> {
  await Promise.all(escalationKeys.map((key) => kvs.delete(activeCapaKvsKey(key))));
}

/** Deletes a Jira issue (`deleteSubtasks=true`), ignoring 404s, and clears any active CAPA pointer. */
async function deleteDemoJiraIssue(issueKey: string): Promise<void> {
  const escKey = await readIssuePropertyValue<string>(issueKey, ESCALATION_KEY_PROPERTY);
  if (typeof escKey === 'string' && escKey.trim()) {
    await kvs.delete(activeCapaKvsKey(escKey.trim()));
  }

  const deleteRes = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}?deleteSubtasks=true`, {
      method: 'DELETE',
    });
  if (!deleteRes.ok && deleteRes.status !== 404) {
    const bodyText = await deleteRes.text();
    throw new Error(`Failed to delete demo Jira issue ${issueKey}: ${deleteRes.status} ${bodyText}`);
  }
}

/**
 * Cleans up simulator-created `Major CAPA` issues (`sim:createdJiraKeys` plus any
 * `clinguard-capa` issues in the configured project), deletes demo `EHR Build Change`
 * issues (`clinguard-ehr-change`), and clears `tst-failed`, `promotion-blocked`,
 * `clinguard.ehrGate`, and `Blocks` issue links on a preserved custom `sim:anchorChangeKey`.
 */
export async function cleanupDemoCapasAndAnchorHolds(params: {
  readonly createdJiraKeys: readonly string[];
  readonly anchorChangeKey: string;
  readonly fallbackEscalationKeys?: readonly string[];
}): Promise<{
  readonly cleanedJiraKeys: string[];
  readonly deletedDemoEhrKeys: string[];
  readonly clearedAnchorChangeKey: string | null;
  readonly anchorWasDeleted: boolean;
  readonly anchorMissingInJira: boolean;
  readonly clearedBlocksLinksCount: number;
}> {
  const projectKey = await getConfiguredJiraProjectKey();
  const escapedProjectKey = escapeJqlString(projectKey);
  const cleanedJiraKeys: string[] = [];
  const deletedKeySet = new Set<string>();

  // Step 1: Delete tracked simulator-created Major CAPAs first (preserving deterministic order).
  for (const rawKey of params.createdJiraKeys) {
    const capaKey = rawKey.trim();
    if (!capaKey || deletedKeySet.has(capaKey)) {
      continue;
    }

    await deleteDemoJiraIssue(capaKey);
    deletedKeySet.add(capaKey);
    cleanedJiraKeys.push(capaKey);
  }

  // Also catch any untracked demo Major CAPA or standalone Step 2 lock test issues left in the configured Jira project.
  const leftoverCapas = await searchJiraIssuesByJql(
    `project = "${escapedProjectKey}" AND labels = "${DEMO_CAPA_LABEL}"`,
    50
  );
  const leftoverDemoLocks = await searchJiraIssuesByJql(
    `project = "${escapedProjectKey}" AND labels = "${DEMO_LOCK_TEST_LABEL}"`,
    50
  );
  for (const issue of [...leftoverCapas, ...leftoverDemoLocks]) {
    const capaKey = issue.key?.trim();
    if (!capaKey || deletedKeySet.has(capaKey)) {
      continue;
    }
    await deleteDemoJiraIssue(capaKey);
    deletedKeySet.add(capaKey);
    cleanedJiraKeys.push(capaKey);
  }

  // Step 2: Clear any fallback KVS active-CAPA pointers whose issues may already have been deleted.
  if (params.fallbackEscalationKeys?.length) {
    await clearActiveCapaPointers(params.fallbackEscalationKeys);
  }

  let clearedAnchorChangeKey: string | null = null;
  let anchorMissingInJira = false;
  let clearedBlocksLinksCount = 0;

  // Step 3: Collect demo EHR Build Change issues (`clinguard-ehr-change`) for deletion,
  // or strip demo validation holds/links when the anchor is a preserved custom Jira/JSM issue.
  const demoEhrIssues = await searchJiraIssuesByJql(
    `project = "${escapedProjectKey}" AND labels = "${DEMO_EHR_CHANGE_LABEL}"`,
    50
  );
  const demoEhrKeysToDelete = new Set<string>(
    demoEhrIssues
      .map((issue) => issue.key?.trim())
      .filter((key): key is string => Boolean(key))
  );

  const anchorKey = params.anchorChangeKey.trim();
  if (anchorKey && !deletedKeySet.has(anchorKey)) {
    const issueRes = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${anchorKey}?fields=labels,issuelinks`);
    if (issueRes.ok) {
      const data = (await issueRes.json()) as {
        fields?: {
          labels?: unknown;
          issuelinks?: Array<{
            id?: string;
            type?: { name?: string };
          }>;
        };
      };

      const currentLabels = Array.isArray(data.fields?.labels)
        ? data.fields!.labels.filter((l): l is string => typeof l === 'string')
        : [];

      if (currentLabels.includes(DEMO_EHR_CHANGE_LABEL)) {
        demoEhrKeysToDelete.add(anchorKey);
      } else {
        clearedAnchorChangeKey = anchorKey;
        const nextLabels = filterOutLabels(currentLabels, ['tst-failed', 'promotion-blocked']);
        if (nextLabels.length !== currentLabels.length) {
          await putIssueLabels(anchorKey, nextLabels);
        }

        await deleteIssuePropertyIfPresent(anchorKey, EHR_GATE_PROPERTY);

        const links = Array.isArray(data.fields?.issuelinks) ? data.fields!.issuelinks : [];
        for (const link of links) {
          if (link.type?.name !== 'Blocks' || !link.id) {
            continue;
          }
          const delLinkRes = await api
            .asApp()
            .requestJira(route`/rest/api/3/issueLink/${link.id}`, {
              method: 'DELETE',
            });
          if (!delLinkRes.ok && delLinkRes.status !== 404) {
            const bodyText = await delLinkRes.text();
            throw new Error(
              `Failed to delete Blocks link ${link.id} on ${anchorKey}: ${delLinkRes.status} ${bodyText}`
            );
          }
          clearedBlocksLinksCount += 1;
        }
      }
    } else if (issueRes.status === 404) {
      anchorMissingInJira = true;
    }
  }

  const deletedDemoEhrKeys: string[] = [];
  for (const ehrKey of demoEhrKeysToDelete) {
    if (deletedKeySet.has(ehrKey)) {
      continue;
    }
    await deleteDemoJiraIssue(ehrKey);
    deletedKeySet.add(ehrKey);
    deletedDemoEhrKeys.push(ehrKey);
  }

  return {
    cleanedJiraKeys,
    deletedDemoEhrKeys,
    clearedAnchorChangeKey,
    anchorWasDeleted: Boolean(anchorKey && deletedKeySet.has(anchorKey)),
    anchorMissingInJira,
    clearedBlocksLinksCount,
  };
}

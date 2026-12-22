/**
 * Jira issue lifecycle trigger handler (`avi:jira:created:issue`, `avi:jira:updated:issue`,
 * `avi:jira:commented:issue`), wired in `manifest.yml` (`jira-issue-events`, `ignoreSelf: true`).
 *
 * Architecture & Callers:
 * - Runs Safe-Harbor PHI inspection first on every supported issue/comment event and triggers
 *   in-place **Quarantine** (`applyJiraQuarantine`) before any escalation logic runs.
 * - Detects unauthorized manual `Done` transitions on **Major CAPA** issues without a
 *   21 CFR Part 11 `CAPA Closed` **Electronic Signature** (`handleMajorCapaUpdate`).
 * - Enqueues eligible manual **Protocol Deviation** issues onto `escalation-queue` without
 *   auto-creating Jira issues for clean external **Deviation Event** records (ADR-0003).
 * - `part11LedgerConsumer.ts` also calls `enqueueJiraDeviationIfEligible` after a
 *   `Quarantine Cleared` **Electronic Signature** restores a **Protocol Deviation** to eligibility.
 */
import api, { route } from '@forge/api';
import { Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import { isCapaClosedInLedger } from '../db/part11LedgerRepo';
import { emitZeroPhiDigest } from '../digests/digestPublisher';
import {
  buildEscalationKey,
  normalizeDeviationSeverity,
  normalizeNonEmptyString,
  type ClinicalDeviationSeverity,
} from '../escalation/escalationPolicy';
import {
  addIssueLabels,
  CAPA_META_PROPERTY,
  ISSUE_ROLE_PROPERTY,
  readIssuePropertyValue,
  removeIssueLabels,
  setIssueProperty,
  UNSIGNED_CLOSURE_LABELS,
  UNSIGNED_CLOSURE_PENDING_LABEL,
  UNSIGNED_CLOSURE_PROPERTY,
  type UnsignedClosurePropertyState,
} from '../escalation/jiraEscalationClient';
import {
  resolveGovernedIssueType,
  type Part11SupportedIssueType,
} from '../part11/signingPolicy';
import {
  applyJiraQuarantine,
  extractCustomFieldsForScrub,
  getAllowlistedCustomFields,
  QUARANTINED_LABEL,
  QUARANTINED_PROPERTY,
} from '../privacy/jiraQuarantineClient';
import { scrubJiraPayload, scrubText } from '../privacy/safeHarborScrubber';
import {
  ESCALATION_QUEUE_KEY,
  type EscalationQueueMessage,
} from '../simulator/ingestionPipeline';

// -----------------------------------------------------------------------------
// Configuration & Trigger Contracts
// -----------------------------------------------------------------------------

/** `@forge/kvs` key caching custom Jira field IDs configured by admins or auto-discovered. */
export const JIRA_FIELD_MAP_KVS_KEY = 'config:jira-field-map';

/** Mapping from ClinGuard domain attributes to Jira custom field IDs (e.g. `customfield_10042`). */
export interface JiraFieldMap {
  readonly trialIdField?: string;
  readonly siteCodeField?: string;
  readonly severityField?: string;
  readonly categoryField?: string;
  readonly subjectTokenField?: string;
}

/** Event payload delivered by Forge Jira issue/comment triggers. */
export interface JiraTriggerEvent {
  readonly eventType?: string;
  readonly customFieldsStatus?: 'INCLUDED' | 'OMITTED' | string;
  readonly issue?: {
    readonly id?: string;
    readonly key?: string;
    readonly fields?: Record<string, unknown>;
  };
  readonly comment?: {
    readonly id?: string;
    readonly body?: unknown;
  };
}

/** Structured outcome returned by `jiraIssueTrigger` and `enqueueJiraDeviationIfEligible` for telemetry and tests. */
export interface JiraTriggerResult {
  readonly ok: boolean;
  readonly action:
    | 'IGNORED_EVENT_TYPE'
    | 'IGNORED_ISSUE_TYPE'
    | 'SKIPPED_QUARANTINED'
    | 'SKIPPED_MISSING_FIELDS'
    | 'QUARANTINED_PHI'
    | 'CLEAN_COMMENT_NOOP'
    | 'ENQUEUED'
    | 'CAPA_UNSIGNED_CLOSURE_FLAGGED'
    | 'CAPA_UNSIGNED_CLOSURE_ALREADY_FLAGGED'
    | 'CAPA_UNSIGNED_CLOSURE_CLEARED'
    | 'IGNORED_NON_DONE_CAPA'
    | 'CAPA_CLOSED_VERIFIED';
  readonly issueKey?: string;
  readonly concurrencyKey?: string;
  readonly jobId?: string;
  readonly auditLogId?: string;
  readonly matchedRuleIds?: readonly string[];
  readonly fieldLocations?: readonly string[];
}

/** Minimal Jira `/rest/api/3/field` entry used when auto-discovering custom field IDs by display name. */
interface JiraFieldDef {
  id?: string;
  key?: string;
  name?: string;
}

// -----------------------------------------------------------------------------
// Jira Field Extraction & Hydration Helpers
// -----------------------------------------------------------------------------

/** Normalizes string or Jira option-object fields (`value` / `name` / `key`) into a trimmed string. */
function extractScalarField(value: unknown): string | null {
  if (typeof value === 'string') {
    return normalizeNonEmptyString(value);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return (
      normalizeNonEmptyString(obj.value) ??
      normalizeNonEmptyString(obj.name) ??
      normalizeNonEmptyString(obj.key)
    );
  }
  return null;
}

/** Reads a configured custom field first, falling back to the unmapped synthetic field key used in fixtures. */
function readIssueField(
  fields: Record<string, unknown>,
  mappedKey: string | undefined,
  fallbackKey: string
): string | null {
  return (mappedKey ? extractScalarField(fields[mappedKey]) : null) ?? extractScalarField(fields[fallbackKey]);
}

/**
 * Resolves the Jira custom-field mapping from `@forge/kvs`, falling back to
 * `/rest/api/3/field` name discovery when the cached mapping is absent or partial.
 */
async function resolveJiraFieldMap(): Promise<JiraFieldMap> {
  // Fast-path when both required threshold-partitioning fields are already cached in KVS.
  const cached = await kvs.get<JiraFieldMap>(JIRA_FIELD_MAP_KVS_KEY);
  if (cached && typeof cached === 'object' && cached.trialIdField && cached.siteCodeField) {
    return cached;
  }

  // Query Jira field metadata as app when cache is cold; swallow errors so fallback keys still work.
  let fieldDefs: JiraFieldDef[] = [];
  try {
    const response = await api.asApp().requestJira(route`/rest/api/3/field`);
    if (response.ok) {
      const parsed = (await response.json()) as unknown;
      if (Array.isArray(parsed)) {
        fieldDefs = parsed as JiraFieldDef[];
      }
    }
  } catch {
    // Fall back to direct property names if field metadata is unavailable
  }

  // Match case-insensitively against standard ClinGuard custom field display names.
  const findByName = (candidates: readonly string[]): string | undefined => {
    const lowerSet = new Set(candidates.map((c) => c.toLowerCase()));
    const match = fieldDefs.find(
      (f) => typeof f.name === 'string' && lowerSet.has(f.name.trim().toLowerCase())
    );
    return match?.id ?? match?.key;
  };

  return {
    trialIdField: cached?.trialIdField ?? findByName(['Trial ID', 'Study ID']),
    siteCodeField: cached?.siteCodeField ?? findByName(['Site Code']),
    severityField: cached?.severityField ?? findByName(['Deviation Severity', 'Severity']),
    categoryField: cached?.categoryField ?? findByName(['Deviation Category', 'Category']),
    subjectTokenField:
      cached?.subjectTokenField ?? findByName(['Subject Pseudonym Token', 'Subject Token']),
  };
}

/**
 * Ensures full issue `fields` are available when Forge omits custom fields (`customFieldsStatus === 'OMITTED'`)
 * or delivers a minimal issue envelope on `avi:jira:commented:issue`.
 */
async function hydrateIssueIfNeeded(
  event: JiraTriggerEvent
): Promise<{ id: string; key: string; fields: Record<string, unknown> } | null> {
  const issueKey = normalizeNonEmptyString(event.issue?.key);
  if (!issueKey) {
    return null;
  }

  const baseId = normalizeNonEmptyString(event.issue?.id) ?? issueKey;
  const baseFields = (event.issue?.fields as Record<string, unknown> | undefined) ?? {};
  const missingCoreOnComment =
    event.eventType === 'avi:jira:commented:issue' &&
    (baseFields.summary === undefined || baseFields.issuetype === undefined);

  // Skip the extra REST round-trip when the event payload already carries all required fields.
  if (event.customFieldsStatus !== 'OMITTED' && !missingCoreOnComment) {
    return { id: baseId, key: issueKey, fields: baseFields };
  }

  const response = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`);
  if (!response.ok) {
    return { id: baseId, key: issueKey, fields: baseFields };
  }

  const hydrated = (await response.json()) as {
    id?: string;
    key?: string;
    fields?: Record<string, unknown>;
  };

  return {
    id: normalizeNonEmptyString(hydrated.id) ?? baseId,
    key: normalizeNonEmptyString(hydrated.key) ?? issueKey,
    fields: hydrated.fields ?? baseFields,
  };
}

/**
 * Obtains the triggered comment body directly from the event or via Jira REST when
 * Forge sends only `{ comment: { id } }`.
 */
async function resolveTriggeredCommentBody(
  issueKey: string,
  event: JiraTriggerEvent
): Promise<unknown> {
  if (event.comment?.body !== undefined) {
    return event.comment.body;
  }
  const commentId = normalizeNonEmptyString(event.comment?.id);
  if (!commentId) {
    return undefined;
  }
  try {
    const res = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${issueKey}/comment/${commentId}`);
    if (res.ok) {
      const data = (await res.json()) as { body?: unknown };
      return data.body;
    }
  } catch {
    // Fall back to undefined if comment fetch fails
  }
  return undefined;
}

/** Extracts string-typed Jira `fields.labels` entries safely. */
function extractStringLabels(fields: Record<string, unknown>): string[] {
  return Array.isArray(fields.labels)
    ? fields.labels.filter((l): l is string => typeof l === 'string')
    : [];
}

/** Checks both the Jira `QUARANTINED_LABEL` and `clinguard.quarantined` issue property. */
async function isIssueQuarantined(issueKey: string, fields: Record<string, unknown>): Promise<boolean> {
  const labels = extractStringLabels(fields);
  if (labels.some((l) => l.toLowerCase() === QUARANTINED_LABEL)) {
    return true;
  }

  const propVal = await readIssuePropertyValue<unknown>(issueKey, QUARANTINED_PROPERTY);
  return (
    propVal === true ||
    (propVal as { quarantined?: boolean } | null | undefined)?.quarantined === true
  );
}

/**
 * Resolves `MINOR_DEVIATION` vs `IRB_REPORTABLE` from mapped severity custom fields,
 * falling back to the `irb-reportable` label and defaulting conservatively to `MINOR_DEVIATION`.
 */
function resolveSeverityFromFields(
  fields: Record<string, unknown>,
  fieldMap: JiraFieldMap
): ClinicalDeviationSeverity {
  const rawSeverity =
    readIssueField(fields, fieldMap.severityField, 'deviationSeverity') ??
    extractScalarField(fields.severity);

  const normalized = normalizeDeviationSeverity(rawSeverity);
  if (normalized) {
    return normalized;
  }

  const labels = extractStringLabels(fields);
  if (labels.some((l) => l.toLowerCase() === 'irb-reportable')) {
    return 'IRB_REPORTABLE';
  }

  return 'MINOR_DEVIATION';
}

/** Returns `true` when Jira's status object represents a `Done` state or status category. */
function isDoneStatusField(statusField: unknown): boolean {
  if (!statusField || typeof statusField !== 'object') {
    return false;
  }
  const statusObj = statusField as {
    name?: unknown;
    statusCategory?: { key?: unknown; name?: unknown };
  };
  const name = normalizeNonEmptyString(statusObj.name)?.toLowerCase();
  const catKey = normalizeNonEmptyString(statusObj.statusCategory?.key)?.toLowerCase();
  const catName = normalizeNonEmptyString(statusObj.statusCategory?.name)?.toLowerCase();
  return catKey === 'done' || catName === 'done' || name === 'done';
}

// -----------------------------------------------------------------------------
// Major CAPA Unsigned Closure & Deviation Dispatch
// -----------------------------------------------------------------------------

/**
 * Enforces 21 CFR Part 11 closure integrity on **Major CAPA** updates:
 * - If moved back out of `Done`, clears any prior unsigned-closure hold labels/property.
 * - If transitioned to `Done` without a `CAPA Closed` **Electronic Signature** in
 *   `part11_ledger`, stamps `UNSIGNED_CLOSURE_LABELS` and emits a `CAPA_UNSIGNED_CLOSURE`
 *   **Zero-PHI Clinical Digest**.
 */
async function handleMajorCapaUpdate(
  issue: { id: string; key: string; fields: Record<string, unknown> }
): Promise<JiraTriggerResult> {
  const currentLabels = extractStringLabels(issue.fields);
  const hasPendingLabel = currentLabels.some(
    (l) => l.toLowerCase() === UNSIGNED_CLOSURE_PENDING_LABEL
  );

  // When a Major CAPA leaves Done (e.g., reopened by QA), clear stale unsigned-closure markers.
  if (!isDoneStatusField(issue.fields.status)) {
    const existingProp = await readIssuePropertyValue<UnsignedClosurePropertyState>(
      issue.key,
      UNSIGNED_CLOSURE_PROPERTY
    );
    if (existingProp?.active === true || hasPendingLabel) {
      await removeIssueLabels(issue.key, UNSIGNED_CLOSURE_LABELS);
      await setIssueProperty(issue.key, UNSIGNED_CLOSURE_PROPERTY, {
        status: 'CAPA Pending Sign-Off',
        active: false,
        detectedAtUtc: existingProp?.detectedAtUtc ?? new Date().toISOString(),
      } satisfies UnsignedClosurePropertyState);
      return {
        ok: true,
        action: 'CAPA_UNSIGNED_CLOSURE_CLEARED',
        issueKey: issue.key,
      };
    }
    return {
      ok: true,
      action: 'IGNORED_NON_DONE_CAPA',
      issueKey: issue.key,
    };
  }

  // Done transition backed by a valid Part 11 `CAPA Closed` ledger row is compliant.
  if (await isCapaClosedInLedger(issue.key)) {
    return {
      ok: true,
      action: 'CAPA_CLOSED_VERIFIED',
      issueKey: issue.key,
    };
  }

  const existingProp = await readIssuePropertyValue<UnsignedClosurePropertyState>(
    issue.key,
    UNSIGNED_CLOSURE_PROPERTY
  );

  // Deduplicate repeated updates while the unsigned-closure warning is already active.
  if (existingProp?.active === true && hasPendingLabel) {
    return {
      ok: true,
      action: 'CAPA_UNSIGNED_CLOSURE_ALREADY_FLAGGED',
      issueKey: issue.key,
    };
  }

  // Flag the manual Done transition on the issue and alert QA via Zero-PHI Clinical Digest.
  const nowIso = new Date().toISOString();
  await addIssueLabels(issue.key, UNSIGNED_CLOSURE_LABELS);
  await setIssueProperty(issue.key, UNSIGNED_CLOSURE_PROPERTY, {
    status: 'CAPA Pending Sign-Off',
    active: true,
    detectedAtUtc: nowIso,
  } satisfies UnsignedClosurePropertyState);

  const capaMeta = await readIssuePropertyValue<{
    trialId?: string | null;
    siteCode?: string | null;
    slaHours?: number | null;
  }>(issue.key, CAPA_META_PROPERTY);

  await emitZeroPhiDigest({
    eventType: 'CAPA_UNSIGNED_CLOSURE',
    visibilityScope: 'GENERAL',
    trialId: normalizeNonEmptyString(capaMeta?.trialId),
    siteCode: normalizeNonEmptyString(capaMeta?.siteCode),
    capaKey: issue.key,
    thresholdTrigger: 'CAPA Pending Sign-Off',
    slaHours: typeof capaMeta?.slaHours === 'number' ? capaMeta.slaHours : null,
    actionRequired: 'Manual Jira Done transition without Part 11 CAPA Closed signature',
    createdAtUtc: nowIso,
  });

  return {
    ok: true,
    action: 'CAPA_UNSIGNED_CLOSURE_FLAGGED',
    issueKey: issue.key,
  };
}

/** Resolves the governed ClinGuard role for a triggered Jira issue (`clinguard.issueRole` -> labels -> native type). */
async function resolveTriggerGovernedIssueType(
  issueKey: string,
  fields: Record<string, unknown>
): Promise<Part11SupportedIssueType | null> {
  const issueRoleProp = await readIssuePropertyValue<unknown>(issueKey, ISSUE_ROLE_PROPERTY);
  return resolveGovernedIssueType({
    issueRole: issueRoleProp,
    labels: extractStringLabels(fields),
    issueType: extractScalarField(fields.issuetype),
  });
}

/**
 * Validates that a manual Jira **Protocol Deviation** has required classification fields
 * and pushes a serialized job onto `escalation-queue`.
 *
 * `MINOR_DEVIATION` records without both `trialId` and `siteCode` are skipped rather than
 * guessed, while `IRB_REPORTABLE` records key concurrency by `issue.key` so they escalate
 * immediately regardless of site threshold counts.
 */
export async function enqueueJiraDeviationIfEligible(issue: {
  readonly id: string;
  readonly key: string;
  readonly fields: Record<string, unknown>;
}): Promise<JiraTriggerResult> {
  // Guard against non-Protocol-Deviation issues (for example when invoked after Quarantine Cleared).
  const governedType = await resolveTriggerGovernedIssueType(issue.key, issue.fields);
  if (governedType !== 'Protocol Deviation') {
    return {
      ok: true,
      action: 'IGNORED_ISSUE_TYPE',
      issueKey: issue.key,
    };
  }

  // Resolve custom field mapping and extract normalized clinical deviation attributes.
  const fieldMap = await resolveJiraFieldMap();
  const trialId = readIssueField(issue.fields, fieldMap.trialIdField, 'trialId');
  const siteCode = readIssueField(issue.fields, fieldMap.siteCodeField, 'siteCode');
  const subjectToken = readIssueField(issue.fields, fieldMap.subjectTokenField, 'subjectToken');
  const deviationCategory =
    readIssueField(issue.fields, fieldMap.categoryField, 'deviationCategory') ??
    'OUT_OF_WINDOW_VISIT';

  const severity = resolveSeverityFromFields(issue.fields, fieldMap);

  // Minor Deviations require `(Trial ID, Site Code)` to participate in the 3-in-30 threshold partition.
  if (severity === 'MINOR_DEVIATION' && (!trialId || !siteCode)) {
    return {
      ok: true,
      action: 'SKIPPED_MISSING_FIELDS',
      issueKey: issue.key,
    };
  }

  // Partition queue concurrency per-issue for IRB-Reportable or per-(trialId, siteCode) for Minor thresholds.
  const concurrencyKey =
    severity === 'IRB_REPORTABLE'
      ? buildEscalationKey({
          kind: 'IRB_REPORTABLE',
          sourceSystem: 'JIRA',
          externalRecordId: issue.key,
        })
      : buildEscalationKey({
          kind: 'MINOR_THRESHOLD',
          trialId: trialId!,
          siteCode: siteCode!,
        });

  const occurredAt =
    normalizeNonEmptyString(issue.fields.created) ?? new Date().toISOString();

  // Enqueue onto `escalation-queue` (`limit: 1`) so `escalationConsumer` serializes DB + CAPA writes.
  const queue = new Queue<EscalationQueueMessage>({ key: ESCALATION_QUEUE_KEY });
  const { jobId } = await queue.push({
    body: {
      kind: 'JIRA_DEVIATION',
      record: {
        issueKey: issue.key,
        issueId: issue.id,
        trialId,
        siteCode,
        subjectToken,
        severity,
        deviationCategory,
        occurredAt,
        quarantined: false,
      },
    },
    concurrency: { key: concurrencyKey, limit: 1 },
  });

  return {
    ok: true,
    action: 'ENQUEUED',
    issueKey: issue.key,
    concurrencyKey,
    jobId,
  };
}

// -----------------------------------------------------------------------------
// Primary Jira Issue Trigger Entrypoint
// -----------------------------------------------------------------------------

/**
 * Forge trigger entrypoint (`jiraIssueTriggerFn`) for Jira issue create/update/comment events.
 * Enforces Safe-Harbor PHI **Quarantine** before routing updates to **Major CAPA** closure
 * validation or **Protocol Deviation** escalation dispatch.
 */
export async function jiraIssueTrigger(
  event: JiraTriggerEvent,
  _context: Record<string, unknown>
): Promise<JiraTriggerResult> {
  // Reject unsupported Forge event types early.
  const eventType = event?.eventType;
  if (
    eventType !== 'avi:jira:created:issue' &&
    eventType !== 'avi:jira:updated:issue' &&
    eventType !== 'avi:jira:commented:issue'
  ) {
    return {
      ok: true,
      action: 'IGNORED_EVENT_TYPE',
      issueKey: normalizeNonEmptyString(event?.issue?.key) ?? undefined,
    };
  }

  // Hydrate omitted custom fields or comment issue metadata before running Safe-Harbor checks.
  const issue = await hydrateIssueIfNeeded(event);
  if (!issue) {
    return { ok: true, action: 'IGNORED_ISSUE_TYPE' };
  }

  // Fetch comment text (when needed) and admin-allowlisted custom fields in parallel.
  const [commentBody, allowlistedCustomFields] = await Promise.all([
    eventType === 'avi:jira:commented:issue'
      ? resolveTriggeredCommentBody(issue.key, event)
      : Promise.resolve(undefined),
    getAllowlistedCustomFields(),
  ]);

  // Run 18-identifier HIPAA Safe-Harbor scrubber across summary, description, comment, and custom fields.
  const scrubResult = scrubJiraPayload(
    {
      summary: issue.fields.summary,
      description: issue.fields.description,
      commentBody,
      customFields: extractCustomFieldsForScrub(issue.fields),
    },
    allowlistedCustomFields
  );

  // Immediately Quarantine the Jira issue if any PHI rule fires, ensuring clean metadata for digests/audit.
  if (!scrubResult.clean) {
    const fieldMap = await resolveJiraFieldMap();
    const rawTrialId = readIssueField(issue.fields, fieldMap.trialIdField, 'trialId');
    const rawSiteCode = readIssueField(issue.fields, fieldMap.siteCodeField, 'siteCode');

    // Only forward `trialId` / `siteCode` to audit/digest helpers if those scalar fields themselves pass scrubText.
    const safeTrialId = rawTrialId && scrubText(rawTrialId).clean ? rawTrialId : null;
    const safeSiteCode = rawSiteCode && scrubText(rawSiteCode).clean ? rawSiteCode : null;

    const quarantineRes = await applyJiraQuarantine({
      issueKey: issue.key,
      fields: issue.fields,
      scrubResult,
      trialId: safeTrialId,
      siteCode: safeSiteCode,
    });

    return {
      ok: true,
      action: 'QUARANTINED_PHI',
      issueKey: issue.key,
      auditLogId: quarantineRes.auditLogId,
      matchedRuleIds: scrubResult.matchedRuleIds,
      fieldLocations: scrubResult.fieldLocations,
    };
  }

  // Clean comments require no escalation or CAPA state changes.
  if (eventType === 'avi:jira:commented:issue') {
    return {
      ok: true,
      action: 'CLEAN_COMMENT_NOOP',
      issueKey: issue.key,
    };
  }

  // Inspect Major CAPA updates (native or fallback `clinguard.issueRole`/`clinguard-capa`) to catch unsigned manual Done transitions.
  const governedType = await resolveTriggerGovernedIssueType(issue.key, issue.fields);
  if (eventType === 'avi:jira:updated:issue' && governedType === 'Major CAPA') {
    return handleMajorCapaUpdate(issue);
  }

  // Ignore all work items other than manual Protocol Deviation items.
  if (governedType !== 'Protocol Deviation') {
    return {
      ok: true,
      action: 'IGNORED_ISSUE_TYPE',
      issueKey: issue.key,
    };
  }

  // Never enqueue a quarantined Protocol Deviation until a `Quarantine Cleared` signature clears it.
  if (await isIssueQuarantined(issue.key, issue.fields)) {
    return {
      ok: true,
      action: 'SKIPPED_QUARANTINED',
      issueKey: issue.key,
    };
  }

  return enqueueJiraDeviationIfEligible(issue);
}

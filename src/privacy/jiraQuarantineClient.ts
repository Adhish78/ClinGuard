/**
 * Jira REST and `@forge/sql` / `@forge/kvs` integration for live Jira PHI Quarantine
 * (`QA Quarantine — PHI Flagged`), generic non-PHI notices, live issue + comment
 * re-scanning, and PIN-verified `Quarantine Cleared` restoration.
 *
 * Architecture & Callers:
 * - Coordinates live Jira **Quarantine** across Jira Issue Security levels, labels,
 *   entity properties (`clinguard.quarantined`, `clinguard.quarantineMeta`), SQL audit
 *   logs (`scrub_audit_log`), `deviation_events.quarantined`, and `QA_ONLY` realtime digests.
 * - `jiraIssueTrigger.ts`: invokes `applyJiraQuarantine` when Safe-Harbor scanning
 *   flags PHI in Jira issue creations, edits, or comments.
 * - `issuePanelResolver.ts`: calls `scrubLiveJiraIssueAndComments` during `Re-Scan & Clear Quarantine`.
 * - `part11LedgerConsumer.ts`: calls `clearJiraQuarantine` once the serialized `Quarantine Cleared`
 *   Electronic Signature has been committed to `part11_ledger`.
 * - `rovoEnvelope.ts`: reads `QUARANTINED_LABEL` and `QUARANTINED_PROPERTY` to block
 *   Rovo tools from summarizing or drafting NTFs on quarantined work items.
 */
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { setDeviationQuarantinedByJiraKey } from '../db/deviationEventsRepo';
import {
  insertScrubAuditLog,
  markScrubAuditCleared,
} from '../db/scrubAuditRepo';
import { emitZeroPhiDigest } from '../digests/digestPublisher';
import { normalizeNonEmptyString } from '../escalation/escalationPolicy';
import {
  addIssueLabels,
  escapeJqlString,
  readIssuePropertyValue,
  removeIssueLabels,
  searchJiraIssuesByJql,
  setIssueProperty,
} from '../escalation/jiraEscalationClient';
import { getConfiguredJiraProjectKey } from '../escalation/sopMappingStore';
import {
  scrubJiraPayload,
  type SafeHarborRuleId,
  type ScrubResult,
} from './safeHarborScrubber';

// -----------------------------------------------------------------------------
// Constants & Quarantine Metadata Schema
// -----------------------------------------------------------------------------

/** Canonical Jira Issue Security level name applied to PHI-quarantined issues. */
export const QUARANTINE_SECURITY_LEVEL_NAME = 'QA Quarantine — PHI Flagged';

/** `@forge/kvs` key holding an optional admin-configured Quarantine security level ID override. */
export const QUARANTINE_SECURITY_LEVEL_KVS_KEY = 'config:quarantine-security-level-id';

/** `@forge/kvs` key holding Jira custom field IDs excluded from Safe-Harbor scrubbing. */
export const ALLOWLISTED_CUSTOM_FIELDS_KVS_KEY = 'config:allowlisted-custom-fields';

/** Boolean Jira issue property indicating active PHI Quarantine (`clinguard.quarantined`). */
export const QUARANTINED_PROPERTY = 'clinguard.quarantined';

/** Structured Jira issue property preserving pre-quarantine security state and audit linkage. */
export const QUARANTINE_META_PROPERTY = 'clinguard.quarantineMeta';

/** Jira issue label stamped on quarantined work items for JQL visibility and Rovo guards. */
export const QUARANTINED_LABEL = 'clinguard-quarantined';

/** Standardized zero-PHI Jira comment posted once when an issue enters Quarantine. */
export const GENERIC_QUARANTINE_NOTICE_COMMENT =
  'ClinGuard Quarantine Notice: Potential Protected Health Information (PHI) was detected during automated HIPAA Safe-Harbor scanning. This work item has been restricted under QA Quarantine — PHI Flagged and non-quarantine Electronic Signatures are locked until the PHI is removed and a QA Reviewer completes Re-Scan & Clear Quarantine.';

/** State persisted in the `clinguard.quarantineMeta` Jira issue property. */
export interface QuarantineMetaPropertyState {
  readonly active: boolean;
  readonly previousSecurityLevelId: string | null;
  readonly appliedSecurityLevelId: string | null;
  readonly securityLevelUnmapped: boolean;
  readonly noticeCommentPosted: boolean;
  readonly latestAuditLogId: string;
  readonly fieldLocations: readonly string[];
  readonly matchedRuleIds: readonly SafeHarborRuleId[];
  readonly quarantinedAtUtc: string;
  readonly clearedAtUtc?: string;
  readonly clearedByAccountId?: string;
  readonly clearedLedgerId?: string;
}

interface SecurityLevelDef {
  id?: string;
  name?: string;
}

// -----------------------------------------------------------------------------
// Security Level, Allowlist & Comment Helpers
// -----------------------------------------------------------------------------

/** Normalizes em/en dashes and whitespace so security-level name matching tolerates ASCII hyphens. */
function normalizeSecurityLevelName(name: string): string {
  return name
    .replace(/[—–]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Checks whether a Jira security level name matches `QA Quarantine — PHI Flagged`. */
function isQuarantineSecurityLevelName(name: unknown): boolean {
  if (typeof name !== 'string') {
    return false;
  }
  const normalized = normalizeSecurityLevelName(name);
  return (
    normalized === normalizeSecurityLevelName(QUARANTINE_SECURITY_LEVEL_NAME) ||
    normalized === 'qa quarantine - phi flagged'
  );
}

/** Loads admin-allowlisted Jira custom field keys (e.g., `customfield_10042`) from `@forge/kvs`. */
export async function getAllowlistedCustomFields(): Promise<Set<string>> {
  const stored = await kvs.get<unknown>(ALLOWLISTED_CUSTOM_FIELDS_KVS_KEY);
  if (!Array.isArray(stored)) {
    return new Set();
  }
  return new Set(
    stored
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter(Boolean)
  );
}

/** Extracts populated `customfield_*` entries from a Jira `fields` payload for scrubbing. */
export function extractCustomFieldsForScrub(
  fields: Record<string, unknown>
): Record<string, unknown> {
  const customFields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key.startsWith('customfield_') && value !== undefined && value !== null) {
      customFields[key] = value;
    }
  }
  return customFields;
}

/**
 * Resolves the Jira Issue Security level ID for `QA Quarantine — PHI Flagged`.
 *
 * Checks `@forge/kvs` override first, then queries `/rest/api/3/project/{projectKey}/securitylevel`
 * (using `read:jira-work` scope rather than `/issuesecurityschemes`, which requires `manage:jira-project`
 * and fails `forge lint`). Returns `null` when unmapped so callers can warn without blocking quarantine.
 */
export async function resolveQuarantineSecurityLevelId(
  projectKey?: string | null
): Promise<string | null> {
  const configured = normalizeNonEmptyString(
    await kvs.get<string>(QUARANTINE_SECURITY_LEVEL_KVS_KEY)
  );
  if (configured) {
    return configured;
  }

  const targetProjectKey = normalizeNonEmptyString(projectKey) ?? (await getConfiguredJiraProjectKey());
  if (targetProjectKey) {
    try {
      const res = await api
        .asApp()
        .requestJira(route`/rest/api/3/project/${targetProjectKey}/securitylevel`);
      if (res.ok) {
        const data = (await res.json()) as { levels?: SecurityLevelDef[] };
        const matched = (data.levels ?? []).find((lvl) => isQuarantineSecurityLevelName(lvl.name));
        if (matched?.id) {
          return String(matched.id);
        }
      }
    } catch {
      // Non-blocking fallback handled by caller
    }
  }

  return null;
}

/** Wraps plain notice text in a minimal Atlassian Document Format (ADF) v1 paragraph. */
function buildGenericAdfComment(text: string) {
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

/**
 * Paginates through all Jira comments on `issueKey` (`maxResults=50` per page).
 * Fails closed by throwing `COMMENT_FETCH_FAILED` so re-scan clearance never proceeds on partial comments.
 */
export async function fetchAllIssueComments(
  issueKey: string,
  actor: 'app' | 'user' = 'app'
): Promise<Array<{ id?: string; body?: unknown }>> {
  const client = actor === 'user' ? api.asUser() : api.asApp();
  const collected: Array<{ id?: string; body?: unknown }> = [];
  let startAt = 0;
  const maxResults = 50;

  while (true) {
    const res = await client.requestJira(
      route`/rest/api/3/issue/${issueKey}/comment?startAt=${startAt}&maxResults=${maxResults}`
    );
    if (!res.ok) {
      throw new Error(
        `COMMENT_FETCH_FAILED: Unable to fetch Jira comments for ${issueKey} (${res.status}).`
      );
    }
    const page = (await res.json()) as {
      total?: number;
      comments?: Array<{ id?: string; body?: unknown }>;
    };
    const batch = Array.isArray(page.comments) ? page.comments : [];
    collected.push(...batch);
    startAt += batch.length;

    // Stop when Jira returns an empty page or we have reached the reported total comment count.
    if (batch.length === 0 || (typeof page.total === 'number' && startAt >= page.total)) {
      break;
    }
  }

  return collected;
}

// -----------------------------------------------------------------------------
// Live Re-Scan, Quarantine Enforcement & Clearance
// -----------------------------------------------------------------------------

/**
 * Loads the live Jira issue, all paginated comments, and admin custom-field allowlists,
 * then executes a fresh Safe-Harbor scrub prior to `Quarantine Cleared` sign-off.
 */
export async function scrubLiveJiraIssueAndComments(
  issueKey: string,
  actor: 'app' | 'user' = 'app'
): Promise<{
  readonly issue: { id: string; key: string; fields: Record<string, unknown> };
  readonly comments: ReadonlyArray<{ id?: string; body?: unknown }>;
  readonly scrubResult: ScrubResult;
}> {
  const client = actor === 'user' ? api.asUser() : api.asApp();
  const issueRes = await client.requestJira(route`/rest/api/3/issue/${issueKey}`);
  if (!issueRes.ok) {
    throw new Error(
      `ISSUE_NOT_ACCESSIBLE: Unable to load Jira issue ${issueKey} for Safe-Harbor re-scan (${issueRes.status}).`
    );
  }
  const issue = (await issueRes.json()) as {
    id?: string;
    key?: string;
    fields?: Record<string, unknown>;
  };
  const resolvedKey = normalizeNonEmptyString(issue.key) ?? issueKey;
  const resolvedId = normalizeNonEmptyString(issue.id) ?? resolvedKey;
  const fields = issue.fields ?? {};

  // Fetch all comments and custom-field allowlist in parallel before scrubbing.
  const [comments, allowlistedCustomFields] = await Promise.all([
    fetchAllIssueComments(resolvedKey, actor),
    getAllowlistedCustomFields(),
  ]);

  const scrubResult = scrubJiraPayload(
    {
      summary: fields.summary,
      description: fields.description,
      comments,
      customFields: extractCustomFieldsForScrub(fields),
    },
    allowlistedCustomFields
  );

  return {
    issue: { id: resolvedId, key: resolvedKey, fields },
    comments,
    scrubResult,
  };
}

/**
 * Places a Jira issue under **Quarantine** after Safe-Harbor PHI detection:
 * 1. Inserts an `'ACTIVE'` zero-PHI row in `scrub_audit_log`.
 * 2. Marks matching `deviation_events` rows `quarantined = true` to exclude them from site thresholds.
 * 3. Preserves the prior Jira security level ID and applies `QA Quarantine — PHI Flagged` when mapped.
 * 4. Stamps `clinguard-quarantined` label, `clinguard.quarantined` / `clinguard.quarantineMeta` properties,
 *    and posts the generic non-PHI notice comment at most once per active quarantine episode.
 * 5. Emits a `QA_ONLY` `QUARANTINE_RAISED` `Zero-PHI Clinical Digest`.
 */
export async function applyJiraQuarantine(params: {
  readonly issueKey: string;
  readonly fields: Record<string, unknown>;
  readonly scrubResult: ScrubResult;
  readonly trialId?: string | null;
  readonly siteCode?: string | null;
  readonly now?: Date;
}): Promise<{
  readonly auditLogId: string;
  readonly securityLevelApplied: boolean;
  readonly securityLevelId: string | null;
}> {
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const fieldLocation = params.scrubResult.firstFieldLocation ?? 'payload';

  // Step 1: Record zero-PHI audit evidence first so the quarantine trail exists even if later Jira calls warn.
  const auditLogId = await insertScrubAuditLog({
    sourceSurface: 'JIRA_TRIGGER',
    targetRef: params.issueKey,
    fieldLocation,
    matchedRuleIds: params.scrubResult.matchedRuleIds,
    payloadSha256: params.scrubResult.payloadSha256,
    redactedExcerpt: params.scrubResult.redactedExcerpt,
    status: 'ACTIVE',
    createdAt: now,
  });

  // Step 2: Ensure any previously clean deviation_events row for this Jira issue is excluded from threshold counts.
  await setDeviationQuarantinedByJiraKey(params.issueKey, true);

  // Step 3: Preserve pre-quarantine security level across repeat triggers while already quarantined.
  const existingMeta = await readIssuePropertyValue<Partial<QuarantineMetaPropertyState>>(
    params.issueKey,
    QUARANTINE_META_PROPERTY
  );

  const currentSecurity = params.fields.security as { id?: string; name?: string } | null | undefined;
  const currentSecurityId = normalizeNonEmptyString(currentSecurity?.id);
  const previousSecurityLevelId =
    existingMeta?.active === true && existingMeta.previousSecurityLevelId !== undefined
      ? existingMeta.previousSecurityLevelId
      : isQuarantineSecurityLevelName(currentSecurity?.name)
        ? null
        : currentSecurityId;

  // Attempt to apply the Quarantine Issue Security level; warn (do not abort) if unmapped or rejected.
  const projectKey = normalizeNonEmptyString(
    (params.fields.project as { key?: unknown } | undefined)?.key
  );
  const quarantineLevelId = await resolveQuarantineSecurityLevelId(projectKey);
  let securityLevelApplied = false;

  if (quarantineLevelId) {
    const secRes = await api.asApp().requestJira(route`/rest/api/3/issue/${params.issueKey}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          security: { id: quarantineLevelId },
        },
      }),
    });
    if (secRes.ok) {
      securityLevelApplied = true;
    } else {
      console.warn(
        `[clinguard-quarantine] Non-blocking warning: failed to apply security level ${quarantineLevelId} on ${params.issueKey} (${secRes.status}).`
      );
    }
  } else {
    console.warn(
      `[clinguard-quarantine] Non-blocking admin alert: Jira Issue Security level "${QUARANTINE_SECURITY_LEVEL_NAME}" is unmapped for ${params.issueKey}.`
    );
  }

  // Step 4: Stamp quarantine label/property and post the generic non-PHI comment once per episode.
  await addIssueLabels(params.issueKey, [QUARANTINED_LABEL]);
  await setIssueProperty(params.issueKey, QUARANTINED_PROPERTY, true);

  let noticeCommentPosted = existingMeta?.active === true && existingMeta.noticeCommentPosted === true;
  if (!noticeCommentPosted) {
    const commentRes = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${params.issueKey}/comment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: buildGenericAdfComment(GENERIC_QUARANTINE_NOTICE_COMMENT),
        }),
      });
    noticeCommentPosted = commentRes.ok;
  }

  const nextMeta: QuarantineMetaPropertyState = {
    active: true,
    previousSecurityLevelId,
    appliedSecurityLevelId: securityLevelApplied ? quarantineLevelId : existingMeta?.appliedSecurityLevelId ?? null,
    securityLevelUnmapped: !quarantineLevelId,
    noticeCommentPosted,
    latestAuditLogId: auditLogId,
    fieldLocations: params.scrubResult.fieldLocations,
    matchedRuleIds: params.scrubResult.matchedRuleIds,
    quarantinedAtUtc: existingMeta?.active === true && existingMeta.quarantinedAtUtc ? existingMeta.quarantinedAtUtc : nowIso,
  };
  await setIssueProperty(params.issueKey, QUARANTINE_META_PROPERTY, nextMeta);

  // Step 5: Notify QA Reviewers via `QA_ONLY` realtime channel without broadcasting restricted details to general users.
  await emitZeroPhiDigest({
    eventType: 'QUARANTINE_RAISED',
    visibilityScope: 'QA_ONLY',
    trialId: params.trialId ?? null,
    siteCode: params.siteCode ?? null,
    issueKey: params.issueKey,
    actionRequired: `PHI Quarantine raised on ${fieldLocation} (${params.scrubResult.matchedRuleIds.join(', ')})`,
    createdAtUtc: nowIso,
  });

  return {
    auditLogId,
    securityLevelApplied,
    securityLevelId: quarantineLevelId,
  };
}

/**
 * Restores `fields.security` (when a quarantine level was applied/active), removes
 * `clinguard-quarantined`, and updates `clinguard.quarantined` / `clinguard.quarantineMeta`.
 */
async function clearJiraQuarantineHold(params: {
  readonly issueKey: string;
  readonly signedAtUtc: string;
  readonly clearedByAccountId?: string;
  readonly clearedLedgerId?: string;
}): Promise<void> {
  const existingMeta = await readIssuePropertyValue<Partial<QuarantineMetaPropertyState>>(
    params.issueKey,
    QUARANTINE_META_PROPERTY
  );

  // Restore default/prior Jira Issue Security level only when quarantine security was applied or is currently active.
  const issueRes = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${params.issueKey}?fields=security`);
  const issueData = issueRes.ok
    ? ((await issueRes.json()) as { fields?: { security?: { id?: string; name?: string } | null } })
    : null;
  const currentSecurity = issueData?.fields?.security ?? null;
  const shouldRestoreSecurity =
    Boolean(existingMeta?.appliedSecurityLevelId) ||
    isQuarantineSecurityLevelName(currentSecurity?.name);

  if (shouldRestoreSecurity) {
    const restoreField = existingMeta?.previousSecurityLevelId
      ? { id: existingMeta.previousSecurityLevelId }
      : null;
    const restoreRes = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${params.issueKey}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            security: restoreField,
          },
        }),
      });
    if (!restoreRes.ok) {
      const bodyText = await restoreRes.text();
      throw new Error(
        `Failed to restore default Issue Security level on ${params.issueKey}: ${restoreRes.status} ${bodyText}`
      );
    }
  }

  // Clear Jira label and issue properties; retain quarantine metadata with clearance attribution.
  await removeIssueLabels(params.issueKey, [QUARANTINED_LABEL]);
  await setIssueProperty(params.issueKey, QUARANTINED_PROPERTY, false);

  if (existingMeta) {
    await setIssueProperty(params.issueKey, QUARANTINE_META_PROPERTY, {
      ...existingMeta,
      active: false,
      clearedAtUtc: params.signedAtUtc,
      ...(params.clearedByAccountId ? { clearedByAccountId: params.clearedByAccountId } : {}),
      ...(params.clearedLedgerId ? { clearedLedgerId: params.clearedLedgerId } : {}),
    });
  }
}

/** Checks whether a Jira issue currently carries active Quarantine label or property state. */
async function isIssueQuarantinedInJira(issueKey: string): Promise<boolean> {
  const issueRes = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=labels`);
  if (!issueRes.ok) {
    return false;
  }

  const issueData = (await issueRes.json()) as { fields?: { labels?: unknown } };
  const labels = Array.isArray(issueData.fields?.labels)
    ? issueData.fields!.labels.filter((l): l is string => typeof l === 'string')
    : [];
  if (labels.includes(QUARANTINED_LABEL)) {
    return true;
  }

  const prop = await readIssuePropertyValue<unknown>(issueKey, QUARANTINED_PROPERTY);
  return prop === true || (prop as { quarantined?: boolean } | undefined)?.quarantined === true;
}

/**
 * Clears active Jira **Quarantine** labels, properties, and `QA Quarantine — PHI Flagged`
 * security levels across the configured project (plus any extra keys such as a preserved
 * JSM anchor) during `Reset Sandbox Baseline` without writing SQL audit rows or digests.
 */
export async function clearJiraQuarantineForReset(params: {
  readonly extraIssueKeys?: readonly string[];
  readonly skipIssueKeys?: ReadonlySet<string>;
  readonly nowIso?: string;
} = {}): Promise<string[]> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const projectKey = await getConfiguredJiraProjectKey();
  const quarantinedIssues = await searchJiraIssuesByJql(
    `project = "${escapeJqlString(projectKey)}" AND labels = "${QUARANTINED_LABEL}"`,
    50
  );

  const keysToClear = new Set<string>();
  for (const issue of quarantinedIssues) {
    const key = issue.key?.trim();
    if (key && !params.skipIssueKeys?.has(key)) {
      keysToClear.add(key);
    }
  }

  for (const rawExtra of params.extraIssueKeys ?? []) {
    const key = rawExtra.trim();
    if (!key || params.skipIssueKeys?.has(key) || keysToClear.has(key)) {
      continue;
    }
    if (await isIssueQuarantinedInJira(key)) {
      keysToClear.add(key);
    }
  }

  const unquarantinedJiraKeys: string[] = [];
  for (const issueKey of keysToClear) {
    await clearJiraQuarantineHold({ issueKey, signedAtUtc: nowIso });
    unquarantinedJiraKeys.push(issueKey);
  }
  return unquarantinedJiraKeys;
}

/**
 * Clears Jira **Quarantine** after a serialized `Quarantine Cleared` **Electronic Signature**
 * has been committed to `part11_ledger`:
 * - Restores `fields.security` only if a quarantine security level was applied or is active.
 * - Removes `clinguard-quarantined` label and updates `clinguard.quarantined` / `clinguard.quarantineMeta`.
 * - Marks active `scrub_audit_log` rows `'CLEARED'` and emits a `QA_ONLY` `QUARANTINE_CLEARED` digest.
 */
export async function clearJiraQuarantine(params: {
  readonly issueKey: string;
  readonly clearedByAccountId: string;
  readonly clearedLedgerId: string;
  readonly signedAtUtc: string;
}): Promise<void> {
  await clearJiraQuarantineHold(params);

  // Mark matching SQL scrub audit rows CLEARED and publish a QA_ONLY clearance digest.
  await markScrubAuditCleared({
    targetRef: params.issueKey,
    clearedByAccountId: params.clearedByAccountId,
    clearedLedgerId: params.clearedLedgerId,
    clearedAt: params.signedAtUtc,
  });

  await emitZeroPhiDigest({
    eventType: 'QUARANTINE_CLEARED',
    visibilityScope: 'QA_ONLY',
    issueKey: params.issueKey,
    actionRequired: 'Re-Scan clean & Part 11 Quarantine Cleared signed',
    createdAtUtc: params.signedAtUtc,
  });
}

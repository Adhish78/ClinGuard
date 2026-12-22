/**
 * Shared uniform response envelope, <= 256 KB response cap, server-verified
 * `context.accountId` + `BROWSE_PROJECTS` authorization, and `api.asUser()` Jira
 * issue helpers for ClinGuard `rovo:agent` and `rovo:mcp` actions.
 *
 * Architecture & Callers:
 * - Consumed by all four read-only Rovo/MCP action handlers under `src/rovo/`
 *   (`classifyDeviationAction`, `checkSiteThresholdAction`,
 *   `verifyPart11ChainAction`, and `generateNtfDraftAction`), and directly tested
 *   in `tests/unit/rovoDomain.test.ts`.
 * - Enforces Forge Rovo/MCP payload limits (256 KB), user-context Jira access
 *   (`api.asUser()`), and **Quarantine** fail-closed checks before returning data.
 */
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { normalizeNonEmptyString } from '../escalation/escalationPolicy';
import { getConfiguredJiraProjectKey } from '../escalation/sopMappingStore';
import { JIRA_FIELD_MAP_KVS_KEY, type JiraFieldMap } from '../handlers/jiraIssueTrigger';
import { QUARANTINED_LABEL, QUARANTINED_PROPERTY } from '../privacy/jiraQuarantineClient';

// === Response Envelope & 256 KB Budget Enforcement ===

/** Hard Forge Rovo/MCP action response byte ceiling (256 * 1024 bytes). */
export const ROVO_RESPONSE_MAX_BYTES = 262_144; // 256 KB

/** Strict uppercase Jira issue key pattern accepted by Rovo/MCP inputs and context fallbacks. */
export const JIRA_ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

/** Closed set of machine-readable outcome codes across all ClinGuard Rovo/MCP actions. */
export type RovoActionCode =
  | 'OK'
  | 'BLOCKED_PHI_DETECTED'
  | 'BLOCKED_QUARANTINED'
  | 'CLASSIFICATION_INDETERMINATE'
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'INVALID_INPUT';

/** Structured failure payload guiding Rovo or MCP callers on safe remediation. */
export interface RovoActionError {
  readonly code: Exclude<RovoActionCode, 'OK'>;
  readonly message: string;
  readonly remediation: string;
}

/** Standard envelope returned by every ClinGuard `rovo:action` handler. */
export interface RovoActionEnvelope<TData = Record<string, unknown>> {
  readonly ok: boolean;
  readonly code: RovoActionCode;
  readonly data?: TData;
  readonly error?: RovoActionError;
}

/** Wraps a successful action payload and clamps it within the 256 KB Rovo/MCP budget. */
export function okEnvelope<TData extends Record<string, unknown>>(
  data: TData
): RovoActionEnvelope<TData> {
  return enforceResponseBudget({
    ok: true,
    code: 'OK',
    data,
  });
}

/** Wraps a deterministic error response (plus optional non-PHI diagnostics) within 256 KB. */
export function errorEnvelope<TData extends Record<string, unknown> = never>(
  code: Exclude<RovoActionCode, 'OK'>,
  message: string,
  remediation: string,
  data?: Record<string, unknown>
): RovoActionEnvelope<TData> {
  return enforceResponseBudget({
    ok: false,
    code,
    ...(data ? { data: data as TData } : {}),
    error: { code, message, remediation },
  });
}

/** Measures the exact UTF-8 byte size of a JSON-serialized Rovo/MCP envelope. */
function utf8ByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Ensures any Rovo/MCP action response stays strictly within the 256 KB (`262,144` bytes)
 * payload ceiling by trimming optional detail collections/text or returning a compact error.
 */
export function enforceResponseBudget<TData extends Record<string, unknown>>(
  envelope: RovoActionEnvelope<TData>
): RovoActionEnvelope<TData> {
  // Fast path: most bounded responses already fit well under 256 KB.
  if (utf8ByteLength(envelope) <= ROVO_RESPONSE_MAX_BYTES) {
    return envelope;
  }

  // Clone before mutating so caller-owned arrays or strings remain untouched.
  const cloned = structuredClone(envelope) as RovoActionEnvelope<Record<string, unknown>>;
  const data = cloned.data;

  if (data) {
    // 1. Trim optional array fields such as recentEvents / recentSignatures
    for (const arrayKey of ['recentEvents', 'recentSignatures', 'openMajorCapas', 'closedMajorCapas']) {
      const list = data[arrayKey];
      if (Array.isArray(list)) {
        while (list.length > 0 && utf8ByteLength(cloned) > ROVO_RESPONSE_MAX_BYTES) {
          list.pop();
          if (arrayKey === 'recentEvents' || arrayKey === 'recentSignatures') {
            data.hasMore = true;
          }
        }
      }
    }

    // 2. Trim ntfMarkdown if still over budget
    if (typeof data.ntfMarkdown === 'string' && utf8ByteLength(cloned) > ROVO_RESPONSE_MAX_BYTES) {
      const suffix = '\n\n[Truncated to fit 256 KB Rovo/MCP response budget]';
      let lo = 0;
      let hi = data.ntfMarkdown.length;
      const original = data.ntfMarkdown;
      data.truncated = true;

      // Binary search the longest prefix (+ truncation notice) whose full envelope fits <= 256 KB.
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        data.ntfMarkdown = original.slice(0, mid) + suffix;
        if (utf8ByteLength(cloned) <= ROVO_RESPONSE_MAX_BYTES) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      data.ntfMarkdown = original.slice(0, lo) + suffix;
    }
  }

  if (utf8ByteLength(cloned) <= ROVO_RESPONSE_MAX_BYTES) {
    return cloned as RovoActionEnvelope<TData>;
  }

  // Final safety net when fixed non-trimmable fields still exceed 256 KB.
  return {
    ok: false,
    code: 'INVALID_INPUT',
    error: {
      code: 'INVALID_INPUT',
      message: 'Response exceeded the 256 KB Rovo/MCP envelope ceiling after bounding.',
      remediation: 'Narrow the query scope (for example, specify an issueKey) and retry.',
    },
  };
}

// === User Authentication & Context Helpers ===

/** Discriminated result returned by `requireRovoAuthorizedUser`. */
export type RovoAuthCheckResult =
  | { readonly ok: true; readonly accountId: string }
  | { readonly ok: false; readonly envelope: RovoActionEnvelope<never> };

/**
 * Authenticates via server-verified `context.principal?.accountId` / `context.accountId`
 * and enforces Jira `BROWSE_PROJECTS` via `api.asUser()` scoped to `issueKey` (if provided)
 * or the configured ClinGuard Jira project key before any `@forge/sql` read.
 */
export async function requireRovoAuthorizedUser(
  context: Record<string, unknown> | undefined,
  options?: { readonly issueKey?: string | null }
): Promise<RovoAuthCheckResult> {
  // Read server-verified principal identity; never accept an accountId supplied in action payload.
  const principal = (context?.principal as { accountId?: unknown } | undefined)?.accountId;
  const accountId =
    normalizeNonEmptyString(principal) ?? normalizeNonEmptyString(context?.accountId);

  if (!accountId) {
    return {
      ok: false,
      envelope: errorEnvelope(
        'UNAUTHORIZED',
        'Authenticated Jira session context.accountId is required.',
        'Invoke this tool from an authenticated Atlassian Jira or Rovo session.'
      ),
    };
  }

  // Check Jira BROWSE_PROJECTS permission in user context against the target issue or configured project.
  const scopedIssueKey = normalizeNonEmptyString(options?.issueKey);
  const permRoute = scopedIssueKey
    ? route`/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS&issueKey=${scopedIssueKey}`
    : route`/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS&projectKey=${await getConfiguredJiraProjectKey('app')}`;
  let hasBrowseProjects = false;
  const res = await api.asUser().requestJira(permRoute);
  if (res.ok) {
    const data = (await res.json()) as {
      permissions?: Record<string, { havePermission?: boolean }>;
    };
    hasBrowseProjects = data.permissions?.BROWSE_PROJECTS?.havePermission === true;
  }

  if (!hasBrowseProjects) {
    return {
      ok: false,
      envelope: errorEnvelope(
        'UNAUTHORIZED',
        'BROWSE_PROJECTS permission is required to access ClinGuard compliance records.',
        'Request Jira project browse access from your Jira administrator and retry.'
      ),
    };
  }

  return { ok: true, accountId };
}

/**
 * Resolves a Jira issue key from explicit action input (`payload.issueKey`) first,
 * falling back to Rovo's active Jira context (`payload.context.jira.issueKey` or
 * `context.extension.issue.key`), and validates it against `JIRA_ISSUE_KEY_RE`.
 */
export function extractIssueKeyFromPayloadOrContext(
  payload: Record<string, unknown> | undefined,
  context: Record<string, unknown> | undefined
): {
  readonly provided: boolean;
  readonly valid: boolean;
  readonly issueKey: string | null;
  readonly source: 'explicit' | 'context' | 'none';
} {
  // Explicit payload input always overrides contextual Jira issue metadata.
  const explicitRaw = normalizeNonEmptyString(payload?.issueKey);
  if (explicitRaw) {
    const upper = explicitRaw.toUpperCase();
    return {
      provided: true,
      valid: JIRA_ISSUE_KEY_RE.test(upper),
      issueKey: JIRA_ISSUE_KEY_RE.test(upper) ? upper : null,
      source: 'explicit',
    };
  }

  // Inspect both Rovo payload context and Forge UI extension context for an active issue key.
  const payloadContext = payload?.context as
    | { jira?: { issueKey?: unknown } }
    | undefined;
  const extContext = context?.extension as
    | { issue?: { key?: unknown } }
    | undefined;

  const contextualRaw =
    normalizeNonEmptyString(payloadContext?.jira?.issueKey) ??
    normalizeNonEmptyString(extContext?.issue?.key);

  if (!contextualRaw) {
    return { provided: false, valid: true, issueKey: null, source: 'none' };
  }

  const upper = contextualRaw.toUpperCase();
  return {
    provided: true,
    valid: JIRA_ISSUE_KEY_RE.test(upper),
    issueKey: JIRA_ISSUE_KEY_RE.test(upper) ? upper : null,
    source: 'context',
  };
}

// === User-Context Jira Issue & Field Helpers ===

/** Minimal Jira issue projection returned by `readJiraIssueAsUser`. */
export interface UserJiraIssuePayload {
  readonly id: string;
  readonly key: string;
  readonly fields: Record<string, unknown>;
}

/**
 * Fetches a Jira issue via `api.asUser()` so Jira issue security and project
 * permissions restrict visibility. Callers pass `fieldsQuery` when only allowlisted
 * metadata fields should leave Jira REST (e.g. `generate-ntf-draft`).
 */
export async function readJiraIssueAsUser(
  issueKey: string,
  fieldsQuery?: string
): Promise<
  | { readonly ok: true; readonly issue: UserJiraIssuePayload }
  | { readonly ok: false; readonly status: number }
> {
  const path = fieldsQuery
    ? route`/rest/api/3/issue/${issueKey}?fields=${fieldsQuery}`
    : route`/rest/api/3/issue/${issueKey}`;

  const response = await api.asUser().requestJira(path);
  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  const data = (await response.json()) as {
    id?: string;
    key?: string;
    fields?: Record<string, unknown>;
  };

  return {
    ok: true,
    issue: {
      id: normalizeNonEmptyString(data.id) ?? issueKey,
      key: normalizeNonEmptyString(data.key) ?? issueKey,
      fields: data.fields ?? {},
    },
  };
}

/**
 * Checks whether an issue is under **Quarantine** by inspecting both the
 * `QUARANTINED_LABEL` issue label and the `QUARANTINED_PROPERTY` entity property
 * in user context (`api.asUser()`).
 */
export async function isIssueQuarantinedAsUser(
  issueKey: string,
  fields: Record<string, unknown>
): Promise<boolean> {
  const labels = Array.isArray(fields.labels)
    ? fields.labels.filter((l): l is string => typeof l === 'string')
    : [];
  if (labels.some((l) => l.trim().toLowerCase() === QUARANTINED_LABEL)) {
    return true;
  }

  // Also check the Jira entity property in case the label was manually removed prior to QA clearance.
  try {
    const propRes = await api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueKey}/properties/${QUARANTINED_PROPERTY}`);
    if (!propRes.ok) {
      return false;
    }
    const body = (await propRes.json()) as { value?: unknown };
    return (
      body.value === true ||
      (body.value as { quarantined?: boolean } | null | undefined)?.quarantined === true
    );
  } catch {
    return false;
  }
}

/**
 * Extracts a trimmed string from either a plain string Jira field or a Jira
 * select/option object (`{ value | name | key }`).
 */
export function extractScalarField(value: unknown): string | null {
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

/**
 * Resolves ClinGuard custom field IDs from the `@forge/kvs` cache (`JIRA_FIELD_MAP_KVS_KEY`)
 * or, on cache miss, by querying `/rest/api/3/field` as the authenticated user.
 */
export async function resolveUserFieldMap(): Promise<JiraFieldMap> {
  // Prefer the cached map populated by Jira issue triggers to avoid extra REST calls.
  const cached = await kvs.get<JiraFieldMap>(JIRA_FIELD_MAP_KVS_KEY);
  if (cached && typeof cached === 'object') {
    return cached;
  }

  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/field`);
    if (!res.ok) {
      return {};
    }
    const defs = (await res.json()) as Array<{ id?: string; key?: string; name?: string }>;
    if (!Array.isArray(defs)) {
      return {};
    }

    // Case-insensitive match across known ClinGuard custom field display names.
    const find = (names: readonly string[]) => {
      const set = new Set(names.map((n) => n.toLowerCase()));
      const match = defs.find(
        (d) => typeof d.name === 'string' && set.has(d.name.trim().toLowerCase())
      );
      return match?.id ?? match?.key;
    };
    return {
      trialIdField: find(['Trial ID', 'Study ID']),
      siteCodeField: find(['Site Code']),
      severityField: find(['Deviation Severity', 'Severity']),
      categoryField: find(['Deviation Category', 'Category']),
      subjectTokenField: find(['Subject Pseudonym Token', 'Subject Token']),
    };
  } catch {
    return {};
  }
}

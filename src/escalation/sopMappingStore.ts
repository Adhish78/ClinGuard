/**
 * `@forge/kvs` configuration store for admin-editable Controlled SOP category mappings,
 * Jira project key defaults, and simulator-created Jira CAPA keys.
 *
 * Architecture & Callers:
 * - Owns KVS persistence for three configuration/tracking keys (`config:sop-mappings`,
 *   `config:jira-project-key`, and `sim:createdJiraKeys`).
 * - `escalationConsumer.ts`, `checkSiteThresholdAction.ts`, `classifyDeviationAction.ts`,
 *   and `generateNtfDraftAction.ts` call `resolveControlledSopForCategory` to bind
 *   deviation categories to Confluence **Controlled SOP** references.
 * - `jiraEscalationClient.ts`, `slaMonitor.ts`, `jiraQuarantineClient.ts`, and
 *   `rovoEnvelope.ts` read `getConfiguredJiraProjectKey` for JQL scoping and issue creation.
 * - `adminPageResolver.ts` reads/writes SOP mappings and `sandboxReset.ts` cleans up
 *   `SIM_CREATED_JIRA_KEYS_KVS_KEY`.
 */
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import {
  DEFAULT_SOP_CATEGORY_MAPPINGS,
  normalizeCategoryKey,
  normalizeNonEmptyString,
  resolveControlledSop,
  type ControlledSopRef,
  type SopCategoryMappings,
} from './escalationPolicy';

// -----------------------------------------------------------------------------
// KVS Keys & Defaults
// -----------------------------------------------------------------------------

/** KVS key storing admin-customized deviation-category-to-Controlled-SOP mappings. */
export const SOP_MAPPINGS_KVS_KEY = 'config:sop-mappings';

/** KVS key storing the target Jira project key used for Major CAPA creation and JQL scans. */
export const JIRA_PROJECT_KEY_KVS_KEY = 'config:jira-project-key';

/** KVS key tracking Jira Major CAPA keys created during simulator/demo runs for clean reset. */
export const SIM_CREATED_JIRA_KEYS_KVS_KEY = 'sim:createdJiraKeys';

/** Fallback Jira project key when `config:jira-project-key` is unset in `@forge/kvs`. */
export const DEFAULT_JIRA_PROJECT_KEY = 'CLIN';

// -----------------------------------------------------------------------------
// Validation & Mapping Helpers
// -----------------------------------------------------------------------------

/**
 * Validates and trims a raw unknown object into a `ControlledSopRef`, returning `null`
 * if any of the five required SOP metadata fields is missing or empty.
 */
function sanitizeSopRef(raw: unknown): ControlledSopRef | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const obj = raw as Record<string, unknown>;
  const sopCode = normalizeNonEmptyString(obj.sopCode);
  const sopVersion = normalizeNonEmptyString(obj.sopVersion);
  const title = normalizeNonEmptyString(obj.title);
  const pageId = normalizeNonEmptyString(obj.pageId);
  const relativeUrl = normalizeNonEmptyString(obj.relativeUrl);

  // Fail closed to null unless every identifier and Confluence locator field is populated.
  if (!sopCode || !sopVersion || !title || !pageId || !relativeUrl) {
    return null;
  }

  return { sopCode, sopVersion, title, pageId, relativeUrl };
}

/**
 * Extracts normalized, schema-valid **Controlled SOP** overrides from raw KVS data,
 * silently skipping malformed legacy entries.
 */
function readValidSopOverrides(raw: unknown): SopCategoryMappings {
  const valid: SopCategoryMappings = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return valid;
  }
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const normalizedKey = normalizeCategoryKey(rawKey);
    const cleanRef = sanitizeSopRef(rawVal);
    if (normalizedKey && cleanRef) {
      valid[normalizedKey] = cleanRef;
    }
  }
  return valid;
}

/**
 * Loads the active **Controlled SOP** category mapping table from `@forge/kvs`,
 * overlaying valid persisted entries onto `DEFAULT_SOP_CATEGORY_MAPPINGS` so built-in
 * regulatory defaults are always preserved even if KVS is empty or partially populated.
 */
export async function getSopCategoryMappings(): Promise<SopCategoryMappings> {
  const stored = await kvs.get<Record<string, unknown>>(SOP_MAPPINGS_KVS_KEY);
  return {
    ...DEFAULT_SOP_CATEGORY_MAPPINGS,
    ...readValidSopOverrides(stored),
  };
}

/**
 * Validates and persists a full replacement map of admin-configured **Controlled SOP**
 * category overrides into `@forge/kvs`, then returns the merged effective mapping table.
 */
export async function saveSopCategoryMappings(
  input: Record<string, unknown>
): Promise<SopCategoryMappings> {
  // Reject arrays and primitives so malformed admin payloads cannot corrupt KVS.
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('SOP mappings payload must be an object.');
  }

  // Normalize every category key (UPPER_SNAKE_CASE) and validate all 5 SOP fields before writing.
  const validated: SopCategoryMappings = {};
  for (const [rawKey, rawVal] of Object.entries(input)) {
    const normalizedKey = normalizeCategoryKey(rawKey);
    if (!normalizedKey) {
      throw new Error('SOP mapping category key must not be empty.');
    }

    const cleanRef = sanitizeSopRef(rawVal);
    if (!cleanRef) {
      throw new Error(
        `Invalid Controlled SOP mapping for "${normalizedKey}": sopCode, sopVersion, title, pageId, and relativeUrl are required.`
      );
    }

    validated[normalizedKey] = cleanRef;
  }

  await kvs.set(SOP_MAPPINGS_KVS_KEY, validated);
  return {
    ...DEFAULT_SOP_CATEGORY_MAPPINGS,
    ...validated,
  };
}

/**
 * Merges a subset of **Controlled SOP** category updates over the currently persisted
 * `@forge/kvs` overrides (without writing untouched built-in placeholders into KVS) and
 * persists the merged map via `saveSopCategoryMappings`.
 */
export async function mergeSopCategoryMappings(
  updates: Record<string, unknown>
): Promise<SopCategoryMappings> {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new Error('SOP mappings updates payload must be an object.');
  }

  const stored = await kvs.get<Record<string, unknown>>(SOP_MAPPINGS_KVS_KEY);
  return saveSopCategoryMappings({
    ...readValidSopOverrides(stored),
    ...updates,
  });
}

/**
 * Resolves the governing **Controlled SOP** for a deviation category using live KVS
 * overrides merged with built-in defaults (falling back to `DEFAULT_SOP_FALLBACK`).
 */
export async function resolveControlledSopForCategory(
  deviationCategory: string | null | undefined
): Promise<ControlledSopRef> {
  const mappings = await getSopCategoryMappings();
  return resolveControlledSop(deviationCategory, mappings);
}

// -----------------------------------------------------------------------------
// Jira Project & Simulator CAPA Key Tracking
// -----------------------------------------------------------------------------

/** Minimal Jira project metadata returned by `/rest/api/3/project/search`. */
export interface JiraProjectSummary {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

const JIRA_PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}$/;

/** Searches accessible Jira projects via `/rest/api/3/project/search`. */
export async function listAccessibleJiraProjects(
  actor: 'app' | 'user' = 'app'
): Promise<JiraProjectSummary[]> {
  try {
    const client = actor === 'user' ? api.asUser() : api.asApp();
    const res = await client.requestJira(route`/rest/api/3/project/search?maxResults=50`);
    if (!res.ok) {
      return [];
    }
    const data = (await res.json()) as {
      values?: Array<{ id?: unknown; key?: unknown; name?: unknown }>;
    };
    if (!Array.isArray(data.values)) {
      return [];
    }
    const projects: JiraProjectSummary[] = [];
    for (const item of data.values) {
      const key = normalizeNonEmptyString(item?.key);
      if (!key) {
        continue;
      }
      projects.push({
        id: normalizeNonEmptyString(item?.id) ?? key,
        key,
        name: normalizeNonEmptyString(item?.name) ?? key,
      });
    }
    return projects;
  } catch {
    return [];
  }
}

/** Checks whether a specific Jira project key is accessible via `/rest/api/3/project/search`. */
async function findAccessibleJiraProjectByKey(
  projectKey: string,
  actor: 'app' | 'user'
): Promise<string | null> {
  try {
    const client = actor === 'user' ? api.asUser() : api.asApp();
    const res = await client.requestJira(
      route`/rest/api/3/project/search?keys=${projectKey}&maxResults=10`
    );
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as { values?: Array<{ key?: unknown }> };
    if (!Array.isArray(data.values)) {
      return null;
    }
    const match = data.values.find(
      (item) => normalizeNonEmptyString(item?.key)?.toUpperCase() === projectKey.toUpperCase()
    );
    return normalizeNonEmptyString(match?.key);
  } catch {
    return null;
  }
}

/**
 * Reads the configured Jira project key from `@forge/kvs`. When unset, checks
 * whether `CLIN` is accessible via Jira project search, otherwise selects and
 * persists the first accessible Jira project (falling back to `CLIN` if none
 * are returned).
 */
export async function getConfiguredJiraProjectKey(
  actor: 'app' | 'user' = 'app'
): Promise<string> {
  const stored = normalizeNonEmptyString(await kvs.get<string>(JIRA_PROJECT_KEY_KVS_KEY));
  if (stored) {
    return stored;
  }

  const clinProject = await findAccessibleJiraProjectByKey(DEFAULT_JIRA_PROJECT_KEY, actor);
  if (clinProject) {
    await kvs.set(JIRA_PROJECT_KEY_KVS_KEY, clinProject);
    return clinProject;
  }

  const projects = await listAccessibleJiraProjects(actor);
  if (projects.length > 0) {
    const firstKey = projects[0].key;
    await kvs.set(JIRA_PROJECT_KEY_KVS_KEY, firstKey);
    return firstKey;
  }

  return DEFAULT_JIRA_PROJECT_KEY;
}

/**
 * Validates and persists a target Jira project key in `@forge/kvs` after verifying
 * the project exists and is accessible to the admin user.
 */
export async function saveConfiguredJiraProjectKey(rawProjectKey: unknown): Promise<string> {
  const normalized = typeof rawProjectKey === 'string' ? rawProjectKey.trim().toUpperCase() : '';
  if (!JIRA_PROJECT_KEY_RE.test(normalized)) {
    throw new Error(
      'INVALID_PAYLOAD: Enter a valid Jira project key (for example, CLIN or MED).'
    );
  }

  const accessibleKey = await findAccessibleJiraProjectByKey(normalized, 'user');
  if (!accessibleKey) {
    throw new Error(
      `PROJECT_NOT_FOUND: Jira project ${normalized} was not found or is not accessible to your account.`
    );
  }

  await kvs.set(JIRA_PROJECT_KEY_KVS_KEY, accessibleKey);
  return accessibleKey;
}

/**
 * Appends a newly created Jira **Major CAPA** issue key to `sim:createdJiraKeys`
 * (idempotently) so `sandboxReset.ts` can later locate and delete demo CAPAs.
 */
export async function recordCreatedJiraCapaKey(issueKey: string): Promise<void> {
  const normalized = normalizeNonEmptyString(issueKey);
  if (!normalized) {
    return;
  }

  // Read-modify-write deduplicated array in KVS; skips write if already recorded.
  const existing = await kvs.get<string[]>(SIM_CREATED_JIRA_KEYS_KVS_KEY);
  const keys = Array.isArray(existing) ? existing : [];
  if (!keys.includes(normalized)) {
    await kvs.set(SIM_CREATED_JIRA_KEYS_KVS_KEY, [...keys, normalized]);
  }
}

/**
 * User-context Confluence Cloud v2 discovery and **Controlled SOP** auto-setup.
 *
 * Architecture & Callers:
 * - Isolates Confluence REST v2 calls and scope/error translation behind a small
 *   backend module called by `src/resolvers/adminPageResolver.ts` (which enforces
 *   `ADMINISTER_PROJECTS` prior to invocation).
 * - Runs all Confluence calls strictly via `api.asUser().requestConfluence(...)` so
 *   space access always honors the signed-in administrator's own permissions.
 * - After persisting succeeded SOP mappings, performs a best-effort refresh of
 *   **Controlled SOP** Remote Issue Links on open **Major CAPA** work items using
 *   `deviation_events` metadata, `api.asApp()` Jira REST helpers, and non-fatal warnings.
 * - Degrades gracefully on optional-Confluence sites, un-upgraded missing scopes,
 *   empty space lists, and `401`/`403`/`404` responses without affecting Jira workflows.
 */
import api, { permissions, route } from '@forge/api';
import { getLatestDeviationEventByEscalatedCapaKey } from '../db/deviationEventsRepo';
import { normalizeCategoryKey, normalizeNonEmptyString } from './categoryNormalization';
import {
  DEFAULT_SOP_CATEGORY_MAPPINGS,
  DEFAULT_SOP_FALLBACK,
  resolveControlledSop,
  type ControlledSopRef,
  type SopCategoryMappings,
} from './escalationPolicy';
import {
  attachControlledSopRemoteLink,
  buildControlledSopGlobalId,
  buildControlledSopRemoteLinkUrl,
  DEMO_CAPA_LABEL,
  escapeJqlString,
  MAJOR_CAPA_ISSUE_TYPE,
  resolveAtlassianBaseUrl,
  searchJiraIssuesWithFallback,
  type JqlSearchIssue,
} from './jiraEscalationClient';
import {
  getConfiguredJiraProjectKey,
  getSopCategoryMappings,
  mergeSopCategoryMappings,
} from './sopMappingStore';

// -----------------------------------------------------------------------------
// Types & Constants
// -----------------------------------------------------------------------------

/** Granular Confluence OAuth2 scope required for `GET /wiki/api/v2/spaces`. */
export const READ_SPACE_CONFLUENCE_SCOPE = 'read:space:confluence';

/** Granular Confluence OAuth2 scope required for reading pages and properties. */
export const READ_PAGE_CONFLUENCE_SCOPE = 'read:page:confluence';

/** Granular Confluence OAuth2 scope required for creating pages and syncing properties. */
export const WRITE_PAGE_CONFLUENCE_SCOPE = 'write:page:confluence';

/** Confluence page content property key declared in `manifest.yml` (`contentPropertyKey`). */
export const SOP_BYLINE_CONTENT_PROPERTY_KEY = 'clinguard-sop-byline-props';

/** Preferred default Confluence space key matching ClinGuard's default Jira project key. */
export const DEFAULT_CONFLUENCE_SPACE_KEY = 'CLIN';

/**
 * Confluence v2 space types eligible for shared **Controlled SOP** pages.
 * Includes standard `global`, `collaboration`, and `knowledge_base` spaces
 * while excluding `personal`, `system`, `onboarding`, and `xflow_sample_space`.
 */
const ALLOWED_CONFLUENCE_SPACE_TYPES = new Set([
  'global',
  'collaboration',
  'knowledge_base',
]);

/** Confluence v2 `/wiki/api/v2/spaces` maximum page size. */
const CONFLUENCE_SPACES_PAGE_LIMIT = 250;

/** Defensive upper bound on cursor-paginated `/wiki/api/v2/spaces` requests. */
const MAX_CONFLUENCE_SPACE_PAGES = 20;

/** Validates Confluence v2 space IDs against path-traversal or whitespace input. */
const VALID_SPACE_ID_RE = /^[A-Za-z0-9_-]+$/;

/** Machine-readable fallback codes returned when space discovery or setup cannot proceed. */
export type ConfluenceSpaceErrorCode =
  | 'CONFLUENCE_SCOPE_MISSING'
  | 'CONFLUENCE_UNAVAILABLE'
  | 'CONFLUENCE_FORBIDDEN'
  | 'NO_GLOBAL_SPACES';

/** Machine-readable error codes returned for individual SOP page failures or setup errors. */
export type ConfluenceSopSetupErrorCode =
  | 'CONFLUENCE_SCOPE_MISSING'
  | 'CONFLUENCE_UNAVAILABLE'
  | 'CONFLUENCE_FORBIDDEN'
  | 'CONFLUENCE_REQUEST_FAILED';

/** Normalized result for a single created or reused **Controlled SOP** page. */
export interface AutoSetupSopPageResult {
  readonly sopCode: string;
  readonly sopVersion: string;
  readonly pageId: string;
  readonly title: string;
  readonly relativeUrl: string;
  readonly action: 'CREATED' | 'REUSED';
  readonly propertySynced: boolean;
}

/** Failure record returned when a single **Controlled SOP** page cannot be provisioned. */
export interface AutoSetupSopPageFailure {
  readonly sopCode: string;
  readonly sopVersion: string;
  readonly title: string;
  readonly errorCode: ConfluenceSopSetupErrorCode;
  readonly message: string;
}

/** Result returned by `autoSetupDefaultControlledSops` and `autoSetupDemoSopPages`. */
export interface AutoSetupControlledSopsResult {
  readonly mappings: SopCategoryMappings;
  readonly defaultFallback: ControlledSopRef;
  readonly spaceId: string;
  readonly pages: readonly AutoSetupSopPageResult[];
  readonly failedPages: readonly AutoSetupSopPageFailure[];
  readonly warnings: readonly string[];
  readonly updatedCapaKeys: readonly string[];
  readonly createdCount: number;
  readonly reusedCount: number;
  readonly errorCode?: ConfluenceSopSetupErrorCode;
  readonly message?: string;
}

/** Normalized Confluence shared space metadata for the admin space picker dropdown. */
export interface ConfluenceSpaceOption {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly webuiUrl: string | null;
}

/** Graceful result returned by `listConfluenceSpaces` and `listConfluenceSpacesForSopSetup`. */
export interface ConfluenceSpacesResult {
  readonly available: boolean;
  readonly spaces: readonly ConfluenceSpaceOption[];
  readonly defaultSpaceId: string | null;
  readonly errorCode?: ConfluenceSpaceErrorCode;
  readonly message?: string;
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

/** Standard plain-English message when `read:space:confluence` has not been granted yet. */
const SCOPE_MISSING_MESSAGE =
  'Confluence space discovery requires updated app permissions (read:space:confluence). Run "forge install --upgrade" on Jira and Confluence, or use the manual SOP mapping form below.';

/** Builds a consistent graceful-fallback response when Confluence spaces cannot be listed. */
function unavailableResult(
  errorCode: ConfluenceSpaceErrorCode,
  message: string
): ConfluenceSpacesResult {
  return {
    available: false,
    spaces: [],
    defaultSpaceId: null,
    errorCode,
    message,
  };
}

/** Checks a Forge OAuth2 scope safely, returning `null` if runtime permissions are unavailable. */
function checkHasScope(scope: string): boolean | null {
  try {
    if (typeof permissions?.hasScope !== 'function') {
      return null;
    }
    return permissions.hasScope(scope);
  } catch {
    return null;
  }
}

/** Normalizes Confluence `_links.webui` to always carry a leading `/wiki` path prefix. */
function normalizeConfluenceWebUrl(rawWebui: unknown): string | null {
  const webui = normalizeNonEmptyString(rawWebui);
  if (!webui) {
    return null;
  }
  if (webui === '/wiki' || webui.startsWith('/wiki/')) {
    return webui;
  }
  return webui.startsWith('/') ? `/wiki${webui}` : `/wiki/${webui}`;
}

/** Detects OAuth2 scope-mismatch error text returned by Forge or Confluence API gateways. */
function looksLikeScopeError(text: string): boolean {
  return /oauth.*scope|missing.*scope|scope.*does not match|insufficient.*scope|scope_mismatch|read:space:confluence|read:page:confluence|write:page:confluence/i.test(
    text
  );
}

/** Safely reads an HTTP error response body for diagnostic classification without throwing. */
async function readResponseErrorText(res: { text?: () => Promise<string> }): Promise<string> {
  try {
    return typeof res.text === 'function' ? await res.text() : '';
  } catch {
    return '';
  }
}

/** Extracts the `cursor` query param from a Confluence v2 `_links.next` URL or `Link` header. */
function extractNextSpaceCursor(nextLink: unknown, linkHeader: string | null): string | null {
  let candidate = normalizeNonEmptyString(nextLink);
  if (!candidate && linkHeader) {
    const match = /<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/i.exec(linkHeader);
    candidate = match?.[1]?.trim() ?? null;
  }
  if (!candidate) {
    return null;
  }
  try {
    const parsed = new URL(candidate, 'https://confluence.local');
    return normalizeNonEmptyString(parsed.searchParams.get('cursor'));
  } catch {
    return null;
  }
}

/** Safely reads the HTTP `Link` header when exposed by the Forge response object. */
function readLinkHeader(res: { headers?: { get?: (name: string) => string | null } }): string | null {
  try {
    return typeof res.headers?.get === 'function' ? res.headers.get('link') : null;
  } catch {
    return null;
  }
}

// -----------------------------------------------------------------------------
// Space Discovery
// -----------------------------------------------------------------------------

/**
 * Discovers current shared Confluence spaces (`global`, `collaboration`, and
 * `knowledge_base`) accessible to the signed-in user via `api.asUser()`,
 * following cursor pagination so newly created spaces past the first page
 * are always listed. Excludes `personal`, `system`, `onboarding`, and
 * `xflow_sample_space` spaces. Selects `CLIN` (case-insensitive) as
 * `defaultSpaceId` when present, otherwise falls back to the first eligible space.
 */
export async function listConfluenceSpaces(): Promise<ConfluenceSpacesResult> {
  if (checkHasScope(READ_SPACE_CONFLUENCE_SCOPE) === false) {
    return unavailableResult('CONFLUENCE_SCOPE_MISSING', SCOPE_MISSING_MESSAGE);
  }

  const spaces: ConfluenceSpaceOption[] = [];
  const seenSpaceIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  for (let pageIndex = 0; pageIndex < MAX_CONFLUENCE_SPACE_PAGES; pageIndex += 1) {
    const requestRoute = cursor
      ? route`/wiki/api/v2/spaces?status=current&limit=${CONFLUENCE_SPACES_PAGE_LIMIT}&cursor=${cursor}`
      : route`/wiki/api/v2/spaces?status=current&limit=${CONFLUENCE_SPACES_PAGE_LIMIT}`;

    let res;
    try {
      res = await api.asUser().requestConfluence(requestRoute);
    } catch (err) {
      if (spaces.length > 0) {
        break;
      }
      const errText = err instanceof Error ? err.message : String(err);
      if (looksLikeScopeError(errText)) {
        return unavailableResult('CONFLUENCE_SCOPE_MISSING', SCOPE_MISSING_MESSAGE);
      }
      return unavailableResult(
        'CONFLUENCE_UNAVAILABLE',
        'Confluence is currently unavailable on this site. Confluence setup is optional, and the manual SOP mapping form below still works.'
      );
    }

    if (!res.ok) {
      if (spaces.length > 0) {
        break;
      }
      const errorText = await readResponseErrorText(res);
      if (res.status === 401 || res.status === 403) {
        if (looksLikeScopeError(errorText)) {
          return unavailableResult('CONFLUENCE_SCOPE_MISSING', SCOPE_MISSING_MESSAGE);
        }
        return unavailableResult(
          'CONFLUENCE_FORBIDDEN',
          'Your account does not have permission to view Confluence spaces on this site. Ask a Confluence admin for access, or use the manual SOP mapping form below.'
        );
      }

      return unavailableResult(
        'CONFLUENCE_UNAVAILABLE',
        'Confluence is not installed or unavailable on this site. Confluence setup is optional, and the manual SOP mapping form below still works.'
      );
    }

    let data: {
      results?: Array<{
        id?: unknown;
        key?: unknown;
        name?: unknown;
        type?: unknown;
        status?: unknown;
        _links?: { webui?: unknown };
      }>;
      _links?: { next?: unknown };
    };
    try {
      data = (await res.json()) as typeof data;
    } catch {
      if (spaces.length > 0) {
        break;
      }
      return unavailableResult(
        'CONFLUENCE_UNAVAILABLE',
        'Received an unexpected response from Confluence while listing spaces. Try Refresh Spaces or use the manual SOP mapping form below.'
      );
    }

    const rawSpaces = Array.isArray(data?.results) ? data.results : [];
    for (const item of rawSpaces) {
      const type = normalizeNonEmptyString(item?.type)?.toLowerCase();
      const status = normalizeNonEmptyString(item?.status)?.toLowerCase();
      // Keep shared space types only (`global`, `collaboration`, `knowledge_base`) and current status.
      if (type && !ALLOWED_CONFLUENCE_SPACE_TYPES.has(type)) {
        continue;
      }
      if (status && status !== 'current') {
        continue;
      }

      const id =
        typeof item?.id === 'number'
          ? String(item.id)
          : normalizeNonEmptyString(item?.id);
      const key = normalizeNonEmptyString(item?.key);
      if (!id || !key || seenSpaceIds.has(id)) {
        continue;
      }

      seenSpaceIds.add(id);
      spaces.push({
        id,
        key,
        name: normalizeNonEmptyString(item?.name) ?? key,
        webuiUrl: normalizeConfluenceWebUrl(item?._links?.webui),
      });
    }

    const nextCursor = extractNextSpaceCursor(data?._links?.next, readLinkHeader(res));
    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  if (spaces.length === 0) {
    return unavailableResult(
      'NO_GLOBAL_SPACES',
      'No accessible shared Confluence spaces were found. Create a global, collaboration, or knowledge base space in Confluence (or request access) and click Refresh Spaces, or use the manual SOP mapping form below.'
    );
  }

  const clinSpace = spaces.find(
    (space) => space.key.toUpperCase() === DEFAULT_CONFLUENCE_SPACE_KEY
  );
  return {
    available: true,
    spaces,
    defaultSpaceId: clinSpace ? clinSpace.id : spaces[0].id,
  };
}

// -----------------------------------------------------------------------------
// Default Controlled SOP Provisioning
// -----------------------------------------------------------------------------

/** Validates and returns a non-empty Confluence `spaceId` safe for REST paths. */
export function validateConfluenceSpaceId(rawSpaceId: unknown): string {
  const spaceId = normalizeNonEmptyString(rawSpaceId);
  if (!spaceId || !VALID_SPACE_ID_RE.test(spaceId)) {
    throw new Error('INVALID_PAYLOAD: A valid Confluence spaceId is required.');
  }
  return spaceId;
}

/** Plain-English error message when page read/write scopes have not been granted yet. */
const PAGE_SCOPE_MISSING_MESSAGE =
  'Auto-creating Controlled SOP pages requires updated app permissions (read:page:confluence and write:page:confluence). Run "forge install --upgrade" on Jira and Confluence, then retry.';

interface DefaultSopDefinition {
  readonly sopCode: string;
  readonly sopVersion: string;
  readonly title: string;
  readonly categoryKeys: string[];
}

/**
 * Derives the unique canonical default **Controlled SOP** definitions directly
 * from `DEFAULT_SOP_CATEGORY_MAPPINGS` so codes, versions, titles, and category
 * keys share a single source of truth.
 */
function deriveDefaultSopDefinitions(): DefaultSopDefinition[] {
  const grouped = new Map<string, DefaultSopDefinition>();
  for (const [categoryKey, ref] of Object.entries(DEFAULT_SOP_CATEGORY_MAPPINGS)) {
    const key = `${ref.sopCode}:${ref.sopVersion}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.categoryKeys.push(categoryKey);
    } else {
      grouped.set(key, {
        sopCode: ref.sopCode,
        sopVersion: ref.sopVersion,
        title: ref.title,
        categoryKeys: [categoryKey],
      });
    }
  }
  return Array.from(grouped.values());
}

/** Escapes dynamic text before embedding into Confluence `storage` XHTML. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Builds clean, clearly synthetic zero-PHI Confluence `storage` HTML body copy. */
function buildSyntheticSopStorageHtml(def: DefaultSopDefinition): string {
  const categoryList = def.categoryKeys.map((key) => `<code>${escapeHtml(key)}</code>`).join(', ');
  const governanceNotes: Record<
    string,
    { purpose: string; regulatory: string; timeline: string; signOff: string }
  > = {
    'SOP-GCP-04': {
      purpose:
        'Defines how recurring Minor Deviations (such as out-of-window visits or delayed lab shipments) are tracked, escalated to a Major CAPA, investigated, and closed.',
      regulatory:
        'ICH E6 Good Clinical Practice (GCP) protocol deviation governance and 21 CFR Part 11 electronic record controls.',
      timeline:
        'Three unescalated Minor Deviations for the same trial and site within 30 days automatically open a Major CAPA with a 72-hour SLA.',
      signOff:
        'Closure requires root-cause documentation, Segregation of Duties review, and a verified 21 CFR Part 11 Electronic Signature using a Sign-Off PIN.',
    },
    'SOP-IRB-01': {
      purpose:
        'Prescribes immediate escalation, containment, and Institutional Review Board (IRB) notification steps for IRB-Reportable Deviations involving subject safety or consent.',
      regulatory:
        '21 CFR Part 56 IRB reporting expectations, ICH E6 safety oversight, and 21 CFR Part 11 electronic attestation.',
      timeline:
        'Every IRB-Reportable Deviation opens a Major CAPA immediately with a 24-hour SLA and prioritized QA Reviewer notification.',
      signOff:
        'Final disposition requires documented Note to File context, independent review, and a hash-chained 21 CFR Part 11 Electronic Signature.',
    },
    'SOP-EHR-02': {
      purpose:
        'Governs non-production Electronic Health Record (EHR) build verification checks across test (TST) and staging/support (SUP) environments prior to production promotion.',
      regulatory:
        'HealthIT change control, computerized system validation (CSV), and 21 CFR Part 11 audit-trail integrity.',
      timeline:
        'TST failures flag the linked EHR Build Change for follow-up; SUP failures block production promotion immediately and open a Major CAPA with a 24-hour SLA.',
      signOff:
        'Production release hold clears only after CAPA closure with verified Electronic Signature approval (Approved for Prod EHR / CAPA Closed).',
    },
  };

  const notes = governanceNotes[def.sopCode] ?? {
    purpose: 'Documents synthetic Controlled SOP governance procedures for ClinGuard demo evaluation.',
    regulatory: 'ICH E6 GCP and 21 CFR Part 11 electronic record governance.',
    timeline: 'Follow the configured Major CAPA SLA target after automated escalation.',
    signOff: 'Final closure requires a verified 21 CFR Part 11 Electronic Signature.',
  };

  return [
    `<p><strong>Document ID:</strong> ${escapeHtml(def.sopCode)} ${escapeHtml(def.sopVersion)} | <strong>Status:</strong> EFFECTIVE</p>`,
    `<p><em>Synthetic Demonstration Notice:</em> This page was auto-created by ClinGuard for evaluation and contains strictly synthetic procedural documentation with zero Protected Health Information (PHI).</p>`,
    `<h2>1. Purpose</h2>`,
    `<p>${escapeHtml(notes.purpose)}</p>`,
    `<h2>2. Scope &amp; Linked Categories</h2>`,
    `<p>Applies to ClinGuard automated escalations mapped to: ${categoryList}.</p>`,
    `<h2>3. Regulatory Reference</h2>`,
    `<p>${escapeHtml(notes.regulatory)}</p>`,
    `<h2>4. Escalation Timeline</h2>`,
    `<p>${escapeHtml(notes.timeline)}</p>`,
    `<h2>5. Electronic Sign-Off Reminder</h2>`,
    `<p>${escapeHtml(notes.signOff)}</p>`,
  ].join('');
}

interface ConfluenceSetupError {
  readonly errorCode: ConfluenceSopSetupErrorCode;
  readonly message: string;
}

interface ResolvedSopPage {
  readonly pageId: string;
  readonly title: string;
  readonly relativeUrl: string;
}

/** Classifies a Confluence REST error response into an actionable plain-English failure object. */
async function classifyConfluencePageError(
  res: { status: number; text?: () => Promise<string> },
  operation: string
): Promise<ConfluenceSetupError> {
  const errorText = await readResponseErrorText(res);
  if (res.status === 401 || res.status === 403) {
    if (looksLikeScopeError(errorText)) {
      return {
        errorCode: 'CONFLUENCE_SCOPE_MISSING',
        message: PAGE_SCOPE_MISSING_MESSAGE,
      };
    }
    return {
      errorCode: 'CONFLUENCE_FORBIDDEN',
      message: `Your account does not have permission to ${operation} in the selected Confluence space. Ask a space admin for Create Page permission, or pick another space.`,
    };
  }
  if (res.status === 404) {
    return {
      errorCode: 'CONFLUENCE_UNAVAILABLE',
      message:
        'The selected Confluence space or Confluence Cloud API is unavailable on this site. Click Refresh Spaces and try again.',
    };
  }
  return {
    errorCode: 'CONFLUENCE_REQUEST_FAILED',
    message: `Confluence returned HTTP ${res.status} while trying to ${operation}. Fix the issue and retry auto-setup.`,
  };
}

/** Normalizes any thrown Confluence client error into a structured failure object. */
function classifyThrownConfluenceError(
  err: unknown,
  operation: string
): ConfluenceSetupError {
  const errText = err instanceof Error ? err.message : String(err);
  if (looksLikeScopeError(errText)) {
    return {
      errorCode: 'CONFLUENCE_SCOPE_MISSING',
      message: PAGE_SCOPE_MISSING_MESSAGE,
    };
  }
  return {
    errorCode: 'CONFLUENCE_UNAVAILABLE',
    message: `Unable to reach Confluence while trying to ${operation}. Confluence setup is optional and you can retry later.`,
  };
}

/** Returns true when a stored `clinguard-sop-byline-props` value already matches the expected metadata. */
function bylinePropertyMatches(
  actual: unknown,
  expected: { sopCode: string; sopVersion: string; governanceStatus: string; title: string }
): boolean {
  if (!actual || typeof actual !== 'object') {
    return false;
  }
  const obj = actual as Record<string, unknown>;
  return (
    obj.sopCode === expected.sopCode &&
    obj.sopVersion === expected.sopVersion &&
    obj.governanceStatus === expected.governanceStatus &&
    obj.title === expected.title
  );
}

/** Extracts a string ID safely from a Confluence v2 page or property response payload. */
function extractEntityId(rawId: unknown): string | null {
  if (typeof rawId === 'number' && Number.isFinite(rawId)) {
    return String(rawId);
  }
  return normalizeNonEmptyString(rawId);
}

/** Finds an existing current page with the exact title in the selected space. */
async function findExistingSopPage(
  spaceId: string,
  title: string
): Promise<{ ok: true; page: ResolvedSopPage | null } | ({ ok: false } & ConfluenceSetupError)> {
  let res;
  try {
    res = await api
      .asUser()
      .requestConfluence(
        route`/wiki/api/v2/pages?space-id=${spaceId}&title=${title}&status=current`
      );
  } catch (err) {
    return { ok: false, ...classifyThrownConfluenceError(err, `search for "${title}"`) };
  }

  if (!res.ok) {
    return { ok: false, ...(await classifyConfluencePageError(res, `search for "${title}"`)) };
  }

  let data: {
    results?: Array<{
      id?: unknown;
      title?: unknown;
      status?: unknown;
      spaceId?: unknown;
      _links?: { webui?: unknown };
    }>;
  };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    return {
      ok: false,
      errorCode: 'CONFLUENCE_UNAVAILABLE',
      message: `Received an unexpected response from Confluence while searching for "${title}".`,
    };
  }

  const results = Array.isArray(data?.results) ? data.results : [];
  const match = results.find((item) => {
    const itemTitle = normalizeNonEmptyString(item?.title);
    const itemStatus = normalizeNonEmptyString(item?.status)?.toLowerCase();
    const itemSpaceId = extractEntityId(item?.spaceId);
    if (itemTitle !== title) {
      return false;
    }
    if (itemStatus && itemStatus !== 'current') {
      return false;
    }
    if (itemSpaceId && itemSpaceId !== spaceId) {
      return false;
    }
    return Boolean(extractEntityId(item?.id));
  });

  if (!match) {
    return { ok: true, page: null };
  }

  const pageId = extractEntityId(match.id)!;
  const relativeUrl =
    normalizeConfluenceWebUrl(match._links?.webui) ?? `/wiki/spaces/${spaceId}/pages/${pageId}`;
  return {
    ok: true,
    page: {
      pageId,
      title,
      relativeUrl,
    },
  };
}

/** Creates a published Confluence **Controlled SOP** page with synthetic `storage` HTML. */
async function createSopPage(
  spaceId: string,
  def: DefaultSopDefinition
): Promise<{ ok: true; page: ResolvedSopPage } | ({ ok: false } & ConfluenceSetupError)> {
  let res;
  try {
    res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spaceId,
        status: 'current',
        title: def.title,
        body: {
          representation: 'storage',
          value: buildSyntheticSopStorageHtml(def),
        },
      }),
    });
  } catch (err) {
    return { ok: false, ...classifyThrownConfluenceError(err, `create "${def.title}"`) };
  }

  if (!res.ok) {
    return { ok: false, ...(await classifyConfluencePageError(res, `create "${def.title}"`)) };
  }

  let created: { id?: unknown; title?: unknown; _links?: { webui?: unknown } };
  try {
    created = (await res.json()) as typeof created;
  } catch {
    return {
      ok: false,
      errorCode: 'CONFLUENCE_UNAVAILABLE',
      message: `Received an unexpected response from Confluence after creating "${def.title}".`,
    };
  }

  const pageId = extractEntityId(created?.id);
  if (!pageId) {
    return {
      ok: false,
      errorCode: 'CONFLUENCE_REQUEST_FAILED',
      message: `Confluence did not return a page ID after creating "${def.title}".`,
    };
  }

  const relativeUrl =
    normalizeConfluenceWebUrl(created._links?.webui) ?? `/wiki/spaces/${spaceId}/pages/${pageId}`;
  return {
    ok: true,
    page: {
      pageId,
      title: normalizeNonEmptyString(created.title) ?? def.title,
      relativeUrl,
    },
  };
}

/** Formats the short Confluence byline item title so it stays compact next to page metadata. */
function formatSopBylineTitle(def: DefaultSopDefinition): string {
  return `${def.sopCode} ${def.sopVersion} · EFFECTIVE`;
}

/**
 * Ensures `clinguard-sop-byline-props` exists and matches the expected SOP metadata
 * (`POST` when absent, `PUT` with incremented property version when stale).
 */
async function syncSopBylineProperty(
  pageId: string,
  def: DefaultSopDefinition
): Promise<{ ok: true } | ({ ok: false } & ConfluenceSetupError)> {
  const expectedValue = {
    sopCode: def.sopCode,
    sopVersion: def.sopVersion,
    governanceStatus: 'EFFECTIVE',
    title: formatSopBylineTitle(def),
  };

  let getRes;
  try {
    getRes = await api
      .asUser()
      .requestConfluence(
        route`/wiki/api/v2/pages/${pageId}/properties?key=${SOP_BYLINE_CONTENT_PROPERTY_KEY}`
      );
  } catch (err) {
    return { ok: false, ...classifyThrownConfluenceError(err, `read metadata on page ${pageId}`) };
  }

  if (!getRes.ok) {
    return {
      ok: false,
      ...(await classifyConfluencePageError(getRes, `read metadata on page ${pageId}`)),
    };
  }

  let listJson: {
    results?: Array<{
      id?: unknown;
      key?: unknown;
      value?: unknown;
      version?: { number?: unknown };
    }>;
  };
  try {
    listJson = (await getRes.json()) as typeof listJson;
  } catch {
    return {
      ok: false,
      errorCode: 'CONFLUENCE_UNAVAILABLE',
      message: `Received an unexpected response while reading metadata for "${def.title}".`,
    };
  }

  const results = Array.isArray(listJson?.results) ? listJson.results : [];
  const existing = results.find((item) => item?.key === SOP_BYLINE_CONTENT_PROPERTY_KEY);

  if (!existing) {
    let postRes;
    try {
      postRes = await api
        .asUser()
        .requestConfluence(route`/wiki/api/v2/pages/${pageId}/properties`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            key: SOP_BYLINE_CONTENT_PROPERTY_KEY,
            value: expectedValue,
          }),
        });
    } catch (err) {
      return {
        ok: false,
        ...classifyThrownConfluenceError(err, `save metadata on page ${pageId}`),
      };
    }

    if (!postRes.ok) {
      return {
        ok: false,
        ...(await classifyConfluencePageError(postRes, `save metadata on page ${pageId}`)),
      };
    }
    return { ok: true };
  }

  if (bylinePropertyMatches(existing.value, expectedValue)) {
    return { ok: true };
  }

  const propertyId = extractEntityId(existing.id);
  if (!propertyId) {
    return {
      ok: false,
      errorCode: 'CONFLUENCE_REQUEST_FAILED',
      message: `Existing metadata property on "${def.title}" is missing an ID and could not be updated.`,
    };
  }

  const currentVersion =
    typeof existing.version?.number === 'number' && Number.isFinite(existing.version.number)
      ? existing.version.number
      : 1;

  let putRes;
  try {
    putRes = await api
      .asUser()
      .requestConfluence(route`/wiki/api/v2/pages/${pageId}/properties/${propertyId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: SOP_BYLINE_CONTENT_PROPERTY_KEY,
          value: expectedValue,
          version: {
            number: currentVersion + 1,
            message: 'Synced by ClinGuard Controlled SOP auto-setup',
          },
        }),
      });
  } catch (err) {
    return {
      ok: false,
      ...classifyThrownConfluenceError(err, `update metadata on page ${pageId}`),
    };
  }

  if (!putRes.ok) {
    return {
      ok: false,
      ...(await classifyConfluencePageError(putRes, `update metadata on page ${pageId}`)),
    };
  }
  return { ok: true };
}

/** Returns true when a Jira issue is in a `Done`/closed status category. */
function isDoneStatus(issue: JqlSearchIssue): boolean {
  const cat = issue.fields?.status?.statusCategory;
  const catKey = typeof cat?.key === 'string' ? cat.key.toLowerCase() : '';
  const catName = typeof cat?.name === 'string' ? cat.name.toLowerCase() : '';
  const statusName =
    typeof issue.fields?.status?.name === 'string' ? issue.fields.status.name.toLowerCase() : '';
  return catKey === 'done' || catName === 'done' || statusName === 'done';
}

/** Extracts the normalized SOP code from a `clinguard:sop:<code>:<version>` remote-link `globalId`. */
function parseSopCodeFromGlobalId(globalId: unknown): string | null {
  if (typeof globalId !== 'string') {
    return null;
  }
  const match = /^clinguard:sop:([^:]+):/i.exec(globalId.trim());
  return match ? match[1].trim().toUpperCase() : null;
}

interface ExistingRemoteLink {
  readonly globalId?: unknown;
  readonly object?: { readonly url?: unknown; readonly title?: unknown };
}

/** Reads existing Jira Remote Issue Links for a single **Major CAPA** work item. */
async function fetchIssueRemoteLinks(capaKey: string): Promise<ExistingRemoteLink[]> {
  const response = await api.asApp().requestJira(route`/rest/api/3/issue/${capaKey}/remotelink`);
  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(`HTTP ${response.status} reading remote links: ${bodyText}`);
  }
  const data = await response.json();
  return Array.isArray(data) ? (data as ExistingRemoteLink[]) : [];
}

/** Resolves the governing **Controlled SOP** from this run's succeeded pages for an open **Major CAPA**. */
async function resolveCapaTargetSopRef(params: {
  readonly capaKey: string;
  readonly existingLinks: readonly ExistingRemoteLink[];
  readonly succeededByCode: ReadonlyMap<string, ControlledSopRef>;
  readonly mappings: SopCategoryMappings;
}): Promise<ControlledSopRef | null> {
  const { capaKey, existingLinks, succeededByCode, mappings } = params;

  let deviationCategory: string | null = null;
  try {
    const row = await getLatestDeviationEventByEscalatedCapaKey(capaKey);
    deviationCategory = normalizeCategoryKey(row?.deviationCategory);
  } catch {
    // SQL lookup is best-effort; fall back to existing remote-link `globalId` tags.
  }

  // 1. Explicit category mapping in KVS/defaults takes precedence; never fall through to overwrite a custom/failed SOP.
  if (deviationCategory) {
    const explicitRef = mappings[deviationCategory];
    if (explicitRef) {
      return succeededByCode.get(explicitRef.sopCode.toUpperCase()) ?? null;
    }
  }

  // 2. Otherwise inspect existing `clinguard:sop:<code>:<version>` remote links.
  let sawAnyClinguardSopLink = false;
  for (const link of existingLinks) {
    const code = parseSopCodeFromGlobalId(link.globalId);
    if (!code) {
      continue;
    }
    sawAnyClinguardSopLink = true;
    const matched = succeededByCode.get(code);
    if (matched) {
      return matched;
    }
  }
  // Do not overwrite custom SOP links or SOPs that failed to provision in a partial run.
  if (sawAnyClinguardSopLink) {
    return null;
  }

  // 3. Fallback resolution for unlinked CAPAs with a stored deviation category.
  if (deviationCategory) {
    const fallbackRef = resolveControlledSop(deviationCategory, mappings);
    return succeededByCode.get(fallbackRef.sopCode.toUpperCase()) ?? null;
  }

  return null;
}

/**
 * Refreshes **Controlled SOP** Remote Issue Links on open/active **Major CAPA** work items
 * (matching both native `Major CAPA` issue type and `clinguard-capa` fallback label,
 * excluding `Done`/closed status category). Per-issue errors are captured as non-fatal warnings.
 */
async function refreshOpenMajorCapaSopLinks(params: {
  readonly succeededByCode: ReadonlyMap<string, ControlledSopRef>;
  readonly mappings: SopCategoryMappings;
}): Promise<{ updatedCapaKeys: string[]; warnings: string[] }> {
  const { succeededByCode, mappings } = params;
  const updatedCapaKeys: string[] = [];
  const warnings: string[] = [];

  if (succeededByCode.size === 0) {
    return { updatedCapaKeys, warnings };
  }

  let openCapas: JqlSearchIssue[];
  let baseUrl: string;
  try {
    const projectKey = await getConfiguredJiraProjectKey('app');
    const escapedProject = escapeJqlString(projectKey);
    [openCapas, baseUrl] = await Promise.all([
      searchJiraIssuesWithFallback({
        primaryJql: `project = "${escapedProject}" AND (issuetype = "${MAJOR_CAPA_ISSUE_TYPE}" OR labels = "${DEMO_CAPA_LABEL}") AND statusCategory != Done ORDER BY created ASC`,
        fallbackJql: `project = "${escapedProject}" AND labels = "${DEMO_CAPA_LABEL}" AND statusCategory != Done ORDER BY created ASC`,
        fields: ['status', 'labels'],
        maxResults: 100,
        actor: 'app',
      }),
      resolveAtlassianBaseUrl(),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`Could not search open Major CAPA work items to refresh SOP links: ${msg}`);
    return { updatedCapaKeys, warnings };
  }

  const activeCapas = openCapas.filter((issue) => issue.key && !isDoneStatus(issue));
  for (const issue of activeCapas) {
    try {
      const existingLinks = await fetchIssueRemoteLinks(issue.key);
      const targetRef = await resolveCapaTargetSopRef({
        capaKey: issue.key,
        existingLinks,
        succeededByCode,
        mappings,
      });
      if (!targetRef) {
        continue;
      }

      const expectedGlobalId = buildControlledSopGlobalId(targetRef);
      const expectedUrl = buildControlledSopRemoteLinkUrl(targetRef.relativeUrl, baseUrl);
      const alreadyCurrent = existingLinks.some(
        (link) => link.globalId === expectedGlobalId && link.object?.url === expectedUrl
      );
      if (alreadyCurrent) {
        continue;
      }

      await attachControlledSopRemoteLink(issue.key, targetRef);
      updatedCapaKeys.push(issue.key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Could not refresh Controlled SOP remote link on ${issue.key}: ${msg}`);
    }
  }

  return { updatedCapaKeys, warnings };
}

/**
 * Creates or reuses ClinGuard's three default **Controlled SOP** pages in `spaceId`
 * strictly via `api.asUser()`, syncs `clinguard-sop-byline-props`, merges succeeded
 * category references into `@forge/kvs` without disturbing custom or failed mappings,
 * and (by default) refreshes **Controlled SOP** remote links on open **Major CAPA**s.
 */
export async function autoSetupDefaultControlledSops(
  rawSpaceId: unknown
): Promise<AutoSetupControlledSopsResult> {
  const spaceId = validateConfluenceSpaceId(rawSpaceId);
  const defs = deriveDefaultSopDefinitions();

  if (
    checkHasScope(READ_PAGE_CONFLUENCE_SCOPE) === false ||
    checkHasScope(WRITE_PAGE_CONFLUENCE_SCOPE) === false
  ) {
    const mappings = await getSopCategoryMappings();
    return {
      mappings,
      defaultFallback: DEFAULT_SOP_FALLBACK,
      spaceId,
      pages: [],
      failedPages: defs.map((def) => ({
        sopCode: def.sopCode,
        sopVersion: def.sopVersion,
        title: def.title,
        errorCode: 'CONFLUENCE_SCOPE_MISSING',
        message: PAGE_SCOPE_MISSING_MESSAGE,
      })),
      warnings: [],
      updatedCapaKeys: [],
      createdCount: 0,
      reusedCount: 0,
      errorCode: 'CONFLUENCE_SCOPE_MISSING',
      message: PAGE_SCOPE_MISSING_MESSAGE,
    };
  }

  const pages: AutoSetupSopPageResult[] = [];
  const failedPages: AutoSetupSopPageFailure[] = [];
  const warnings: string[] = [];
  const succeededCategoryUpdates: Record<string, ControlledSopRef> = {};
  const succeededByCode = new Map<string, ControlledSopRef>();
  let createdCount = 0;
  let reusedCount = 0;

  const recordFailureAndShouldAbort = (
    index: number,
    failure: ConfluenceSetupError
  ): boolean => {
    const def = defs[index];
    failedPages.push({
      sopCode: def.sopCode,
      sopVersion: def.sopVersion,
      title: def.title,
      errorCode: failure.errorCode,
      message: failure.message,
    });
    if (failure.errorCode !== 'CONFLUENCE_SCOPE_MISSING') {
      return false;
    }
    for (const remaining of defs.slice(index + 1)) {
      failedPages.push({
        sopCode: remaining.sopCode,
        sopVersion: remaining.sopVersion,
        title: remaining.title,
        errorCode: 'CONFLUENCE_SCOPE_MISSING',
        message: PAGE_SCOPE_MISSING_MESSAGE,
      });
    }
    return true;
  };

  for (let i = 0; i < defs.length; i += 1) {
    const def = defs[i];
    const existingResult = await findExistingSopPage(spaceId, def.title);
    if (!existingResult.ok) {
      if (recordFailureAndShouldAbort(i, existingResult)) {
        break;
      }
      continue;
    }

    let action: 'CREATED' | 'REUSED';
    let targetPage: ResolvedSopPage;
    if (existingResult.page) {
      action = 'REUSED';
      targetPage = existingResult.page;
    } else {
      const createdResult = await createSopPage(spaceId, def);
      if (!createdResult.ok) {
        if (recordFailureAndShouldAbort(i, createdResult)) {
          break;
        }
        continue;
      }
      action = 'CREATED';
      targetPage = createdResult.page;
    }

    const propSyncResult = await syncSopBylineProperty(targetPage.pageId, def);
    const propertySynced = propSyncResult.ok;
    if (!propSyncResult.ok) {
      warnings.push(
        `Linked ${def.sopCode} (${targetPage.pageId}), but could not sync byline metadata: ${propSyncResult.message}`
      );
    }

    if (action === 'CREATED') {
      createdCount += 1;
    } else {
      reusedCount += 1;
    }

    pages.push({
      sopCode: def.sopCode,
      sopVersion: def.sopVersion,
      pageId: targetPage.pageId,
      title: targetPage.title,
      relativeUrl: targetPage.relativeUrl,
      action,
      propertySynced,
    });

    const sopRef: ControlledSopRef = {
      sopCode: def.sopCode,
      sopVersion: def.sopVersion,
      title: targetPage.title,
      pageId: targetPage.pageId,
      relativeUrl: targetPage.relativeUrl,
    };
    for (const categoryKey of def.categoryKeys) {
      succeededCategoryUpdates[categoryKey] = sopRef;
    }
    succeededByCode.set(def.sopCode.toUpperCase(), sopRef);
  }

  const mappings =
    Object.keys(succeededCategoryUpdates).length > 0
      ? await mergeSopCategoryMappings(succeededCategoryUpdates)
      : await getSopCategoryMappings();

  let updatedCapaKeys: string[] = [];
  if (succeededByCode.size > 0) {
    const refreshResult = await refreshOpenMajorCapaSopLinks({
      succeededByCode,
      mappings,
    });
    updatedCapaKeys = refreshResult.updatedCapaKeys;
    warnings.push(...refreshResult.warnings);
  }

  let errorCode: ConfluenceSopSetupErrorCode | undefined;
  let message: string | undefined;
  if (failedPages.length > 0) {
    errorCode = failedPages[0].errorCode;
    if (pages.length === 0) {
      message = failedPages[0].message;
    } else {
      const failedCodes = failedPages.map((item) => item.sopCode).join(', ');
      message = `Completed ${pages.length} of ${defs.length} SOP pages (${createdCount} created, ${reusedCount} reused). Failed: ${failedCodes}.`;
    }
  }

  return {
    mappings,
    defaultFallback: DEFAULT_SOP_FALLBACK,
    spaceId,
    pages,
    failedPages,
    warnings,
    updatedCapaKeys,
    createdCount,
    reusedCount,
    ...(errorCode ? { errorCode } : {}),
    ...(message ? { message } : {}),
  };
}

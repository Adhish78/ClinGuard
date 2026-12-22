/**
 * Isolated resolver for `confluence:contentBylineItem` (`clinguard-sop-byline`).
 *
 * Architecture & Callers:
 * - Mounted in `manifest.yml` (`confluence:contentBylineItem` -> `sopBylineResolverFn`)
 *   and exported via `src/index.ts`.
 * - Invoked from `src/frontend/sop-byline.jsx` to display **Controlled SOP** metadata,
 *   effective version, and linked Jira **Major CAPA** issues on Confluence SOP pages.
 * - Per ADR-0003, Confluence's `@forge/sql` store is isolated from Jira's compliance
 *   database and `requestTeamworkGraph()` is user-context only, so this module executes
 *   strictly via `api.asUser()` (Confluence/Jira REST + Teamwork Graph) with zero
 *   `@forge/sql` or `api.asApp()` usage.
 * - Tested in `tests/integration/sopBylineResolver.test.ts`.
 */
import api, { route } from '@forge/api';
import Resolver from '@forge/resolver';
import {
  extractCloudIdFromContext,
  readUserJiraBaseUrl,
} from '../graph/jiraUserGraphContext';
import { executePersistedTeamworkGraphQuery } from '../graph/teamworkGraphClient';
import {
  asNonEmptyString,
  parseSopCodeAndVersion,
  projectSopBylineViewModel,
  type ConfluencePageSummary,
  type RawJiraWorkItemNode,
  type SopBylineContentProperty,
} from '../graph/teamworkGraphViewModel';

// -----------------------------------------------------------------------------
// Constants & Input Validation Helpers
// -----------------------------------------------------------------------------

/** Confluence page content property key declared in `manifest.yml` (`contentPropertyKey`). */
export const SOP_BYLINE_CONTENT_PROPERTY_KEY = 'clinguard-sop-byline-props';

/** Escapes RegExp metacharacters before building a path-boundary `pageId` matcher. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Verifies an authenticated Confluence user principal (`context.accountId`) is present. */
function resolveAccountId(context: Record<string, unknown> | undefined): string {
  const accountId = asNonEmptyString(context?.accountId);
  if (!accountId) {
    throw new Error('FORBIDDEN: Authenticated Confluence session context.accountId is required.');
  }
  return accountId;
}

/**
 * Resolves the target Confluence `pageId` from explicit resolver payload (`pageId` /
 * `contentId`) or Forge `context.extension.content.id` (supporting numeric or string IDs).
 */
function resolvePageId(
  payload: unknown,
  context: Record<string, unknown> | undefined
): string {
  const rawPayload = payload as { pageId?: unknown; contentId?: unknown } | undefined;
  const fromPayload =
    asNonEmptyString(rawPayload?.pageId) ?? asNonEmptyString(rawPayload?.contentId);
  if (fromPayload) {
    return fromPayload;
  }

  // Confluence extension context may pass numeric content IDs depending on UI runtime version.
  const ext = context?.extension as { content?: { id?: unknown } } | undefined;
  const fromContext =
    typeof ext?.content?.id === 'number'
      ? String(ext.content.id)
      : asNonEmptyString(ext?.content?.id);
  if (fromContext) {
    return fromContext;
  }

  throw new Error('INVALID_PAYLOAD: Confluence pageId is required.');
}

// -----------------------------------------------------------------------------
// Confluence REST & Jira Remote-Link Fallback Readers
// -----------------------------------------------------------------------------

/**
 * Reads the **Controlled SOP** page summary and optional `clinguard-sop-byline-props`
 * Confluence content property strictly under the caller's session (`api.asUser()`).
 */
async function readConfluenceSopPage(pageId: string): Promise<{
  readonly page: ConfluencePageSummary;
  readonly contentProperty: SopBylineContentProperty | null;
}> {
  // Fetch page metadata and custom content property in parallel; missing properties must not fail the byline.
  const [pageRes, propsRes] = await Promise.all([
    api.asUser().requestConfluence(route`/wiki/api/v2/pages/${pageId}`),
    api
      .asUser()
      .requestConfluence(
        route`/wiki/api/v2/pages/${pageId}/properties?key=${SOP_BYLINE_CONTENT_PROPERTY_KEY}`
      )
      .catch(() => null),
  ]);

  if (!pageRes.ok) {
    throw new Error(
      `CONFLUENCE_PAGE_NOT_ACCESSIBLE: Unable to read page ${pageId} (${pageRes.status}).`
    );
  }

  const pageJson = (await pageRes.json()) as {
    id?: string | number;
    title?: string;
    status?: string;
    spaceId?: string;
    _links?: { webui?: string };
  };

  // Extract the structured `clinguard-sop-byline-props` value when present and object-shaped.
  let contentProperty: SopBylineContentProperty | null = null;
  if (propsRes && propsRes.ok) {
    try {
      const propsJson = (await propsRes.json()) as {
        results?: Array<{ key?: string; value?: unknown }>;
      };
      const match = (propsJson.results ?? []).find(
        (item) => item.key === SOP_BYLINE_CONTENT_PROPERTY_KEY
      );
      if (match?.value && typeof match.value === 'object') {
        contentProperty = match.value as SopBylineContentProperty;
      }
    } catch {
      contentProperty = null;
    }
  }

  // Normalize Confluence `_links.webui` to always carry a `/wiki` prefix for relative URL assembly.
  const webui = asNonEmptyString(pageJson._links?.webui);
  return {
    page: {
      pageId: pageJson.id !== undefined ? String(pageJson.id) : pageId,
      title: asNonEmptyString(pageJson.title) ?? `Confluence Page ${pageId}`,
      status: asNonEmptyString(pageJson.status) ?? 'current',
      spaceKey: asNonEmptyString(pageJson.spaceId),
      webUrl: webui ? (webui.startsWith('/wiki') ? webui : `/wiki${webui}`) : null,
    },
    contentProperty,
  };
}

/**
 * User-context Jira REST fallback invoked when Teamwork Graph returns zero **Major CAPA**
 * items (for example, right after remote link creation before graph indexing catches up, or
 * when TWG returns only non-CAPA nodes).
 *
 * Enforces an exact path-boundary regex around `pageId` so page `101` never falsely
 * matches `/pages/1012` in remote link URLs.
 */
async function findLinkedCapasViaJiraRestFallback(params: {
  readonly pageId: string;
  readonly sopCode: string | null;
}): Promise<RawJiraWorkItemNode[]> {
  // Boundary-anchored matcher avoids substring collisions like `pages/12` matching `pages/123`.
  const pageUrlPattern = new RegExp(`(?:^|/)pages/${escapeRegExp(params.pageId)}(?:[/?#]|$)`);

  try {
    // 1. Search recent Jira Major CAPA or `clinguard-capa` fallback work items as the authenticated user (`maxResults: 25`).
    const runCapaJql = (jql: string) =>
      api.asUser().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jql,
          fields: ['summary', 'status', 'issuetype', 'labels'],
          maxResults: 25,
        }),
      });

    let searchRes = await runCapaJql(
      '(issuetype = "Major CAPA" OR labels = "clinguard-capa") ORDER BY updated DESC'
    );
    if (!searchRes.ok) {
      searchRes = await runCapaJql('labels = "clinguard-capa" ORDER BY updated DESC');
    }
    if (!searchRes.ok) {
      return [];
    }

    const searchJson = (await searchRes.json()) as {
      issues?: Array<{
        id?: string;
        key?: string;
        fields?: {
          summary?: string;
          issuetype?: { name?: string };
          labels?: unknown;
          status?: { name?: string; statusCategory?: { key?: string; name?: string } };
        };
      }>;
    };

    // 2. Inspect each Major CAPA's Remote Issue Links for a matching SOP globalId, pageId URL, or SOP code title.
    const matched: RawJiraWorkItemNode[] = [];
    for (const issue of searchJson.issues ?? []) {
      if (!issue.key) {
        continue;
      }

      const rlRes = await api
        .asUser()
        .requestJira(route`/rest/api/3/issue/${issue.key}/remotelink`)
        .catch(() => null);
      if (!rlRes || !rlRes.ok) {
        continue;
      }

      const links = (await rlRes.json()) as Array<{
        globalId?: unknown;
        object?: { url?: unknown; title?: unknown };
      }>;
      const matchesSop = (Array.isArray(links) ? links : []).some((link) => {
        const globalId = typeof link.globalId === 'string' ? link.globalId : '';
        const url = typeof link.object?.url === 'string' ? link.object.url : '';
        const title = typeof link.object?.title === 'string' ? link.object.title : '';

        if (params.sopCode && globalId.startsWith(`clinguard:sop:${params.sopCode}:`)) {
          return true;
        }
        if (pageUrlPattern.test(url)) {
          return true;
        }
        if (params.sopCode && title.toUpperCase().includes(params.sopCode.toUpperCase())) {
          return true;
        }
        return false;
      });

      if (matchesSop) {
        const labels = Array.isArray(issue.fields?.labels)
          ? issue.fields!.labels.filter((l): l is string => typeof l === 'string')
          : [];
        matched.push({
          __typename: 'JiraWorkItem',
          issueId: issue.id ?? null,
          key: issue.key,
          summary: issue.fields?.summary ?? issue.key,
          issueType: issue.fields?.issuetype ?? { name: 'Major CAPA' },
          labels,
          status: issue.fields?.status ?? null,
        });
      }
    }
    return matched;
  } catch {
    return [];
  }
}

// -----------------------------------------------------------------------------
// Forge Resolver Definitions
// -----------------------------------------------------------------------------

const resolver = new Resolver();

/**
 * Loads **Controlled SOP** governance state and linked **Major CAPA** work items for the
 * active Confluence page, combining persisted Teamwork Graph queries with a user-context
 * Jira REST fallback.
 */
resolver.define('getSopBylineState', async ({ payload, context }) => {
  // 1. Validate authenticated Confluence session and extract target `pageId` + pagination cursor.
  resolveAccountId(context);
  const pageId = resolvePageId(payload, context);

  const body = (payload ?? {}) as { first?: unknown; after?: unknown };
  const requestedFirst = typeof body.first === 'number' ? body.first : undefined;
  const after = typeof body.after === 'string' ? body.after : undefined;

  // 2. Read the Confluence SOP page and resolve the site's Jira base URL in parallel.
  const [{ page, contentProperty }, jiraBaseUrl] = await Promise.all([
    readConfluenceSopPage(pageId),
    readUserJiraBaseUrl(),
  ]);

  const { sopCode: sopCodeHint } = parseSopCodeAndVersion(page.title, contentProperty);

  // 3. Query Teamwork Graph via persisted `customQuery` (`SOP_LINKED_CAPAS`) as the current user.
  const cloudId = extractCloudIdFromContext(context);
  const twgResult = await executePersistedTeamworkGraphQuery({
    kind: 'SOP_LINKED_CAPAS',
    queryParams: {
      pageId,
      pageAri: `ari:cloud:confluence:${cloudId ?? ''}:page/${pageId}`,
      ...(sopCodeHint ? { sopCode: sopCodeHint } : {}),
    },
    first: requestedFirst,
    after,
  });

  // 4. Project initial view model; if TWG returned zero Major CAPAs, fall back to Jira Remote Links.
  const initialViewModel = projectSopBylineViewModel({
    page,
    contentProperty,
    nodes: twgResult.nodes,
    jiraBaseUrl,
  });

  const fallbackCapas =
    initialViewModel.linkedCapas.length > 0
      ? []
      : await findLinkedCapasViaJiraRestFallback({ pageId, sopCode: sopCodeHint });

  const viewModel =
    fallbackCapas.length > 0
      ? projectSopBylineViewModel({
          page,
          contentProperty,
          nodes: twgResult.nodes,
          fallbackCapas,
          jiraBaseUrl,
        })
      : initialViewModel;

  // 5. Return projected SOP view model along with TWG query status and cursor pagination info.
  return {
    ...viewModel,
    queryKey: twgResult.queryKey,
    first: twgResult.first,
    twgStatus: twgResult.ok ? 'OK' : 'QUERY_ERROR',
    twgErrors: twgResult.errors,
    pageInfo: twgResult.pageInfo,
  };
});

/** Exported Forge function handler bound to `sopBylineResolverFn` in `manifest.yml`. */
export const sopBylineResolver = resolver.getDefinitions();

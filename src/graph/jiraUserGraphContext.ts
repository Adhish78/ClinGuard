/**
 * User-context (`api.asUser()`) Jira REST helpers for Teamwork Graph traceability
 * and Confluence **Controlled SOP** byline URL/CAPA resolution.
 * Never accesses `@forge/sql` or `api.asApp()`.
 *
 * Architecture & Callers:
 * - Implements the user-scoped REST fallback and base-URL lookup described in ADR 0003
 *   so Confluence and Jira UI sessions never rely on privileged `asApp()` calls for graph context.
 * - `resolvers/issuePanelResolver.ts` calls `readUserJiraBaseUrl` and
 *   `readUserJiraTraceabilityContext` to resolve `issueId` for persisted Teamwork Graph queries
 *   and supplement graph results with live Jira issue links and Confluence Remote Links.
 * - `resolvers/sopBylineResolver.ts` calls `readUserJiraBaseUrl` to construct absolute Jira
 *   clickable URLs for **Major CAPA** items in `confluence:contentBylineItem`.
 */
import api, { route } from '@forge/api';
import type {
  RawConfluencePageNode,
  RawJiraWorkItemNode,
  TeamworkGraphNode,
} from './teamworkGraphViewModel';

// -----------------------------------------------------------------------------
// User-Context Jira REST & Context ARI Helpers
// -----------------------------------------------------------------------------

/**
 * Extracts the Atlassian site `cloudId` from Forge resolver `context` (`context.cloudId`
 * or `context.installContext` `ari:cloud:<product>::site/<cloudId>`), returning `null`
 * when unavailable.
 */
export function extractCloudIdFromContext(context: unknown): string | null {
  if (!context || typeof context !== 'object') {
    return null;
  }
  const rec = context as { cloudId?: unknown; installContext?: unknown };
  if (typeof rec.cloudId === 'string' && rec.cloudId.trim()) {
    return rec.cloudId.trim();
  }
  if (typeof rec.installContext === 'string') {
    const match = /:site\/([^/]+)$/.exec(rec.installContext.trim());
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

/**
 * Queries `/rest/api/3/serverInfo` in the invoking user's context and returns the
 * normalized Jira site `baseUrl` (with trailing slashes stripped), or `null` if unavailable.
 */
export async function readUserJiraBaseUrl(): Promise<string | null> {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/serverInfo`);
    if (!res.ok) {
      return null;
    }

    const data = (await res.json()) as { baseUrl?: unknown };
    return typeof data.baseUrl === 'string' && data.baseUrl.startsWith('http')
      ? data.baseUrl.replace(/\/+$/, '')
      : null;
  } catch {
    return null;
  }
}

/**
 * Loads the target Jira issue's numeric `issueId` plus linked Jira issues and Confluence
 * **Controlled SOP** remote links in the user's Jira permission scope.
 * Throws `ISSUE_NOT_ACCESSIBLE` if the invoking user cannot view `issueKey`.
 */
export async function readUserJiraTraceabilityContext(issueKey: string): Promise<{
  readonly issueId: string;
  readonly extraNodes: TeamworkGraphNode[];
}> {
  // Fetch core issue fields/issuelinks and remote links in parallel; degrade gracefully if remotelink fails.
  const [issueRes, remoteLinksRes] = await Promise.all([
    api
      .asUser()
      .requestJira(
        route`/rest/api/3/issue/${issueKey}?fields=issuetype,status,summary,issuelinks`
      ),
    api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`)
      .catch(() => null),
  ]);

  if (!issueRes.ok) {
    throw new Error(
      `ISSUE_NOT_ACCESSIBLE: Unable to read Jira issue ${issueKey} (${issueRes.status}).`
    );
  }

  const issueData = (await issueRes.json()) as {
    id?: string;
    key?: string;
    fields?: {
      issuetype?: { name?: string };
      status?: { name?: string; statusCategory?: { key?: string; name?: string } };
      summary?: string;
      issuelinks?: Array<{
        inwardIssue?: {
          id?: string;
          key?: string;
          fields?: {
            summary?: string;
            issuetype?: { name?: string };
            status?: { name?: string; statusCategory?: { key?: string; name?: string } };
          };
        };
        outwardIssue?: {
          id?: string;
          key?: string;
          fields?: {
            summary?: string;
            issuetype?: { name?: string };
            status?: { name?: string; statusCategory?: { key?: string; name?: string } };
          };
        };
      }>;
    };
  };

  const resolvedKey = issueData.key ?? issueKey;
  const issueId = String(issueData.id ?? resolvedKey);
  const extraNodes: TeamworkGraphNode[] = [];

  // Step 1: Normalize inward/outward Jira issue links into RawJiraWorkItemNode fallback rows.
  for (const link of issueData.fields?.issuelinks ?? []) {
    const candidate =
      link.inwardIssue?.key && link.inwardIssue.key !== resolvedKey
        ? link.inwardIssue
        : link.outwardIssue?.key && link.outwardIssue.key !== resolvedKey
          ? link.outwardIssue
          : null;
    if (!candidate?.key) {
      continue;
    }

    let summary = candidate.fields?.summary;
    let issueTypeName = candidate.fields?.issuetype?.name;
    let status = candidate.fields?.status;

    // Some Jira issuelink responses omit summary or issuetype; hydrate from the linked issue when missing.
    if (!summary || !issueTypeName) {
      try {
        const linkedRes = await api
          .asUser()
          .requestJira(route`/rest/api/3/issue/${candidate.key}?fields=issuetype,status,summary`);
        if (linkedRes.ok) {
          const linkedJson = (await linkedRes.json()) as {
            fields?: {
              summary?: string;
              issuetype?: { name?: string };
              status?: { name?: string; statusCategory?: { key?: string; name?: string } };
            };
          };
          summary = summary ?? linkedJson.fields?.summary;
          issueTypeName = issueTypeName ?? linkedJson.fields?.issuetype?.name;
          status = status ?? linkedJson.fields?.status;
        }
      } catch {
        // Keep key-only fallback if linked issue metadata cannot be fetched
      }
    }

    const jiraNode: RawJiraWorkItemNode = {
      __typename: 'JiraWorkItem',
      issueId: candidate.id ?? null,
      key: candidate.key,
      summary: summary ?? candidate.key,
      issueType: issueTypeName ? { name: issueTypeName } : null,
      status: status ?? null,
    };
    extraNodes.push(jiraNode);
  }

  // Step 2: Convert ClinGuard SOP or Confluence /wiki/.../pages/... remote links into ConfluencePage nodes.
  if (remoteLinksRes && remoteLinksRes.ok) {
    try {
      const links = (await remoteLinksRes.json()) as Array<{
        globalId?: unknown;
        object?: { url?: unknown; title?: unknown };
      }>;
      for (const link of Array.isArray(links) ? links : []) {
        const globalId = typeof link.globalId === 'string' ? link.globalId : '';
        const url = typeof link.object?.url === 'string' ? link.object.url : '';
        const title = typeof link.object?.title === 'string' ? link.object.title : '';

        // Skip unrelated web links that are neither ClinGuard SOP globalIds nor Confluence page URLs.
        if (!globalId.startsWith('clinguard:sop:') && !/\/wiki\/.*\/pages\//i.test(url)) {
          continue;
        }

        const pageIdMatch = /\/pages\/([^/?#]+)/i.exec(url);
        const pageNode: RawConfluencePageNode = {
          __typename: 'ConfluencePage',
          pageId: pageIdMatch?.[1] ?? (globalId || null),
          title: title || 'Controlled SOP',
          webUrl: url || null,
          status: 'CURRENT',
        };
        extraNodes.push(pageNode);
      }
    } catch {
      // Ignore malformed remote link payload
    }
  }

  return { issueId, extraNodes };
}

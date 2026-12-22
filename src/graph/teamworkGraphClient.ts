/**
 * User-context Teamwork Graph client (`api.asUser().requestTeamworkGraph()`).
 * Uses persisted Cypher `queryKey`s via `customQuery(...)` with `first <= 25`,
 * never invoking `api.asApp()` or raw `cypherQuery`.
 *
 * Architecture & Callers:
 * - Implements the user-scoped Teamwork Graph GraphQL layer from ADR 0003.
 * - `resolvers/issuePanelResolver.ts` calls `executePersistedTeamworkGraphQuery` with
 *   `kind: 'ISSUE_TRACEABILITY'` for the `jira:issuePanel` **Teamwork Graph** tab.
 * - `resolvers/sopBylineResolver.ts` calls `executePersistedTeamworkGraphQuery` with
 *   `kind: 'SOP_LINKED_CAPAS'` for the `confluence:contentBylineItem` popup.
 * - Delegates response-edge flattening to `teamworkGraphViewModel.ts`.
 */
import api from '@forge/api';
import { kvs } from '@forge/kvs';
import {
  extractGraphNodesFromCustomQueryEdges,
  type CustomQueryEdge,
  type TeamworkGraphNode,
} from './teamworkGraphViewModel';

// -----------------------------------------------------------------------------
// Query Constants & GraphQL Fragments
// -----------------------------------------------------------------------------

/** Platform pagination ceiling enforced on persisted `customQuery` requests. */
export const MAX_TWG_QUERY_FIRST = 25;

/** KVS key allowing environment-specific persisted `queryKey` overrides without redeploying. */
export const TWG_QUERY_KEYS_KVS_KEY = 'config:twg-query-keys';

/** Default persisted `queryKey` returning linked external, Jira, and Confluence traceability nodes. */
export const DEFAULT_ISSUE_TRACEABILITY_QUERY_KEY = 'clinguard-issue-traceability-v1';

/** Default persisted `queryKey` returning Jira **Major CAPA** issues linked to a **Controlled SOP**. */
export const DEFAULT_SOP_LINKED_CAPAS_QUERY_KEY = 'clinguard-sop-linked-capas-v1';

/** Supported persisted Teamwork Graph query profiles in ClinGuard. */
export type PersistedQueryKind = 'ISSUE_TRACEABILITY' | 'SOP_LINKED_CAPAS';

// GraphQL inline fragments matching Teamwork Graph GraphQL node shapes (note: ExternalDocument.type is scalar,
// and `status` is aliased per type so `String` and `JiraWorkItemStatus` never trigger GraphQL FieldsConflict).
const EXTERNAL_WORK_ITEM_SELECTION = `
  ... on ExternalWorkItem {
    id
    externalId
    displayName
    description
    externalStatus: status
    subtype
    team
    url
    workItemProject {
      id
      name
    }
  }`;

const EXTERNAL_DOCUMENT_SELECTION = `
  ... on ExternalDocument {
    id
    externalId
    displayName
    url
    type
    content {
      mimeType
    }
  }`;

const JIRA_WORK_ITEM_SELECTION = `
  ... on JiraWorkItem {
    id
    issueId
    key
    summary
    webUrl
    issueType {
      name
    }
    jiraStatus: status {
      name
      statusCategory {
        key
        name
      }
    }
  }`;

const CONFLUENCE_PAGE_SELECTION = `
  ... on ConfluencePage {
    id
    pageId
    title
    webUrl
    confluenceStatus: status
    space {
      key
      name
    }
  }`;

/**
 * Wraps fragment selections inside a standard persisted `customQuery` envelope supporting
 * both single-node (`CypherQueryResultNode`) and list-node (`CypherQueryResultListNode`) columns.
 */
function buildCustomQueryDocument(operationName: string, dataSelections: string): string {
  return `
query ${operationName}($queryKey: String!, $queryParams: CypherRequestParams, $first: Int!, $after: String) {
  customQuery(queryKey: $queryKey, queryParams: $queryParams, first: $first, after: $after) {
    edges {
      node {
        columns {
          key
          value {
            __typename
            ... on CypherQueryResultNode {
              id
              data {
                __typename
                ${dataSelections}
              }
            }
            ... on CypherQueryResultListNode {
              nodes {
                id
                data {
                  __typename
                  ${dataSelections}
                }
              }
            }
          }
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
`;
}

/** Persisted GraphQL document for issue-level cross-system traceability. */
export const ISSUE_TRACEABILITY_GQL = buildCustomQueryDocument(
  'ClinGuard_IssueTraceability',
  `${EXTERNAL_WORK_ITEM_SELECTION}\n${EXTERNAL_DOCUMENT_SELECTION}\n${JIRA_WORK_ITEM_SELECTION}\n${CONFLUENCE_PAGE_SELECTION}`
);

/** Persisted GraphQL document for Confluence **Controlled SOP** -> **Major CAPA** lookups. */
export const SOP_LINKED_CAPAS_GQL = buildCustomQueryDocument(
  'ClinGuard_SopLinkedCapas',
  `${JIRA_WORK_ITEM_SELECTION}\n${CONFLUENCE_PAGE_SELECTION}`
);

// -----------------------------------------------------------------------------
// Request / Response Contracts & Validation Helpers
// -----------------------------------------------------------------------------

/** Validated GraphQL query and variables payload passed to `requestTeamworkGraph`. */
export interface PersistedCustomQueryRequest {
  readonly query: string;
  readonly variables: {
    readonly queryKey: string;
    readonly queryParams: Record<string, unknown>;
    readonly first: number;
    readonly after?: string;
  };
}

/** Relay-style pagination metadata surfaced from `customQuery.pageInfo`. */
export interface TwgQueryPageInfo {
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

/** Structured result returned to UI resolvers, keeping HTTP/GraphQL errors non-fatal for fallback merging. */
export interface ExecutePersistedTwgResult {
  readonly ok: boolean;
  readonly queryKey: string;
  readonly first: number;
  readonly nodes: readonly TeamworkGraphNode[];
  readonly pageInfo: TwgQueryPageInfo;
  readonly errors: readonly string[];
}

/**
 * Validates and clamps `first` to the Teamwork Graph `1..25` pagination limit.
 */
function normalizeFirstLimit(first: number | undefined): number {
  if (first === undefined) {
    return MAX_TWG_QUERY_FIRST;
  }
  if (!Number.isInteger(first) || first <= 0) {
    throw new Error(
      `INVALID_TWG_PAGINATION: first must be a positive integer <= ${MAX_TWG_QUERY_FIRST}.`
    );
  }
  return Math.min(first, MAX_TWG_QUERY_FIRST);
}

/**
 * Constructs and validates a persisted Cypher `customQuery` GraphQL request,
 * enforcing non-empty `queryKey`, `1 <= first <= 25`, and zero raw `cypherQuery`.
 */
export function buildPersistedCustomQueryRequest(input: {
  readonly query: string;
  readonly queryKey: string;
  readonly queryParams: Record<string, unknown>;
  readonly first?: number;
  readonly after?: string | null;
}): PersistedCustomQueryRequest {
  const queryKey = input.queryKey.trim();
  if (!queryKey) {
    throw new Error('INVALID_TWG_QUERY_KEY: Persisted Teamwork Graph queryKey is required.');
  }

  // Guard at runtime against raw Cypher queries; only persisted customQuery keys are allowed.
  if (/\bcypherQuery\b/.test(input.query) || !/\bcustomQuery\s*\(/.test(input.query)) {
    throw new Error(
      'INVALID_TWG_QUERY: Raw cypherQuery is prohibited; only persisted customQuery requests are permitted.'
    );
  }

  const first = normalizeFirstLimit(input.first);
  const variables: PersistedCustomQueryRequest['variables'] = {
    queryKey,
    queryParams: input.queryParams,
    first,
    ...(input.after ? { after: input.after } : {}),
  };

  return {
    query: input.query,
    variables,
  };
}

/** Configuration object stored under `config:twg-query-keys` in `@forge/kvs`. */
export interface PersistedQueryKeysConfig {
  readonly issueTraceabilityQueryKey?: string;
  readonly sopLinkedCapasQueryKey?: string;
}

/** Snapshot returned to the Admin UI describing configured and effective persisted `queryKey`s. */
export interface PersistedQueryKeysState {
  readonly issueTraceabilityQueryKey: string;
  readonly sopLinkedCapasQueryKey: string;
  readonly effectiveIssueTraceabilityQueryKey: string;
  readonly effectiveSopLinkedCapasQueryKey: string;
  readonly defaults: {
    readonly issueTraceabilityQueryKey: string;
    readonly sopLinkedCapasQueryKey: string;
  };
}

function normalizeConfiguredQueryKey(raw: unknown, defaultValue: string): string {
  if (typeof raw !== 'string') {
    return '';
  }
  const trimmed = raw.trim();
  return !trimmed || trimmed === defaultValue ? '' : trimmed;
}

/**
 * Reads persisted Teamwork Graph `queryKey` overrides from `config:twg-query-keys` in KVS.
 */
export async function getPersistedQueryKeysConfig(): Promise<PersistedQueryKeysState> {
  const stored = await kvs.get<Record<string, unknown>>(TWG_QUERY_KEYS_KVS_KEY);
  const issueTraceabilityQueryKey = normalizeConfiguredQueryKey(
    stored?.issueTraceabilityQueryKey,
    DEFAULT_ISSUE_TRACEABILITY_QUERY_KEY
  );
  const sopLinkedCapasQueryKey = normalizeConfiguredQueryKey(
    stored?.sopLinkedCapasQueryKey,
    DEFAULT_SOP_LINKED_CAPAS_QUERY_KEY
  );

  return {
    issueTraceabilityQueryKey,
    sopLinkedCapasQueryKey,
    effectiveIssueTraceabilityQueryKey:
      issueTraceabilityQueryKey || DEFAULT_ISSUE_TRACEABILITY_QUERY_KEY,
    effectiveSopLinkedCapasQueryKey:
      sopLinkedCapasQueryKey || DEFAULT_SOP_LINKED_CAPAS_QUERY_KEY,
    defaults: {
      issueTraceabilityQueryKey: DEFAULT_ISSUE_TRACEABILITY_QUERY_KEY,
      sopLinkedCapasQueryKey: DEFAULT_SOP_LINKED_CAPAS_QUERY_KEY,
    },
  };
}

/**
 * Saves or clears persisted Teamwork Graph `queryKey` overrides under `config:twg-query-keys`
 * in KVS so registered UUID `queryKey`s take effect immediately without redeploying.
 */
export async function savePersistedQueryKeysConfig(
  input: PersistedQueryKeysConfig
): Promise<PersistedQueryKeysState> {
  const issueTraceabilityQueryKey = normalizeConfiguredQueryKey(
    input.issueTraceabilityQueryKey,
    DEFAULT_ISSUE_TRACEABILITY_QUERY_KEY
  );
  const sopLinkedCapasQueryKey = normalizeConfiguredQueryKey(
    input.sopLinkedCapasQueryKey,
    DEFAULT_SOP_LINKED_CAPAS_QUERY_KEY
  );

  const nextRecord: Record<string, string> = {};
  if (issueTraceabilityQueryKey) {
    nextRecord.issueTraceabilityQueryKey = issueTraceabilityQueryKey;
  }
  if (sopLinkedCapasQueryKey) {
    nextRecord.sopLinkedCapasQueryKey = sopLinkedCapasQueryKey;
  }

  if (Object.keys(nextRecord).length === 0) {
    await kvs.delete(TWG_QUERY_KEYS_KVS_KEY);
  } else {
    await kvs.set(TWG_QUERY_KEYS_KVS_KEY, nextRecord);
  }

  return getPersistedQueryKeysConfig();
}

/**
 * Resolves the active persisted `queryKey` for `kind` from `config:twg-query-keys` in KVS,
 * falling back to the built-in default key when absent or unreadable.
 */
export async function resolvePersistedQueryKey(kind: PersistedQueryKind): Promise<string> {
  const fallback =
    kind === 'ISSUE_TRACEABILITY'
      ? DEFAULT_ISSUE_TRACEABILITY_QUERY_KEY
      : DEFAULT_SOP_LINKED_CAPAS_QUERY_KEY;

  try {
    const stored = await kvs.get<Record<string, unknown>>(TWG_QUERY_KEYS_KVS_KEY);
    if (stored && typeof stored === 'object') {
      const candidate =
        kind === 'ISSUE_TRACEABILITY'
          ? stored.issueTraceabilityQueryKey
          : stored.sopLinkedCapasQueryKey;
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  } catch {
    // Fall back to default persisted queryKey
  }

  return fallback;
}

// -----------------------------------------------------------------------------
// User-Context Teamwork Graph Query Executor
// -----------------------------------------------------------------------------

/**
 * Executes a persisted Cypher `customQuery` strictly in the invoking user's context
 * (`api.asUser().requestTeamworkGraph`), clamping `first <= 25`.
 */
export async function executePersistedTeamworkGraphQuery(params: {
  readonly kind: PersistedQueryKind;
  readonly queryParams: Record<string, unknown>;
  readonly first?: number;
  readonly after?: string | null;
  readonly queryKeyOverride?: string;
}): Promise<ExecutePersistedTwgResult> {
  const queryKey =
    params.queryKeyOverride?.trim() || (await resolvePersistedQueryKey(params.kind));
  const query =
    params.kind === 'ISSUE_TRACEABILITY' ? ISSUE_TRACEABILITY_GQL : SOP_LINKED_CAPAS_GQL;

  const request = buildPersistedCustomQueryRequest({
    query,
    queryKey,
    queryParams: params.queryParams,
    first: params.first,
    after: params.after,
  });

  try {
    // Execute exclusively via api.asUser() so Teamwork Graph enforces Jira/Confluence permissions.
    const response = await api.asUser().requestTeamworkGraph(request.query, request.variables);
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return {
        ok: false,
        queryKey,
        first: request.variables.first,
        nodes: [],
        pageInfo: { hasNextPage: false, endCursor: null },
        errors: [`HTTP ${response.status}${text ? `: ${text}` : ''}`],
      };
    }

    const body = (await response.json()) as {
      data?: {
        customQuery?: {
          edges?: CustomQueryEdge[];
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
        } | null;
      } | null;
      errors?: Array<{ message?: string }>;
    };

    const gqlErrors = Array.isArray(body.errors)
      ? body.errors
          .map((e) => (typeof e?.message === 'string' ? e.message : 'Teamwork Graph query error'))
          .filter(Boolean)
      : [];

    // Extract any valid nodes even when partial GraphQL errors are present so UIs degrade gracefully.
    const edges = body.data?.customQuery?.edges ?? [];
    const nodes = extractGraphNodesFromCustomQueryEdges(edges);
    const pageInfo: TwgQueryPageInfo = {
      hasNextPage: Boolean(body.data?.customQuery?.pageInfo?.hasNextPage),
      endCursor:
        typeof body.data?.customQuery?.pageInfo?.endCursor === 'string'
          ? body.data.customQuery.pageInfo.endCursor
          : null,
    };

    return {
      ok: gqlErrors.length === 0,
      queryKey,
      first: request.variables.first,
      nodes,
      pageInfo,
      errors: gqlErrors,
    };
  } catch (err) {
    return {
      ok: false,
      queryKey,
      first: request.variables.first,
      nodes: [],
      pageInfo: { hasNextPage: false, endCursor: null },
      errors: [err instanceof Error ? err.message : 'Teamwork Graph request failed'],
    };
  }
}

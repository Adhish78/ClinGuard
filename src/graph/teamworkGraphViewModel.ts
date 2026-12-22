/**
 * Pure Teamwork Graph GraphQL result extraction and UI Kit view-model projections
 * for `jira:issuePanel` (**Teamwork Graph** tab) and `confluence:contentBylineItem`
 * (**Controlled SOP** governance popup).
 *
 * Architecture & Callers:
 * - Zero-I/O transformation module sitting between GraphQL/REST payloads and UI Kit views.
 * - `teamworkGraphClient.ts` invokes `extractGraphNodesFromCustomQueryEdges` to flatten
 *   persisted `customQuery.edges` responses into strongly typed node unions.
 * - `resolvers/issuePanelResolver.ts` invokes `projectIssueTraceabilityViewModel` to merge
 *   Teamwork Graph nodes with Jira REST fallback links into deduplicated table rows.
 * - `resolvers/sopBylineResolver.ts` invokes `asNonEmptyString`, `parseSopCodeAndVersion`,
 *   and `projectSopBylineViewModel` to compute SOP status badges and linked **Major CAPA** URLs.
 */

import { resolveGovernedIssueType } from '../part11/signingPolicy';

// -----------------------------------------------------------------------------
// Domain Categories, Raw GraphQL Node Shapes & UI View-Model Types
// -----------------------------------------------------------------------------

/** Human-readable ClinGuard domain labels displayed in UI Kit traceability tables. */
export type TeamworkGraphDomainCategory =
  | 'Deviation Event'
  | 'EHR Build Validation'
  | 'External Clinical Summary'
  | 'Major CAPA'
  | 'EHR Build Change'
  | 'Protocol Deviation'
  | 'Jira Issue'
  | 'Controlled SOP'
  | 'Confluence Page';

/** Underlying Teamwork Graph / Atlassian object type identifiers. */
export type TeamworkGraphCanonicalType =
  | 'atlassian:work-item'
  | 'atlassian:document'
  | 'JiraWorkItem'
  | 'ConfluencePage';

/** `@forge/react` `Lozenge` appearance tokens mapped deterministically from node status. */
export type LozengeAppearance = 'default' | 'inprogress' | 'moved' | 'removed' | 'success';

/** GraphQL `ExternalWorkItem` node representing an ingested EDC **Deviation Event** or **EHR Build Validation**. */
export interface RawExternalWorkItemNode {
  readonly __typename: 'ExternalWorkItem';
  readonly id?: string;
  readonly externalId?: string | null;
  readonly displayName?: string | null;
  readonly description?: string | null;
  readonly externalStatus?: string | null;
  readonly status?: string | null;
  readonly subtype?: string | null;
  readonly team?: string | null;
  readonly url?: string | null;
  readonly workItemProject?: { readonly id?: string; readonly name?: string } | null;
}

/** GraphQL `ExternalDocument` node representing an ingested **External Clinical Summary**. */
export interface RawExternalDocumentNode {
  readonly __typename: 'ExternalDocument';
  readonly id?: string;
  readonly externalId?: string | null;
  readonly displayName?: string | null;
  readonly url?: string | null;
  readonly type?: string | null;
  readonly content?: { readonly mimeType?: string | null } | null;
}

/** GraphQL or REST-normalized Jira issue node (**Major CAPA**, **EHR Build Change**, or **Protocol Deviation**). */
export interface RawJiraWorkItemNode {
  readonly __typename: 'JiraWorkItem';
  readonly id?: string;
  readonly issueId?: string | null;
  readonly key?: string | null;
  readonly summary?: string | null;
  readonly webUrl?: string | null;
  readonly issueType?: { readonly name?: string | null } | null;
  readonly issueRole?: string | null;
  readonly labels?: readonly string[] | null;
  readonly jiraStatus?: {
    readonly name?: string | null;
    readonly statusCategory?: { readonly key?: string | null; readonly name?: string | null } | null;
  } | null;
  readonly status?: {
    readonly name?: string | null;
    readonly statusCategory?: { readonly key?: string | null; readonly name?: string | null } | null;
  } | null;
}

/** GraphQL or remote-link-normalized Confluence page node (including **Controlled SOP** pages). */
export interface RawConfluencePageNode {
  readonly __typename: 'ConfluencePage';
  readonly id?: string;
  readonly pageId?: string | null;
  readonly title?: string | null;
  readonly webUrl?: string | null;
  readonly confluenceStatus?: string | null;
  readonly status?: string | null;
  readonly space?: { readonly key?: string | null; readonly name?: string | null } | null;
}

/** Discriminated union of all Teamwork Graph node types surfaced by ClinGuard. */
export type TeamworkGraphNode =
  | RawExternalWorkItemNode
  | RawExternalDocumentNode
  | RawJiraWorkItemNode
  | RawConfluencePageNode;

/** Column value wrapper inside Teamwork Graph `customQuery.edges[].node.columns[]`. */
export interface CustomQueryColumnValue {
  readonly __typename?: string;
  readonly id?: string;
  readonly data?: Record<string, unknown> | null;
  readonly nodes?: ReadonlyArray<{
    readonly id?: string;
    readonly data?: Record<string, unknown> | null;
  }> | null;
}

/** Single row edge returned by Teamwork Graph `customQuery`. */
export interface CustomQueryEdge {
  readonly node?: {
    readonly columns?: ReadonlyArray<{
      readonly key?: string | null;
      readonly value?: CustomQueryColumnValue | null;
    }> | null;
  } | null;
}

/** Single deduplicated row rendered in the `jira:issuePanel` **Teamwork Graph** `DynamicTable`. */
export interface IssueTraceabilityRow {
  readonly id: string;
  readonly domainCategory: TeamworkGraphDomainCategory;
  readonly objectType: TeamworkGraphCanonicalType;
  readonly reference: string;
  readonly title: string;
  readonly status: string;
  readonly statusAppearance: LozengeAppearance;
  readonly url: string | null;
  readonly source: 'TEAMWORK_GRAPH' | 'JIRA_REST';
}

/** Aggregated traceability table rows and category counts for `jira:issuePanel`. */
export interface IssueTraceabilityViewModel {
  readonly issueKey: string;
  readonly rows: readonly IssueTraceabilityRow[];
  readonly counts: {
    readonly externalWorkItems: number;
    readonly externalDocuments: number;
    readonly jiraWorkItems: number;
    readonly confluencePages: number;
  };
}

/** Normalized Confluence page metadata passed into `projectSopBylineViewModel`. */
export interface ConfluencePageSummary {
  readonly pageId: string;
  readonly title: string;
  readonly status: string;
  readonly spaceKey: string | null;
  readonly webUrl: string | null;
}

/** Optional Confluence page content property (`clinguard-sop-byline-props`) pinning SOP metadata. */
export interface SopBylineContentProperty {
  readonly sopCode?: string | null;
  readonly sopVersion?: string | null;
  readonly governanceStatus?: string | null;
  readonly title?: string | null;
}

/** Linked Jira **Major CAPA** entry displayed in the `confluence:contentBylineItem` popup. */
export interface SopLinkedCapaItem {
  readonly issueKey: string;
  readonly summary: string;
  readonly status: string;
  readonly statusAppearance: LozengeAppearance;
  readonly url: string;
  readonly source: 'TEAMWORK_GRAPH' | 'JIRA_REST';
}

/** Complete view model consumed by `src/frontend/sop-byline.jsx`. */
export interface SopBylineViewModel {
  readonly pageId: string;
  readonly pageTitle: string;
  readonly pageStatus: string;
  readonly pageUrl: string | null;
  readonly isControlledSop: boolean;
  readonly sopCode: string | null;
  readonly sopVersion: string | null;
  readonly statusLabel: string;
  readonly statusAppearance: LozengeAppearance;
  readonly linkedCapas: readonly SopLinkedCapaItem[];
}

// -----------------------------------------------------------------------------
// String & GraphQL Node Extraction Helpers
// -----------------------------------------------------------------------------

/** Maps internal traceability source tokens (`TEAMWORK_GRAPH` | `JIRA_REST`) to plain-English UI labels. */
export function formatTraceabilitySourceLabel(source: 'TEAMWORK_GRAPH' | 'JIRA_REST'): string {
  return source === 'TEAMWORK_GRAPH' ? 'Teamwork Graph' : 'Jira Link';
}

/** Trims non-empty string values and coerces blank or non-string inputs to `null`. */
export function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const asTrimmed = asNonEmptyString;

/** Runtime type guard restricting GraphQL `data.__typename` to ClinGuard's four supported node types. */
function isSupportedNodeType(typename: unknown): typename is TeamworkGraphNode['__typename'] {
  return (
    typename === 'ExternalWorkItem' ||
    typename === 'ExternalDocument' ||
    typename === 'JiraWorkItem' ||
    typename === 'ConfluencePage'
  );
}

/** Validates raw GraphQL `data` payloads and backfills `id` from the enclosing result wrapper when omitted. */
function toTypedNode(
  rawData: Record<string, unknown> | null | undefined,
  fallbackId?: string
): TeamworkGraphNode | null {
  if (!rawData || !isSupportedNodeType(rawData.__typename)) {
    return null;
  }
  return {
    ...rawData,
    id: asTrimmed(rawData.id) ?? asTrimmed(fallbackId) ?? undefined,
  } as TeamworkGraphNode;
}

/**
 * Extracts typed `ExternalWorkItem`, `ExternalDocument`, `JiraWorkItem`, and `ConfluencePage`
 * nodes from Teamwork Graph `customQuery.edges` (`CypherQueryResultNode` and `CypherQueryResultListNode`).
 */
export function extractGraphNodesFromCustomQueryEdges(
  edges: ReadonlyArray<CustomQueryEdge> | null | undefined
): TeamworkGraphNode[] {
  if (!Array.isArray(edges)) {
    return [];
  }

  const extracted: TeamworkGraphNode[] = [];
  for (const edge of edges) {
    const columns = edge?.node?.columns;
    if (!Array.isArray(columns)) {
      continue;
    }

    for (const col of columns) {
      const value = col?.value;
      if (!value || typeof value !== 'object') {
        continue;
      }

      // Flatten list-valued Cypher columns (e.g. collect(n)) alongside single-node columns.
      if (value.__typename === 'CypherQueryResultListNode' && Array.isArray(value.nodes)) {
        for (const item of value.nodes) {
          const typed = toTypedNode(item?.data, item?.id);
          if (typed) {
            extracted.push(typed);
          }
        }
        continue;
      }

      const typed = toTypedNode(value.data, value.id);
      if (typed) {
        extracted.push(typed);
      }
    }
  }
  return extracted;
}

// -----------------------------------------------------------------------------
// URL Resolution, Status Styling & Domain Classification
// -----------------------------------------------------------------------------

/**
 * Resolves relative Atlassian paths (`/browse/...`, `/wiki/...`) against `baseUrl`
 * while passing already-absolute `http(s)` URLs through unchanged.
 */
function resolveAbsoluteUrl(rawUrl: string | null | undefined, baseUrl: string | null | undefined): string | null {
  const cleanUrl = asTrimmed(rawUrl);
  if (!cleanUrl) {
    return null;
  }
  if (/^https?:\/\//i.test(cleanUrl)) {
    return cleanUrl;
  }
  const cleanBase = asTrimmed(baseUrl)?.replace(/\/+$/, '');
  if (!cleanBase) {
    return cleanUrl;
  }
  const normalizedPath = cleanUrl.startsWith('/') ? cleanUrl : `/${cleanUrl}`;
  return `${cleanBase}${normalizedPath}`;
}

/**
 * Maps Jira `statusCategory.key` or free-text status labels to `@forge/react` `Lozenge` appearances.
 */
export function statusAppearanceForLabel(
  status: string | null | undefined,
  statusCategoryKey?: string | null
): LozengeAppearance {
  const cat = asTrimmed(statusCategoryKey)?.toLowerCase();
  if (cat === 'done') {
    return 'success';
  }
  if (cat === 'indeterminate') {
    return 'inprogress';
  }

  const normalized = asTrimmed(status)?.toUpperCase() ?? '';
  if (
    normalized.includes('FAILED') ||
    normalized.includes('BLOCKED') ||
    normalized.includes('QUARANTIN') ||
    normalized.includes('OVERDUE') ||
    normalized.includes('IRB')
  ) {
    return 'removed';
  }
  if (
    normalized.includes('PASSED') ||
    normalized.includes('DONE') ||
    normalized.includes('CLOSED') ||
    normalized.includes('CURRENT') ||
    normalized.includes('EFFECTIVE') ||
    normalized.includes('APPROVED')
  ) {
    return 'success';
  }
  if (normalized.includes('PROGRESS') || normalized.includes('REVIEW') || normalized.includes('DRAFT')) {
    return 'inprogress';
  }
  if (normalized.includes('PENDING') || normalized.includes('SUPERSEDED')) {
    return 'moved';
  }
  return 'default';
}

/** Distinguishes **EHR Build Validation** items from EDC **Deviation Events** among `ExternalWorkItem` nodes. */
function classifyExternalWorkItem(node: RawExternalWorkItemNode): TeamworkGraphDomainCategory {
  const externalId = asTrimmed(node.externalId) ?? '';
  const displayName = asTrimmed(node.displayName) ?? '';
  const status = asTrimmed(node.externalStatus ?? node.status) ?? '';
  const subtype = asTrimmed(node.subtype)?.toUpperCase() ?? '';
  if (
    subtype === 'TASK' ||
    externalId.startsWith('EHR-') ||
    /EHR Build Validation/i.test(displayName) ||
    /^(TST|SUP)\s+(PASSED|FAILED)/i.test(status)
  ) {
    return 'EHR Build Validation';
  }
  return 'Deviation Event';
}

/** Maps a Jira node (`clinguard.issueRole` -> labels -> `issueType.name`) to ClinGuard's domain categories. */
function classifyJiraWorkItem(node: RawJiraWorkItemNode): TeamworkGraphDomainCategory {
  const governed = resolveGovernedIssueType({
    issueRole: node.issueRole,
    labels: node.labels ?? [],
    issueType: asTrimmed(node.issueType?.name),
  });
  return governed ?? 'Jira Issue';
}

// -----------------------------------------------------------------------------
// Issue Traceability & Controlled SOP Byline View-Model Projections
// -----------------------------------------------------------------------------

/** Converts a single Teamwork Graph or REST node into a UI-ready `IssueTraceabilityRow`. */
function nodeToTraceabilityRow(
  node: TeamworkGraphNode,
  baseUrl: string | null | undefined,
  source: 'TEAMWORK_GRAPH' | 'JIRA_REST'
): IssueTraceabilityRow | null {
  switch (node.__typename) {
    case 'ExternalWorkItem': {
      const ref = asTrimmed(node.externalId) ?? asTrimmed(node.id) ?? 'EXTERNAL-WI';
      const status = asTrimmed(node.externalStatus ?? node.status) ?? 'Logged';
      return {
        id: `ExternalWorkItem:${ref}`,
        domainCategory: classifyExternalWorkItem(node),
        objectType: 'atlassian:work-item',
        reference: ref,
        title: asTrimmed(node.displayName) ?? ref,
        status,
        statusAppearance: statusAppearanceForLabel(status),
        url: resolveAbsoluteUrl(node.url, baseUrl),
        source,
      };
    }
    case 'ExternalDocument': {
      const ref = asTrimmed(node.externalId) ?? asTrimmed(node.id) ?? 'EXTERNAL-DOC';
      return {
        id: `ExternalDocument:${ref}`,
        domainCategory: 'External Clinical Summary',
        objectType: 'atlassian:document',
        reference: ref,
        title: asTrimmed(node.displayName) ?? ref,
        status: 'INDEXED',
        statusAppearance: 'success',
        url: resolveAbsoluteUrl(node.url, baseUrl),
        source,
      };
    }
    case 'JiraWorkItem': {
      const ref = asTrimmed(node.key) ?? asTrimmed(node.issueId) ?? asTrimmed(node.id);
      if (!ref) {
        return null;
      }
      const jiraStatus = node.jiraStatus ?? node.status;
      const status = asTrimmed(jiraStatus?.name) ?? 'Open';
      const fallbackUrl = asTrimmed(node.webUrl) ?? `/browse/${encodeURIComponent(ref)}`;
      return {
        id: `JiraWorkItem:${ref}`,
        domainCategory: classifyJiraWorkItem(node),
        objectType: 'JiraWorkItem',
        reference: ref,
        title: asTrimmed(node.summary) ?? ref,
        status,
        statusAppearance: statusAppearanceForLabel(status, jiraStatus?.statusCategory?.key),
        url: resolveAbsoluteUrl(fallbackUrl, baseUrl),
        source,
      };
    }
    case 'ConfluencePage': {
      const ref = asTrimmed(node.pageId) ?? asTrimmed(node.id) ?? 'CONFLUENCE-PAGE';
      const status = asTrimmed(node.confluenceStatus ?? node.status) ?? 'CURRENT';
      const title = asTrimmed(node.title) ?? `Confluence Page ${ref}`;
      const sopCodeMatch = /(SOP-[A-Z0-9-]+)/i.exec(title);
      const isControlledSop = Boolean(sopCodeMatch) || /Controlled SOP/i.test(title);
      return {
        id: `ConfluencePage:${ref}`,
        domainCategory: isControlledSop ? 'Controlled SOP' : 'Confluence Page',
        objectType: 'ConfluencePage',
        reference: sopCodeMatch ? sopCodeMatch[1].toUpperCase() : ref,
        title,
        status,
        statusAppearance: statusAppearanceForLabel(status),
        url: resolveAbsoluteUrl(node.webUrl, baseUrl),
        source,
      };
    }
  }
}

/**
 * Deduplicates and formats linked Teamwork Graph nodes (and optional REST fallback nodes)
 * for the `jira:issuePanel` **Teamwork Graph** `DynamicTable`.
 */
export function projectIssueTraceabilityViewModel(params: {
  readonly issueKey: string;
  readonly nodes: readonly TeamworkGraphNode[];
  readonly extraNodes?: readonly TeamworkGraphNode[];
  readonly baseUrl?: string | null;
}): IssueTraceabilityViewModel {
  const seen = new Map<string, IssueTraceabilityRow>();

  const addNodes = (
    list: readonly TeamworkGraphNode[] | undefined,
    source: 'TEAMWORK_GRAPH' | 'JIRA_REST'
  ) => {
    for (const node of list ?? []) {
      const row = nodeToTraceabilityRow(node, params.baseUrl, source);
      if (row && !seen.has(row.id)) {
        seen.set(row.id, row);
      }
    }
  };

  // Prioritize native Teamwork Graph nodes before Jira REST fallback rows on identical IDs.
  addNodes(params.nodes, 'TEAMWORK_GRAPH');
  addNodes(params.extraNodes, 'JIRA_REST');

  const rows = Array.from(seen.values());
  return {
    issueKey: params.issueKey,
    rows,
    counts: {
      externalWorkItems: rows.filter((r) => r.objectType === 'atlassian:work-item').length,
      externalDocuments: rows.filter((r) => r.objectType === 'atlassian:document').length,
      jiraWorkItems: rows.filter((r) => r.objectType === 'JiraWorkItem').length,
      confluencePages: rows.filter((r) => r.objectType === 'ConfluencePage').length,
    },
  };
}

/**
 * Extracts `SOP-*` code and optional `vX.Y` version, preferring explicit Confluence content
 * property fields over regex matches on the page title.
 */
export function parseSopCodeAndVersion(
  title: string,
  prop?: SopBylineContentProperty | null
): { sopCode: string | null; sopVersion: string | null } {
  const propCode = asTrimmed(prop?.sopCode);
  const propVersion = asTrimmed(prop?.sopVersion);
  const titleMatch = /(SOP-[A-Z0-9-]+)(?:\s+(v[\d.]+))?/i.exec(title);
  return {
    sopCode: propCode ?? (titleMatch?.[1] ? titleMatch[1].toUpperCase() : null),
    sopVersion: propVersion ?? titleMatch?.[2] ?? null,
  };
}

/**
 * Formats **Controlled SOP** governance status and linked Jira **Major CAPA** items
 * with clickable Jira URLs for `confluence:contentBylineItem`.
 */
export function projectSopBylineViewModel(params: {
  readonly page: ConfluencePageSummary;
  readonly contentProperty?: SopBylineContentProperty | null;
  readonly nodes: readonly TeamworkGraphNode[];
  readonly fallbackCapas?: readonly RawJiraWorkItemNode[];
  readonly jiraBaseUrl?: string | null;
}): SopBylineViewModel {
  const { sopCode, sopVersion } = parseSopCodeAndVersion(params.page.title, params.contentProperty);
  const hasExplicitSopProp = Boolean(
    asTrimmed(params.contentProperty?.sopCode) ||
      asTrimmed(params.contentProperty?.governanceStatus) ||
      asTrimmed(params.contentProperty?.title)
  );
  const isControlledSop = Boolean(sopCode) || hasExplicitSopProp || /Controlled SOP/i.test(params.page.title);

  // Present live Controlled SOP pages as EFFECTIVE unless an explicit governanceStatus overrides it.
  const rawStatus =
    asTrimmed(params.contentProperty?.governanceStatus) ??
    (params.page.status.toUpperCase() === 'CURRENT' && isControlledSop
      ? 'EFFECTIVE'
      : params.page.status.toUpperCase());

  const capasByKey = new Map<string, SopLinkedCapaItem>();
  const ingestJiraNodes = (
    list: readonly TeamworkGraphNode[] | undefined,
    source: 'TEAMWORK_GRAPH' | 'JIRA_REST'
  ) => {
    for (const node of list ?? []) {
      if (node.__typename !== 'JiraWorkItem') {
        continue;
      }
      const key = asTrimmed(node.key);
      if (!key) {
        continue;
      }
      const summary = asTrimmed(node.summary) ?? key;

      // Restrict linked items to Major CAPAs (matching governed role/label/type or `[Major CAPA]` summary prefix).
      const isMajorCapa =
        classifyJiraWorkItem(node) === 'Major CAPA' || /^\[Major CAPA\]/i.test(summary);
      if (!isMajorCapa) {
        continue;
      }
      if (capasByKey.has(key)) {
        continue;
      }
      const jiraStatus = node.jiraStatus ?? node.status;
      const status = asTrimmed(jiraStatus?.name) ?? 'Open';
      const rawUrl = asTrimmed(node.webUrl) ?? `/browse/${encodeURIComponent(key)}`;
      const url = resolveAbsoluteUrl(rawUrl, params.jiraBaseUrl) ?? `/browse/${encodeURIComponent(key)}`;
      capasByKey.set(key, {
        issueKey: key,
        summary,
        status,
        statusAppearance: statusAppearanceForLabel(status, jiraStatus?.statusCategory?.key),
        url,
        source,
      });
    }
  };

  // Merge Teamwork Graph hits first, then supplement with user-context Jira REST JQL fallback hits.
  ingestJiraNodes(params.nodes, 'TEAMWORK_GRAPH');
  ingestJiraNodes(params.fallbackCapas, 'JIRA_REST');

  return {
    pageId: params.page.pageId,
    pageTitle: params.page.title,
    pageStatus: params.page.status,
    pageUrl: resolveAbsoluteUrl(params.page.webUrl, params.jiraBaseUrl),
    isControlledSop,
    sopCode,
    sopVersion,
    statusLabel: rawStatus,
    statusAppearance: statusAppearanceForLabel(rawStatus),
    linkedCapas: Array.from(capasByKey.values()),
  };
}

/**
 * Pure UI Kit entrypoint (`render: native`) for `confluence:contentBylineItem`.
 *
 * Architecture & Callers:
 * - Declared in `manifest.yml` (`clinguard-sop-byline`, resource `frontend/sopByline`,
 *   bound to `sopBylineResolverFn`, `viewportContainer: popup`,
 *   `contentPropertyKey: clinguard-sop-byline-props`).
 * - Invokes `getSopBylineState` in `src/resolvers/sopBylineResolver.ts`, which runs strictly
 *   in user context (`api.asUser()`) via Confluence/Jira REST and `requestTeamworkGraph()`
 *   (`ADR-0003`, `ADR-0004`)—never accessing Jira `@forge/sql` or `api.asApp()`.
 * - Uses native `@forge/react` `Link` (`openNewTab`) and `DynamicTable` so Confluence SOP
 *   popups avoid Custom UI iframe navigation restrictions (`ADR-0004`).
 */
import React, { useCallback, useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import ForgeReconciler, {
  Badge,
  Box,
  Button,
  DynamicTable,
  Heading,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  useProductContext,
} from '@forge/react';
import { formatTraceabilitySourceLabel } from '../graph/teamworkGraphViewModel';
import {
  compactCardStyle,
  compactRootStyle,
  headerDividerStyle,
  tableScrollContainerStyle,
  toolbarStripStyle,
} from './uiStyles';

// -----------------------------------------------------------------------------
// Static Table Configuration
// -----------------------------------------------------------------------------

/**
 * Column definitions for the linked Jira **Major CAPA** `DynamicTable`.
 * Uses a compact 2-column layout so narrow Confluence byline popups keep
 * `Investigation`, `Summary`, `Status`, and `Link Source` readable without overflow.
 */
const LINKED_CAPAS_HEAD = {
  cells: [
    { key: 'issueKey', content: 'Investigation', width: 28 },
    { key: 'summary', content: 'Summary', width: 72 },
  ],
};

// -----------------------------------------------------------------------------
// Controlled SOP Byline Component
// -----------------------------------------------------------------------------

/**
 * Pure UI Kit (`render: native`) popup for `confluence:contentBylineItem`.
 * Displays Controlled SOP governance status and linked Jira Major CAPA issues
 * fetched strictly in user context via `requestTeamworkGraph()` and Confluence/Jira REST.
 */
const SopByline = () => {
  // Confluence extension contexts can provide `content.id` as either a number or string; normalize to string.
  const productContext = useProductContext();
  const rawPageId = productContext?.extension?.content?.id;
  const pageId = rawPageId !== undefined && rawPageId !== null ? String(rawPageId) : null;

  const [state, setState] = useState(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState(null);

  /**
   * Fetches **Controlled SOP** governance metadata and up to 25 linked **Major CAPA** rows.
   * When `cursor` is provided, appends newly fetched CAPAs while deduplicating by `issueKey`;
   * when `cursor` is `null` (initial load or Refresh), replaces the view state cleanly.
   */
  const loadBylineState = useCallback(
    async (cursor = null) => {
      // Short-circuit cleanly if Confluence context has not populated a page ID yet.
      if (!pageId) {
        setLoading(false);
        return;
      }

      setLoading(true);
      setErrorMsg(null);
      try {
        // Request the Teamwork Graph / REST cap (`first: 25` per `./clinguard/AGENTS.md`) and optional cursor.
        const result = await invoke('getSopBylineState', {
          pageId,
          first: 25,
          ...(cursor ? { after: cursor } : {}),
        });

        setState((prev) => {
          // Replace state on fresh loads or when no prior page is cached.
          if (!cursor || !prev) {
            return result;
          }

          // Merge paginated Teamwork Graph rows while preventing duplicate Jira issue keys across pages.
          const existingKeys = new Set((prev.linkedCapas ?? []).map((c) => c.issueKey));
          return {
            ...result,
            linkedCapas: [
              ...(prev.linkedCapas ?? []),
              ...(result.linkedCapas ?? []).filter((c) => !existingKeys.has(c.issueKey)),
            ],
          };
        });
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : 'Unable to load Procedure Doc Status (Controlled SOP).'
        );
      } finally {
        setLoading(false);
      }
    },
    [pageId]
  );

  // Trigger the initial SOP governance and linked-CAPA query on mount and whenever `pageId` changes.
  useEffect(() => {
    loadBylineState();
  }, [loadBylineState]);

  // Guard 1: Render an inline spinner only on initial load before any `state` exists (refreshes keep table visible).
  if (loading && !state) {
    return (
      <Box xcss={compactRootStyle}>
        <Box xcss={compactCardStyle}>
          <Inline space="space.150" alignBlock="center">
            <Spinner size="medium" />
            <Text color="color.text.subtle">Loading Procedure Doc Status (Controlled SOP)...</Text>
          </Inline>
        </Box>
      </Box>
    );
  }

  // Guard 2: Surface resolver or Confluence permission errors cleanly inside the popup.
  if (errorMsg) {
    return (
      <Box xcss={compactRootStyle}>
        <SectionMessage title="Procedure Doc Status Error" appearance="error">
          <Text>{errorMsg}</Text>
        </SectionMessage>
      </Box>
    );
  }

  const linkedCapas = state?.linkedCapas ?? [];
  const hasTwgCapas = linkedCapas.some((c) => c.source === 'TEAMWORK_GRAPH');
  const hasFallbackCapas = linkedCapas.some((c) => c.source === 'JIRA_REST');
  const showFallbackNotice = Boolean(state) && !hasTwgCapas;
  const fallbackNoticeTitle = hasFallbackCapas
    ? 'Showing Direct Jira Links'
    : state?.twgStatus === 'QUERY_ERROR'
      ? 'Teamwork Graph Sync Unavailable'
      : 'No Teamwork Graph Links Yet';
  const fallbackNoticeText =
    state?.twgStatus === 'QUERY_ERROR'
      ? hasFallbackCapas
        ? 'Showing direct Jira links while Teamwork Graph sync is unavailable.'
        : 'Teamwork Graph sync is unavailable, and no direct Jira links were found for this procedure doc yet.'
      : hasFallbackCapas
        ? 'Teamwork Graph has no linked investigations for this procedure doc yet; showing direct Jira links.'
        : 'Teamwork Graph has no linked investigations for this procedure doc yet.';

  // Transform projected `linkedCapas` items into `@forge/react` `DynamicTable` row descriptors.
  const capaRows = linkedCapas.map((capa) => ({
    key: capa.issueKey,
    cells: [
      {
        key: 'issueKey',
        content: (
          <Link href={capa.url} openNewTab>
            {capa.issueKey}
          </Link>
        ),
      },
      {
        key: 'summary',
        content: (
          <Stack space="space.075">
            <Text>{capa.summary}</Text>
            <Inline space="space.100" rowSpace="space.050" alignBlock="center" shouldWrap>
              <Inline space="space.050" alignBlock="center">
                <Text size="small" color="color.text.subtle">
                  Status:
                </Text>
                <Lozenge appearance={capa.statusAppearance ?? 'default'}>{capa.status}</Lozenge>
              </Inline>
              <Inline space="space.050" alignBlock="center">
                <Text size="small" color="color.text.subtle">
                  Link Source:
                </Text>
                <Lozenge appearance={capa.source === 'TEAMWORK_GRAPH' ? 'success' : 'default'}>
                  {formatTraceabilitySourceLabel(capa.source)}
                </Lozenge>
              </Inline>
            </Inline>
          </Stack>
        ),
      },
    ],
  }));

  return (
    <Box xcss={compactRootStyle}>
      <Stack space="space.200">
        {/* Compact metadata + refresh bar (modal title bar already shows `Procedure Doc Status (Controlled SOP)`). */}
        <Box xcss={headerDividerStyle}>
          <Box xcss={toolbarStripStyle}>
            <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace="space.100">
              <Inline space="space.100" rowSpace="space.075" alignBlock="center" shouldWrap>
                {state?.sopCode && <Lozenge appearance="inprogress">{state.sopCode}</Lozenge>}
                {state?.sopVersion && <Lozenge appearance="default">{state.sopVersion}</Lozenge>}
                <Lozenge appearance={state?.statusAppearance ?? 'default'}>
                  {state?.statusLabel ?? 'UNKNOWN'}
                </Lozenge>
              </Inline>
              <Inline space="space.100" shouldWrap rowSpace="space.075">
                {/* Show `Load More` only when Teamwork Graph cursor pagination reports another page. */}
                {state?.pageInfo?.hasNextPage && state?.pageInfo?.endCursor && (
                  <Button
                    appearance="default"
                    onClick={() => loadBylineState(state.pageInfo.endCursor)}
                    isDisabled={loading}
                  >
                    Load More
                  </Button>
                )}
                <Button
                  appearance="default"
                  iconBefore="refresh"
                  onClick={() => loadBylineState(null)}
                  isDisabled={loading}
                >
                  Refresh
                </Button>
              </Inline>
            </Inline>
          </Box>
        </Box>

        {/* Governance banner distinguishing active Controlled SOP pages from regular Confluence pages. */}
        <SectionMessage
          title={
            state?.isControlledSop
              ? 'Active Procedure Doc (Controlled SOP)'
              : 'Standard Confluence Page'
          }
          appearance={state?.isControlledSop ? 'success' : 'information'}
        >
          <Text>
            {state?.isControlledSop
              ? `${state.pageTitle} (${[state.sopCode ?? 'SOP', state.sopVersion].filter(Boolean).join(' ')}) is an active Controlled SOP tracked for linked investigations (Major CAPA).`
              : `${state?.pageTitle ?? 'This page'} does not carry Controlled SOP governance metadata.`}
          </Text>
        </SectionMessage>

        {/* Calm plain-English notice shown when Teamwork Graph is unavailable or returns no linked investigations yet. */}
        {showFallbackNotice && (
          <SectionMessage title={fallbackNoticeTitle} appearance="information">
            <Text>{fallbackNoticeText}</Text>
          </SectionMessage>
        )}

        {/* Traceability table showing Major CAPA investigations linked via Teamwork Graph or Jira Links. */}
        <Box xcss={compactCardStyle}>
          <Stack space="space.150">
            <Inline space="space.100" alignBlock="center">
              <Heading as="h4" size="small">
                Linked Investigations (Major CAPA)
              </Heading>
              <Badge appearance="default">{capaRows.length}</Badge>
            </Inline>
            <Box xcss={tableScrollContainerStyle}>
              <DynamicTable
                isFixedSize
                label="Linked Investigations (Major CAPA)"
                head={LINKED_CAPAS_HEAD}
                rows={capaRows}
                rowsPerPage={5}
                isLoading={loading}
                emptyView={
                  <Text color="color.text.subtle">
                    No linked investigations (Major CAPA) found for this Procedure Doc (Controlled
                    SOP) yet.
                  </Text>
                }
              />
            </Box>
          </Stack>
        </Box>
      </Stack>
    </Box>
  );
};

// -----------------------------------------------------------------------------
// Forge UI Kit Mount Point
// -----------------------------------------------------------------------------

ForgeReconciler.render(
  <React.StrictMode>
    <SopByline />
  </React.StrictMode>
);

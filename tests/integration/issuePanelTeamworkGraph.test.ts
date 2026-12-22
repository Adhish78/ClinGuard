import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for `issuePanelResolver` `getIssueTeamworkGraph`
 * (`src/resolvers/issuePanelResolver.ts`, `src/graph/teamworkGraphClient.ts`,
 * `src/graph/teamworkGraphViewModel.ts`).
 *
 * Verifies per ADR-0003 that Teamwork Graph persisted `customQuery` lookups
 * execute strictly via `api.asUser().requestTeamworkGraph()` (never `asApp()`,
 * never raw `cypherQuery`, clamped `first <= 25`), map `ExternalWorkItem`,
 * `ExternalDocument`, `ConfluencePage`, and `JiraWorkItem` nodes into domain
 * categories, and fall back gracefully to user-context Jira Remote Links /
 * issue links when GraphQL returns errors.
 */

const state: ForgeMockState = createForgeMockState();

/** Invokes `issuePanelResolver` with a spoofed context overridden by `principal.accountId`. */
function invokeIssuePanel(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  payload: Record<string, unknown> = {},
  accountId = '712020:investigator-1',
  context: Record<string, unknown> = {}
) {
  return resolverFn(
    {
      call: { functionKey, payload },
      context: {
        accountId: '712020:spoofed-account',
        ...context,
      },
    },
    accountId
      ? {
          installContext: 'ari:cloud:jira::site/test-site',
          principal: { accountId },
        }
      : {
          installContext: 'ari:cloud:jira::site/test-site',
        }
  );
}

describe('issuePanelResolver getIssueTeamworkGraph (integration)', () => {
  // Reset mocks and seed a `Major CAPA` linked to an `EHR Build Change` and a `Controlled SOP` remote link.
  beforeEach(() => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);

    state.jiraIssues.set('CLIN-301', {
      id: '10301',
      key: 'CLIN-301',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] ONC-302 / Site-014 — 3-in-30 Minor Deviation Threshold',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        labels: ['clinguard-capa'],
        issuelinks: [
          {
            type: { name: 'Blocks' },
            inwardIssue: { key: 'CLIN-EHR-402' },
          },
        ],
      },
    });

    state.jiraIssues.set('CLIN-EHR-402', {
      id: '10402',
      key: 'CLIN-EHR-402',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'EHR Build Change' },
        summary: 'Epic Q4 Order Set Build',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      },
    });

    state.jiraRemoteLinks.push({
      issueKey: 'CLIN-301',
      globalId: 'clinguard:sop:SOP-GCP-04:v3.2',
      object: {
        url: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/991001',
        title: 'SOP-GCP-04 v3.2 — Controlled SOP: GCP Protocol Deviation & CAPA Management',
      },
    });
  });

  // Verify unauthenticated callers and users without `BROWSE_PROJECTS` are rejected with `FORBIDDEN`.
  it('requires authenticated accountId and BROWSE_PROJECTS permission', async () => {
    const { issuePanelResolver } = await import('../../src/index');

    await expect(
      invokeIssuePanel(issuePanelResolver, 'getIssueTeamworkGraph', { issueKey: 'CLIN-301' }, '')
    ).rejects.toThrow(/FORBIDDEN/);

    state.userPermissions.BROWSE_PROJECTS = false;
    await expect(
      invokeIssuePanel(issuePanelResolver, 'getIssueTeamworkGraph', { issueKey: 'CLIN-301' })
    ).rejects.toThrow(/FORBIDDEN/);
  });

  // Verify persisted `queryKey` execution via `api.asUser()`, `first <= 25` clamping, and domain row classification.
  it('executes persisted queryKey requestTeamworkGraph strictly via api.asUser() with first <= 25 and formats external + Jira + Confluence links', async () => {
    // Step 1: Register persisted queryKey in `@forge/kvs` and mock Teamwork Graph GraphQL response.
    await (await import('@forge/kvs')).kvs.set('config:twg-query-keys', {
      issueTraceabilityQueryKey: 'registered-issue-trace-key',
    });

    state.apiHandlers.push({
      match: (req) => req.product === 'teamwork-graph',
      handle: (req) => {
        const vars = (req.body ?? {}) as {
          queryKey?: string;
          queryParams?: Record<string, unknown>;
          first?: number;
        };
        expect(vars.queryKey).toBe('registered-issue-trace-key');
        expect(vars.first).toBeLessThanOrEqual(25);
        expect(vars.first).toBe(25);
        expect(vars.queryParams?.issueKey).toBe('CLIN-301');
        expect(vars.queryParams?.issueAri).toBe('ari:cloud:jira:test-site:issue/10301');
        return {
          status: 200,
          body: {
            data: {
              customQuery: {
                edges: [
                  {
                    node: {
                      columns: [
                        {
                          key: 'item',
                          value: {
                            __typename: 'CypherQueryResultListNode',
                            nodes: [
                              {
                                id: 'ext-wi-edc-1',
                                data: {
                                  __typename: 'ExternalWorkItem',
                                  id: 'ext-wi-edc-1',
                                  externalId: 'EDC-2026-001',
                                  displayName: 'Trial ONC-302 Site-014 Minor Deviation (EDC-2026-001)',
                                  status: 'Logged',
                                  subtype: 'ISSUE',
                                  url: 'https://clinguard-sim.invalid/sim/edc/EDC-2026-001',
                                },
                              },
                              {
                                id: 'ext-wi-ehr-1',
                                data: {
                                  __typename: 'ExternalWorkItem',
                                  id: 'ext-wi-ehr-1',
                                  externalId: 'EHR-VAL-402-SUP-FAILED-001',
                                  displayName: 'EPIC-REL-402 SUP FAILED EHR Build Validation',
                                  status: 'SUP FAILED',
                                  subtype: 'TASK',
                                  url: 'https://clinguard-sim.invalid/sim/ehr/EHR-VAL-402-SUP-FAILED-001',
                                },
                              },
                              {
                                id: 'ext-doc-1',
                                data: {
                                  __typename: 'ExternalDocument',
                                  id: 'ext-doc-1',
                                  externalId: 'SUM-ONC-302-014',
                                  displayName: 'External Clinical Summary: Trial ONC-302 Site-014 Monitoring Digest',
                                  url: 'https://clinguard-sim.invalid/sim/summary/SUM-ONC-302-014',
                                  type: 'DOCUMENT',
                                  content: { mimeType: 'text/plain' },
                                },
                              },
                              {
                                id: 'conf-sop-1',
                                data: {
                                  __typename: 'ConfluencePage',
                                  id: 'conf-sop-1',
                                  pageId: '991001',
                                  title: 'SOP-GCP-04 v3.2 — Controlled SOP: GCP Protocol Deviation & CAPA Management',
                                  webUrl: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/991001',
                                  status: 'CURRENT',
                                },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      },
    });

    // Step 2: Invoke `getIssueTeamworkGraph` with `first: 99` -> must clamp to `25`.
    const { issuePanelResolver } = await import('../../src/index');
    const result = (await invokeIssuePanel(issuePanelResolver, 'getIssueTeamworkGraph', {
      issueKey: 'CLIN-301',
      first: 99,
    })) as {
      issueKey: string;
      queryKey: string;
      first: number;
      twgStatus: string;
      rows: Array<{ domainCategory: string; objectType: string; reference: string; source: string }>;
      counts: {
        externalWorkItems: number;
        externalDocuments: number;
        jiraWorkItems: number;
        confluencePages: number;
      };
    };

    expect(result.issueKey).toBe('CLIN-301');
    expect(result.queryKey).toBe('registered-issue-trace-key');
    expect(result.first).toBe(25);
    expect(result.twgStatus).toBe('OK');

    // Step 3: Assert `user` actor, `customQuery(...)` path, zero `asApp()` calls, and domain categories.
    const twgCalls = state.apiCalls.filter((c) => c.product === 'teamwork-graph');
    expect(twgCalls).toHaveLength(1);
    expect(twgCalls[0].actor).toBe('user');
    expect(twgCalls[0].path).toContain('customQuery(');
    expect(twgCalls[0].path).not.toContain('cypherQuery');
    expect(state.apiCalls.some((c) => c.actor === 'app')).toBe(false);

    expect(result.counts.externalWorkItems).toBe(2);
    expect(result.counts.externalDocuments).toBe(1);
    expect(result.counts.confluencePages).toBe(1);
    expect(result.counts.jiraWorkItems).toBeGreaterThanOrEqual(1);
    expect(result.rows.map((r) => r.domainCategory)).toEqual(
      expect.arrayContaining([
        'Deviation Event',
        'EHR Build Validation',
        'External Clinical Summary',
        'Controlled SOP',
        'EHR Build Change',
      ])
    );
  });

  // Verify GraphQL `errors` surface as `QUERY_ERROR` while Jira REST link fallback rows still render.
  it('surfaces GraphQL errors cleanly while preserving user-context Jira Remote Link and issue link fallback rows', async () => {
    // Step 1: Return `QUERY_NOT_FOUND` GraphQL error from the Teamwork Graph handler.
    state.apiHandlers.push({
      match: (req) => req.product === 'teamwork-graph',
      handle: () => ({
        status: 200,
        body: {
          data: null,
          errors: [{ message: 'QUERY_NOT_FOUND: queryKey not yet registered in TWG Query Builder' }],
        },
      }),
    });

    // Step 2: Confirm `twgStatus: 'QUERY_ERROR'` and fallback `Controlled SOP` row from `JIRA_REST`.
    const { issuePanelResolver } = await import('../../src/index');
    const result = (await invokeIssuePanel(issuePanelResolver, 'getIssueTeamworkGraph', {
      issueKey: 'CLIN-301',
    })) as {
      twgStatus: string;
      twgErrors: string[];
      rows: Array<{ domainCategory: string; source: string; reference: string }>;
    };

    expect(result.twgStatus).toBe('QUERY_ERROR');
    expect(result.twgErrors[0]).toContain('QUERY_NOT_FOUND');
    expect(result.rows.some((r) => r.domainCategory === 'Controlled SOP' && r.source === 'JIRA_REST')).toBe(
      true
    );
  });
});

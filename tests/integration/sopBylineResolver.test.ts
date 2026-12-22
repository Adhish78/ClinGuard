import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for `sopBylineResolver` Confluence `Controlled SOP`
 * governance (`src/resolvers/sopBylineResolver.ts`).
 *
 * Enforces ADR-0003 product boundaries: Confluence `contentBylineItem` runs
 * strictly in user context (`api.asUser()`), never queries Jira's partitioned
 * `@forge/sql` tables, never invokes `asApp()`, resolves linked `Major CAPA`
 * issues via persisted `requestTeamworkGraph()` `queryKey` or user-context Jira
 * REST fallback (respecting exact `pageId` path boundaries), and refuses
 * Jira-only sign-off/admin/simulator function keys.
 */

const state: ForgeMockState = createForgeMockState();

/** Invokes `sopBylineResolver` with a Confluence `principal.accountId`. */
function invokeSopByline(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  payload: Record<string, unknown> = {},
  accountId = '712020:sop-author-1',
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
          installContext: 'ari:cloud:confluence::site/test-site',
          principal: { accountId },
        }
      : {
          installContext: 'ari:cloud:confluence::site/test-site',
        }
  );
}

describe('sopBylineResolver Confluence Controlled SOP governance (integration)', () => {
  // Reset mocks and seed Confluence v2 page + content-property handlers before each test.
  beforeEach(() => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);

    state.apiHandlers.push(
      {
        match: (req) => req.product === 'confluence' && req.path === '/wiki/api/v2/pages/991001',
        handle: () => ({
          status: 200,
          body: {
            id: '991001',
            title: 'SOP-GCP-04 v3.2 — Controlled SOP: GCP Protocol Deviation & CAPA Management',
            status: 'current',
            spaceId: '12345',
            _links: { webui: '/spaces/CLIN/pages/991001' },
          },
        }),
      },
      {
        match: (req) =>
          req.product === 'confluence' &&
          req.path.startsWith('/wiki/api/v2/pages/991001/properties'),
        handle: () => ({
          status: 200,
          body: {
            results: [
              {
                key: 'clinguard-sop-byline-props',
                value: {
                  title: 'Controlled SOP: SOP-GCP-04 v3.2',
                  sopCode: 'SOP-GCP-04',
                  sopVersion: 'v3.2',
                  governanceStatus: 'EFFECTIVE',
                },
              },
            ],
          },
        }),
      }
    );
  });

  // Verify missing `accountId` throws `FORBIDDEN` and missing `pageId` fails input validation.
  it('requires authenticated context.accountId and Confluence pageId', async () => {
    // Step 3: Confirm only CLIN-310 (`991001`) is returned, excluding CLIN-311 (`9910019`).
    const { sopBylineResolver } = await import('../../src/index');

    await expect(
      invokeSopByline(sopBylineResolver, 'getSopBylineState', { pageId: '991001' }, '')
    ).rejects.toThrow(/FORBIDDEN/);

    await expect(
      invokeSopByline(sopBylineResolver, 'getSopBylineState', {}, '712020:sop-author-1')
    ).rejects.toThrow(/pageId/i);
  });

  // Verify Confluence `Controlled SOP` metadata + Teamwork Graph `Major CAPA` lookup execute without `@forge/sql` or `asApp()`.
  it('loads Controlled SOP status and linked Jira Major CAPA issues via user-context requestTeamworkGraph without touching @forge/sql or asApp()', async () => {
    // Step 1: Register persisted queryKey and mock Teamwork Graph returning a `JiraWorkItem` `Major CAPA`.
    await (await import('@forge/kvs')).kvs.set('config:twg-query-keys', {
      sopLinkedCapasQueryKey: 'registered-sop-capas-key',
    });

    // Step 2: Mock TWG returning only a `Protocol Deviation` (no `Major CAPA`), forcing Jira REST fallback.
    state.apiHandlers.push({
      match: (req) => req.product === 'teamwork-graph',
      handle: (req) => {
        const vars = (req.body ?? {}) as {
          queryKey?: string;
          queryParams?: Record<string, unknown>;
          first?: number;
        };
        expect(vars.queryKey).toBe('registered-sop-capas-key');
        expect(vars.first).toBeLessThanOrEqual(25);
        expect(vars.queryParams?.pageId).toBe('991001');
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
                          key: 'capas',
                          value: {
                            __typename: 'CypherQueryResultListNode',
                            nodes: [
                              {
                                id: 'jira-capa-1',
                                data: {
                                  __typename: 'JiraWorkItem',
                                  id: 'jira-capa-1',
                                  issueId: '10301',
                                  key: 'CLIN-301',
                                  summary:
                                    '[Major CAPA] ONC-302 / Site-014 — 3-in-30 Minor Deviation Threshold',
                                  webUrl: '',
                                  issueType: { name: 'Major CAPA' },
                                  status: {
                                    name: 'In Progress',
                                    statusCategory: { key: 'indeterminate', name: 'In Progress' },
                                  },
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

    // Step 2: Spy on `@forge/sql` to prove Confluence byline never touches Jira's SQL store.
    const sqlMod = await import('@forge/sql');
    const prepareSpy = vi.spyOn(sqlMod.sql, 'prepare');
    const execRawSpy = vi.spyOn(sqlMod.sql, 'executeRaw');

    // Step 3: Confirm only CLIN-310 (`991001`) is returned, excluding CLIN-311 (`9910019`).
    const { sopBylineResolver } = await import('../../src/index');
    const result = (await invokeSopByline(
      sopBylineResolver,
      'getSopBylineState',
      { first: 50 },
      '712020:sop-author-1',
      { extension: { content: { id: '991001', type: 'page' } } }
    )) as {
      pageId: string;
      isControlledSop: boolean;
      sopCode: string;
      sopVersion: string;
      statusLabel: string;
      queryKey: string;
      first: number;
      twgStatus: string;
      linkedCapas: Array<{
        issueKey: string;
        summary: string;
        status: string;
        url: string;
        source: string;
      }>;
    };

    // Step 3: Assert SOP metadata, clamped `first: 25`, user-only API calls, and zero SQL calls.
    expect(result.pageId).toBe('991001');
    expect(result.isControlledSop).toBe(true);
    expect(result.sopCode).toBe('SOP-GCP-04');
    expect(result.sopVersion).toBe('v3.2');
    expect(result.statusLabel).toBe('EFFECTIVE');
    expect(result.queryKey).toBe('registered-sop-capas-key');
    expect(result.first).toBe(25);
    expect(result.twgStatus).toBe('OK');
    expect(result.linkedCapas).toEqual([
      expect.objectContaining({
        issueKey: 'CLIN-301',
        status: 'In Progress',
        url: 'https://mock-site.atlassian.net/browse/CLIN-301',
        source: 'TEAMWORK_GRAPH',
      }),
    ]);

    // Must execute strictly as user, zero `asApp()`, and zero `@forge/sql` queries (ADR-0003).
    expect(state.apiCalls.some((c) => c.actor === 'app')).toBe(false);
    expect(
      state.apiCalls.some((c) => c.actor === 'user' && c.product === 'confluence')
    ).toBe(true);
    expect(
      state.apiCalls.some((c) => c.actor === 'user' && c.product === 'teamwork-graph')
    ).toBe(true);
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(execRawSpy).not.toHaveBeenCalled();
  });

  // Verify Jira REST Remote Link fallback triggers when TWG returns only non-CAPA items, avoiding prefix collisions (`991001` vs `9910019`).
  it('falls back to user-context Jira REST when TWG returns only non-CAPA items and enforces pageId path boundary', async () => {
    // Step 1: Seed CLIN-310 (exact `991001` link) and CLIN-311 (prefix-colliding `9910019` link).
    state.jiraIssues.set('CLIN-310', {
      id: '10310',
      key: 'CLIN-310',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] Linked via exact pageId 991001',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });
    state.jiraIssues.set('CLIN-311', {
      id: '10311',
      key: 'CLIN-311',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] Linked to different pageId 9910019',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });
    state.jiraRemoteLinks.push(
      {
        issueKey: 'CLIN-310',
        object: {
          url: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/991001',
          title: 'Reference Procedure',
        },
      },
      {
        issueKey: 'CLIN-311',
        object: {
          url: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/9910019',
          title: 'Other Procedure',
        },
      }
    );

    // Step 2: Mock TWG returning only a `Protocol Deviation` (no `Major CAPA`), forcing Jira REST fallback.
    state.apiHandlers.push({
      match: (req) => req.product === 'teamwork-graph',
      handle: () => ({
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
                          __typename: 'CypherQueryResultNode',
                          id: 'jira-pd-1',
                          data: {
                            __typename: 'JiraWorkItem',
                            key: 'CLIN-305',
                            summary: 'Manual Protocol Deviation',
                            issueType: { name: 'Protocol Deviation' },
                            status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
                          },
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
      }),
    });

    // Step 3: Confirm only CLIN-310 (`991001`) is returned, excluding CLIN-311 (`9910019`).
    const { sopBylineResolver } = await import('../../src/index');
    const result = (await invokeSopByline(sopBylineResolver, 'getSopBylineState', {
      pageId: '991001',
    })) as {
      linkedCapas: Array<{ issueKey: string; source: string }>;
    };

    expect(result.linkedCapas).toEqual([
      expect.objectContaining({ issueKey: 'CLIN-310', source: 'JIRA_REST' }),
    ]);
  });

  // Verify REST fallback JQL matches both `Major CAPA` and `clinguard-capa` standard fallback issues when TWG errors or omits custom types.
  it('matches both Major CAPA and clinguard-capa standard fallback issues when TWG fails and retries label-only JQL when Major CAPA type is absent', async () => {
    // Part 1: Site has `Major CAPA` and standard `Bug` tagged `clinguard-capa`; TWG returns HTTP 500 (`QUERY_ERROR`).
    state.jiraIssues.set('CLIN-320', {
      id: '10320',
      key: 'CLIN-320',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        summary: '[Major CAPA] Native CAPA linked to SOP',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
      },
    });
    state.jiraIssues.set('OPS-321', {
      id: '10321',
      key: 'OPS-321',
      fields: {
        project: { key: 'OPS' },
        issuetype: { name: 'Bug' },
        labels: ['clinguard-tracked', 'clinguard-capa'],
        summary: 'Standard Bug tracked as CAPA investigation',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });
    state.jiraIssues.set('OPS-322', {
      id: '10322',
      key: 'OPS-322',
      fields: {
        project: { key: 'OPS' },
        issuetype: { name: 'Task' },
        labels: ['clinguard-capa'],
        summary: 'Unlinked fallback Task CAPA',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });
    state.jiraRemoteLinks.push(
      {
        issueKey: 'CLIN-320',
        object: {
          url: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/991001',
          title: 'SOP-GCP-04',
        },
      },
      {
        issueKey: 'OPS-321',
        globalId: 'clinguard:sop:SOP-GCP-04:v3.2',
        object: {
          url: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/991001',
          title: 'Controlled SOP',
        },
      }
    );

    state.apiHandlers.push({
      match: (req) => req.product === 'teamwork-graph',
      handle: () => ({ status: 500, body: { message: 'TWG unavailable' } }),
    });

    const { sopBylineResolver } = await import('../../src/index');
    const combinedResult = (await invokeSopByline(sopBylineResolver, 'getSopBylineState', {
      pageId: '991001',
    })) as {
      twgStatus: string;
      linkedCapas: Array<{ issueKey: string; source: string; summary: string }>;
    };

    expect(combinedResult.twgStatus).toBe('QUERY_ERROR');
    expect(combinedResult.linkedCapas).toEqual([
      expect.objectContaining({ issueKey: 'CLIN-320', source: 'JIRA_REST' }),
      expect.objectContaining({ issueKey: 'OPS-321', source: 'JIRA_REST' }),
    ]);

    // Part 2: Standard Jira site without `Major CAPA` issue type (Jira rejects `issuetype = "Major CAPA"` with 400).
    state.jiraProjectIssueTypes.set('OPS', [
      { id: '10001', name: 'Task', subtask: false },
      { id: '10002', name: 'Bug', subtask: false },
    ]);
    state.jiraIssues.delete('CLIN-320');
    state.jiraIssues.set('OPS-323', {
      id: '10323',
      key: 'OPS-323',
      fields: {
        project: { key: 'OPS' },
        issuetype: { name: 'Task' },
        labels: [],
        summary: 'Unrelated standard Task linked to SOP',
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
      },
    });
    state.jiraRemoteLinks.push({
      issueKey: 'OPS-323',
      object: {
        url: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/991001',
        title: 'Controlled SOP',
      },
    });

    const fallbackOnlyResult = (await invokeSopByline(sopBylineResolver, 'getSopBylineState', {
      pageId: '991001',
    })) as {
      twgStatus: string;
      linkedCapas: Array<{ issueKey: string; source: string }>;
    };

    expect(fallbackOnlyResult.twgStatus).toBe('QUERY_ERROR');
    expect(fallbackOnlyResult.linkedCapas).toEqual([
      expect.objectContaining({ issueKey: 'OPS-321', source: 'JIRA_REST' }),
    ]);
  });

  // Verify `sopBylineResolver` does not expose any Jira sign-off, Quarantine, simulator, or admin functions.
  it('isolates sopBylineResolver from Jira-only admin, simulator, and Part 11 ledger operations', async () => {
    // Step 3: Confirm only CLIN-310 (`991001`) is returned, excluding CLIN-311 (`9910019`).
    const { sopBylineResolver } = await import('../../src/index');

    for (const forbiddenFn of [
      'submitSignOff',
      'rescanAndClearQuarantine',
      'enrollOrUpdatePin',
      'injectThirdMinorDeviation',
      'getSimulatorStatus',
      'adminResetUserPin',
      'runAndVerifyMigrations',
    ]) {
      await expect(
        invokeSopByline(sopBylineResolver, forbiddenFn, {})
      ).rejects.toThrow(/Resolver has no definition/i);
    }
  });
});

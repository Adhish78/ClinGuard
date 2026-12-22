import { describe, expect, it } from 'vitest';
import {
  buildPersistedCustomQueryRequest,
  ISSUE_TRACEABILITY_GQL,
  MAX_TWG_QUERY_FIRST,
  SOP_LINKED_CAPAS_GQL,
} from '../../src/graph/teamworkGraphClient';
import {
  extractGraphNodesFromCustomQueryEdges,
  formatTraceabilitySourceLabel,
  projectIssueTraceabilityViewModel,
  projectSopBylineViewModel,
} from '../../src/graph/teamworkGraphViewModel';

/**
 * Unit tests for `src/graph/teamworkGraphClient.ts` and
 * `src/graph/teamworkGraphViewModel.ts`.
 *
 * Verifies persisted `customQuery` (`queryKey`, `first <= 25`, rejecting raw
 * `cypherQuery`), extraction/deduplication of `CypherQueryResultNode` and
 * `CypherQueryResultListNode` GraphQL payloads, and domain projection for both
 * the Jira Issue Panel and Confluence Controlled SOP Byline.
 */
describe('Teamwork Graph persisted query builder & view-model projection (unit)', () => {
  // Enforce persisted `queryKey` + `first <= 25` bounds and block unpersisted `cypherQuery`.
  it('enforces persisted queryKey usage and first <= 25 bounds without raw cypherQuery', () => {
    const defaultReq = buildPersistedCustomQueryRequest({
      query: ISSUE_TRACEABILITY_GQL,
      queryKey: 'twg-key-issue-1',
      queryParams: { issueKey: 'CLIN-301' },
    });

    expect(defaultReq.query).toContain('customQuery(');
    expect(defaultReq.query).not.toContain('cypherQuery');
    expect(defaultReq.variables.queryKey).toBe('twg-key-issue-1');
    expect(defaultReq.variables.first).toBe(MAX_TWG_QUERY_FIRST);
    expect(defaultReq.variables.first).toBeLessThanOrEqual(25);
    expect(defaultReq.variables.queryParams).toEqual({ issueKey: 'CLIN-301' });

    const boundedReq = buildPersistedCustomQueryRequest({
      query: SOP_LINKED_CAPAS_GQL,
      queryKey: 'twg-key-sop-1',
      queryParams: { pageId: '991001' },
      first: 100,
      after: 'cursor-1',
    });
    expect(boundedReq.variables.first).toBe(25);
    expect(boundedReq.variables.after).toBe('cursor-1');

    const exactReq = buildPersistedCustomQueryRequest({
      query: SOP_LINKED_CAPAS_GQL,
      queryKey: 'twg-key-sop-1',
      queryParams: { pageId: '991001' },
      first: 10,
    });
    expect(exactReq.variables.first).toBe(10);

    expect(() =>
      buildPersistedCustomQueryRequest({
        query: ISSUE_TRACEABILITY_GQL,
        queryKey: '   ',
        queryParams: { issueKey: 'CLIN-301' },
      })
    ).toThrow(/queryKey/i);

    expect(() =>
      buildPersistedCustomQueryRequest({
        query: ISSUE_TRACEABILITY_GQL,
        queryKey: 'twg-key-issue-1',
        queryParams: { issueKey: 'CLIN-301' },
        first: 0,
      })
    ).toThrow(/first/i);

    expect(() =>
      buildPersistedCustomQueryRequest({
        query: 'query { cypherQuery(query: "MATCH (n) RETURN n") { edges { node { id } } } }',
        queryKey: 'twg-key-issue-1',
        queryParams: { issueKey: 'CLIN-301' },
      })
    ).toThrow(/cypherQuery/i);
  });

  // Flatten nested GraphQL edge columns, deduplicate repeated nodes, and map External/Jira/Confluence types to glossary categories.
  it('extracts CypherQueryResultNode and CypherQueryResultListNode entries and projects issue traceability rows', () => {
    const edges = [
      {
        node: {
          columns: [
            {
              key: 'deviation',
              value: {
                __typename: 'CypherQueryResultNode',
                id: 'ext-wi-1',
                data: {
                  __typename: 'ExternalWorkItem',
                  id: 'ext-wi-1',
                  externalId: 'EDC-2026-001',
                  displayName: 'Trial ONC-302 Site-014 Minor Deviation (EDC-2026-001)',
                  status: 'Logged',
                  subtype: 'ISSUE',
                  team: 'ONC-302/Site-014',
                  url: 'https://clinguard-sim.invalid/sim/edc/EDC-2026-001',
                  workItemProject: { id: 'ONC-302', name: 'Trial ONC-302' },
                },
              },
            },
            {
              key: 'relatedNodes',
              value: {
                __typename: 'CypherQueryResultListNode',
                nodes: [
                  {
                    id: 'ext-wi-ehr-1',
                    data: {
                      __typename: 'ExternalWorkItem',
                      id: 'ext-wi-ehr-1',
                      externalId: 'EHR-VAL-402-SUP-FAILED-001',
                      displayName: 'EPIC-REL-402 SUP FAILED EHR Build Validation',
                      status: 'SUP FAILED',
                      subtype: 'TASK',
                      team: 'CLIN-EHR-402',
                      url: 'https://clinguard-sim.invalid/sim/ehr/EHR-VAL-402-SUP-FAILED-001',
                      workItemProject: { id: 'EPIC-REL-402', name: 'Epic EPIC-REL-402' },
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
                    id: 'jira-capa-1',
                    data: {
                      __typename: 'JiraWorkItem',
                      id: 'jira-capa-1',
                      issueId: '10301',
                      key: 'CLIN-301',
                      summary: '[Major CAPA] ONC-302 / Site-014 — 3-in-30 Minor Deviation Threshold',
                      webUrl: 'https://one-atlas-jquy.atlassian.net/browse/CLIN-301',
                      issueType: { name: 'Major CAPA' },
                      status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
                    },
                  },
                  {
                    id: 'conf-sop-1',
                    data: {
                      __typename: 'ConfluencePage',
                      id: 'conf-sop-1',
                      pageId: '991001',
                      title: 'SOP-GCP-04 v3.2 — Controlled SOP: GCP Protocol Deviation & CAPA Management',
                      webUrl: 'https://one-atlas-jquy.atlassian.net/wiki/spaces/CLIN/pages/991001',
                      status: 'CURRENT',
                      space: { key: 'CLIN', name: 'Clinical Quality' },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
      // Duplicate JiraWorkItem edge should be deduplicated
      {
        node: {
          columns: [
            {
              key: 'capa',
              value: {
                __typename: 'CypherQueryResultNode',
                id: 'jira-capa-1',
                data: {
                  __typename: 'JiraWorkItem',
                  id: 'jira-capa-1',
                  issueId: '10301',
                  key: 'CLIN-301',
                  summary: '[Major CAPA] ONC-302 / Site-014 — 3-in-30 Minor Deviation Threshold',
                  webUrl: 'https://one-atlas-jquy.atlassian.net/browse/CLIN-301',
                  issueType: { name: 'Major CAPA' },
                  status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
                },
              },
            },
          ],
        },
      },
    ];

    const nodes = extractGraphNodesFromCustomQueryEdges(edges);
    expect(nodes).toHaveLength(6);

    const vm = projectIssueTraceabilityViewModel({
      issueKey: 'CLIN-301',
      nodes,
      baseUrl: 'https://one-atlas-jquy.atlassian.net',
    });

    expect(vm.rows).toHaveLength(5);
    expect(vm.rows.map((r) => r.domainCategory)).toEqual([
      'Deviation Event',
      'EHR Build Validation',
      'External Clinical Summary',
      'Major CAPA',
      'Controlled SOP',
    ]);
    expect(vm.rows[0].objectType).toBe('atlassian:work-item');
    expect(vm.rows[2].objectType).toBe('atlassian:document');
    expect(vm.rows[3].objectType).toBe('JiraWorkItem');
    expect(vm.rows[4].objectType).toBe('ConfluencePage');
    expect(vm.rows[4].url).toBe('https://one-atlas-jquy.atlassian.net/wiki/spaces/CLIN/pages/991001');

    const nonSopVm = projectIssueTraceabilityViewModel({
      issueKey: 'CLIN-301',
      nodes: [
        {
          __typename: 'ConfluencePage',
          pageId: '555',
          title: 'Weekly Team Meeting Notes',
          status: 'CURRENT',
          webUrl: '/wiki/spaces/TEAM/pages/555',
        },
      ],
    });
    expect(nonSopVm.rows[0].domainCategory).toBe('Confluence Page');
  });

  // Confluence SOP byline filters strictly to `Major CAPA` JiraWorkItems and normalizes relative `webUrl` paths.
  it('projects Controlled SOP status and deduplicated linked Major CAPA links for Confluence byline', () => {
    const bylineVm = projectSopBylineViewModel({
      page: {
        pageId: '991001',
        title: 'SOP-GCP-04 v3.2 — Controlled SOP: GCP Protocol Deviation & CAPA Management',
        status: 'current',
        spaceKey: 'CLIN',
        webUrl: '/wiki/spaces/CLIN/pages/991001',
      },
      contentProperty: {
        sopCode: 'SOP-GCP-04',
        sopVersion: 'v3.2',
        governanceStatus: 'EFFECTIVE',
      },
      nodes: [
        {
          __typename: 'JiraWorkItem',
          id: 'jira-capa-1',
          issueId: '10301',
          key: 'CLIN-301',
          summary: '[Major CAPA] ONC-302 / Site-014 — 3-in-30 Minor Deviation Threshold',
          webUrl: '',
          issueType: { name: 'Major CAPA' },
          status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        },
        {
          __typename: 'JiraWorkItem',
          id: 'jira-pd-1',
          issueId: '10302',
          key: 'CLIN-302',
          summary: 'Manual Protocol Deviation',
          webUrl: 'https://one-atlas-jquy.atlassian.net/browse/CLIN-302',
          issueType: { name: 'Protocol Deviation' },
          status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
        },
      ],
      jiraBaseUrl: 'https://one-atlas-jquy.atlassian.net',
    });

    expect(bylineVm.isControlledSop).toBe(true);
    expect(bylineVm.sopCode).toBe('SOP-GCP-04');
    expect(bylineVm.sopVersion).toBe('v3.2');
    expect(bylineVm.statusLabel).toBe('EFFECTIVE');
    expect(bylineVm.statusAppearance).toBe('success');
    expect(bylineVm.linkedCapas).toHaveLength(1);
    expect(bylineVm.linkedCapas[0]).toEqual({
      issueKey: 'CLIN-301',
      summary: '[Major CAPA] ONC-302 / Site-014 — 3-in-30 Minor Deviation Threshold',
      status: 'In Progress',
      statusAppearance: 'inprogress',
      url: 'https://one-atlas-jquy.atlassian.net/browse/CLIN-301',
      source: 'TEAMWORK_GRAPH',
    });
  });

  // Alias `status` per GraphQL union member to prevent `FieldsConflict` (`String` vs `JiraWorkItemStatus`).
  it('aliases status per fragment in GraphQL documents and reads aliased status fields', () => {
    for (const gql of [ISSUE_TRACEABILITY_GQL, SOP_LINKED_CAPAS_GQL]) {
      expect(gql).toContain('jiraStatus: status');
      expect(gql).toContain('confluenceStatus: status');
      expect(gql).not.toMatch(/^\s*status\b/m);
    }
    expect(ISSUE_TRACEABILITY_GQL).toContain('externalStatus: status');

    const vm = projectIssueTraceabilityViewModel({
      issueKey: 'CLIN-401',
      nodes: [
        {
          __typename: 'ExternalWorkItem',
          externalId: 'EHR-VAL-1',
          displayName: 'EPIC-REL-402 SUP FAILED',
          externalStatus: 'SUP FAILED',
          subtype: 'TASK',
        },
        {
          __typename: 'JiraWorkItem',
          key: 'CLIN-401',
          summary: '[Major CAPA] EPIC-REL-402',
          issueType: { name: 'Major CAPA' },
          jiraStatus: { name: 'Done', statusCategory: { key: 'done', name: 'Done' } },
        },
        {
          __typename: 'ConfluencePage',
          pageId: '777',
          title: 'SOP-EHR-02 v1.4',
          confluenceStatus: 'CURRENT',
        },
      ],
    });

    expect(vm.rows.map((r) => ({ status: r.status, appearance: r.statusAppearance }))).toEqual([
      { status: 'SUP FAILED', appearance: 'removed' },
      { status: 'Done', appearance: 'success' },
      { status: 'CURRENT', appearance: 'success' },
    ]);
  });

  it('classifies fallback Task/Bug Jira items via issueRole, clinguard labels, and [Major CAPA] summary prefix', () => {
    const issueVm = projectIssueTraceabilityViewModel({
      issueKey: 'OPS-50',
      nodes: [
        {
          __typename: 'JiraWorkItem',
          key: 'OPS-51',
          summary: 'Tracked via property',
          issueType: { name: 'Task' },
          issueRole: 'EHR_BUILD_CHANGE',
          status: { name: 'Open' },
        },
        {
          __typename: 'JiraWorkItem',
          key: 'OPS-52',
          summary: 'Tracked via label',
          issueType: { name: 'Bug' },
          labels: ['clinguard-capa'],
          status: { name: 'In Progress' },
        },
      ],
    });
    expect(issueVm.rows.map((r) => r.domainCategory)).toEqual([
      'EHR Build Change',
      'Major CAPA',
    ]);

    const bylineVm = projectSopBylineViewModel({
      page: {
        pageId: '991001',
        title: 'SOP-GCP-04 v3.2 — Controlled SOP',
        status: 'current',
        spaceKey: 'CLIN',
        webUrl: '/spaces/CLIN/pages/991001',
      },
      nodes: [
        {
          __typename: 'JiraWorkItem',
          key: 'OPS-60',
          summary: '[Major CAPA] ONC-302 / Site-014 — 3-in-30 Minor Deviation Threshold',
          issueType: { name: 'Task' },
          jiraStatus: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        },
      ],
      fallbackCapas: [
        {
          __typename: 'JiraWorkItem',
          key: 'OPS-61',
          summary: 'Existing Task tracked via ClinGuard',
          issueType: { name: 'Task' },
          labels: ['clinguard-tracked', 'clinguard-capa'],
          status: { name: 'Open' },
        },
      ],
      jiraBaseUrl: 'https://mock-site.atlassian.net',
    });

    expect(bylineVm.linkedCapas.map((c) => ({ key: c.issueKey, source: c.source }))).toEqual([
      { key: 'OPS-60', source: 'TEAMWORK_GRAPH' },
      { key: 'OPS-61', source: 'JIRA_REST' },
    ]);
    expect(formatTraceabilitySourceLabel('TEAMWORK_GRAPH')).toBe('Teamwork Graph');
    expect(formatTraceabilitySourceLabel('JIRA_REST')).toBe('Jira Link');
  });
});

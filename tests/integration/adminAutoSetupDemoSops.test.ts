import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoSetupControlledSopsResult } from '../../src/escalation/confluenceSopSetup';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for one-click **Controlled SOP** auto-setup
 * (`autoSetupDemoSopPages`) exercised through `adminPageResolver`
 * (`src/resolvers/adminPageResolver.ts`) and verified end-to-end with
 * `sopBylineResolver` (`src/resolvers/sopBylineResolver.ts`).
 */

const state: ForgeMockState = createForgeMockState();

function invokeAdminResolver(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  payload: Record<string, unknown> = {},
  accountId = '712020:admin-user'
) {
  return resolverFn(
    { call: { functionKey, payload }, context: {} },
    { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId } }
  );
}

type AutoSetupDemoSopsResponse = AutoSetupControlledSopsResult & {
  siteBaseUrl: string;
};

describe('One-click Controlled SOP auto-setup (integration)', () => {
  beforeEach(() => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.confluenceSpaces = [
      {
        id: '101',
        key: 'CLIN',
        name: 'ClinGuard Clinical',
        type: 'global',
        status: 'current',
        _links: { webui: '/spaces/CLIN' },
      },
    ];
  });

  // Non-admins must be rejected with FORBIDDEN and invalid spaceId must throw INVALID_PAYLOAD.
  it('enforces ADMINISTER_PROJECTS and validates spaceId before calling Confluence', async () => {
    const { adminPageResolver } = await import('../../src/index');

    state.userPermissions.ADMINISTER_PROJECTS = false;
    await expect(
      invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', { spaceId: '101' })
    ).rejects.toThrow(/FORBIDDEN/);
    expect(state.apiCalls.some((c) => c.product === 'confluence')).toBe(false);

    state.userPermissions.ADMINISTER_PROJECTS = true;
    await expect(
      invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {})
    ).rejects.toThrow(/INVALID_PAYLOAD/);
    await expect(
      invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', { spaceId: '   ' })
    ).rejects.toThrow(/INVALID_PAYLOAD/);
    await expect(
      invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', { spaceId: '../bad' })
    ).rejects.toThrow(/INVALID_PAYLOAD/);
    expect(state.apiCalls.some((c) => c.product === 'confluence')).toBe(false);
  });

  // Creates all 3 unique default Controlled SOP pages in user context, stamps byline props, normalizes /wiki URLs, persists 4 categories, and preserves custom mappings.
  it('creates 3 published demo SOP pages with synthetic zero-PHI bodies, stamps byline props, merges 4 categories, and preserves custom mappings', async () => {
    const customMapping = {
      sopCode: 'SOP-CUSTOM-99',
      sopVersion: 'v1.0',
      title: 'Controlled SOP: Custom Site Procedure',
      pageId: '7777',
      relativeUrl: '/wiki/spaces/CLIN/pages/7777',
    };
    state.kvs.set('config:sop-mappings', {
      CUSTOM_SITE_EVENT: customMapping,
    });

    const { adminPageResolver } = await import('../../src/index');
    const result = (await invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {
      spaceId: '101',
    })) as AutoSetupDemoSopsResponse;

    expect(result.errorCode).toBeUndefined();
    expect(result.failedPages).toEqual([]);
    expect(result.createdCount).toBe(3);
    expect(result.reusedCount).toBe(0);
    expect(result.pages).toHaveLength(3);
    expect(result.spaceId).toBe('101');

    // Every Confluence REST call must execute strictly in user context.
    const confCalls = state.apiCalls.filter((c) => c.product === 'confluence');
    expect(confCalls.length).toBeGreaterThan(0);
    expect(confCalls.every((c) => c.actor === 'user')).toBe(true);

    // Confirm 3 unique published pages exist in Confluence with readable synthetic storage bodies.
    expect(state.confluencePages).toHaveLength(3);
    for (const page of state.confluencePages) {
      expect(page.spaceId).toBe('101');
      expect(page.status).toBe('current');
      expect(page.body?.representation).toBe('storage');
      expect(page.body?.value.length).toBeGreaterThan(100);
      expect(page.body?.value).toMatch(/synthetic|no protected health information|zero.*phi/i);
      expect(page.body?.value).not.toMatch(/MRN-\d+|DOB\s+\d{4}/i);

      const props = state.confluencePageProperties.get(page.id) ?? [];
      const bylineProp = props.find((p) => p.key === 'clinguard-sop-byline-props');
      const matchedResult = result.pages.find((p) => p.pageId === page.id);
      expect(bylineProp).toBeDefined();
      expect(bylineProp?.value).toEqual({
        sopCode: matchedResult?.sopCode,
        sopVersion: matchedResult?.sopVersion,
        governanceStatus: 'EFFECTIVE',
        title: `${matchedResult?.sopCode} ${matchedResult?.sopVersion} · EFFECTIVE`,
      });
    }

    // Verify normalized /wiki URLs and all 4 default categories plus custom mapping preserved.
    const byCode = new Map(result.pages.map((p) => [p.sopCode, p]));
    expect(Array.from(byCode.keys()).sort()).toEqual(['SOP-EHR-02', 'SOP-GCP-04', 'SOP-IRB-01']);

    for (const pageResult of result.pages) {
      expect(pageResult.action).toBe('CREATED');
      expect(pageResult.propertySynced).toBe(true);
      expect(pageResult.relativeUrl.startsWith('/wiki/')).toBe(true);
      expect(pageResult.pageId).toMatch(/^\d+$/);
    }

    const gcp = byCode.get('SOP-GCP-04')!;
    const irb = byCode.get('SOP-IRB-01')!;
    const ehr = byCode.get('SOP-EHR-02')!;

    expect(result.mappings.OUT_OF_WINDOW_VISIT).toMatchObject({
      sopCode: 'SOP-GCP-04',
      sopVersion: 'v3.2',
      pageId: gcp.pageId,
      relativeUrl: gcp.relativeUrl,
    });
    expect(result.mappings.DELAYED_LAB_SHIPMENT).toMatchObject({
      sopCode: 'SOP-GCP-04',
      sopVersion: 'v3.2',
      pageId: gcp.pageId,
      relativeUrl: gcp.relativeUrl,
    });
    expect(result.mappings.INFORMED_CONSENT_MISSING).toMatchObject({
      sopCode: 'SOP-IRB-01',
      sopVersion: 'v2.0',
      pageId: irb.pageId,
      relativeUrl: irb.relativeUrl,
    });
    expect(result.mappings.EHR_SUP_FAILURE).toMatchObject({
      sopCode: 'SOP-EHR-02',
      sopVersion: 'v1.4',
      pageId: ehr.pageId,
      relativeUrl: ehr.relativeUrl,
    });
    expect(result.mappings.CUSTOM_SITE_EVENT).toEqual(customMapping);

    const persisted = state.kvs.get('config:sop-mappings') as Record<string, unknown>;
    expect(Object.keys(persisted).sort()).toEqual([
      'CUSTOM_SITE_EVENT',
      'DELAYED_LAB_SHIPMENT',
      'EHR_SUP_FAILURE',
      'INFORMED_CONSENT_MISSING',
      'OUT_OF_WINDOW_VISIT',
    ]);
  });

  // Repeat click reuses existing pages without duplicates, creates missing properties, and updates stale properties with incremented version.
  it('reuses existing pages idempotently and syncs missing or stale byline properties', async () => {
    const { adminPageResolver } = await import('../../src/index');

    const first = (await invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {
      spaceId: '101',
    })) as AutoSetupDemoSopsResponse;
    expect(first.createdCount).toBe(3);
    expect(first.reusedCount).toBe(0);
    const originalIds = first.pages.map((p) => p.pageId).sort();

    // Remove property on SOP-GCP-04 and make SOP-IRB-01 property stale.
    const gcpPage = first.pages.find((p) => p.sopCode === 'SOP-GCP-04')!;
    const irbPage = first.pages.find((p) => p.sopCode === 'SOP-IRB-01')!;
    state.confluencePageProperties.set(gcpPage.pageId, []);
    state.confluencePageProperties.set(irbPage.pageId, [
      {
        id: 'prop-stale-1',
        key: 'clinguard-sop-byline-props',
        value: {
          sopCode: 'SOP-IRB-01',
          sopVersion: 'v1.0',
          governanceStatus: 'DRAFT',
          title: 'Outdated Title',
        },
        version: { number: 3 },
      },
    ]);

    state.apiCalls = [];
    const second = (await invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {
      spaceId: '101',
    })) as AutoSetupDemoSopsResponse;

    expect(second.errorCode).toBeUndefined();
    expect(second.failedPages).toEqual([]);
    expect(second.createdCount).toBe(0);
    expect(second.reusedCount).toBe(3);
    expect(second.pages.every((p) => p.action === 'REUSED' && p.propertySynced)).toBe(true);
    expect(second.pages.map((p) => p.pageId).sort()).toEqual(originalIds);
    expect(state.confluencePages).toHaveLength(3);

    // Confirm missing property was POSTed and stale property was PUT with incremented version (4).
    const gcpProps = state.confluencePageProperties.get(gcpPage.pageId) ?? [];
    expect(gcpProps.find((p) => p.key === 'clinguard-sop-byline-props')?.value).toMatchObject({
      sopCode: 'SOP-GCP-04',
      sopVersion: 'v3.2',
      governanceStatus: 'EFFECTIVE',
      title: 'SOP-GCP-04 v3.2 · EFFECTIVE',
    });

    const irbProps = state.confluencePageProperties.get(irbPage.pageId) ?? [];
    const irbProp = irbProps.find((p) => p.key === 'clinguard-sop-byline-props');
    expect(irbProp?.version.number).toBe(4);
    expect(irbProp?.value).toMatchObject({
      sopCode: 'SOP-IRB-01',
      sopVersion: 'v2.0',
      governanceStatus: 'EFFECTIVE',
      title: 'SOP-IRB-01 v2.0 · EFFECTIVE',
    });

    // Unchanged SOP-EHR-02 property should not trigger an unnecessary PUT or POST.
    const ehrPage = first.pages.find((p) => p.sopCode === 'SOP-EHR-02')!;
    const ehrPropWrites = state.apiCalls.filter(
      (c) =>
        c.product === 'confluence' &&
        c.path.startsWith(`/wiki/api/v2/pages/${ehrPage.pageId}/properties`) &&
        (c.method === 'POST' || c.method === 'PUT')
    );
    expect(ehrPropWrites).toHaveLength(0);
  });

  // Partial failure persists only succeeded SOP mappings and reports failed pages without writing broken/placeholder refs.
  it('handles partial failures by reporting failed pages and persisting only succeeded mappings', async () => {
    const customRef = {
      sopCode: 'SOP-CUSTOM-01',
      sopVersion: 'v1.0',
      title: 'Custom SOP',
      pageId: '5555',
      relativeUrl: '/wiki/spaces/CLIN/pages/5555',
    };
    state.kvs.set('config:sop-mappings', {
      CUSTOM_CAT: customRef,
    });

    state.apiHandlers.push({
      match: (req) => {
        if (req.product !== 'confluence' || req.path !== '/wiki/api/v2/pages' || req.method !== 'POST') {
          return false;
        }
        const body =
          typeof req.body === 'string'
            ? (JSON.parse(req.body) as { title?: string })
            : (req.body as { title?: string } | undefined);
        return Boolean(body?.title?.includes('Immediate IRB Safety'));
      },
      handle: () => ({ status: 500, body: { message: 'Temporary Confluence outage' } }),
    });

    const { adminPageResolver } = await import('../../src/index');
    const result = (await invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {
      spaceId: '101',
    })) as AutoSetupDemoSopsResponse;

    expect(result.createdCount).toBe(2);
    expect(result.reusedCount).toBe(0);
    expect(result.pages.map((p) => p.sopCode).sort()).toEqual(['SOP-EHR-02', 'SOP-GCP-04']);
    expect(result.failedPages).toHaveLength(1);
    expect(result.failedPages[0]).toMatchObject({
      sopCode: 'SOP-IRB-01',
      errorCode: 'CONFLUENCE_REQUEST_FAILED',
    });
    expect(result.message).toMatch(/2 of 3/i);
    expect(result.message).toMatch(/SOP-IRB-01/);

    const persisted = state.kvs.get('config:sop-mappings') as Record<string, unknown>;
    expect(persisted.CUSTOM_CAT).toEqual(customRef);
    expect(persisted.OUT_OF_WINDOW_VISIT).toBeDefined();
    expect(persisted.DELAYED_LAB_SHIPMENT).toBeDefined();
    expect(persisted.EHR_SUP_FAILURE).toBeDefined();
    expect(persisted.INFORMED_CONSENT_MISSING).toBeUndefined();
  });

  // Returns actionable plain-English error messages for missing scopes, Confluence unavailability, and page-creation permission denial.
  it.each([
    {
      label: 'missing write:page:confluence scope',
      setup: () => {
        state.grantedScopes = new Set(['read:space:confluence', 'read:page:confluence']);
      },
      expectedCode: 'CONFLUENCE_SCOPE_MISSING',
      messagePattern: /forge install --upgrade/i,
      expectConfluenceCalls: false,
    },
    {
      label: '404 Confluence unavailable',
      setup: () => {
        state.apiHandlers.push({
          match: (req) => req.product === 'confluence' && req.path.startsWith('/wiki/api/v2/pages'),
          handle: () => ({ status: 404, body: { message: 'Space not found' } }),
        });
      },
      expectedCode: 'CONFLUENCE_UNAVAILABLE',
      messagePattern: /unavailable|refresh spaces/i,
      expectConfluenceCalls: true,
    },
    {
      label: '403 lack of page-creation permission',
      setup: () => {
        state.apiHandlers.push({
          match: (req) =>
            req.product === 'confluence' &&
            req.path === '/wiki/api/v2/pages' &&
            req.method === 'POST',
          handle: () => ({ status: 403, body: { message: 'Cannot create page in space' } }),
        });
      },
      expectedCode: 'CONFLUENCE_FORBIDDEN',
      messagePattern: /permission|create page/i,
      expectConfluenceCalls: true,
    },
  ])(
    'returns actionable error on $label without corrupting stored mappings',
    async ({ setup, expectedCode, messagePattern, expectConfluenceCalls }) => {
      setup();
      const { adminPageResolver } = await import('../../src/index');

      const result = (await invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {
        spaceId: '101',
      })) as AutoSetupDemoSopsResponse;

      expect(result.pages).toEqual([]);
      expect(result.failedPages).toHaveLength(3);
      expect(result.errorCode).toBe(expectedCode);
      expect(result.message).toMatch(messagePattern);
      expect(state.kvs.has('config:sop-mappings')).toBe(false);
      expect(state.apiCalls.some((c) => c.product === 'confluence')).toBe(expectConfluenceCalls);
    }
  );

  // Manual saveSopMappings continues working identically alongside autoSetupDemoSopPages, and auto-created pages satisfy sopBylineResolver.
  it('coexists with manual saveSopMappings and works end-to-end with sopBylineResolver', async () => {
    const { adminPageResolver, sopBylineResolver } = await import('../../src/index');

    const setupResult = (await invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {
      spaceId: '101',
    })) as AutoSetupDemoSopsResponse;
    expect(setupResult.createdCount).toBe(3);

    // Manual saveSopMappings adds a custom category without disturbing auto-linked SOPs.
    const customRef = {
      sopCode: 'SOP-LAB-09',
      sopVersion: 'v2.1',
      title: 'Controlled SOP: Cold-Chain Escalation',
      pageId: '8888',
      relativeUrl: '/wiki/spaces/CLIN/pages/8888',
    };
    const manualSave = (await invokeAdminResolver(adminPageResolver, 'saveSopMappings', {
      mappings: {
        ...setupResult.mappings,
        COLD_CHAIN_BREACH: customRef,
      },
    })) as { mappings: Record<string, unknown> };

    expect(manualSave.mappings.COLD_CHAIN_BREACH).toEqual(customRef);
    expect(manualSave.mappings.OUT_OF_WINDOW_VISIT).toEqual(
      setupResult.mappings.OUT_OF_WINDOW_VISIT
    );

    // Verify Confluence SOP byline resolver reads the auto-created page and its stamped property.
    const gcpPage = setupResult.pages.find((p) => p.sopCode === 'SOP-GCP-04')!;
    const bylineResult = (await sopBylineResolver(
      {
        call: { functionKey: 'getSopBylineState', payload: { pageId: gcpPage.pageId } },
        context: {},
      },
      {
        installContext: 'ari:cloud:confluence::site/test-site',
        principal: { accountId: '712020:reader-user' },
      }
    )) as {
      isControlledSop: boolean;
      sopCode: string;
      sopVersion: string;
      statusLabel: string;
      pageTitle: string;
    };

    expect(bylineResult.isControlledSop).toBe(true);
    expect(bylineResult.sopCode).toBe('SOP-GCP-04');
    expect(bylineResult.sopVersion).toBe('v3.2');
    expect(bylineResult.statusLabel).toBe('EFFECTIVE');
    expect(bylineResult.pageTitle).toBe(gcpPage.title);
  });

  // Property sync failure reports propertySynced: false and a warning while still linking the real created page.
  it('emits a warning and marks propertySynced false when byline property sync fails', async () => {
    state.apiHandlers.push({
      match: (req) =>
        req.product === 'confluence' &&
        req.method === 'POST' &&
        req.path.endsWith('/properties'),
      handle: () => ({ status: 500, body: { message: 'Property API error' } }),
    });

    const { adminPageResolver } = await import('../../src/index');
    const result = (await invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {
      spaceId: '101',
    })) as AutoSetupDemoSopsResponse;

    expect(result.createdCount).toBe(3);
    expect(result.failedPages).toEqual([]);
    expect(result.pages.every((p) => p.propertySynced === false)).toBe(true);
    expect(result.warnings).toHaveLength(3);
    expect(result.warnings[0]).toMatch(/byline metadata/i);
  });

  // Refreshes placeholder Controlled SOP remote links on open Major CAPAs (native & clinguard-capa fallback) while leaving Done CAPAs untouched.
  it('refreshes placeholder SOP remote links on open Major CAPAs and leaves Done Major CAPAs untouched', async () => {
    state.jiraIssues.set('CLIN-10', {
      id: '10010',
      key: 'CLIN-10',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        labels: ['clinguard-capa'],
        summary: 'Open native Major CAPA',
      },
    });
    state.jiraIssues.set('CLIN-11', {
      id: '10011',
      key: 'CLIN-11',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Task' },
        status: { name: 'To Do', statusCategory: { key: 'new', name: 'To Do' } },
        labels: ['clinguard-capa'],
        summary: 'Open fallback clinguard-capa',
      },
    });
    state.jiraIssues.set('CLIN-12', {
      id: '10012',
      key: 'CLIN-12',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        status: { name: 'Done', statusCategory: { key: 'done', name: 'Done' } },
        labels: ['clinguard-capa'],
        summary: 'Closed historical Major CAPA',
      },
    });

    state.jiraRemoteLinks.push(
      {
        issueKey: 'CLIN-10',
        globalId: 'clinguard:sop:SOP-GCP-04:v3.2',
        object: {
          url: 'https://clinguard-test.atlassian.net/wiki/spaces/CLIN/pages/sop-gcp-04',
          title: 'SOP-GCP-04 v3.2 — Controlled SOP: GCP Protocol Deviation & CAPA Management',
        },
      },
      {
        issueKey: 'CLIN-11',
        globalId: 'clinguard:sop:SOP-EHR-02:v1.4',
        object: {
          url: 'https://clinguard-test.atlassian.net/wiki/spaces/CLIN/pages/sop-ehr-02',
          title: 'SOP-EHR-02 v1.4 — Controlled SOP: Non-Prod EHR Build Validation & Release Hold',
        },
      },
      {
        issueKey: 'CLIN-12',
        globalId: 'clinguard:sop:SOP-GCP-04:v3.2',
        object: {
          url: 'https://clinguard-test.atlassian.net/wiki/spaces/CLIN/pages/sop-gcp-04',
          title: 'SOP-GCP-04 v3.2 — Controlled SOP: GCP Protocol Deviation & CAPA Management',
        },
      }
    );

    const { adminPageResolver } = await import('../../src/index');
    const result = (await invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {
      spaceId: '101',
    })) as AutoSetupDemoSopsResponse;

    expect(result.errorCode).toBeUndefined();
    expect(result.warnings).toEqual([]);
    expect(result.updatedCapaKeys).toEqual(['CLIN-10', 'CLIN-11']);

    const gcpPage = result.pages.find((p) => p.sopCode === 'SOP-GCP-04')!;
    const ehrPage = result.pages.find((p) => p.sopCode === 'SOP-EHR-02')!;

    const openGcpLinks = state.jiraRemoteLinks.filter((l) => l.issueKey === 'CLIN-10');
    expect(openGcpLinks).toHaveLength(1);
    expect(openGcpLinks[0].globalId).toBe('clinguard:sop:SOP-GCP-04:v3.2');
    expect(openGcpLinks[0].object.url).toBe(`https://mock-site.atlassian.net${gcpPage.relativeUrl}`);

    const openEhrLinks = state.jiraRemoteLinks.filter((l) => l.issueKey === 'CLIN-11');
    expect(openEhrLinks).toHaveLength(1);
    expect(openEhrLinks[0].globalId).toBe('clinguard:sop:SOP-EHR-02:v1.4');
    expect(openEhrLinks[0].object.url).toBe(`https://mock-site.atlassian.net${ehrPage.relativeUrl}`);

    // Closed/historical Done Major CAPA must remain untouched with its original placeholder link.
    const doneLinks = state.jiraRemoteLinks.filter((l) => l.issueKey === 'CLIN-12');
    expect(doneLinks).toHaveLength(1);
    expect(doneLinks[0].object.url).toBe(
      'https://clinguard-test.atlassian.net/wiki/spaces/CLIN/pages/sop-gcp-04'
    );
    expect(
      state.apiCalls.some(
        (c) =>
          c.product === 'jira' &&
          c.method === 'POST' &&
          c.path === '/rest/api/3/issue/CLIN-12/remotelink'
      )
    ).toBe(false);

    // Repeat run should see links already pointing to the real URLs and skip redundant updates.
    state.apiCalls = [];
    const second = (await invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {
      spaceId: '101',
    })) as AutoSetupDemoSopsResponse;
    expect(second.updatedCapaKeys).toEqual([]);
    expect(second.warnings).toEqual([]);
    expect(
      state.apiCalls.some(
        (c) => c.product === 'jira' && c.method === 'POST' && c.path.endsWith('/remotelink')
      )
    ).toBe(false);
  });

  // Per-issue remote-link refresh failure becomes a non-fatal warning without rolling back created pages or saved mappings.
  it('returns a warning on per-ticket remote-link refresh error while preserving created pages and saved mappings', async () => {
    state.jiraIssues.set('CLIN-20', {
      id: '10020',
      key: 'CLIN-20',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        labels: ['clinguard-capa'],
        summary: 'Open CAPA whose remote-link update fails',
      },
    });
    state.jiraIssues.set('CLIN-21', {
      id: '10021',
      key: 'CLIN-21',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
        labels: ['clinguard-capa'],
        summary: 'Open CAPA whose remote-link update succeeds',
      },
    });
    state.jiraRemoteLinks.push(
      {
        issueKey: 'CLIN-20',
        globalId: 'clinguard:sop:SOP-GCP-04:v3.2',
        object: {
          url: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/sop-gcp-04',
          title: 'SOP-GCP-04 v3.2',
        },
      },
      {
        issueKey: 'CLIN-21',
        globalId: 'clinguard:sop:SOP-IRB-01:v2.0',
        object: {
          url: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/sop-irb-01',
          title: 'SOP-IRB-01 v2.0',
        },
      }
    );

    state.apiHandlers.push({
      match: (req) =>
        req.product === 'jira' &&
        req.method === 'POST' &&
        req.path === '/rest/api/3/issue/CLIN-20/remotelink',
      handle: () => ({ status: 500, body: { message: 'Temporary Jira remote-link outage' } }),
    });

    const { adminPageResolver } = await import('../../src/index');
    const result = (await invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {
      spaceId: '101',
    })) as AutoSetupDemoSopsResponse;

    expect(result.errorCode).toBeUndefined();
    expect(result.createdCount).toBe(3);
    expect(result.failedPages).toEqual([]);
    expect(result.updatedCapaKeys).toEqual(['CLIN-21']);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/CLIN-20/);
    expect(result.warnings[0]).toMatch(/remote link/i);

    // Created Confluence pages and persisted KVS mappings must remain intact.
    expect(state.confluencePages).toHaveLength(3);
    const persisted = state.kvs.get('config:sop-mappings') as Record<string, unknown>;
    expect(Object.keys(persisted).sort()).toEqual([
      'DELAYED_LAB_SHIPMENT',
      'EHR_SUP_FAILURE',
      'INFORMED_CONSENT_MISSING',
      'OUT_OF_WINDOW_VISIT',
    ]);

    const irbPage = result.pages.find((p) => p.sopCode === 'SOP-IRB-01')!;
    const clin21Links = state.jiraRemoteLinks.filter((l) => l.issueKey === 'CLIN-21');
    expect(clin21Links[0].object.url).toBe(`https://mock-site.atlassian.net${irbPage.relativeUrl}`);
  });

  // Resolves an open CAPA's governing SOP from deviation_events when it has no remote link yet, and never clobbers custom SOP links.
  it('resolves governing SOP from deviation_events when unlinked and leaves custom SOP links untouched', async () => {
    state.jiraIssues.set('CLIN-30', {
      id: '10030',
      key: 'CLIN-30',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        labels: ['clinguard-capa'],
        summary: 'Open CAPA linked in deviation_events only',
      },
    });
    state.jiraIssues.set('CLIN-31', {
      id: '10031',
      key: 'CLIN-31',
      fields: {
        project: { key: 'CLIN' },
        issuetype: { name: 'Major CAPA' },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        labels: ['clinguard-capa'],
        summary: 'Open CAPA governed by custom SOP',
      },
    });
    const { ensureAppInitialized } = await import('../../src/db/appInit');
    const {
      getDeviationEventBySource,
      stampEscalatedCapaKey,
      upsertDeviationEvent,
    } = await import('../../src/db/deviationEventsRepo');
    await ensureAppInitialized();
    await upsertDeviationEvent({
      sourceSystem: 'EDC',
      externalRecordId: 'EDC-TEST-30',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      subjectToken: 'SUBJ-30',
      severity: 'IRB_REPORTABLE',
      deviationCategory: 'INFORMED_CONSENT_MISSING',
      occurredAt: '2026-12-01T10:00:00Z',
    });
    const insertedRow = await getDeviationEventBySource('EDC', 'EDC-TEST-30');
    expect(insertedRow).not.toBeNull();
    await stampEscalatedCapaKey([insertedRow!.id], 'CLIN-30');
    state.jiraRemoteLinks.push({
      issueKey: 'CLIN-31',
      globalId: 'clinguard:sop:SOP-CUSTOM-99:v1.0',
      object: {
        url: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/7777',
        title: 'SOP-CUSTOM-99 v1.0',
      },
    });

    const { adminPageResolver } = await import('../../src/index');
    const result = (await invokeAdminResolver(adminPageResolver, 'autoSetupDemoSopPages', {
      spaceId: '101',
    })) as AutoSetupDemoSopsResponse;

    expect(result.warnings).toEqual([]);
    expect(result.updatedCapaKeys).toEqual(['CLIN-30']);

    const irbPage = result.pages.find((p) => p.sopCode === 'SOP-IRB-01')!;
    const clin30Links = state.jiraRemoteLinks.filter((l) => l.issueKey === 'CLIN-30');
    expect(clin30Links).toHaveLength(1);
    expect(clin30Links[0].globalId).toBe('clinguard:sop:SOP-IRB-01:v2.0');
    expect(clin30Links[0].object.url).toBe(`https://mock-site.atlassian.net${irbPage.relativeUrl}`);

    const clin31Links = state.jiraRemoteLinks.filter((l) => l.issueKey === 'CLIN-31');
    expect(clin31Links).toHaveLength(1);
    expect(clin31Links[0].globalId).toBe('clinguard:sop:SOP-CUSTOM-99:v1.0');
    expect(clin31Links[0].object.url).toBe(
      'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/7777'
    );
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for Confluence space discovery (`listConfluenceSpacesForSopSetup`)
 * exercised through `adminPageResolver` (`src/resolvers/adminPageResolver.ts`).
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

interface ConfluenceSpacesResponse {
  available: boolean;
  spaces: Array<{ id: string; key: string; name: string; webuiUrl: string | null }>;
  defaultSpaceId: string | null;
  errorCode?: string;
  message?: string;
}

describe('Confluence space discovery for SOP auto-setup (integration)', () => {
  beforeEach(() => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
  });

  // Non-admins must be rejected with FORBIDDEN without touching Confluence.
  it('enforces ADMINISTER_PROJECTS permission before querying Confluence', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = false;
    state.confluenceSpaces = [
      { id: '101', key: 'CLIN', name: 'Clinical Ops', type: 'global', status: 'current' },
    ];
    const { adminPageResolver } = await import('../../src/index');

    await expect(
      invokeAdminResolver(adminPageResolver, 'listConfluenceSpacesForSopSetup')
    ).rejects.toThrow(/FORBIDDEN/);
    expect(state.apiCalls.some((c) => c.product === 'confluence')).toBe(false);
  });

  // Queries Confluence strictly as user, includes global/collaboration/knowledge_base spaces,
  // excludes personal/system/onboarding/sample/archived spaces, and defaults to CLIN (case-insensitive).
  it('returns current shared spaces via api.asUser() and defaults to CLIN case-insensitively', async () => {
    state.confluenceSpaces = [
      {
        id: '10',
        key: '~alice',
        name: 'Alice Personal Space',
        type: 'personal',
        status: 'current',
        _links: { webui: '/spaces/~alice' },
      },
      {
        id: '20',
        key: 'OPS',
        name: 'Operations',
        type: 'global',
        status: 'current',
        _links: { webui: 'spaces/OPS' },
      },
      {
        id: '25',
        key: 'SOPTEAM',
        name: 'SOP Collaboration',
        type: 'collaboration',
        status: 'current',
        _links: { webui: '/spaces/SOPTEAM' },
      },
      {
        id: '26',
        key: 'SOPKB',
        name: 'SOP Knowledge Base',
        type: 'knowledge_base',
        status: 'current',
        _links: { webui: '/spaces/SOPKB' },
      },
      {
        id: '27',
        key: 'ONB',
        name: 'Onboarding',
        type: 'onboarding',
        status: 'current',
      },
      {
        id: '28',
        key: 'SYS',
        name: 'System',
        type: 'system',
        status: 'current',
      },
      {
        id: '29',
        key: 'SAMPLE',
        name: 'Sample Space',
        type: 'xflow_sample_space',
        status: 'current',
      },
      {
        id: '30',
        key: 'OLD',
        name: 'Archived Trial',
        type: 'global',
        status: 'archived',
        _links: { webui: '/spaces/OLD' },
      },
      {
        id: '40',
        key: 'clin',
        name: 'ClinGuard Clinical',
        type: 'global',
        status: 'current',
        _links: { webui: '/wiki/spaces/clin' },
      },
    ];
    const { adminPageResolver } = await import('../../src/index');

    const result = (await invokeAdminResolver(
      adminPageResolver,
      'listConfluenceSpacesForSopSetup'
    )) as ConfluenceSpacesResponse;

    expect(result.available).toBe(true);
    expect(result.defaultSpaceId).toBe('40');
    expect(result.spaces).toEqual([
      { id: '20', key: 'OPS', name: 'Operations', webuiUrl: '/wiki/spaces/OPS' },
      { id: '25', key: 'SOPTEAM', name: 'SOP Collaboration', webuiUrl: '/wiki/spaces/SOPTEAM' },
      { id: '26', key: 'SOPKB', name: 'SOP Knowledge Base', webuiUrl: '/wiki/spaces/SOPKB' },
      { id: '40', key: 'clin', name: 'ClinGuard Clinical', webuiUrl: '/wiki/spaces/clin' },
    ]);

    const confCalls = state.apiCalls.filter((c) => c.product === 'confluence');
    expect(confCalls).toHaveLength(1);
    expect(confCalls[0].actor).toBe('user');
    expect(confCalls[0].path).toContain('/wiki/api/v2/spaces');
    expect(confCalls[0].path).not.toContain('type=global');
    expect(confCalls[0].path).toContain('status=current');
    expect(confCalls[0].path).toContain('limit=250');
  });

  // Follows cursor pagination via both JSON `_links.next` and HTTP `Link` header and deduplicates spaces.
  it('follows cursor pagination via _links.next and Link header without duplicating spaces', async () => {
    state.apiHandlers.push({
      match: (req) => req.product === 'confluence' && req.path.startsWith('/wiki/api/v2/spaces'),
      handle: (req) => {
        if (req.path.includes('cursor=page-2')) {
          return {
            status: 200,
            headers: {
              link: '</wiki/api/v2/spaces?status=current&limit=250&cursor=page-3>; rel="next"',
            },
            body: {
              results: [
                { id: '1', key: 'FIRST', name: 'Duplicate First', type: 'global', status: 'current' },
                { id: '2', key: 'KBNEW', name: 'New KB Space', type: 'knowledge_base', status: 'current' },
              ],
            },
          };
        }
        if (req.path.includes('cursor=page-3')) {
          return {
            status: 200,
            body: {
              results: [
                { id: '3', key: 'COLLAB', name: 'New Collab Space', type: 'collaboration', status: 'current' },
              ],
              _links: {},
            },
          };
        }
        return {
          status: 200,
          body: {
            results: [
              { id: '1', key: 'FIRST', name: 'First Space', type: 'global', status: 'current' },
            ],
            _links: {
              next: '/wiki/api/v2/spaces?status=current&limit=250&cursor=page-2',
            },
          },
        };
      },
    });
    const { adminPageResolver } = await import('../../src/index');

    const result = (await invokeAdminResolver(
      adminPageResolver,
      'listConfluenceSpacesForSopSetup'
    )) as ConfluenceSpacesResponse;

    expect(result.available).toBe(true);
    expect(result.defaultSpaceId).toBe('1');
    expect(result.spaces.map((s) => s.key)).toEqual(['FIRST', 'KBNEW', 'COLLAB']);
    expect(state.apiCalls.filter((c) => c.product === 'confluence')).toHaveLength(3);
  });

  // Falls back to the first accessible global space when CLIN is absent.
  it('defaults to the first accessible global space when CLIN is not present', async () => {
    state.confluenceSpaces = [
      { id: '50', key: 'MED', name: 'Medical Affairs', type: 'global', status: 'current' },
      { id: '60', key: 'QA', name: 'Quality Assurance', type: 'global', status: 'current' },
    ];
    const { adminPageResolver } = await import('../../src/index');

    const result = (await invokeAdminResolver(
      adminPageResolver,
      'listConfluenceSpacesForSopSetup'
    )) as ConfluenceSpacesResponse;

    expect(result.available).toBe(true);
    expect(result.defaultSpaceId).toBe('50');
    expect(result.spaces.map((s) => s.key)).toEqual(['MED', 'QA']);
  });

  // Defensively filters out personal/archived spaces even if Confluence ignores query filters.
  it('filters out non-global or non-current spaces even if returned by the API response', async () => {
    state.apiHandlers.push({
      match: (req) => req.product === 'confluence' && req.path.startsWith('/wiki/api/v2/spaces'),
      handle: () => ({
        status: 200,
        body: {
          results: [
            { id: '1', key: '~bob', name: 'Bob Personal', type: 'personal', status: 'current' },
            { id: '2', key: 'ARCH', name: 'Archived', type: 'global', status: 'archived' },
            { id: '3', key: 'BIO', name: 'Bio Trial', type: 'global', status: 'current' },
          ],
        },
      }),
    });
    const { adminPageResolver } = await import('../../src/index');

    const result = (await invokeAdminResolver(
      adminPageResolver,
      'listConfluenceSpacesForSopSetup'
    )) as ConfluenceSpacesResponse;

    expect(result.available).toBe(true);
    expect(result.defaultSpaceId).toBe('3');
    expect(result.spaces).toEqual([
      { id: '3', key: 'BIO', name: 'Bio Trial', webuiUrl: null },
    ]);
  });

  // Returns graceful fallback when no global spaces exist.
  it('returns graceful fallback when no global spaces are accessible', async () => {
    state.confluenceSpaces = [
      { id: '10', key: '~alice', name: 'Alice Personal', type: 'personal', status: 'current' },
    ];
    const { adminPageResolver } = await import('../../src/index');

    const result = (await invokeAdminResolver(
      adminPageResolver,
      'listConfluenceSpacesForSopSetup'
    )) as ConfluenceSpacesResponse;

    expect(result.available).toBe(false);
    expect(result.spaces).toEqual([]);
    expect(result.defaultSpaceId).toBeNull();
    expect(result.errorCode).toBe('NO_GLOBAL_SPACES');
    expect(result.message).toMatch(/global/i);
  });

  // Detects missing read:space:confluence scope before making REST calls.
  it('degrades gracefully with CONFLUENCE_SCOPE_MISSING when read:space:confluence is not granted', async () => {
    state.grantedScopes = new Set(['read:page:confluence']);
    const { adminPageResolver } = await import('../../src/index');

    const result = (await invokeAdminResolver(
      adminPageResolver,
      'listConfluenceSpacesForSopSetup'
    )) as ConfluenceSpacesResponse;

    expect(result.available).toBe(false);
    expect(result.spaces).toEqual([]);
    expect(result.defaultSpaceId).toBeNull();
    expect(result.errorCode).toBe('CONFLUENCE_SCOPE_MISSING');
    expect(result.message).toMatch(/forge install --upgrade/i);
    expect(state.apiCalls.some((c) => c.product === 'confluence')).toBe(false);
  });

  // Degrades gracefully on 401, 403, 403-scope-error, and 404 from Confluence.
  it.each([
    {
      label: '404 Confluence unavailable',
      status: 404,
      body: { message: 'Confluence not installed' },
      expectedCode: 'CONFLUENCE_UNAVAILABLE',
      messagePattern: /Confluence|manual/i,
    },
    {
      label: '403 permission denied',
      status: 403,
      body: { message: 'User cannot access Confluence' },
      expectedCode: 'CONFLUENCE_FORBIDDEN',
      messagePattern: /permission|access/i,
    },
    {
      label: '403 missing scope from gateway',
      status: 403,
      body: { message: 'OAuth scope does not match' },
      expectedCode: 'CONFLUENCE_SCOPE_MISSING',
      messagePattern: /upgrade|permission/i,
    },
    {
      label: '401 unauthorized',
      status: 401,
      body: { message: 'Unauthorized' },
      expectedCode: 'CONFLUENCE_FORBIDDEN',
      messagePattern: /access|permission|manual/i,
    },
  ])(
    'degrades gracefully on $label',
    async ({ status, body, expectedCode, messagePattern }) => {
      state.apiHandlers.push({
        match: (req) => req.product === 'confluence' && req.path.startsWith('/wiki/api/v2/spaces'),
        handle: () => ({ status, body }),
      });
      const { adminPageResolver } = await import('../../src/index');

      const result = (await invokeAdminResolver(
        adminPageResolver,
        'listConfluenceSpacesForSopSetup'
      )) as ConfluenceSpacesResponse;

      expect(result.available).toBe(false);
      expect(result.spaces).toEqual([]);
      expect(result.defaultSpaceId).toBeNull();
      expect(result.errorCode).toBe(expectedCode);
      expect(result.message).toMatch(messagePattern);
    }
  );
});

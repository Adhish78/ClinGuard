import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for the non-throwing `getAdminAccessStatus` preflight resolver
 * on `adminPageResolver` (`src/resolvers/adminPageResolver.ts`).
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

describe('Admin console preflight access status (integration)', () => {
  beforeEach(() => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
  });

  it('returns authorized without querying projects when ADMINISTER_PROJECTS is true', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = true;
    const { adminPageResolver } = await import('../../src/index');

    const result = await invokeAdminResolver(adminPageResolver, 'getAdminAccessStatus');

    expect(result).toEqual({ authorized: true, reason: null });
    expect(state.apiCalls.some((c) => c.path.includes('/rest/api/3/project/search'))).toBe(false);
  });

  it('returns NO_PROJECT_ACCESS when user lacks ADMINISTER_PROJECTS and no projects are accessible', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = false;
    state.jiraProjects = [];
    const { adminPageResolver } = await import('../../src/index');

    const result = await invokeAdminResolver(adminPageResolver, 'getAdminAccessStatus');

    expect(result).toEqual({ authorized: false, reason: 'NO_PROJECT_ACCESS' });
    expect(state.apiCalls.some((c) => c.path.includes('/rest/api/3/project/search'))).toBe(true);
  });

  it('returns MISSING_PROJECT_ADMIN when projects exist but user lacks ADMINISTER_PROJECTS', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = false;
    state.jiraProjects = [{ id: '10000', key: 'CLIN', name: 'ClinGuard Clinical' }];
    const { adminPageResolver } = await import('../../src/index');

    const result = await invokeAdminResolver(adminPageResolver, 'getAdminAccessStatus');

    expect(result).toEqual({ authorized: false, reason: 'MISSING_PROJECT_ADMIN' });
  });

  it('returns PERMISSION_CHECK_FAILED with HTTP status and logs warning when /mypermissions fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.apiHandlers.push({
      match: (req) => req.path.includes('/rest/api/3/mypermissions'),
      handle: () => ({ status: 500, body: { errorMessages: ['Simulated outage'] } }),
    });
    const { adminPageResolver } = await import('../../src/index');

    const result = await invokeAdminResolver(adminPageResolver, 'getAdminAccessStatus');

    expect(result).toEqual({
      authorized: false,
      reason: 'PERMISSION_CHECK_FAILED',
      httpStatus: 500,
    });
    expect(warnSpy).toHaveBeenCalledWith(
      'ClinGuard Jira permission lookup failed closed.',
      { httpStatus: 500 }
    );
    warnSpy.mockRestore();
  });

  it('keeps privileged endpoints protected by FORBIDDEN when ADMINISTER_PROJECTS is false', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = false;
    const { adminPageResolver } = await import('../../src/index');

    await expect(invokeAdminResolver(adminPageResolver, 'getProjectSettings')).rejects.toThrow(
      'FORBIDDEN: ADMINISTER_PROJECTS permission is required.'
    );
  });
});

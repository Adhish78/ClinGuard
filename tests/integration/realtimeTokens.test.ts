import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for `realtimeBgResolver` channel token minting
 * (`src/resolvers/realtimeBgResolver.ts`, `src/auth/qaReviewerAuth.ts`).
 *
 * Verifies ADR-0002 scoped `@forge/realtime` subscription authorization:
 * requiring authenticated `principal.accountId` + `BROWSE_PROJECTS` for
 * `clinguard:digests:general`, and restricting `clinguard:digests:qa-quarantine`
 * to QA Reviewers (explicit account/group allowlist or `ADMINISTER_PROJECTS` fallback).
 */

const state: ForgeMockState = createForgeMockState();

/**
 * Invokes `realtimeBgResolver` with a spoofed frontend `context.accountId`
 * alongside `backendRuntimePayload.principal.accountId` to verify `@forge/resolver`
 * ignores client-supplied identity fields.
 */
function invokeResolver(
  resolverFn: (req: any, backendRuntimePayload?: any) => Promise<unknown>,
  functionKey: string,
  accountId?: string
) {
  return resolverFn(
    {
      call: { functionKey, payload: {} },
      context: {
        // Attempted frontend spoof should be overridden by backendRuntimePayload.principal.accountId
        accountId: '712020:spoofed-frontend-id',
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

describe('realtimeBgResolver channel token authorization', () => {
  beforeEach(() => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
  });

  // Unauthenticated callers or users without `BROWSE_PROJECTS` must receive zero subscription tokens.
  it('denies all tokens when BROWSE_PROJECTS is missing or accountId is absent', async () => {
    state.userPermissions.BROWSE_PROJECTS = false;
    state.userPermissions.ADMINISTER_PROJECTS = false;
    const { realtimeBgResolver } = await import('../../src/index');

    // Case 1: Authenticated account missing `BROWSE_PROJECTS`.
    const noBrowse = (await invokeResolver(
      realtimeBgResolver,
      'getRealtimeChannelTokens',
      '712020:crc-user'
    )) as {
      authorized: boolean;
      channels: unknown[];
    };
    expect(noBrowse.authorized).toBe(false);
    expect(noBrowse.channels).toEqual([]);
    expect(state.signedRealtimeTokens).toEqual([]);

    // Case 2: `BROWSE_PROJECTS` true, but server principal `accountId` is absent.
    state.userPermissions.BROWSE_PROJECTS = true;
    const noAccount = (await invokeResolver(
      realtimeBgResolver,
      'getRealtimeChannelTokens',
      undefined
    )) as { authorized: boolean; channels: unknown[] };
    expect(noAccount.authorized).toBe(false);
    expect(noAccount.channels).toEqual([]);
  });

  // Standard project users receive only the `GENERAL` channel token with matching `{ scope: 'GENERAL' }` claims.
  it('grants only clinguard:digests:general to non-QA BROWSE_PROJECTS users when allowlist defaults to ADMINISTER_PROJECTS', async () => {
    state.userPermissions.BROWSE_PROJECTS = true;
    state.userPermissions.ADMINISTER_PROJECTS = false;
    const { realtimeBgResolver } = await import('../../src/index');

    const res = (await invokeResolver(
      realtimeBgResolver,
      'getRealtimeChannelTokens',
      '712020:crc-user'
    )) as {
      authorized: boolean;
      channels: Array<{ channel: string; scope: string; token: string }>;
    };

    expect(res.authorized).toBe(true);
    expect(res.channels).toHaveLength(1);
    expect(res.channels[0].channel).toBe('clinguard:digests:general');
    expect(res.channels[0].scope).toBe('GENERAL');
    expect(res.channels[0].token).toContain('mock-rt-token:clinguard:digests:general');

    expect(state.signedRealtimeTokens).toEqual([
      {
        channel: 'clinguard:digests:general',
        claims: { scope: 'GENERAL' },
        permissions: ['subscribe'],
      },
    ]);
  });

  // When no explicit QA allowlist exists, project admins receive both `general` and `qa-quarantine` tokens.
  it('grants both general and qa-quarantine tokens to ADMINISTER_PROJECTS users by default', async () => {
    state.userPermissions.BROWSE_PROJECTS = true;
    state.userPermissions.ADMINISTER_PROJECTS = true;
    const { realtimeBgResolver } = await import('../../src/index');

    const res = (await invokeResolver(
      realtimeBgResolver,
      'getRealtimeChannelTokens',
      '712020:admin-user'
    )) as {
      authorized: boolean;
      channels: Array<{ channel: string; scope: string; token: string }>;
    };

    expect(res.authorized).toBe(true);
    expect(res.channels.map((c) => c.channel)).toEqual([
      'clinguard:digests:general',
      'clinguard:digests:qa-quarantine',
    ]);
    expect(state.signedRealtimeTokens).toContainEqual({
      channel: 'clinguard:digests:qa-quarantine',
      claims: { scope: 'QA_ONLY' },
      permissions: ['subscribe'],
    });
  });

  // Once `acl:qa-reviewers` is configured in KVS, it strictly supersedes the `ADMINISTER_PROJECTS` fallback.
  it('enforces @forge/kvs QA Reviewer account and group allowlist over ADMINISTER_PROJECTS fallback', async () => {
    state.userPermissions.BROWSE_PROJECTS = true;
    state.userPermissions.ADMINISTER_PROJECTS = true;
    state.kvs.set('acl:qa-reviewers', {
      accountIds: ['712020:qa-lead'],
      groupNames: ['clinguard-qa-reviewers'],
    });

    // Mock `/rest/api/3/myself` group expansion to drive group-based QA Reviewer resolution.
    let currentGroups: Array<{ name: string; groupId: string }> = [];
    state.apiHandlers.push({
      match: (req) => req.actor === 'user' && req.path.includes('/rest/api/3/myself'),
      handle: () => ({
        status: 200,
        body: {
          groups: {
            items: currentGroups,
          },
        },
      }),
    });

    const { realtimeBgResolver } = await import('../../src/index');

    // 1. Admin NOT in configured allowlist or QA group gets only general
    const excludedAdmin = (await invokeResolver(
      realtimeBgResolver,
      'getRealtimeChannelTokens',
      '712020:other-admin'
    )) as { channels: Array<{ channel: string }> };
    expect(excludedAdmin.channels.map((c) => c.channel)).toEqual(['clinguard:digests:general']);

    // 2. Non-admin user explicitly listed in accountIds gets qa-quarantine
    state.userPermissions.ADMINISTER_PROJECTS = false;
    const directQa = (await invokeResolver(
      realtimeBgResolver,
      'getRealtimeChannelTokens',
      '712020:qa-lead'
    )) as { channels: Array<{ channel: string }> };
    expect(directQa.channels.map((c) => c.channel)).toEqual([
      'clinguard:digests:general',
      'clinguard:digests:qa-quarantine',
    ]);

    // 3. Non-admin user belonging to allowlisted group gets qa-quarantine
    currentGroups = [{ name: 'clinguard-qa-reviewers', groupId: 'grp-1' }];
    const groupQa = (await invokeResolver(
      realtimeBgResolver,
      'getRealtimeChannelTokens',
      '712020:group-qa'
    )) as { channels: Array<{ channel: string }> };
    expect(groupQa.channels.map((c) => c.channel)).toEqual([
      'clinguard:digests:general',
      'clinguard:digests:qa-quarantine',
    ]);
  });
});

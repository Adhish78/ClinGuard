import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for auto-detected target Jira project resolution and
 * Settings project key management (`src/escalation/sopMappingStore.ts`,
 * `src/resolvers/adminPageResolver.ts`, `src/escalation/jiraEscalationClient.ts`,
 * `src/escalation/slaMonitor.ts`, `src/rovo/checkSiteThresholdAction.ts`).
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

describe('Target Jira project auto-detection & Settings configuration (integration)', () => {
  beforeEach(() => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
  });

  // Non-admin users cannot read or mutate target Jira project Settings.
  it('rejects non-admin callers on getProjectSettings and saveProjectSettings', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = false;
    const { adminPageResolver } = await import('../../src/index');

    await expect(invokeAdminResolver(adminPageResolver, 'getProjectSettings')).rejects.toThrow(
      /FORBIDDEN/
    );
    await expect(
      invokeAdminResolver(adminPageResolver, 'saveProjectSettings', { projectKey: 'CLIN' })
    ).rejects.toThrow(/FORBIDDEN/);
  });

  // When config:jira-project-key is unset and CLIN is accessible (even if not first), CLIN is chosen and persisted.
  it('selects and persists CLIN when CLIN is accessible in Jira project search', async () => {
    state.jiraProjects = [
      { id: '10001', key: 'OPS', name: 'Operations' },
      { id: '10002', key: 'CLIN', name: 'ClinGuard Clinical' },
      { id: '10003', key: 'BIO', name: 'Bioinformatics' },
    ];

    const { adminPageResolver } = await import('../../src/index');

    const settings = (await invokeAdminResolver(adminPageResolver, 'getProjectSettings')) as {
      projectKey: string;
      availableProjects: Array<{ key: string; name: string }>;
    };

    expect(settings.projectKey).toBe('CLIN');
    expect(settings.availableProjects.map((p) => p.key)).toEqual(['OPS', 'CLIN', 'BIO']);
    expect(state.kvs.get('config:jira-project-key')).toBe('CLIN');
  });

  // When config:jira-project-key is unset and CLIN is absent, ClinGuard falls back to the first accessible Jira project and persists it.
  it('falls back to the first accessible Jira project when CLIN is absent and persists it to settings', async () => {
    state.jiraProjects = [
      { id: '10001', key: 'MED', name: 'Medical Affairs' },
      { id: '10002', key: 'BIO', name: 'Bio Trial' },
    ];

    const { adminPageResolver, escalationConsumer } = await import('../../src/index');

    const settings = (await invokeAdminResolver(adminPageResolver, 'getProjectSettings')) as {
      projectKey: string;
      availableProjects: Array<{ key: string; name: string }>;
    };

    expect(settings.projectKey).toBe('MED');
    expect(state.kvs.get('config:jira-project-key')).toBe('MED');

    // Trigger 3rd Minor Deviation -> Major CAPA must be created in MED instead of CLIN.
    await invokeAdminResolver(adminPageResolver, 'injectThirdMinorDeviation');
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const createdKeys = Array.from(state.jiraIssues.keys());
    expect(createdKeys).toHaveLength(1);
    expect(createdKeys[0]).toMatch(/^MED-\d+$/);
  });

  // Updating the target project key via Settings persists to KVS and drives subsequent escalations and queries.
  it('validates and persists updated target project key in Settings and routes subsequent escalations and queries to it', async () => {
    state.jiraProjects = [
      { id: '10001', key: 'CLIN', name: 'ClinGuard Clinical' },
      { id: '10002', key: 'BIO', name: 'Bio Trial' },
    ];

    const { adminPageResolver, escalationConsumer, slaCheck, checkSiteThreshold } = await import(
      '../../src/index'
    );

    // Reject invalid format or inaccessible project keys without overwriting KVS.
    await expect(
      invokeAdminResolver(adminPageResolver, 'saveProjectSettings', { projectKey: 'bad key!' })
    ).rejects.toThrow(/INVALID_PAYLOAD/);

    await expect(
      invokeAdminResolver(adminPageResolver, 'saveProjectSettings', { projectKey: 'NOPE' })
    ).rejects.toThrow(/PROJECT_NOT_FOUND/);

    expect(state.kvs.get('config:jira-project-key')).toBeUndefined();

    // Save 'BIO' via Settings (normalizing lowercase input).
    const updated = (await invokeAdminResolver(adminPageResolver, 'saveProjectSettings', {
      projectKey: ' bio ',
    })) as {
      projectKey: string;
      availableProjects: Array<{ key: string; name: string }>;
    };

    expect(updated.projectKey).toBe('BIO');
    expect(state.kvs.get('config:jira-project-key')).toBe('BIO');

    // Subsequent escalation creates the Major CAPA in BIO.
    await invokeAdminResolver(adminPageResolver, 'injectThirdMinorDeviation');
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    const createdKeys = Array.from(state.jiraIssues.keys());
    expect(createdKeys).toHaveLength(1);
    expect(createdKeys[0]).toMatch(/^BIO-\d+$/);

    // Subsequent SLA monitor JQL queries and Rovo checkSiteThreshold permission checks use BIO.
    state.apiCalls = [];
    await slaCheck({}, { installContext: 'ari:cloud:jira::site/test-site' });
    const slaJqlCall = state.apiCalls.find(
      (c) => c.actor === 'app' && c.path === '/rest/api/3/search/jql'
    );
    const slaJqlBody = JSON.parse(String(slaJqlCall?.body ?? '{}')) as { jql?: string };
    expect(slaJqlBody.jql).toContain('project = "BIO"');

    await checkSiteThreshold(
      { trialId: 'ONC-302', siteCode: 'Site-014' },
      { principal: { accountId: '712020:admin-user' } }
    );
    expect(
      state.apiCalls.some(
        (c) => c.actor === 'user' && c.path.includes('/mypermissions') && c.path.includes('projectKey=BIO')
      )
    ).toBe(true);
  });

  // Uninitialized Rovo project resolution must detect via app actor rather than letting a user-restricted search poison global settings.
  it('uses app actor when Rovo auto-detects an unset target project while checking mypermissions as user', async () => {
    state.jiraProjects = [{ id: '10001', key: 'MED', name: 'Medical Affairs' }];
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
    const { checkSiteThreshold } = await import('../../src/index');

    await checkSiteThreshold(
      { trialId: 'ONC-302', siteCode: 'Site-014' },
      { principal: { accountId: '712020:cra-user' } }
    );

    expect(state.kvs.get('config:jira-project-key')).toBe('MED');
    expect(
      state.apiCalls.some(
        (c) => c.actor === 'app' && c.path.startsWith('/rest/api/3/project/search')
      )
    ).toBe(true);
    expect(
      state.apiCalls.some(
        (c) => c.actor === 'user' && c.path.includes('/mypermissions') && c.path.includes('projectKey=MED')
      )
    ).toBe(true);
  });
});

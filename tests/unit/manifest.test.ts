import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

/**
 * Contract tests for `manifest.yml`.
 *
 * Verifies Forge runtime/zero-egress invariants (`nodejs24.x` 512 MB arm64, no
 * `permissions.external`), `graph:connector` wiring, `render: native` pure UI
 * Kit modules (ADR-0004), 900s consumer timeouts, valid `src/index.ts` export
 * bindings, static assets, and Rovo Agent/MCP GET action declarations.
 */

/** Minimal typed projection of `manifest.yml` used by contract assertions. */
interface ManifestDoc {
  app: {
    id: string;
    runtime: { name: string; memoryMB: number; architecture: string };
    compatibility: { jira: { required: boolean }; confluence: { required: boolean } };
    rovo?: {
      tag: string;
      description: string;
      keywords: string[];
    };
  };
  permissions: {
    scopes: string[];
    external?: unknown;
  };
  resources: Array<{ key: string; path: string; entry?: Record<string, string> }>;
  modules: {
    sql: Array<{ key: string; engine: string }>;
    'graph:connector': Array<{
      key: string;
      objectTypes: string[];
      orchestration?: { taskRunner?: { function: string } };
      datasource: {
        formConfiguration?: {
          form?: Array<{
            key: string;
            type: string;
            properties?: Array<{ key: string; type: string; isRequired?: boolean }>;
          }>;
          validateConnection?: { function: string };
        };
        onConnectionChange?: { function: string };
      };
    }>;
    'jira:issuePanel': Array<{ title: string; render: string; resolver: { function: string } }>;
    'jira:adminPage': Array<{ title: string; render: string; resolver: { function: string } }>;
    'jira:globalPage': Array<{ title: string; render: string; resolver: { function: string } }>;
    'jira:issueViewBackgroundScript': Array<{ render: string; resolver: { function: string } }>;
    'jiraServiceManagement:portalRequestDetailPanel': Array<{
      title: string;
      render: string;
      resolver: { function: string };
    }>;
    'confluence:contentBylineItem': Array<{
      title: string;
      render: string;
      resolver: { function: string };
      viewportContainer?: string;
      viewportSize?: string;
      contentPropertyKey?: string;
      dynamicProperties?: unknown;
    }>;
    'rovo:agent': Array<{
      key: string;
      name: string;
      prompt: string;
      actions: string[];
      conversationStarters?: string[];
      followUpPrompt?: string;
    }>;
    'rovo:mcp': Array<{
      key: string;
      name: string;
      tools: string[];
    }>;
    action: Array<{
      key: string;
      function: string;
      actionVerb: string;
    }>;
    function: Array<{ key: string; handler: string; timeoutSeconds?: number }>;
  };
}

describe('manifest.yml bootstrap contract', () => {
  const manifestPath = path.resolve(__dirname, '../../manifest.yml');
  const manifest = parseYaml(fs.readFileSync(manifestPath, 'utf8')) as ManifestDoc;

  // Enforce zero external egress ("Runs on Atlassian") and Jira-anchored compatibility (ADR-0003).
  it('targets nodejs24.x 512MB arm64 with Jira required, Confluence optional, zero external egress, and app.rovo metadata', () => {
    expect(manifest.app.runtime).toEqual({
      name: 'nodejs24.x',
      memoryMB: 512,
      architecture: 'arm64',
    });
    expect(manifest.app.compatibility).toEqual({
      jira: { required: true },
      confluence: { required: false },
    });
    expect(manifest.app.rovo).toEqual({
      tag: 'cguard',
      description:
        'Clinical trial GCP deviation, CAPA, HIPAA Safe-Harbor, and 21 CFR Part 11 ledger tools',
      keywords: ['capa', 'gcp-deviation', 'part11', 'safe-harbor'],
    });
    expect(manifest.permissions.external).toBeUndefined();
    expect(manifest.permissions.scopes).toHaveLength(17);
    expect(manifest.permissions.scopes).toContain('read:page:confluence');
    expect(manifest.permissions.scopes).toContain('read:space:confluence');
    expect(manifest.permissions.scopes).toContain('write:page:confluence');
    expect(manifest.permissions.scopes).not.toContain('write:space:confluence');
    expect(manifest.permissions.scopes).not.toContain('write:confluence-space');
  });

  // Ensure Teamwork Graph connector declares both clinical object types and all 3 lifecycle/runner handlers.
  it('configures graph:connector with sandboxMode formConfiguration, validateConnection, onConnectionChange, and orchestration.taskRunner', () => {
    const connector = manifest.modules['graph:connector'][0];
    expect(connector.objectTypes).toEqual(['atlassian:work-item', 'atlassian:document']);
    expect(connector.orchestration?.taskRunner?.function).toBe('taskRunnerFn');
    expect(connector.datasource.formConfiguration?.validateConnection?.function).toBe(
      'validateConnectionFn'
    );
    expect(connector.datasource.onConnectionChange?.function).toBe('onConnectionChangeFn');
    const properties = connector.datasource.formConfiguration?.form?.[0]?.properties ?? [];
    expect(properties.some((p) => p.key === 'sandboxMode' && p.type === 'string' && p.isRequired)).toBe(
      true
    );
  });

  // Enforce ADR-0004 (`render: native`, distinct resolver per surface) and 900s timeouts on async workers.
  it('isolates all five render:native UI resolvers and configures timeoutSeconds: 900 on background handlers', () => {
    const uiModules = [
      manifest.modules['jira:issuePanel'][0],
      manifest.modules['jira:adminPage'][0],
      manifest.modules['jira:globalPage'][0],
      manifest.modules['jira:issueViewBackgroundScript'][0],
      manifest.modules['jiraServiceManagement:portalRequestDetailPanel'][0],
      manifest.modules['confluence:contentBylineItem'][0],
    ];

    for (const mod of uiModules) {
      expect(mod.render).toBe('native');
    }

    expect(manifest.modules['jira:issuePanel'][0].title).toBe('ClinGuard Safety & Sign-Off');
    expect(manifest.modules['jira:adminPage'][0].title).toBe('ClinGuard Clinical Compliance');
    expect(manifest.modules['jira:globalPage'][0].title).toBe('ClinGuard Clinical Compliance');
    expect(manifest.modules['jiraServiceManagement:portalRequestDetailPanel'][0].title).toBe(
      'ClinGuard Software Release Check (EHR)'
    );

    const byline = manifest.modules['confluence:contentBylineItem'][0];
    expect(byline.title).toBe('Procedure Doc Status (Controlled SOP)');
    expect(byline.viewportContainer).toBe('modal');
    expect(byline.viewportSize).toBe('large');
    expect(byline.contentPropertyKey).toBe('clinguard-sop-byline-props');
    expect(byline.dynamicProperties).toBeUndefined();

    const resolverFns = new Set(uiModules.map((mod) => mod.resolver.function));
    expect(resolverFns.size).toBe(5);

    const fnByKey = new Map(manifest.modules.function.map((fn) => [fn.key, fn]));
    for (const key of [
      'taskRunnerFn',
      'slaCheckFn',
      'escalationConsumerFn',
      'part11LedgerConsumerFn',
      'migrationConsumerFn',
    ]) {
      expect(fnByKey.get(key)?.timeoutSeconds).toBe(900);
    }
  });

  // Prevent broken deployments by checking every manifest function export and resource file on disk.
  it('wires all manifest handlers and resource files to existing exports and files', async () => {
    const appRoot = path.resolve(__dirname, '../..');
    const entrypoint = (await import('../../src/index')) as Record<string, unknown>;

    for (const fn of manifest.modules.function) {
      const [fileName, exportName] = fn.handler.split('.');
      expect(fileName).toBe('index');
      expect(typeof entrypoint[exportName]).toBe('function');
    }

    const assetsResource = manifest.resources.find((r) => r.key === 'assets');
    expect(assetsResource).toBeDefined();
    for (const asset of [
      'connector-light.svg',
      'connector-dark.svg',
      'qa-officer-icon.svg',
      'qa-officer-prompt.md',
    ]) {
      expect(fs.existsSync(path.join(appRoot, assetsResource!.path, asset))).toBe(true);
    }

    const frontendResource = manifest.resources.find((r) => r.key === 'frontend');
    expect(frontendResource?.entry).toBeDefined();
    for (const entryFile of Object.values(frontendResource!.entry!)) {
      expect(fs.existsSync(path.join(appRoot, frontendResource!.path, entryFile))).toBe(true);
    }
  });

  // Rovo Agent and MCP share 4 read-only GET actions and an anti-override system prompt.
  it('configures rovo:agent, rovo:mcp, and four GET actions with static anti-override prompt asset', () => {
    const expectedActions = [
      'classify-protocol-deviation',
      'check-site-capa-threshold',
      'verify-part11-chain',
      'generate-ntf-draft',
    ];

    const agent = manifest.modules['rovo:agent'][0];
    expect(agent.key).toBe('clinguard-qa-officer');
    expect(agent.name.length).toBeLessThanOrEqual(30);
    expect(agent.prompt).toBe('resource:assets;qa-officer-prompt.md');
    expect(agent.actions).toEqual(expectedActions);
    expect(agent.conversationStarters?.[0]).toBe(
      'Summarize Site-014 30-day mistakes, linked SOP, and draft a Note to File'
    );
    expect(agent.conversationStarters).toContain('Verify the 21 CFR Part 11 hash chain');
    expect(agent.conversationStarters).toContain('Classify a protocol deviation severity');
    expect(agent.conversationStarters).toContain('Draft a Safe-Harbor Note to File (NTF)');
    for (const starter of agent.conversationStarters ?? []) {
      expect(starter.length).toBeLessThanOrEqual(85);
    }
    expect(agent.followUpPrompt).toBeDefined();
    expect(agent.followUpPrompt).not.toContain('verify-part11-chain');
    expect(agent.followUpPrompt).toContain('21 CFR Part 11');
    expect(agent.followUpPrompt).toContain('Controlled SOP');

    const mcp = manifest.modules['rovo:mcp'][0];
    expect(mcp.key).toBe('clinguard-mcp');
    expect(mcp.name.length).toBeLessThanOrEqual(30);
    expect(mcp.tools).toEqual(expectedActions);

    const actionsByKey = new Map(manifest.modules.action.map((a) => [a.key, a]));
    for (const actionKey of expectedActions) {
      const mod = actionsByKey.get(actionKey);
      expect(mod).toBeDefined();
      expect(mod?.actionVerb).toBe('GET');
      expect(actionKey.length).toBeLessThan(64);
    }

    const promptText = fs.readFileSync(
      path.resolve(__dirname, '../../assets/qa-officer-prompt.md'),
      'utf8'
    );
    expect(promptText).toContain('CLASSIFICATION_INDETERMINATE');
    expect(promptText).toContain('BLOCKED_PHI_DETECTED');
    expect(promptText).toContain('BLOCKED_QUARANTINED');
    expect(promptText).toMatch(/Never override a backend verdict/i);
    expect(promptText).toMatch(/plain English/i);
    expect(promptText).toContain('(Major CAPA)');
    expect(promptText).toContain('(21 CFR Part 11)');
    expect(promptText).toContain('(HIPAA Safe-Harbor)');
    expect(promptText).toContain('check-site-capa-threshold');
    expect(promptText).toContain('generate-ntf-draft');

    const skillPath = path.resolve(__dirname, '../../SKILL.md');
    expect(fs.existsSync(skillPath)).toBe(true);
    const skillText = fs.readFileSync(skillPath, 'utf8');
    expect(skillText).toContain('clinguard-mcp');
    expect(skillText).toContain('cguard');
    for (const actionKey of expectedActions) {
      expect(skillText).toContain(actionKey);
    }
  });
});

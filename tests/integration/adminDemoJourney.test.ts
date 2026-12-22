import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for the 3-Step Core Walkthrough Demo Strip & plain-English
 * Zero-PHI Clinical Digest pipeline (`src/resolvers/adminPageResolver.ts`,
 * `src/handlers/escalationConsumer.ts`, `src/handlers/jiraIssueTrigger.ts`,
 * `src/digests/digestPublisher.ts`).
 */

const state: ForgeMockState = createForgeMockState();

/** Invokes `adminPageResolver` with an explicit verified `backendRuntimePayload` caller. */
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

describe('adminPageResolver 3-Step Core Walkthrough demo strip (integration)', () => {
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
  });

  // Step 2 and demo state inspection enforce `ADMINISTER_PROJECTS`.
  it('rejects non-admin callers on getDemoJourneyState and testPatientDataLock', async () => {
    state.userPermissions.ADMINISTER_PROJECTS = false;
    const { adminPageResolver } = await import('../../src/index');

    await expect(invokeAdminResolver(adminPageResolver, 'getDemoJourneyState')).rejects.toThrow(
      /FORBIDDEN/
    );
    await expect(invokeAdminResolver(adminPageResolver, 'testPatientDataLock')).rejects.toThrow(
      /FORBIDDEN/
    );
  });

  // Clicking Step 2 before Step 1 runs independently by creating (and reusing) a standalone demo Protocol Deviation ticket.
  it('auto-creates a standalone Protocol Deviation demo ticket when testPatientDataLock runs before Step 1, reuses it, and cleans it up on reset', async () => {
    const { adminPageResolver } = await import('../../src/index');

    const firstRes = (await invokeAdminResolver(adminPageResolver, 'testPatientDataLock')) as {
      triggered: boolean;
      createdStandaloneTicket: boolean;
      quarantined: boolean;
      action: string;
      issueKey: string;
      activeTicket: { issueKey: string; quarantined: boolean; isStandalone?: boolean } | null;
      message: string;
    };

    expect(firstRes.triggered).toBe(true);
    expect(firstRes.createdStandaloneTicket).toBe(true);
    expect(firstRes.quarantined).toBe(true);
    expect(firstRes.action).toBe('QUARANTINED_PHI');
    expect(firstRes.activeTicket).toEqual(
      expect.objectContaining({
        issueKey: firstRes.issueKey,
        quarantined: true,
        isStandalone: true,
      })
    );
    expect(firstRes.message).toContain(firstRes.issueKey);
    expect(state.jiraIssues.has(firstRes.issueKey)).toBe(true);
    expect(state.jiraIssueProperties.get(firstRes.issueKey)?.get('clinguard.issueRole')).toBe(
      'PROTOCOL_DEVIATION'
    );
    const createdIssue = state.jiraIssues.get(firstRes.issueKey)!;
    const labels = (createdIssue.fields.labels as string[]) ?? [];
    expect(labels).toContain('clinguard-demo-lock');
    expect(labels).toContain('clinguard-protocol-deviation');
    expect(labels).toContain('clinguard-quarantined');

    // Persists across demo strip reloads as a standalone ticket (so Step 1 stays unfinished).
    const journeyState = (await invokeAdminResolver(
      adminPageResolver,
      'getDemoJourneyState'
    )) as {
      activeTicket: { issueKey: string; quarantined: boolean; isStandalone?: boolean } | null;
    };
    expect(journeyState.activeTicket).toEqual(
      expect.objectContaining({
        issueKey: firstRes.issueKey,
        quarantined: true,
        isStandalone: true,
      })
    );

    // Calling Step 2 a second time before Step 1 reuses the same standalone ticket.
    const secondRes = (await invokeAdminResolver(adminPageResolver, 'testPatientDataLock')) as {
      createdStandaloneTicket: boolean;
      issueKey: string;
    };
    expect(secondRes.createdStandaloneTicket).toBe(false);
    expect(secondRes.issueKey).toBe(firstRes.issueKey);
    expect(state.jiraIssues.size).toBe(1);

    // Full Reset Demo cleans up the standalone demo lock ticket and clears its KVS pointer.
    const resetRes = (await invokeAdminResolver(adminPageResolver, 'resetSandboxBaseline', {
      confirmed: true,
      includeJiraAndLedgerCleanup: true,
    })) as { cleanedJiraKeys: string[] };
    expect(resetRes.cleanedJiraKeys).toContain(firstRes.issueKey);
    expect(state.jiraIssues.has(firstRes.issueKey)).toBe(false);

    const postResetState = (await invokeAdminResolver(
      adminPageResolver,
      'getDemoJourneyState'
    )) as { activeTicket: unknown };
    expect(postResetState.activeTicket).toBeNull();
  });

  // End-to-end 3-Step Core Walkthrough on a standard-project/Task site (no CLIN project or custom CAPA type).
  it('runs Step 1 -> Step 2 (api.asUser PHI comment + live Quarantine) -> Step 3 reset cleanly with fallback Task issue types', async () => {
    state.jiraProjects = [{ id: '20000', key: 'MED', name: 'Medical Ops' }];
    state.jiraProjectIssueTypes.set('MED', [
      { id: '1', name: 'Task', subtask: false },
      { id: '2', name: 'Bug', subtask: false },
    ]);

    const { adminPageResolver, escalationConsumer } = await import('../../src/index');

    // Step 1: Click "1. Trigger 3rd Clinic Mistake" (relies on zero-config lazy init & project detection).
    const step1Res = (await invokeAdminResolver(
      adminPageResolver,
      'injectThirdMinorDeviation'
    )) as {
      alreadyEscalatedCapaKey: string | null;
      jiraBaseUrl: string;
      ingestion: { enqueuedCount: number };
    };
    expect(step1Res.alreadyEscalatedCapaKey).toBeNull();
    expect(step1Res.jiraBaseUrl).toBe('https://mock-site.atlassian.net');
    // Baseline seeds 2 EDC deviations + 1 EHR validation, plus the injected 3rd EDC deviation = 4.
    expect(step1Res.ingestion.enqueuedCount).toBe(4);

    await drainQueue(state, 'escalation-queue', escalationConsumer);

    // Verify a single Task-fallback Major CAPA was opened in MED and CAPA_TRIGGERED digest published.
    const createdIssues = Array.from(state.jiraIssues.values());
    expect(createdIssues).toHaveLength(1);
    const step1Ticket = createdIssues[0];
    expect(step1Ticket.key).toMatch(/^MED-/);
    expect((step1Ticket.fields.issuetype as { name?: string })?.name).toBe('Task');
    expect(state.jiraIssueProperties.get(step1Ticket.key)?.get('clinguard.issueRole')).toBe(
      'MAJOR_CAPA'
    );

    const capaDigest = state.realtimePublishes.find(
      (p) => (p.payload as { eventType?: string })?.eventType === 'CAPA_TRIGGERED'
    );
    expect(capaDigest).toBeDefined();
    expect((capaDigest!.payload as { capaKey?: string }).capaKey).toBe(step1Ticket.key);

    // Demo strip state now resolves the clickable Step 1 ticket link.
    const journeyStateBeforeLock = (await invokeAdminResolver(
      adminPageResolver,
      'getDemoJourneyState'
    )) as {
      jiraBaseUrl: string;
      activeTicket: {
        issueKey: string;
        issueUrl: string;
        quarantined: boolean;
        quarantineCleared: boolean;
      } | null;
    };
    expect(journeyStateBeforeLock.activeTicket).toEqual(
      expect.objectContaining({
        issueKey: step1Ticket.key,
        issueUrl: `https://mock-site.atlassian.net/browse/${step1Ticket.key}`,
        quarantined: false,
        quarantineCleared: false,
      })
    );

    // Step 2: Click "2. Test Patient-Data Lock" -> posts PHI comment via api.asUser() AND
    // engages live Quarantine directly (Forge suppresses selfGenerated comment triggers under ignoreSelf: true).
    const step2Res = (await invokeAdminResolver(adminPageResolver, 'testPatientDataLock')) as {
      triggered: boolean;
      quarantined: boolean;
      action: string;
      issueKey: string;
      issueUrl: string;
      commentId: string;
      auditLogId: string | null;
      activeTicket: { issueKey: string; quarantined: boolean } | null;
    };
    expect(step2Res.triggered).toBe(true);
    expect(step2Res.quarantined).toBe(true);
    expect(step2Res.action).toBe('QUARANTINED_PHI');
    expect(step2Res.issueKey).toBe(step1Ticket.key);
    expect(step2Res.issueUrl).toBe(`https://mock-site.atlassian.net/browse/${step1Ticket.key}`);
    expect(step2Res.auditLogId).toBeTruthy();
    expect(step2Res.activeTicket).toEqual(
      expect.objectContaining({
        issueKey: step1Ticket.key,
        quarantined: true,
      })
    );

    const userCommentPost = state.apiCalls.find(
      (c) =>
        c.actor === 'user' &&
        c.method === 'POST' &&
        c.path.includes(`/rest/api/3/issue/${step1Ticket.key}/comment`)
    );
    expect(userCommentPost).toBeDefined();

    const comments = state.jiraComments.get(step1Ticket.key) ?? [];
    const postedComment = comments.find((c) => c.id === step2Res.commentId);
    expect(postedComment).toBeDefined();
    expect(JSON.stringify(postedComment!.body)).toContain('Patient MRN-88421 DOB 1984-07-19');

    // Verify canonical QUARANTINE_RAISED digest published without raw PHI & demo state shows locked.
    const quarantineDigest = state.realtimePublishes.find(
      (p) => (p.payload as { eventType?: string })?.eventType === 'QUARANTINE_RAISED'
    );
    expect(quarantineDigest).toBeDefined();
    expect((quarantineDigest!.payload as { visibilityScope?: string }).visibilityScope).toBe(
      'QA_ONLY'
    );
    expect(JSON.stringify(quarantineDigest)).not.toContain('MRN-88421');
    expect(JSON.stringify(quarantineDigest)).not.toContain('1984-07-19');

    const journeyStateAfterLock = (await invokeAdminResolver(
      adminPageResolver,
      'getDemoJourneyState'
    )) as {
      activeTicket: { issueKey: string; quarantined: boolean; quarantineCleared: boolean } | null;
    };
    expect(journeyStateAfterLock.activeTicket?.quarantined).toBe(true);
    expect(journeyStateAfterLock.activeTicket?.quarantineCleared).toBe(false);

    // Clearing Quarantine retains clearedAtUtc on clinguard.quarantineMeta so Step 2 stays marked complete.
    const { clearJiraQuarantine } = await import('../../src/privacy/jiraQuarantineClient');
    await clearJiraQuarantine({
      issueKey: step1Ticket.key,
      clearedByAccountId: '712020:qa-user',
      clearedLedgerId: '00000000-0000-4000-8000-000000000001',
      signedAtUtc: '2026-12-20T18:00:00.000Z',
    });

    const journeyStateAfterUnlock = (await invokeAdminResolver(
      adminPageResolver,
      'getDemoJourneyState'
    )) as {
      activeTicket: { issueKey: string; quarantined: boolean; quarantineCleared: boolean } | null;
    };
    expect(journeyStateAfterUnlock.activeTicket).toEqual(
      expect.objectContaining({
        issueKey: step1Ticket.key,
        quarantined: false,
        quarantineCleared: true,
      })
    );

    // Step 3: Click "3. Reset Demo" (confirmed with Jira/ledger cleanup) and confirm clean re-run readiness.
    await invokeAdminResolver(adminPageResolver, 'resetSandboxBaseline', {
      confirmed: true,
      includeJiraAndLedgerCleanup: true,
    });
    await drainQueue(state, 'escalation-queue', escalationConsumer);

    expect(state.jiraIssues.size).toBe(0);
    const journeyStateAfterReset = (await invokeAdminResolver(
      adminPageResolver,
      'getDemoJourneyState'
    )) as {
      activeTicket: unknown;
    };
    expect(journeyStateAfterReset.activeTicket).toBeNull();
  });
});

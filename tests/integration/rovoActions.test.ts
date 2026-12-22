import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for ClinGuard's four Rovo QA Officer & `clinguard-mcp`
 * actions (`src/rovo/verifyPart11ChainAction.ts`,
 * `src/rovo/classifyDeviationAction.ts`,
 * `src/rovo/checkSiteThresholdAction.ts`,
 * `src/rovo/generateNtfDraftAction.ts`).
 *
 * Verifies per-action fail-closed `BROWSE_PROJECTS` / issue authorization,
 * deterministic domain classification, `SafeHarborScrubber` PHI blocking
 * (`BLOCKED_PHI_DETECTED`) and `Quarantine` gating (`BLOCKED_QUARANTINED`),
 * allowlist-only `Note to File (NTF)` composition (never reading raw Jira
 * descriptions/comments), trailing 30-day site threshold metrics, and strict
 * <= 256 KB (262,144-byte) `rovoEnvelope` bounding.
 */

const state: ForgeMockState = createForgeMockState();

/** Seeds `count` valid hash-chained `Reviewed` rows into `part11_ledger` for Rovo verification tests. */
async function seedValidLedgerChain(count: number, issueKeyPrefix = 'CLIN'): Promise<void> {
  const {
    computeLedgerEntryHash,
    computeSnapshotDigest,
    GENESIS_PREV_HASH,
    LEDGER_HASH_SCHEMA_VERSION,
  } = await import('../../src/part11/ledgerCrypto');
  const { insertLedgerEntry } = await import('../../src/db/part11LedgerRepo');

  let prevHash = GENESIS_PREV_HASH;
  for (let seqNo = 1; seqNo <= count; seqNo += 1) {
    const issueKey = `${issueKeyPrefix}-${100 + ((seqNo - 1) % 5)}`;
    const snapshot = {
      issueKey,
      issueType: 'Major CAPA',
      status: 'In Progress',
      summarySha256: 'a'.repeat(64),
      descriptionSha256: 'b'.repeat(64),
      sopRef: null,
      quarantined: false,
      validationStatus: { tstFailed: false, promotionBlocked: false },
      priorSignatureCount: Math.ceil(seqNo / 5),
    };
    const oldValueDigest = computeSnapshotDigest({
      ...snapshot,
      priorSignatureCount: snapshot.priorSignatureCount - 1,
    });
    const newValueDigest = computeSnapshotDigest(snapshot);
    const signedAtUtc = `2026-12-07T10:${String(Math.floor(seqNo / 60)).padStart(2, '0')}:${String(seqNo % 60).padStart(2, '0')}.000Z`;
    const entryHash = computeLedgerEntryHash({
      schemaVersion: LEDGER_HASH_SCHEMA_VERSION,
      seqNo,
      prevHash,
      issueKey,
      signerAccountId: '712020:qa-reviewer-1',
      signerDisplayName: 'QA Reviewer 1',
      signerRole: 'QA Reviewer',
      meaningOfSignature: 'Reviewed',
      signedAtUtc,
      oldValueDigest,
      newValueDigest,
      sodOverride: false,
    });

    await insertLedgerEntry({
      id: randomUUID(),
      requestId: randomUUID(),
      seqNo,
      prevHash,
      entryHash,
      issueKey,
      issueId: `10${100 + ((seqNo - 1) % 5)}`,
      signerAccountId: '712020:qa-reviewer-1',
      signerDisplayName: 'QA Reviewer 1',
      signerRole: 'QA Reviewer',
      meaningOfSignature: 'Reviewed',
      signedAtUtc,
      oldValueDigest,
      newValueDigest,
      snapshotJson: JSON.stringify(snapshot),
      sodOverride: false,
      jiraSyncStatus: 'SYNCED',
    });

    prevHash = entryHash;
  }
}

describe('Rovo QA Officer & clinguard-mcp actions (integration)', () => {
  // Reset mocks, set deterministic clock, and apply `@forge/sql` migrations before each test.
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    state.sqlNowOverride = new Date('2026-12-07T12:00:00.000Z');
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Action 1: `verify-part11-chain` (global and issue-scoped ledger integrity checks).
  describe('verifyPart11Chain (verify-part11-chain)', () => {
    // Unauthenticated or `BROWSE_PROJECTS`-denied callers must fail before touching SQL.
    it('rejects unauthenticated or unauthorized callers with UNAUTHORIZED before reading SQL', async () => {
      const { verifyPart11Chain } = await import('../../src/index');

      const noAccountRes = await verifyPart11Chain({ scope: 'GLOBAL' }, {});
      expect(noAccountRes).toMatchObject({
        ok: false,
        code: 'UNAUTHORIZED',
        error: { code: 'UNAUTHORIZED' },
      });
      expect(Buffer.byteLength(JSON.stringify(noAccountRes), 'utf8')).toBeLessThanOrEqual(262144);

      state.userPermissions.BROWSE_PROJECTS = false;
      const noBrowseRes = await verifyPart11Chain(
        { scope: 'GLOBAL' },
        { principal: { accountId: '712020:auditor-1' } }
      );
      expect(noBrowseRes).toMatchObject({
        ok: false,
        code: 'UNAUTHORIZED',
        error: { code: 'UNAUTHORIZED' },
      });
    });

    // Verify `GLOBAL` scope ignores contextual `issueKey`, caps `recentSignatures` at 10, and stays <= 256 KB.
    it('ignores contextual issueKey when scope === GLOBAL, caps recentSignatures at 10, and stays <= 256 KB', async () => {
      await seedValidLedgerChain(15);
      const { verifyPart11Chain } = await import('../../src/index');

      const result = await verifyPart11Chain(
        {
          scope: 'GLOBAL',
          issueKey: 'CLIN-100',
          context: { jira: { issueKey: 'CLIN-100' } },
        },
        {
          principal: { accountId: '712020:auditor-1' },
          extension: { issue: { key: 'CLIN-100' } },
        }
      );

      expect(result).toMatchObject({
        ok: true,
        code: 'OK',
        data: {
          chainStatus: 'CHAIN_VALID',
          scope: 'GLOBAL',
          issueKey: null,
          totalEntriesChecked: 15,
          issueEntriesChecked: 0,
          firstMismatchSeqNo: null,
          postSignModified: false,
          quarantined: false,
          sodOverrideCount: 0,
        },
      });
      const sigs = result.data?.recentSignatures ?? [];
      expect(sigs).toHaveLength(10);
      expect(sigs[0]?.seqNo).toBe(15);
      expect(sigs[0]).not.toHaveProperty('snapshotJson');
      expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(262144);
    });

    // Verify `ISSUE` scope defaults to contextual `issueKey` and returns `NOT_FOUND` / `INVALID_INPUT` cleanly.
    it('uses contextual issueKey when scope is ISSUE or omitted and returns NOT_FOUND for inaccessible issue', async () => {
      const { verifyPart11Chain, part11LedgerConsumer } = await import('../../src/index');
      const { Queue } = await import('@forge/events');
      const { drainQueue } = await import('../harness/forgeMocks');

      state.jiraIssues.set('CLIN-510', {
        id: '10510',
        key: 'CLIN-510',
        fields: {
          project: { key: 'CLIN' },
          issuetype: { name: 'Major CAPA' },
          summary: '[Major CAPA] ONC-302 / Site-014 — Signed',
          description: { type: 'doc', version: 1, content: [] },
          status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
          reporter: { accountId: '712020:system-reporter' },
          labels: ['clinguard-capa'],
          attachment: [],
        },
      });

      const queue = new Queue({ key: 'part11-ledger-queue' });
      await queue.push({
        body: {
          requestId: randomUUID(),
          issueKey: 'CLIN-510',
          issueId: '10510',
          signerAccountId: '712020:qa-reviewer-1',
          signerDisplayName: 'QA Reviewer 1',
          signerRole: 'QA Reviewer',
          meaningOfSignature: 'Reviewed',
          requestedAtUtc: '2026-12-07T11:00:00.000Z',
        },
        concurrency: { key: 'part11-ledger-global', limit: 1 },
      });
      await drainQueue(state, 'part11-ledger-queue', part11LedgerConsumer);

      const okRes = await verifyPart11Chain(
        {
          context: { jira: { issueKey: 'CLIN-510' } },
        },
        { principal: { accountId: '712020:auditor-1' } }
      );
      expect(okRes).toMatchObject({
        ok: true,
        code: 'OK',
        data: {
          chainStatus: 'CHAIN_VALID',
          scope: 'ISSUE',
          issueKey: 'CLIN-510',
          issueEntriesChecked: 1,
          postSignModified: false,
          quarantined: false,
        },
      });
      expect(state.apiCalls.some((c) => c.actor === 'user' && c.path.includes('/CLIN-510'))).toBe(true);

      const missingIssue = await verifyPart11Chain(
        { scope: 'ISSUE', issueKey: 'CLIN-9999' },
        { principal: { accountId: '712020:auditor-1' } }
      );
      expect(missingIssue).toMatchObject({
        ok: false,
        code: 'NOT_FOUND',
        error: { code: 'NOT_FOUND' },
      });

      const invalidScope = await verifyPart11Chain(
        { scope: 'SITE' },
        { principal: { accountId: '712020:auditor-1' } }
      );
      expect(invalidScope).toMatchObject({
        ok: false,
        code: 'INVALID_INPUT',
        error: { code: 'INVALID_INPUT' },
      });
    });
  });

  // Action 2: `classify-protocol-deviation` (deterministic severity/SOP classification + PHI/Quarantine gates).
  describe('classifyDeviation (classify-protocol-deviation)', () => {
    // Reject callers missing `accountId` or `BROWSE_PROJECTS`.
    it('rejects unauthenticated or unauthorized callers with UNAUTHORIZED', async () => {
      const { classifyDeviation } = await import('../../src/index');

      const noAcct = await classifyDeviation({ deviationCategory: 'OUT_OF_WINDOW_VISIT' }, {});
      expect(noAcct).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

      state.userPermissions.BROWSE_PROJECTS = false;
      const noBrowse = await classifyDeviation(
        { deviationCategory: 'OUT_OF_WINDOW_VISIT' },
        { principal: { accountId: '712020:crc-1' } }
      );
      expect(noBrowse).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    });

    // Verify deterministic classification across Minor Deviation, IRB-Reportable Deviation, SUP failure, and indeterminate input.
    it('deterministically classifies Minor Deviation, IRB-Reportable Deviation, EHR_SUP_FAILED, and CLASSIFICATION_INDETERMINATE', async () => {
      const { classifyDeviation } = await import('../../src/index');
      const ctx = { principal: { accountId: '712020:crc-1' } };

      const minorRes = await classifyDeviation(
        { deviationCategory: 'OUT_OF_WINDOW_VISIT' },
        ctx
      );
      expect(minorRes).toMatchObject({
        ok: true,
        code: 'OK',
        data: {
          classification: 'Minor Deviation',
          immediateCapaRequired: false,
          slaHours: 72,
          recommendedSopCode: 'SOP-GCP-04',
        },
      });

      const irbRes = await classifyDeviation(
        { deviationCategory: 'INFORMED_CONSENT_MISSING' },
        ctx
      );
      expect(irbRes).toMatchObject({
        ok: true,
        code: 'OK',
        data: {
          classification: 'IRB-Reportable Deviation',
          immediateCapaRequired: true,
          slaHours: 24,
          recommendedSopCode: 'SOP-IRB-01',
        },
      });

      const supRes = await classifyDeviation(
        { deviationCategory: 'EHR_SUP_FAILURE' },
        ctx
      );
      expect(supRes).toMatchObject({
        ok: true,
        code: 'OK',
        data: {
          classification: 'EHR_SUP_FAILED',
          immediateCapaRequired: true,
          slaHours: 24,
          recommendedSopCode: 'SOP-EHR-02',
        },
      });

      const indeterminateRes = await classifyDeviation(
        {
          deviationCategory: 'UNKNOWN_CUSTOM_CATEGORY',
          deviationSummary: 'Ambiguous clinical note for Trial ONC-302 at Site-014.',
        },
        ctx
      );
      expect(indeterminateRes).toMatchObject({
        ok: false,
        code: 'CLASSIFICATION_INDETERMINATE',
        data: {
          classification: 'CLASSIFICATION_INDETERMINATE',
        },
      });
      expect(indeterminateRes.data?.validCategoryCodes?.length ?? 0).toBeGreaterThan(0);

      const missingInput = await classifyDeviation({}, ctx);
      expect(missingInput).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    });

    // Verify fail-closed `SafeHarborScrubber` check on summary and `Quarantine` block on contextual Jira issue.
    it('fails closed on PHI in deviationSummary (BLOCKED_PHI_DETECTED) without echoing raw PHI and blocks quarantined Jira issues (BLOCKED_QUARANTINED)', async () => {
      const { classifyDeviation } = await import('../../src/index');
      const ctx = { principal: { accountId: '712020:crc-1' } };

      const phiRes = await classifyDeviation(
        {
          deviationCategory: 'OUT_OF_WINDOW_VISIT',
          deviationSummary: 'Patient John Doe MRN-88421 missed visit on 03/14/1988.',
        },
        ctx
      );
      expect(phiRes).toMatchObject({
        ok: false,
        code: 'BLOCKED_PHI_DETECTED',
        error: { code: 'BLOCKED_PHI_DETECTED' },
      });
      const serializedPhi = JSON.stringify(phiRes);
      expect(serializedPhi).not.toContain('MRN-88421');
      expect(serializedPhi).not.toContain('03/14/1988');

      state.jiraIssues.set('CLIN-610', {
        id: '10610',
        key: 'CLIN-610',
        fields: {
          project: { key: 'CLIN' },
          issuetype: { name: 'Protocol Deviation' },
          summary: 'Quarantined PD',
          labels: ['clinguard-quarantined'],
        },
      });

      const quarantinedRes = await classifyDeviation(
        { context: { jira: { issueKey: 'CLIN-610' } } },
        ctx
      );
      expect(quarantinedRes).toMatchObject({
        ok: false,
        code: 'BLOCKED_QUARANTINED',
        error: { code: 'BLOCKED_QUARANTINED' },
      });
      expect(
        state.apiCalls.some(
          (c) => c.actor === 'user' && c.path.includes('/mypermissions') && c.path.includes('issueKey=CLIN-610')
        )
      ).toBe(true);
      expect(state.apiCalls.some((c) => c.actor === 'user' && c.path.includes('/CLIN-610'))).toBe(
        true
      );

      // Even if `deviationCategory` is supplied alongside a quarantined contextual issue, still block fail-closed.
      const quarantinedWithCategory = await classifyDeviation(
        { deviationCategory: 'OUT_OF_WINDOW_VISIT', context: { jira: { issueKey: 'CLIN-610' } } },
        ctx
      );
      expect(quarantinedWithCategory).toMatchObject({
        ok: false,
        code: 'BLOCKED_QUARANTINED',
      });
    });
  });

  // Action 3: `check-site-capa-threshold` (trailing 30-day `(Trial ID, Site Code)` escalation state).
  describe('checkSiteThreshold (check-site-capa-threshold)', () => {
    // Enforce auth and required `(trialId, siteCode)` parameters before querying `deviation_events`.
    it('rejects missing accountId or BROWSE_PROJECTS = false before querying deviation_events', async () => {
      const { checkSiteThreshold } = await import('../../src/index');

      const noAcct = await checkSiteThreshold({ trialId: 'ONC-302', siteCode: 'Site-014' }, {});
      expect(noAcct).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

      state.userPermissions.BROWSE_PROJECTS = false;
      const noBrowse = await checkSiteThreshold(
        { trialId: 'ONC-302', siteCode: 'Site-014' },
        { principal: { accountId: '712020:cra-1' } }
      );
      expect(noBrowse).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

      const missingParams = await checkSiteThreshold(
        { trialId: 'ONC-302' },
        { principal: { accountId: '712020:cra-1' } }
      );
      state.userPermissions.BROWSE_PROJECTS = true;
      const missingAfterPerm = await checkSiteThreshold(
        { trialId: 'ONC-302' },
        { principal: { accountId: '712020:cra-1' } }
      );
      expect(missingParams).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
      expect(missingAfterPerm).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    });

    // Verify 30-day window filtering, quarantine exclusion, open vs. closed Major CAPA lists, SOP lookup, and 10-event cap.
    it('computes trailing 30-day (Trial ID, Site Code) counts, open/closed Major CAPAs, Controlled SOP link, and caps recentEvents at 10', async () => {
      const { checkSiteThreshold } = await import('../../src/index');
      const { upsertDeviationEvent, stampEscalatedCapaKey } = await import(
        '../../src/db/deviationEventsRepo'
      );
      const { insertLedgerEntry } = await import('../../src/db/part11LedgerRepo');

      // Step 1: Seed 12 un-escalated Minor Deviations for ONC-302 / Site-014 within trailing 30 days.
      for (let i = 1; i <= 12; i += 1) {
        await upsertDeviationEvent({
          sourceSystem: 'EDC',
          externalRecordId: `EDC-SITE14-${i}`,
          trialId: 'ONC-302',
          siteCode: 'Site-014',
          subjectToken: `SUBJ-014-${100 + i}`,
          severity: 'MINOR_DEVIATION',
          deviationCategory: 'OUT_OF_WINDOW_VISIT',
          occurredAt: new Date(Date.UTC(2026, 11, 7, 10, i, 0)),
        });
      }
      // Step 2: Seed 1 quarantined event (excluded) and 1 out-of-window >30d event (excluded).
      await upsertDeviationEvent({
        sourceSystem: 'EDC',
        externalRecordId: 'EDC-SITE14-QUAR',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
        severity: 'MINOR_DEVIATION',
        deviationCategory: 'OUT_OF_WINDOW_VISIT',
        occurredAt: '2026-12-07T09:00:00.000Z',
        quarantined: true,
      });
      await upsertDeviationEvent({
        sourceSystem: 'EDC',
        externalRecordId: 'EDC-SITE14-OLD',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
        severity: 'MINOR_DEVIATION',
        deviationCategory: 'OUT_OF_WINDOW_VISIT',
        occurredAt: '2026-10-01T09:00:00.000Z',
      });
      // Step 3: Seed 1 open Major CAPA and 1 closed Major CAPA linked to earlier events at ONC-302 / Site-014.
      await upsertDeviationEvent({
        sourceSystem: 'EDC',
        externalRecordId: 'EDC-SITE14-OPEN-CAPA',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
        severity: 'MINOR_DEVIATION',
        deviationCategory: 'OUT_OF_WINDOW_VISIT',
        occurredAt: '2026-11-20T09:00:00.000Z',
      });
      await upsertDeviationEvent({
        sourceSystem: 'EDC',
        externalRecordId: 'EDC-SITE14-CLOSED-CAPA',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
        severity: 'MINOR_DEVIATION',
        deviationCategory: 'OUT_OF_WINDOW_VISIT',
        occurredAt: '2026-11-18T09:00:00.000Z',
      });

      const table = state.tables.get('deviation_events')!;
      const openRowId = String(
        table.rows.find((r) => r.external_record_id === 'EDC-SITE14-OPEN-CAPA')!.id
      );
      const closedRowId = String(
        table.rows.find((r) => r.external_record_id === 'EDC-SITE14-CLOSED-CAPA')!.id
      );
      await stampEscalatedCapaKey([openRowId], 'CLIN-701');
      await stampEscalatedCapaKey([closedRowId], 'CLIN-700');

      await insertLedgerEntry({
        id: randomUUID(),
        requestId: randomUUID(),
        seqNo: 1,
        prevHash: '0'.repeat(64),
        entryHash: 'a'.repeat(64),
        issueKey: 'CLIN-700',
        issueId: '10700',
        signerAccountId: '712020:pi-1',
        signerDisplayName: 'PI 1',
        signerRole: 'PI / Change Lead',
        meaningOfSignature: 'CAPA Closed',
        signedAtUtc: '2026-11-25T12:00:00.000Z',
        oldValueDigest: 'b'.repeat(64),
        newValueDigest: 'c'.repeat(64),
        snapshotJson: '{}',
        sodOverride: false,
        jiraSyncStatus: 'SYNCED',
      });

      // Step 4: Verify open-only mode vs. `includeClosedCapas: true`, `recentEvents` cap at 10, and <= 256 KB ceiling.
      const ctx = { principal: { accountId: '712020:cra-1' } };
      const openOnly = await checkSiteThreshold(
        { trialId: 'ONC-302', siteCode: 'Site-014', includeClosedCapas: false },
        ctx
      );
      expect(openOnly).toMatchObject({
        ok: true,
        code: 'OK',
        data: {
          trialId: 'ONC-302',
          siteCode: 'Site-014',
          trailingWindowDays: 30,
          unescalatedMinorCount: 12,
          thresholdTarget: 3,
          thresholdReached: true,
          openMajorCapas: ['CLIN-701'],
          openMajorCapaDetails: [{ capaKey: 'CLIN-701', status: 'Open' }],
          controlledSop: {
            sopCode: 'SOP-GCP-04',
            sopVersion: 'v3.2',
            pageId: 'sop-gcp-04',
          },
          totalRecentCount: 14,
          hasMore: true,
        },
      });
      expect(openOnly.data?.recentEvents).toHaveLength(10);
      expect(openOnly.data?.closedMajorCapas).toEqual([]);
      expect(
        state.apiCalls.some(
          (c) => c.actor === 'user' && c.path.includes('/mypermissions') && c.path.includes('projectKey=CLIN')
        )
      ).toBe(true);

      const withClosed = await checkSiteThreshold(
        { trialId: 'ONC-302', siteCode: 'Site-014', includeClosedCapas: true },
        ctx
      );
      expect(withClosed.data?.closedMajorCapas).toEqual(['CLIN-700']);
      expect(Buffer.byteLength(JSON.stringify(withClosed), 'utf8')).toBeLessThanOrEqual(262144);
    });
  });

  // Action 4: `generate-ntf-draft` (allowlist-only Zero-PHI Note to File composition).
  describe('generateNtfDraft (generate-ntf-draft)', () => {
    // Verify auth, input validation, Safe-Harbor rejection on `additionalDeidentifiedContext`, and Quarantine blocking.
    it('rejects unauthorized callers, missing/invalid issueKey, PHI in additionalDeidentifiedContext, and quarantined issues', async () => {
      const { generateNtfDraft } = await import('../../src/index');

      const noAcct = await generateNtfDraft({ issueKey: 'CLIN-800' }, {});
      expect(noAcct).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

      state.userPermissions.BROWSE_PROJECTS = false;
      const noBrowse = await generateNtfDraft(
        { issueKey: 'CLIN-800' },
        { principal: { accountId: '712020:qa-1' } }
      );
      expect(noBrowse).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });

      state.userPermissions.BROWSE_PROJECTS = true;
      const ctx = { principal: { accountId: '712020:qa-1' } };

      const missingKey = await generateNtfDraft({}, ctx);
      expect(missingKey).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const badPurpose = await generateNtfDraft(
        { issueKey: 'CLIN-800', ntfPurpose: 'FREE_FORM' },
        ctx
      );
      expect(badPurpose).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const phiContextRes = await generateNtfDraft(
        {
          issueKey: 'CLIN-800',
          ntfPurpose: 'DEVIATION_EXPLANATION',
          additionalDeidentifiedContext: 'Contact subject at john.doe@hospital.org or SSN 123-45-6789.',
        },
        ctx
      );
      expect(phiContextRes).toMatchObject({
        ok: false,
        code: 'BLOCKED_PHI_DETECTED',
      });
      expect(JSON.stringify(phiContextRes)).not.toContain('john.doe@hospital.org');
      expect(JSON.stringify(phiContextRes)).not.toContain('123-45-6789');

      state.jiraIssues.set('CLIN-801', {
        id: '10801',
        key: 'CLIN-801',
        fields: {
          project: { key: 'CLIN' },
          issuetype: { name: 'Protocol Deviation' },
          summary: 'Quarantined issue',
          labels: ['clinguard-quarantined'],
        },
      });
      const quarantinedRes = await generateNtfDraft(
        { context: { jira: { issueKey: 'CLIN-801' } } },
        ctx
      );
      expect(quarantinedRes).toMatchObject({
        ok: false,
        code: 'BLOCKED_QUARANTINED',
      });
    });

    // Verify NTF draft draws solely from allowlisted metadata + Controlled SOP (Remote Link or KVS fallback) and scrubs output.
    it('composes NTF strictly from allowlisted metadata (ignoring raw description/comments), resolves SOP via Remote Link or KVS fallback, and scrubs rendered output', async () => {
      const { generateNtfDraft } = await import('../../src/index');
      const { insertLedgerEntry } = await import('../../src/db/part11LedgerRepo');
      const ctx = { principal: { accountId: '712020:qa-1' } };

      // Step 1: Seed issue with raw PHI sitting in summary, description, & comments (must NOT be read into NTF draft).
      state.jiraIssues.set('CLIN-810', {
        id: '10810',
        key: 'CLIN-810',
        fields: {
          project: { key: 'CLIN' },
          issuetype: { name: 'Major CAPA' },
          status: { name: 'In Progress' },
          summary: 'RAW-SECRET-SUMMARY Patient Alice MRN-99911',
          description: {
            type: 'doc',
            version: 1,
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: 'LEAKED_DESCRIPTION_TEXT SSN 987-65-4321' }],
              },
            ],
          },
          trialId: 'ONC-302',
          siteCode: 'Site-014',
          subjectToken: 'SUBJ-014-089',
          deviationCategory: 'INFORMED_CONSENT_MISSING',
          labels: ['clinguard-capa'],
        },
      });
      state.jiraComments.set('CLIN-810', [
        {
          id: 'c-1',
          created: '2026-12-07T10:00:00.000Z',
          body: 'LEAKED_COMMENT_TEXT 555-234-5678',
        },
      ]);

      // Step 2: Attach Remote Link Controlled SOP and a `Reviewed` Part 11 signature.
      state.jiraRemoteLinks.push({
        issueKey: 'CLIN-810',
        globalId: 'clinguard:sop:SOP-IRB-01:v2.0',
        object: {
          url: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/sop-irb-01',
          title: 'SOP-IRB-01 v2.0 — Controlled SOP: Immediate IRB Safety & Consent Reporting',
        },
      });

      await insertLedgerEntry({
        id: randomUUID(),
        requestId: randomUUID(),
        seqNo: 1,
        prevHash: '0'.repeat(64),
        entryHash: 'a'.repeat(64),
        issueKey: 'CLIN-810',
        issueId: '10810',
        signerAccountId: '712020:qa-1',
        signerDisplayName: 'QA Reviewer 1',
        signerRole: 'QA Reviewer',
        meaningOfSignature: 'Reviewed',
        signedAtUtc: '2026-12-07T11:30:00.000Z',
        oldValueDigest: 'b'.repeat(64),
        newValueDigest: 'c'.repeat(64),
        snapshotJson: '{}',
        sodOverride: false,
        jiraSyncStatus: 'SYNCED',
      });

      // Step 3: Verify NTF resolves `REMOTE_LINK`, strips/ignores raw text & PHI, and stays <= 256 KB.
      const remoteLinkRes = await generateNtfDraft(
        {
          issueKey: 'CLIN-810',
          ntfPurpose: 'CAPA_ROOT_CAUSE',
          additionalDeidentifiedContext:
            'Site coordinator re-trained on consent workflow for SUBJ-014-089.',
        },
        ctx
      );

      expect(remoteLinkRes).toMatchObject({
        ok: true,
        code: 'OK',
        data: {
          issueKey: 'CLIN-810',
          ntfPurpose: 'CAPA_ROOT_CAUSE',
          sopCode: 'SOP-IRB-01',
          sopVersion: 'v2.0',
          sopResolution: 'REMOTE_LINK',
          scrubVerified: true,
        },
      });
      const md = remoteLinkRes.data?.ntfMarkdown ?? '';
      expect(md).toContain('CLIN-810');
      expect(md).toContain('ONC-302');
      expect(md).toContain('Site-014');
      expect(md).toContain('SUBJ-014-089');
      expect(md).toContain('SOP-IRB-01 v2.0');
      expect(md).not.toContain('RAW-SECRET-SUMMARY');
      expect(md).not.toContain('LEAKED_DESCRIPTION_TEXT');
      expect(md).not.toContain('LEAKED_COMMENT_TEXT');
      expect(md).not.toContain('MRN-99911');
      expect(md).not.toContain('987-65-4321');
      expect(Buffer.byteLength(JSON.stringify(remoteLinkRes), 'utf8')).toBeLessThanOrEqual(262144);

      // Step 4: Second issue without Remote Link -> resolves Controlled SOP via `KVS_FALLBACK`.
      state.jiraIssues.set('CLIN-811', {
        id: '10811',
        key: 'CLIN-811',
        fields: {
          project: { key: 'CLIN' },
          issuetype: { name: 'Protocol Deviation' },
          status: { name: 'Open' },
          trialId: 'ONC-302',
          siteCode: 'Site-014',
          deviationCategory: 'OUT_OF_WINDOW_VISIT',
          labels: [],
        },
      });

      const kvsFallbackRes = await generateNtfDraft(
        { context: { jira: { issueKey: 'CLIN-811' } } },
        ctx
      );
      expect(kvsFallbackRes).toMatchObject({
        ok: true,
        code: 'OK',
        data: {
          issueKey: 'CLIN-811',
          ntfPurpose: 'DEVIATION_EXPLANATION',
          sopCode: 'SOP-GCP-04',
          sopVersion: 'v3.2',
          sopResolution: 'KVS_FALLBACK',
          scrubVerified: true,
        },
      });
    });
  });

  // Step 4 Core Walkthrough: unified multi-tool summary for Site-014 30-day history, Controlled SOP link, and Safe-Harbor NTF draft.
  describe('Core Walkthrough Step 4 multi-tool handoff (check-site-capa-threshold + generate-ntf-draft + verify-part11-chain)', () => {
    it('returns Site-014 30-day history, Controlled SOP link, and Safe-Harbor NTF draft for Task-fallback Major CAPA, and blocks if quarantined', async () => {
      state.jiraProjects = [{ id: '20000', key: 'MED', name: 'Medical Ops' }];
      state.jiraProjectIssueTypes.set('MED', [
        { id: '1', name: 'Task', subtask: false },
        { id: '2', name: 'Bug', subtask: false },
      ]);

      const {
        adminPageResolver,
        escalationConsumer,
        jiraIssueTrigger,
        checkSiteThreshold,
        generateNtfDraft,
        verifyPart11Chain,
      } = await import('../../src/index');
      const { drainQueue } = await import('../harness/forgeMocks');

      // Step 1: Trigger 3rd Clinic Mistake for ONC-302 / Site-014.
      await adminPageResolver(
        { call: { functionKey: 'injectThirdMinorDeviation', payload: {} }, context: {} },
        { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId: '712020:admin-1' } }
      );
      await drainQueue(state, 'escalation-queue', escalationConsumer);

      const createdCapa = Array.from(state.jiraIssues.values())[0];
      expect(createdCapa).toBeDefined();
      const capaKey = createdCapa.key;

      const userCtx = { principal: { accountId: '712020:qa-reviewer-1' } };

      // Tool 1: Site-014 30-day threshold, recent events, open Major CAPA, and Controlled SOP link.
      const siteSummary = await checkSiteThreshold(
        { trialId: 'ONC-302', siteCode: 'Site-014' },
        userCtx
      );
      expect(siteSummary).toMatchObject({
        ok: true,
        code: 'OK',
        data: {
          trialId: 'ONC-302',
          siteCode: 'Site-014',
          openMajorCapas: [capaKey],
          controlledSop: {
            sopCode: 'SOP-GCP-04',
            sopVersion: 'v3.2',
            relativeUrl: '/wiki/spaces/CLIN/pages/sop-gcp-04',
          },
          totalRecentCount: 3,
        },
      });
      expect(siteSummary.data?.recentEvents).toHaveLength(3);

      // Tool 2: Safe-Harbor Note to File (NTF) draft anchored to the opened CAPA and Remote-Linked SOP.
      const ntfDraft = await generateNtfDraft(
        { issueKey: capaKey, ntfPurpose: 'SITE_CORRECTIVE_SUMMARY' },
        userCtx
      );
      expect(ntfDraft).toMatchObject({
        ok: true,
        code: 'OK',
        data: {
          issueKey: capaKey,
          ntfPurpose: 'SITE_CORRECTIVE_SUMMARY',
          sopCode: 'SOP-GCP-04',
          sopVersion: 'v3.2',
          sopResolution: 'REMOTE_LINK',
          sopUrl: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/sop-gcp-04',
          scrubVerified: true,
          metadataSummary: {
            issueType: 'Major CAPA',
            trialId: 'ONC-302',
            siteCode: 'Site-014',
            deviationCategory: 'OUT_OF_WINDOW_VISIT',
          },
        },
      });
      expect(ntfDraft.data?.ntfMarkdown).toContain('SOP-GCP-04 v3.2');
      expect(ntfDraft.data?.ntfMarkdown).toContain('/wiki/spaces/CLIN/pages/sop-gcp-04');
      expect(ntfDraft.data?.ntfMarkdown).toContain('OUT_OF_WINDOW_VISIT');

      // Tool 3: Issue-scoped tamper-proof history check on the active CAPA.
      const chainCheck = await verifyPart11Chain({ scope: 'ISSUE', issueKey: capaKey }, userCtx);
      expect(chainCheck).toMatchObject({
        ok: true,
        code: 'OK',
        data: {
          chainStatus: 'CHAIN_VALID',
          scope: 'ISSUE',
          issueKey: capaKey,
          quarantined: false,
        },
      });

      // Step 2 lock: Once Patient-Data Lock engages, NTF drafting fails closed without echoing PHI.
      const lockRes = (await adminPageResolver(
        { call: { functionKey: 'testPatientDataLock', payload: {} }, context: {} },
        { installContext: 'ari:cloud:jira::site/test-site', principal: { accountId: '712020:admin-1' } }
      )) as { commentId: string };
      const postedComment = (state.jiraComments.get(capaKey) ?? []).find(
        (c) => c.id === lockRes.commentId
      );
      await jiraIssueTrigger(
        {
          eventType: 'avi:jira:commented:issue',
          issue: { id: createdCapa.id, key: capaKey, fields: createdCapa.fields },
          comment: { id: postedComment!.id, body: postedComment!.body },
        },
        {}
      );

      const blockedNtf = await generateNtfDraft({ issueKey: capaKey }, userCtx);
      expect(blockedNtf).toMatchObject({
        ok: false,
        code: 'BLOCKED_QUARANTINED',
      });
      expect(JSON.stringify(blockedNtf)).not.toContain('MRN-88421');
      expect(JSON.stringify(blockedNtf)).not.toContain('1984-07-19');
    });
  });
});

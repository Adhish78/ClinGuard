import { describe, expect, it } from 'vitest';
import {
  computeLedgerEntryHash,
  computeSnapshotDigest,
  GENESIS_PREV_HASH,
  type IssueCanonicalSnapshot,
} from '../../src/part11/ledgerCrypto';
import {
  evaluateSigningEligibility,
  resolveGovernedIssueType,
} from '../../src/part11/signingPolicy';
import { buildSignOffViewModel } from '../../src/part11/signOffViewModel';

/**
 * Unit tests for 21 CFR Part 11 signing rules (`ledgerCrypto.ts`, `signingPolicy.ts`,
 * and `signOffViewModel.ts`).
 *
 * Covers canonical snapshot/entry SHA-256 hashing from genesis (`0x00...`),
 * two-step `Reviewed` -> final approval transitions, stale `Reviewed` invalidation
 * after SUP CAPA closure, hard EHR/quarantine blockers, Segregation of Duties (SoD)
 * + Demo SoD Override, and ProgressTracker stage projection.
 */
describe('Part 11 signing policy, SoD, stale Reviewed invalidation, and canonical entry_hash', () => {
  const baseSnapshot: IssueCanonicalSnapshot = {
    issueKey: 'CLIN-200',
    issueType: 'Major CAPA',
    status: 'In Progress',
    summarySha256: 'a'.repeat(64),
    descriptionSha256: 'b'.repeat(64),
    sopRef: { sopCode: 'SOP-GCP-04', sopVersion: 'v3.2' },
    quarantined: false,
    validationStatus: {
      tstFailed: false,
      promotionBlocked: false,
    },
    priorSignatureCount: 0,
  };

  // Canonical JSON hashing must be deterministic and sensitive to every signed field (`sodOverride`, `status`, etc.).
  it('produces deterministic SHA-256 snapshot digests and entry_hash from genesis', () => {
    expect(GENESIS_PREV_HASH).toBe('0'.repeat(64));

    const oldDigest = computeSnapshotDigest(baseSnapshot);
    const newDigest = computeSnapshotDigest({
      ...baseSnapshot,
      status: 'Done',
      priorSignatureCount: 1,
    });
    expect(oldDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(newDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(oldDigest).not.toBe(newDigest);

    const entryInput = {
      schemaVersion: 1 as const,
      seqNo: 1,
      prevHash: GENESIS_PREV_HASH,
      issueKey: 'CLIN-200',
      signerAccountId: 'acct-pi-1',
      signerDisplayName: 'Dr. Ada Lovelace',
      signerRole: 'PI / Change Lead' as const,
      meaningOfSignature: 'CAPA Closed' as const,
      signedAtUtc: '2026-12-07T10:00:00.000Z',
      oldValueDigest: oldDigest,
      newValueDigest: newDigest,
      sodOverride: false,
    };

    const hash1 = computeLedgerEntryHash(entryInput);
    const hash2 = computeLedgerEntryHash(entryInput);
    const hashChanged = computeLedgerEntryHash({ ...entryInput, sodOverride: true });

    expect(hash1).toMatch(/^[0-9a-f]{64}$/);
    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(hashChanged);
  });

  // `CAPA Closed` requires a fresh prior `Reviewed` signature and is only permitted on `Major CAPA` issues.
  it('enforces two-step Reviewed -> CAPA Closed on Major CAPA and rejects disallowed meanings', () => {
    const missingReview = evaluateSigningEligibility({
      issueType: 'Major CAPA',
      meaningOfSignature: 'CAPA Closed',
      signerAccountId: 'pi-1',
      signerRoles: ['PI / Change Lead'],
      reporterAccountId: 'system-1',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      priorIssueEntries: [],
      latestSupCapaClosedSeqNo: null,
      demoSodOverride: false,
    });
    expect(missingReview).toMatchObject({
      allowed: false,
      code: 'MISSING_FRESH_REVIEWED',
    });

    const wrongType = evaluateSigningEligibility({
      issueType: 'Protocol Deviation',
      meaningOfSignature: 'CAPA Closed',
      signerAccountId: 'pi-1',
      signerRoles: ['PI / Change Lead'],
      reporterAccountId: 'system-1',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      priorIssueEntries: [
        {
          seqNo: 1,
          meaningOfSignature: 'Reviewed',
          signerAccountId: 'crc-1',
          signedAtUtc: '2026-12-07T09:00:00.000Z',
        },
      ],
      latestSupCapaClosedSeqNo: null,
      demoSodOverride: false,
    });
    expect(wrongType).toMatchObject({
      allowed: false,
      code: 'DISALLOWED_MEANING_FOR_ISSUE_TYPE',
    });
  });

  // Any `Reviewed` signed before `latestSupCapaClosedSeqNo` is invalidated and must be re-attested.
  it('invalidates stale Reviewed on EHR Build Change after a SUP-triggered CAPA Closed or Quarantine Cleared', () => {
    const staleAfterSup = evaluateSigningEligibility({
      issueType: 'EHR Build Change',
      meaningOfSignature: 'Approved for Prod EHR',
      signerAccountId: 'lead-1',
      signerRoles: ['PI / Change Lead'],
      reporterAccountId: 'requester-1',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      priorIssueEntries: [
        {
          seqNo: 2,
          meaningOfSignature: 'Reviewed',
          signerAccountId: 'qa-1',
          signedAtUtc: '2026-12-07T09:00:00.000Z',
        },
      ],
      latestSupCapaClosedSeqNo: 3,
      demoSodOverride: false,
    });
    expect(staleAfterSup).toMatchObject({
      allowed: false,
      code: 'MISSING_FRESH_REVIEWED',
    });

    const freshAfterSup = evaluateSigningEligibility({
      issueType: 'EHR Build Change',
      meaningOfSignature: 'Approved for Prod EHR',
      signerAccountId: 'lead-1',
      signerRoles: ['PI / Change Lead'],
      reporterAccountId: 'requester-1',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      priorIssueEntries: [
        {
          seqNo: 2,
          meaningOfSignature: 'Reviewed',
          signerAccountId: 'qa-1',
          signedAtUtc: '2026-12-07T09:00:00.000Z',
        },
        {
          seqNo: 4,
          meaningOfSignature: 'Reviewed',
          signerAccountId: 'qa-1',
          signedAtUtc: '2026-12-07T09:30:00.000Z',
        },
      ],
      latestSupCapaClosedSeqNo: 3,
      demoSodOverride: false,
    });
    expect(freshAfterSup).toMatchObject({
      allowed: true,
      sodOverrideApplied: false,
    });
  });

  // Active quarantine, `tst-failed`, or `promotion-blocked` holds always prevent production EHR approval.
  it('blocks EHR Build Change Approved for Prod EHR while quarantined, tst-failed, or promotion-blocked is active', () => {
    for (const flags of [
      { quarantined: true, tstFailed: false, promotionBlocked: false },
      { quarantined: false, tstFailed: true, promotionBlocked: false },
      { quarantined: false, tstFailed: false, promotionBlocked: true },
    ]) {
      const res = evaluateSigningEligibility({
        issueType: 'EHR Build Change',
        meaningOfSignature: 'Approved for Prod EHR',
        signerAccountId: 'lead-1',
        signerRoles: ['PI / Change Lead'],
        reporterAccountId: 'requester-1',
        ...flags,
        priorIssueEntries: [
          {
            seqNo: 1,
            meaningOfSignature: 'Reviewed',
            signerAccountId: 'qa-1',
            signedAtUtc: '2026-12-07T09:00:00.000Z',
          },
        ],
        latestSupCapaClosedSeqNo: null,
        demoSodOverride: false,
      });
      expect(res.allowed).toBe(false);
    }
  });

  // Strict SoD blocks both self-review->approve and reporter self-approval unless Demo SoD Override is active.
  it('enforces strict SoD (same Reviewed signer & reporter blocked) unless Demo SoD Override is enabled', () => {
    const priorEntries = [
      {
        seqNo: 1,
        meaningOfSignature: 'Reviewed' as const,
        signerAccountId: 'user-solo',
        signedAtUtc: '2026-12-07T09:00:00.000Z',
      },
    ];

    const blockedReviewer = evaluateSigningEligibility({
      issueType: 'Major CAPA',
      meaningOfSignature: 'CAPA Closed',
      signerAccountId: 'user-solo',
      signerRoles: ['PI / Change Lead'],
      reporterAccountId: 'other-user',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      priorIssueEntries: priorEntries,
      latestSupCapaClosedSeqNo: null,
      demoSodOverride: false,
    });
    expect(blockedReviewer).toMatchObject({
      allowed: false,
      code: 'SOD_REVIEWER_SAME_AS_APPROVER',
    });

    const blockedReporter = evaluateSigningEligibility({
      issueType: 'Major CAPA',
      meaningOfSignature: 'CAPA Closed',
      signerAccountId: 'user-reporter',
      signerRoles: ['PI / Change Lead'],
      reporterAccountId: 'user-reporter',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      priorIssueEntries: priorEntries,
      latestSupCapaClosedSeqNo: null,
      demoSodOverride: false,
    });
    expect(blockedReporter).toMatchObject({
      allowed: false,
      code: 'SOD_REPORTER_CANNOT_APPROVE',
    });

    const overridden = evaluateSigningEligibility({
      issueType: 'Major CAPA',
      meaningOfSignature: 'CAPA Closed',
      signerAccountId: 'user-solo',
      signerRoles: ['PI / Change Lead'],
      reporterAccountId: 'user-solo',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      priorIssueEntries: priorEntries,
      latestSupCapaClosedSeqNo: null,
      demoSodOverride: true,
    });
    expect(overridden).toMatchObject({
      allowed: true,
      sodOverrideApplied: true,
    });
  });

  // Verify the UI view-model advances `ProgressTracker` to stage 3 and surfaces Single-User Demo Mode / Strict SoD labels.
  it('projects ProgressTracker gates and Single-User Demo Mode vs Strict Two-Person Approval badges', () => {
    const demoVm = buildSignOffViewModel({
      issueType: 'Major CAPA',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      hasFreshReviewed: true,
      hasFinalApproval: false,
      demoSodOverrideEnabled: true,
      sodOverrideCountOnIssue: 1,
    });

    expect(demoVm.stages).toHaveLength(3);
    expect(demoVm.stages.map((s) => s.label)).toEqual([
      'Privacy Check Ready',
      'Reviewed',
      'Approved & Closed (CAPA Closed)',
    ]);
    expect(demoVm.stages[0].status).toBe('visited');
    expect(demoVm.stages[1].status).toBe('visited');
    expect(demoVm.stages[2].status).toBe('current');
    expect(demoVm.nextStepMeaning).toBe('CAPA Closed');
    expect(demoVm.nextStepButtonLabel).toBe('Sign Step 2: Approved & Closed');
    expect(demoVm.workflowComplete).toBe(false);
    expect(demoVm.sodBadgeLabel).toBe('Single-User Demo Mode (Allows Self-Approval)');
    expect(demoVm.sodBadgeAppearance).toBe('moved');
    expect(demoVm.sodWarningTitle).toBe('Single-User Demo Mode (Allows Self-Approval)');
    expect(demoVm.sodWarningText).toMatch(/Single-User Demo Mode/i);
    expect(demoVm.sodWarningText).toContain('sod_override = 1');

    const ehrReadyVm = buildSignOffViewModel({
      issueType: 'EHR Build Change',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      hasFreshReviewed: true,
      hasFinalApproval: false,
      demoSodOverrideEnabled: false,
      sodOverrideCountOnIssue: 0,
    });
    expect(ehrReadyVm.stages.map((s) => s.label)).toEqual([
      'Privacy Check Ready',
      'Reviewed',
      'Approved for Prod Release (EHR)',
    ]);
    expect(ehrReadyVm.nextStepMeaning).toBe('Approved for Prod EHR');
    expect(ehrReadyVm.nextStepButtonLabel).toBe('Sign Step 2: Approved for Prod Release');

    const lockedVm = buildSignOffViewModel({
      issueType: 'Major CAPA',
      quarantined: true,
      tstFailed: false,
      promotionBlocked: false,
      hasFreshReviewed: false,
      hasFinalApproval: false,
      demoSodOverrideEnabled: true,
      sodOverrideCountOnIssue: 0,
    });
    expect(lockedVm.stages[0].label).toBe('Patient-Data Lock Active');
    expect(lockedVm.stages[0].status).toBe('current');
    expect(lockedVm.stages[1].status).toBe('disabled');
    expect(lockedVm.nextStepMeaning).toBeNull();
    expect(lockedVm.nextStepButtonLabel).toBeNull();

    const completedVm = buildSignOffViewModel({
      issueType: 'Major CAPA',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      hasFreshReviewed: true,
      hasFinalApproval: true,
      demoSodOverrideEnabled: true,
      sodOverrideCountOnIssue: 1,
    });
    expect(completedVm.workflowComplete).toBe(true);
    expect(completedVm.nextStepMeaning).toBeNull();

    const strictCleanVm = buildSignOffViewModel({
      issueType: 'Major CAPA',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      hasFreshReviewed: false,
      hasFinalApproval: false,
      demoSodOverrideEnabled: false,
      sodOverrideCountOnIssue: 0,
    });
    expect(strictCleanVm.sodBadgeLabel).toBe(
      'Strict Two-Person Approval (21 CFR Part 11 SoD)'
    );
    expect(strictCleanVm.sodBadgeAppearance).toBe('success');
    expect(strictCleanVm.sodWarningTitle).toBeNull();
    expect(strictCleanVm.sodWarningText).toBeNull();

    const strictWithPriorOverrideVm = buildSignOffViewModel({
      issueType: 'Major CAPA',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      hasFreshReviewed: false,
      hasFinalApproval: false,
      demoSodOverrideEnabled: false,
      sodOverrideCountOnIssue: 2,
    });
    expect(strictWithPriorOverrideVm.sodBadgeLabel).toBe(
      'Strict Two-Person Approval (21 CFR Part 11 SoD) — 2 override row(s)'
    );
    expect(strictWithPriorOverrideVm.sodBadgeAppearance).toBe('moved');
    expect(strictWithPriorOverrideVm.sodWarningTitle).toBe(
      'Prior Single-User Demo Override Recorded'
    );
    expect(strictWithPriorOverrideVm.sodWarningText).toContain('sod_override = 1');
  });

  // Verify vertical workflow step cards, ProgressBar metrics, signer metadata, and blocked states.
  it('projects vertical workflowSteps, ProgressBar metrics, and cycle-fresh signer details across states', () => {
    const reviewedSigner = {
      signerDisplayName: 'Alex QA',
      signerRole: 'QA Reviewer',
      signedAtUtc: '2026-12-22T10:00:00.000Z',
      sodOverride: false,
    };
    const finalSigner = {
      signerDisplayName: 'Morgan PI',
      signerRole: 'PI / Change Lead',
      signedAtUtc: '2026-12-22T10:30:00.000Z',
      sodOverride: true,
    };

    // Major CAPA after Step 1 signed -> 0.5 progress, signer shown on Step 1, Step 2 active.
    const step1Done = buildSignOffViewModel({
      issueType: 'Major CAPA',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      hasFreshReviewed: true,
      hasFinalApproval: false,
      demoSodOverrideEnabled: false,
      sodOverrideCountOnIssue: 0,
      reviewedSigner,
    });
    expect(step1Done.workflowSummaryLabel).toBe('1 of 2 signed');
    expect(step1Done.workflowSummaryAppearance).toBe('inprogress');
    expect(step1Done.progressValue).toBe(0.5);
    expect(step1Done.progressAppearance).toBe('default');
    expect(step1Done.workflowSteps.map((s) => s.status)).toEqual(['passed', 'signed', 'current']);
    expect(step1Done.workflowSteps[0]).toMatchObject({
      eyebrow: 'PRE-CHECK',
      title: 'Privacy Scan',
      badgeLabel: 'Passed',
    });
    expect(step1Done.workflowSteps[1]).toMatchObject({
      eyebrow: 'STEP 1 OF 2',
      title: 'Reviewed',
      badgeLabel: 'Signed',
      signerSummary: reviewedSigner,
    });
    expect(step1Done.workflowSteps[2]).toMatchObject({
      eyebrow: 'STEP 2 OF 2',
      title: 'Approved & Closed',
      badgeLabel: 'Next Step',
      actionMeaning: 'CAPA Closed',
    });
    expect(step1Done.workflowSteps[2].description).toContain('must differ from Step 1 signer');

    // Completed Major CAPA -> 1.0 success progress with Demo Override preserved on Step 2 signer.
    const completeCapa = buildSignOffViewModel({
      issueType: 'Major CAPA',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      hasFreshReviewed: true,
      hasFinalApproval: true,
      demoSodOverrideEnabled: true,
      sodOverrideCountOnIssue: 1,
      reviewedSigner,
      finalSigner,
    });
    expect(completeCapa.workflowSummaryLabel).toBe('Complete · 2 of 2 signed');
    expect(completeCapa.workflowSummaryAppearance).toBe('success');
    expect(completeCapa.progressValue).toBe(1);
    expect(completeCapa.progressAppearance).toBe('success');
    expect(completeCapa.workflowSteps[2].signerSummary).toEqual(finalSigner);

    // EHR Build Change blocked by TST failure after Step 1.
    const ehrBlocked = buildSignOffViewModel({
      issueType: 'EHR Build Change',
      quarantined: false,
      tstFailed: true,
      promotionBlocked: true,
      hasFreshReviewed: true,
      hasFinalApproval: false,
      demoSodOverrideEnabled: false,
      sodOverrideCountOnIssue: 0,
      reviewedSigner,
    });
    expect(ehrBlocked.workflowSummaryLabel).toBe('Blocked · 1 of 2 signed');
    expect(ehrBlocked.workflowSummaryAppearance).toBe('moved');
    expect(ehrBlocked.workflowSteps[2]).toMatchObject({
      status: 'blocked',
      badgeLabel: 'Gate Blocked',
      badgeAppearance: 'moved',
      title: 'Approved for Prod Release',
    });
    expect(ehrBlocked.workflowSteps[2].description).toContain('tst-failed, promotion-blocked');

    // Quarantined issue resets progress to 0 and marks all steps blocked with no stale signer.
    const locked = buildSignOffViewModel({
      issueType: 'Major CAPA',
      quarantined: true,
      tstFailed: false,
      promotionBlocked: false,
      hasFreshReviewed: true,
      hasFinalApproval: false,
      demoSodOverrideEnabled: false,
      sodOverrideCountOnIssue: 0,
      reviewedSigner,
    });
    expect(locked.workflowSummaryLabel).toBe('Locked');
    expect(locked.workflowSummaryAppearance).toBe('removed');
    expect(locked.progressValue).toBe(0);
    expect(locked.workflowSteps.map((s) => s.status)).toEqual(['blocked', 'blocked', 'blocked']);
    expect(locked.workflowSteps[0].badgeAppearance).toBe('removed');
    expect(locked.workflowSteps[1].signerSummary).toBeNull();

    // Protocol Deviation requires only 1 signature.
    const protoDone = buildSignOffViewModel({
      issueType: 'Protocol Deviation',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      hasFreshReviewed: true,
      hasFinalApproval: false,
      demoSodOverrideEnabled: false,
      sodOverrideCountOnIssue: 0,
      reviewedSigner,
    });
    expect(protoDone.workflowSummaryLabel).toBe('Complete · 1 of 1 signed');
    expect(protoDone.progressValue).toBe(1);
    expect(protoDone.progressAppearance).toBe('success');
    expect(protoDone.workflowSteps[1].eyebrow).toBe('STEP 1 OF 1');
    expect(protoDone.workflowSteps[2]).toMatchObject({
      eyebrow: 'OUTCOME',
      status: 'passed',
      badgeLabel: 'Complete',
    });
  });

  // Resolve governed role in strict order: `clinguard.issueRole` > ClinGuard labels > native issue type.
  it('resolves governed role from clinguard.issueRole, then ClinGuard labels, then native issue-type names', () => {
    // 1. Property takes precedence over conflicting labels and standard native issue types.
    expect(
      resolveGovernedIssueType({
        issueRole: 'EHR_BUILD_CHANGE',
        labels: ['clinguard-capa'],
        issueType: 'Task',
      })
    ).toBe('EHR Build Change');
    expect(
      resolveGovernedIssueType({
        issueRole: 'MAJOR_CAPA',
        labels: [],
        issueType: 'Bug',
      })
    ).toBe('Major CAPA');
    expect(
      resolveGovernedIssueType({
        issueRole: 'PROTOCOL_DEVIATION',
        labels: [],
        issueType: 'Task',
      })
    ).toBe('Protocol Deviation');

    // 2. ClinGuard labels resolve role when `clinguard.issueRole` is absent.
    expect(
      resolveGovernedIssueType({
        issueRole: null,
        labels: ['urgent', 'clinguard-capa'],
        issueType: 'Task',
      })
    ).toBe('Major CAPA');
    expect(
      resolveGovernedIssueType({
        issueRole: undefined,
        labels: ['clinguard-ehr-change'],
        issueType: 'Bug',
      })
    ).toBe('EHR Build Change');

    // 3. Native issue-type name acts as final fallback.
    expect(
      resolveGovernedIssueType({
        issueRole: null,
        labels: [],
        issueType: 'Major CAPA',
      })
    ).toBe('Major CAPA');

    // 4. Untracked standard issue (even with `clinguard-tracked` but no role) remains unsupported.
    expect(
      resolveGovernedIssueType({
        issueRole: null,
        labels: ['clinguard-tracked'],
        issueType: 'Task',
      })
    ).toBeNull();
  });

  // Fallback `Task`/`Bug` items stamped with `clinguard.issueRole` or labels enforce canonical Meaning of Signature rules.
  it('enforces canonical Meaning of Signature transitions on fallback Task issues resolved via clinguard.issueRole or labels', () => {
    const taskAsCapaReviewed = evaluateSigningEligibility({
      issueType: 'Task',
      issueRole: 'MAJOR_CAPA',
      labels: ['clinguard-tracked'],
      meaningOfSignature: 'Reviewed',
      signerAccountId: 'qa-1',
      signerRoles: ['QA Reviewer'],
      reporterAccountId: 'system-1',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      priorIssueEntries: [],
      latestSupCapaClosedSeqNo: null,
      demoSodOverride: false,
    });
    expect(taskAsCapaReviewed).toMatchObject({ allowed: true, resolvedRole: 'QA Reviewer' });

    const taskAsEhrDisallowedCapaClosed = evaluateSigningEligibility({
      issueType: 'Task',
      issueRole: null,
      labels: ['clinguard-ehr-change'],
      meaningOfSignature: 'CAPA Closed',
      signerAccountId: 'lead-1',
      signerRoles: ['PI / Change Lead'],
      reporterAccountId: 'system-1',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      priorIssueEntries: [
        {
          seqNo: 1,
          meaningOfSignature: 'Reviewed',
          signerAccountId: 'qa-1',
          signedAtUtc: '2026-12-07T09:00:00.000Z',
        },
      ],
      latestSupCapaClosedSeqNo: null,
      demoSodOverride: false,
    });
    expect(taskAsEhrDisallowedCapaClosed).toMatchObject({
      allowed: false,
      code: 'DISALLOWED_MEANING_FOR_ISSUE_TYPE',
    });

    const untrackedTask = evaluateSigningEligibility({
      issueType: 'Task',
      issueRole: null,
      labels: [],
      meaningOfSignature: 'Reviewed',
      signerAccountId: 'qa-1',
      signerRoles: ['QA Reviewer'],
      reporterAccountId: 'system-1',
      quarantined: false,
      tstFailed: false,
      promotionBlocked: false,
      priorIssueEntries: [],
      latestSupCapaClosedSeqNo: null,
      demoSodOverride: false,
    });
    expect(untrackedTask).toMatchObject({
      allowed: false,
      code: 'UNSUPPORTED_ISSUE_TYPE',
    });
  });
});

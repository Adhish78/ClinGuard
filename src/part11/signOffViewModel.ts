/**
 * Pure presentation projection for `jira:issuePanel` Sign-Off workflow
 * (vertical step cards, `ProgressBar`, legacy `ProgressTracker` stages, and
 * SoD / Demo SoD Override badges).
 *
 * Architecture & Callers:
 * - Decouples Sign-Off workflow stage semantics (ADR-0004) from resolver
 *   data-fetching so stage gating can be unit-tested cleanly.
 * - `issuePanelResolver.ts`: calls `buildSignOffViewModel` when hydrating the
 *   issue panel Sign-Off state.
 */
import type { MeaningOfSignature } from './ledgerCrypto';
import type { Part11SupportedIssueType } from './signingPolicy';

// -----------------------------------------------------------------------------
// ProgressTracker, Vertical Step Cards & SoD Badge Types
// -----------------------------------------------------------------------------

/** Stage states preserved on `viewModel.stages` for backwards compatibility. */
export type TrackerStageStatus = 'unvisited' | 'visited' | 'current' | 'disabled';

/** Single step descriptor preserved on `viewModel.stages`. */
export interface SignOffTrackerStage {
  readonly id: string;
  readonly label: string;
  readonly percentageComplete: number;
  readonly status: TrackerStageStatus;
}

/** Visual status for a vertical workflow step card in `issue-panel.jsx`. */
export type WorkflowStepStatus = 'passed' | 'signed' | 'current' | 'waiting' | 'blocked';

/** Lozenge appearances used by workflow summary and step status pills. */
export type WorkflowBadgeAppearance = 'success' | 'inprogress' | 'default' | 'removed' | 'moved';

/** Cycle-fresh signer metadata attached to completed Electronic Signature steps. */
export interface SignOffSignerSummary {
  readonly signerDisplayName: string;
  readonly signerRole: string;
  readonly signedAtUtc: string;
  readonly sodOverride: boolean;
}

/** Presentation descriptor for a single vertical step card in Electronic Signature Workflow. */
export interface SignOffWorkflowStep {
  readonly id: 'clean-gate' | 'reviewed' | 'final-signoff';
  readonly eyebrow: string;
  readonly title: string;
  readonly status: WorkflowStepStatus;
  readonly badgeLabel: string;
  readonly badgeAppearance: WorkflowBadgeAppearance;
  readonly description: string;
  readonly signerSummary: SignOffSignerSummary | null;
  readonly actionMeaning: MeaningOfSignature | null;
}

/** Evaluated gate and ledger state inputs passed by `issuePanelResolver.ts`. */
export interface SignOffViewModelInput {
  readonly issueType: Part11SupportedIssueType | null;
  readonly quarantined: boolean;
  readonly tstFailed: boolean;
  readonly promotionBlocked: boolean;
  readonly hasFreshReviewed: boolean;
  readonly hasFinalApproval: boolean;
  readonly demoSodOverrideEnabled: boolean;
  readonly sodOverrideCountOnIssue: number;
  readonly reviewedSigner?: SignOffSignerSummary | null;
  readonly finalSigner?: SignOffSignerSummary | null;
}

/** Presentation payload driving Sign-Off step cards, `ProgressBar`, and SoD warning banners. */
export interface SignOffViewModel {
  readonly stages: readonly SignOffTrackerStage[];
  readonly workflowSummaryLabel: string;
  readonly workflowSummaryAppearance: WorkflowBadgeAppearance;
  readonly progressValue: number;
  readonly progressAppearance: 'default' | 'success';
  readonly workflowSteps: readonly SignOffWorkflowStep[];
  readonly nextStepMeaning: MeaningOfSignature | null;
  readonly nextStepButtonLabel: string | null;
  readonly workflowComplete: boolean;
  readonly sodBadgeLabel: string;
  readonly sodBadgeAppearance: 'success' | 'moved';
  readonly sodWarningTitle: string | null;
  readonly sodWarningText: string | null;
}

// -----------------------------------------------------------------------------
// View Model Builder
// -----------------------------------------------------------------------------

/**
 * Projects live gate flags and cycle-fresh signature state into ordered vertical
 * workflow step cards, `ProgressBar` metrics, legacy `stages`, primary next-step
 * Sign CTA metadata, and explicit Single-User Demo Mode / Strict Two-Person Approval badges.
 */
export function buildSignOffViewModel(input: SignOffViewModelInput): SignOffViewModel {
  const isProtocolDeviation = input.issueType === 'Protocol Deviation';
  const isEhrChange = input.issueType === 'EHR Build Change';

  // Final tracker stage label depends on the governed Jira issue workflow.
  const finalLabel = isEhrChange
    ? 'Approved for Prod Release (EHR)'
    : isProtocolDeviation
      ? 'CAPA Escalation / Complete'
      : 'Approved & Closed (CAPA Closed)';

  const ehrGateBlocked = isEhrChange && (input.tstFailed || input.promotionBlocked);
  const gateBlocked = input.quarantined || input.tstFailed || input.promotionBlocked;

  // Stage 1 & Stage 2: Quarantine blocks normal Reviewed progression until cleared.
  const cleanStageStatus: TrackerStageStatus = input.quarantined ? 'current' : 'visited';
  const reviewedStageStatus: TrackerStageStatus = input.quarantined
    ? 'disabled'
    : input.hasFreshReviewed
      ? 'visited'
      : 'current';

  // Stage 3: Protocol Deviations stop after Reviewed; CAPA / EHR require unblocked gate + fresh Reviewed.
  let finalStageStatus: TrackerStageStatus = 'unvisited';
  if (isProtocolDeviation) {
    finalStageStatus = input.hasFreshReviewed ? 'visited' : 'disabled';
  } else if (gateBlocked) {
    finalStageStatus = 'disabled';
  } else if (input.hasFinalApproval) {
    finalStageStatus = 'visited';
  } else if (input.hasFreshReviewed) {
    finalStageStatus = 'current';
  }

  const stages: SignOffTrackerStage[] = [
    {
      id: 'clean-gate',
      label: input.quarantined ? 'Patient-Data Lock Active' : 'Privacy Check Ready',
      percentageComplete: input.quarantined ? 0 : 100,
      status: cleanStageStatus,
    },
    {
      id: 'reviewed',
      label: 'Reviewed',
      percentageComplete: input.hasFreshReviewed ? 100 : 0,
      status: reviewedStageStatus,
    },
    {
      id: 'final-signoff',
      label: finalLabel,
      percentageComplete: input.hasFinalApproval ? 100 : 0,
      status: finalStageStatus,
    },
  ];

  // Determine the single primary next-step Sign CTA (omitted while locked or once workflow completes).
  let nextStepMeaning: MeaningOfSignature | null = null;
  let nextStepButtonLabel: string | null = null;
  let workflowComplete = false;

  if (input.issueType && !input.quarantined) {
    if (isProtocolDeviation) {
      if (input.hasFreshReviewed) {
        workflowComplete = true;
      } else {
        nextStepMeaning = 'Reviewed';
        nextStepButtonLabel = 'Sign Step 1: Reviewed';
      }
    } else if (input.hasFinalApproval) {
      workflowComplete = true;
    } else if (!input.hasFreshReviewed) {
      nextStepMeaning = 'Reviewed';
      nextStepButtonLabel = 'Sign Step 1: Reviewed';
    } else if (isEhrChange) {
      nextStepMeaning = 'Approved for Prod EHR';
      nextStepButtonLabel = 'Sign Step 2: Approved for Prod Release';
    } else {
      nextStepMeaning = 'CAPA Closed';
      nextStepButtonLabel = 'Sign Step 2: Approved & Closed';
    }
  }

  // Progress bar & header summary pill.
  const totalSignatures = isProtocolDeviation ? 1 : 2;
  const signedCount = input.quarantined
    ? 0
    : (input.hasFreshReviewed ? 1 : 0) + (!isProtocolDeviation && input.hasFinalApproval ? 1 : 0);
  const progressValue = Math.min(1, Math.max(0, signedCount / totalSignatures));
  const progressAppearance: 'default' | 'success' = workflowComplete ? 'success' : 'default';

  let workflowSummaryLabel: string;
  let workflowSummaryAppearance: WorkflowBadgeAppearance;
  if (input.quarantined) {
    workflowSummaryLabel = 'Locked';
    workflowSummaryAppearance = 'removed';
  } else if (workflowComplete) {
    workflowSummaryLabel = `Complete · ${totalSignatures} of ${totalSignatures} signed`;
    workflowSummaryAppearance = 'success';
  } else if (ehrGateBlocked && input.hasFreshReviewed) {
    workflowSummaryLabel = `Blocked · ${signedCount} of ${totalSignatures} signed`;
    workflowSummaryAppearance = 'moved';
  } else {
    workflowSummaryLabel = `${signedCount} of ${totalSignatures} signed`;
    workflowSummaryAppearance = signedCount > 0 ? 'inprogress' : 'default';
  }

  // Build plain-English vertical step card descriptors.
  const cleanStep: SignOffWorkflowStep = input.quarantined
    ? {
        id: 'clean-gate',
        eyebrow: 'PRE-CHECK',
        title: 'Patient-Data Lock Active',
        status: 'blocked',
        badgeLabel: 'Locked',
        badgeAppearance: 'removed',
        description:
          'Potential patient identifiers (PHI) were detected. Clean up the ticket and unlock it above before signing.',
        signerSummary: null,
        actionMeaning: null,
      }
    : {
        id: 'clean-gate',
        eyebrow: 'PRE-CHECK',
        title: 'Privacy Scan',
        status: 'passed',
        badgeLabel: 'Passed',
        badgeAppearance: 'success',
        description: 'No patient identifiers (PHI) detected in scanned fields or comments.',
        signerSummary: null,
        actionMeaning: null,
      };

  const reviewedEyebrow = isProtocolDeviation ? 'STEP 1 OF 1' : 'STEP 1 OF 2';
  const reviewedStep: SignOffWorkflowStep = input.quarantined
    ? {
        id: 'reviewed',
        eyebrow: reviewedEyebrow,
        title: 'Reviewed',
        status: 'blocked',
        badgeLabel: 'Blocked',
        badgeAppearance: 'default',
        description: 'Clear Patient-Data Lock above before Step 1 can be signed.',
        signerSummary: null,
        actionMeaning: 'Reviewed',
      }
    : input.hasFreshReviewed
      ? {
          id: 'reviewed',
          eyebrow: reviewedEyebrow,
          title: 'Reviewed',
          status: 'signed',
          badgeLabel: 'Signed',
          badgeAppearance: 'success',
          description: input.reviewedSigner ? '' : 'Cycle-fresh Electronic Signature recorded.',
          signerSummary: input.reviewedSigner ?? null,
          actionMeaning: 'Reviewed',
        }
      : {
          id: 'reviewed',
          eyebrow: reviewedEyebrow,
          title: 'Reviewed',
          status: 'current',
          badgeLabel: 'Next Step',
          badgeAppearance: 'inprogress',
          description: 'Required role: QA Reviewer or CRC / Analyst',
          signerSummary: null,
          actionMeaning: 'Reviewed',
        };

  let finalStep: SignOffWorkflowStep;
  if (isProtocolDeviation) {
    finalStep = input.quarantined
      ? {
          id: 'final-signoff',
          eyebrow: 'OUTCOME',
          title: 'CAPA Escalation / Complete',
          status: 'blocked',
          badgeLabel: 'Blocked',
          badgeAppearance: 'default',
          description: 'Clear Patient-Data Lock and complete Step 1 review first.',
          signerSummary: null,
          actionMeaning: null,
        }
      : input.hasFreshReviewed
        ? {
            id: 'final-signoff',
            eyebrow: 'OUTCOME',
            title: 'CAPA Escalation / Complete',
            status: 'passed',
            badgeLabel: 'Complete',
            badgeAppearance: 'success',
            description: 'No second Electronic Signature is required for Protocol Deviations.',
            signerSummary: null,
            actionMeaning: null,
          }
        : {
            id: 'final-signoff',
            eyebrow: 'OUTCOME',
            title: 'CAPA Escalation / Complete',
            status: 'waiting',
            badgeLabel: 'Waiting',
            badgeAppearance: 'default',
            description: 'Completes automatically once Step 1 (Reviewed) is signed.',
            signerSummary: null,
            actionMeaning: null,
          };
  } else {
    const finalTitle = isEhrChange ? 'Approved for Prod Release' : 'Approved & Closed';
    const finalActionMeaning: MeaningOfSignature = isEhrChange
      ? 'Approved for Prod EHR'
      : 'CAPA Closed';
    const sodHint = input.demoSodOverrideEnabled
      ? ' (self-approval allowed in Demo Mode)'
      : ' (must differ from Step 1 signer and reporter)';
    const roleHint = `Required role: PI / Change Lead${sodHint}`;
    const activeEhrFlags = [
      input.tstFailed ? 'tst-failed' : null,
      input.promotionBlocked ? 'promotion-blocked' : null,
    ]
      .filter(Boolean)
      .join(', ');

    if (input.quarantined) {
      finalStep = {
        id: 'final-signoff',
        eyebrow: 'STEP 2 OF 2',
        title: finalTitle,
        status: 'blocked',
        badgeLabel: 'Blocked',
        badgeAppearance: 'default',
        description: 'Clear Patient-Data Lock before signing Step 2.',
        signerSummary: null,
        actionMeaning: finalActionMeaning,
      };
    } else if (ehrGateBlocked) {
      finalStep = {
        id: 'final-signoff',
        eyebrow: 'STEP 2 OF 2',
        title: finalTitle,
        status: 'blocked',
        badgeLabel: 'Gate Blocked',
        badgeAppearance: 'moved',
        description: `Blocked by EHR validation gate (${activeEhrFlags}). Resolve gate checks before production release approval.`,
        signerSummary: null,
        actionMeaning: finalActionMeaning,
      };
    } else if (input.hasFinalApproval) {
      finalStep = {
        id: 'final-signoff',
        eyebrow: 'STEP 2 OF 2',
        title: finalTitle,
        status: 'signed',
        badgeLabel: 'Signed',
        badgeAppearance: 'success',
        description: input.finalSigner ? '' : 'Cycle-fresh final Electronic Signature recorded.',
        signerSummary: input.finalSigner ?? null,
        actionMeaning: finalActionMeaning,
      };
    } else if (input.hasFreshReviewed) {
      finalStep = {
        id: 'final-signoff',
        eyebrow: 'STEP 2 OF 2',
        title: finalTitle,
        status: 'current',
        badgeLabel: 'Next Step',
        badgeAppearance: 'inprogress',
        description: roleHint,
        signerSummary: null,
        actionMeaning: finalActionMeaning,
      };
    } else {
      finalStep = {
        id: 'final-signoff',
        eyebrow: 'STEP 2 OF 2',
        title: finalTitle,
        status: 'waiting',
        badgeLabel: 'Waiting',
        badgeAppearance: 'default',
        description: `Requires Step 1 (Reviewed) signature first. ${roleHint}`,
        signerSummary: null,
        actionMeaning: finalActionMeaning,
      };
    }
  }

  const workflowSteps: SignOffWorkflowStep[] = [cleanStep, reviewedStep, finalStep];

  // Surface a visible warning whenever Single-User Demo Mode is active or historically stamped on this issue.
  const hasOverride = input.demoSodOverrideEnabled || input.sodOverrideCountOnIssue > 0;
  const sodBadgeLabel = input.demoSodOverrideEnabled
    ? 'Single-User Demo Mode (Allows Self-Approval)'
    : input.sodOverrideCountOnIssue > 0
      ? `Strict Two-Person Approval (21 CFR Part 11 SoD) — ${input.sodOverrideCountOnIssue} override row(s)`
      : 'Strict Two-Person Approval (21 CFR Part 11 SoD)';

  const sodWarningTitle = input.demoSodOverrideEnabled
    ? 'Single-User Demo Mode (Allows Self-Approval)'
    : input.sodOverrideCountOnIssue > 0
      ? 'Prior Single-User Demo Override Recorded'
      : null;

  const sodWarningText = input.demoSodOverrideEnabled
    ? 'Single-User Demo Mode is active (self-approval records sod_override = 1). Switch to Strict Two-Person Approval (21 CFR Part 11 SoD) in Settings for production dual-signer separation.'
    : input.sodOverrideCountOnIssue > 0
      ? `${input.sodOverrideCountOnIssue} signature(s) on this issue were recorded under Single-User Demo Mode (sod_override = 1). Strict Two-Person Approval (21 CFR Part 11 SoD) is now enforced for new signatures.`
      : null;

  return {
    stages,
    workflowSummaryLabel,
    workflowSummaryAppearance,
    progressValue,
    progressAppearance,
    workflowSteps,
    nextStepMeaning,
    nextStepButtonLabel,
    workflowComplete,
    sodBadgeLabel,
    sodBadgeAppearance: hasOverride ? 'moved' : 'success',
    sodWarningTitle,
    sodWarningText,
  };
}

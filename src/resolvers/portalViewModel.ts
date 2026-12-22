/**
 * Closed-DTO read-only view-model projection for `jiraServiceManagement:portalRequestDetailPanel`.
 *
 * Architecture & Callers:
 * - Pure projection module with zero Forge SDK imports so both `portalPanelResolver.ts`
 *   (runtime) and unit/integration tests can evaluate portal release-hold rules deterministically.
 * - Strictly surfaces allowlisted `TST` / `SUP` **EHR Build Validation** states and
 *   21 CFR Part 11 release-hold status (`Approved for Prod EHR` vs `promotion-blocked` /
 *   `tst-failed`) without exposing internal **Major CAPA** keys, **Quarantine** flags,
 *   arbitrary issue labels, or PHI.
 */

// -----------------------------------------------------------------------------
// Portal View-Model Types
// -----------------------------------------------------------------------------

/** Tri-state verification outcome for non-production `TST` and staging `SUP` EHR validation runs. */
export type PortalEhrCheckStatus = 'PASSED' | 'FAILED' | 'NOT_RUN';

/** Precedence-ordered release-gate state rendered on the JSM portal request panel. */
export type PortalHoldState =
  | 'PROMOTION_BLOCKED'
  | 'TST_FAILED'
  | 'APPROVED_FOR_PROD_EHR'
  | 'AWAITING_PROD_SIGNOFF';

/** `@forge/react` `SectionMessage` appearance values mapped to each `PortalHoldState`. */
export type PortalSectionAppearance = 'error' | 'warning' | 'success' | 'information';

/** `@forge/react` `Lozenge` appearance values mapped to validation and hold statuses. */
export type PortalLozengeAppearance = 'removed' | 'moved' | 'success' | 'inprogress' | 'default';

/** Allowlisted backend inputs collected by `portalPanelResolver.ts` for portal projection. */
export interface PortalReleaseStatusInput {
  readonly issueKey: string;
  readonly changeId: string | null;
  readonly labels: readonly string[];
  readonly tstStatus: PortalEhrCheckStatus;
  readonly supStatus: PortalEhrCheckStatus;
  readonly activeSupCapaKey: string | null;
  readonly approvedForProdAtUtc: string | null;
  readonly latestValidationAtUtc: string | null;
}

/**
 * Closed, read-only DTO returned to `src/frontend/portal-panel.jsx`.
 *
 * Notice that `activeSupCapaKey` and raw `labels` are intentionally excluded from this DTO
 * so internal QA/CAPA tracking keys and quarantine metadata never cross into the JSM portal.
 */
export interface PortalReleaseStatusDto {
  readonly issueKey: string;
  readonly changeId: string | null;
  readonly tstStatus: PortalEhrCheckStatus;
  readonly supStatus: PortalEhrCheckStatus;
  readonly tstStatusLabel: string;
  readonly supStatusLabel: string;
  readonly tstFailed: boolean;
  readonly promotionBlocked: boolean;
  readonly approvedForProdEhr: boolean;
  readonly holdState: PortalHoldState;
  readonly holdLabel: string;
  readonly holdLozengeAppearance: PortalLozengeAppearance;
  readonly tstLozengeAppearance: PortalLozengeAppearance;
  readonly supLozengeAppearance: PortalLozengeAppearance;
  readonly sectionAppearance: PortalSectionAppearance;
  readonly sectionTitle: string;
  readonly summaryText: string;
  readonly approvedForProdAtUtc: string | null;
  readonly latestValidationAtUtc: string | null;
}

// -----------------------------------------------------------------------------
// Status & Release-Hold Projection
// -----------------------------------------------------------------------------

const EHR_STATUS_UI: Record<
  PortalEhrCheckStatus,
  { readonly label: string; readonly appearance: PortalLozengeAppearance }
> = {
  PASSED: { label: 'Passed', appearance: 'success' },
  FAILED: { label: 'Failed', appearance: 'removed' },
  NOT_RUN: { label: 'Not Run', appearance: 'default' },
};

/** Selects plain-English `PROMOTION_BLOCKED` guidance without leaking CAPA keys or raw slugs. */
function buildPromotionBlockedSummary(supStatus: PortalEhrCheckStatus): string {
  if (supStatus === 'PASSED') {
    return 'Latest Staging Check (SUP) passed, but Production Release remains blocked until the linked investigation receives final 21 CFR Part 11 approval (CAPA Closed).';
  }
  if (supStatus === 'FAILED') {
    return 'Staging Check (SUP) failed. Production Release is blocked until the linked investigation is resolved and receives final 21 CFR Part 11 approval (CAPA Closed).';
  }
  return 'Production Release is currently blocked until Staging Check (SUP) passes and any linked investigation receives final 21 CFR Part 11 approval (CAPA Closed).';
}

/**
 * Projects strictly allowlisted `TST`/`SUP` validation and Part 11 release-hold status
 * for JSM portal display. Never copies arbitrary labels, quarantine state, or internal keys.
 *
 * Precedence order (fail-closed):
 * 1. `PROMOTION_BLOCKED` (`promotion-blocked` label or unclosed `SUP` **Major CAPA**).
 * 2. `TST_FAILED` (`tst-failed` label or latest `TST` run `FAILED`).
 * 3. `APPROVED_FOR_PROD_EHR` (no active hold and recorded `Approved for Prod EHR` signature).
 * 4. `AWAITING_PROD_SIGNOFF` (default pending state before Part 11 approval).
 */
export function buildPortalReleaseStatus(
  input: PortalReleaseStatusInput
): PortalReleaseStatusDto {
  // 1. Normalize Jira labels to lowercase and derive boolean gate flags from labels + SQL/ledger truth.
  const labelSet = new Set(input.labels.map((l) => l.trim().toLowerCase()));
  const tstFailed = labelSet.has('tst-failed') || input.tstStatus === 'FAILED';
  const promotionBlocked =
    labelSet.has('promotion-blocked') || Boolean(input.activeSupCapaKey?.trim());

  // Production approval is suppressed whenever an active TST or SUP blocking condition exists.
  const approvedForProdEhr =
    !promotionBlocked && !tstFailed && Boolean(input.approvedForProdAtUtc?.trim());

  // 2. Select UI copy, SectionMessage severity, and Lozenge tones strictly by precedence.
  let holdState: PortalHoldState;
  let holdLabel: string;
  let holdLozengeAppearance: PortalLozengeAppearance;
  let sectionAppearance: PortalSectionAppearance;
  let summaryText: string;

  if (promotionBlocked) {
    holdState = 'PROMOTION_BLOCKED';
    holdLabel = 'Blocked (Promotion Blocked)';
    holdLozengeAppearance = 'removed';
    sectionAppearance = 'error';
    summaryText = buildPromotionBlockedSummary(input.supStatus);
  } else if (tstFailed) {
    holdState = 'TST_FAILED';
    holdLabel = 'Test Warning (TST Failed)';
    holdLozengeAppearance = 'moved';
    sectionAppearance = 'warning';
    summaryText =
      'Non-production Test Check (TST) failed. Resolve build defects and re-run Test Check (TST) before staging promotion.';
  } else if (approvedForProdEhr) {
    holdState = 'APPROVED_FOR_PROD_EHR';
    holdLabel = 'Approved for Production (Prod EHR)';
    holdLozengeAppearance = 'success';
    sectionAppearance = 'success';
    summaryText =
      'All required EHR Build Validation checks passed and 21 CFR Part 11 approval (Approved for Prod EHR) is recorded.';
  } else {
    holdState = 'AWAITING_PROD_SIGNOFF';
    holdLabel = 'Awaiting Approval (Part 11 Sign-Off)';
    holdLozengeAppearance = 'inprogress';
    sectionAppearance = 'information';
    summaryText =
      'No active release hold. Production Release requires 21 CFR Part 11 approval (Approved for Prod EHR) before deployment.';
  }

  // 3. Return the closed DTO, nulling `approvedForProdAtUtc` if an active hold invalidated prior approval.
  const tstUi = EHR_STATUS_UI[input.tstStatus];
  const supUi = EHR_STATUS_UI[input.supStatus];

  return {
    issueKey: input.issueKey,
    changeId: input.changeId,
    tstStatus: input.tstStatus,
    supStatus: input.supStatus,
    tstStatusLabel: tstUi.label,
    supStatusLabel: supUi.label,
    tstFailed,
    promotionBlocked,
    approvedForProdEhr,
    holdState,
    holdLabel,
    holdLozengeAppearance,
    tstLozengeAppearance: tstUi.appearance,
    supLozengeAppearance: supUi.appearance,
    sectionAppearance,
    sectionTitle: holdLabel,
    summaryText,
    approvedForProdAtUtc: approvedForProdEhr ? input.approvedForProdAtUtc : null,
    latestValidationAtUtc: input.latestValidationAtUtc,
  };
}

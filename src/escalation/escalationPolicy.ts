/**
 * Pure deterministic CAPA escalation policy, 30-day window evaluation,
 * escalation key derivation, and Controlled SOP category fallback resolution.
 *
 * Architecture & Callers:
 * - Zero-I/O domain policy module shared across backend consumers, repositories,
 *   UI resolvers, Rovo actions, and the admin frontend.
 * - `escalationConsumer.ts` invokes `evaluateDeviationEscalation` and
 *   `evaluateEhrValidationGate` to decide whether to open, consolidate, or hold a **Major CAPA**.
 * - `deviationEventsRepo.ts`, `jiraEscalationClient.ts`, `slaMonitor.ts`, and
 *   `sopMappingStore.ts` share its normalization, key/JQL-label builders, and SOP fallbacks.
 * - `rovoDomain.ts`, `checkSiteThresholdAction.ts`, `classifyDeviationAction.ts`,
 *   `generateNtfDraftAction.ts`, `verifyPart11ChainAction.ts`, `issuePanelResolver.ts`,
 *   `portalPanelResolver.ts`, and `admin-page.jsx` reuse its string/category normalizers.
 */
import { createHash } from 'node:crypto';
import { normalizeCategoryKey, normalizeNonEmptyString } from './categoryNormalization';

// -----------------------------------------------------------------------------
// Policy Types & Constants
// -----------------------------------------------------------------------------

/** Canonical severity classification for clinical **Deviation Events** and **Protocol Deviations**. */
export type ClinicalDeviationSeverity = 'MINOR_DEVIATION' | 'IRB_REPORTABLE';

/** Origin system for ingested or manually logged deviation records. */
export type DeviationSourceSystem = 'EDC' | 'JIRA' | 'EHR';

/** Minimal de-identified **Deviation Event** shape evaluated during 3-in-30 threshold checks. */
export interface DeviationEventCandidate {
  readonly id: string;
  readonly sourceSystem: DeviationSourceSystem;
  readonly externalRecordId: string;
  readonly trialId: string | null;
  readonly siteCode: string | null;
  readonly severity: string;
  readonly deviationCategory: string;
  readonly occurredAt: string;
  readonly jiraIssueKey?: string | null;
  readonly escalatedCapaKey: string | null;
  readonly quarantined: boolean;
}

/** Reference to a versioned Confluence **Controlled SOP** governing a **Major CAPA**. */
export interface ControlledSopRef {
  readonly sopCode: string;
  readonly sopVersion: string;
  readonly title: string;
  readonly pageId: string;
  readonly relativeUrl: string;
}

/** Map of normalized `UPPER_SNAKE_CASE` deviation categories to **Controlled SOP** references. */
export type SopCategoryMappings = Record<string, ControlledSopRef>;

/** Number of unescalated **Minor Deviations** within 30 days required to trigger a **Major CAPA**. */
export const MINOR_THRESHOLD_COUNT = 3;

/** Rolling lookback window (in days) for grouping **Minor Deviations** by `(trialId, siteCode)`. */
export const TRAILING_WINDOW_DAYS = 30;

/** SLA target (in hours) for a **Major CAPA** triggered by the 3-in-30 **Minor Deviation** rule. */
export const MINOR_CAPA_SLA_HOURS = 72;

/** SLA target (in hours) for a **Major CAPA** triggered by an immediate **IRB-Reportable Deviation**. */
export const IRB_CAPA_SLA_HOURS = 24;

/** SLA target (in hours) for a **Major CAPA** triggered by a staging (`SUP`) **EHR Build Validation** failure. */
export const EHR_CAPA_SLA_HOURS = 24;

/** Default **Controlled SOP** used whenever a category has no explicit override mapping. */
export const DEFAULT_SOP_FALLBACK: ControlledSopRef = {
  sopCode: 'SOP-GCP-04',
  sopVersion: 'v3.2',
  title: 'Controlled SOP: GCP Protocol Deviation & CAPA Management',
  pageId: 'sop-gcp-04',
  relativeUrl: '/wiki/spaces/CLIN/pages/sop-gcp-04',
};

/** Built-in category-to-**Controlled SOP** mapping table merged beneath admin KVS overrides. */
export const DEFAULT_SOP_CATEGORY_MAPPINGS: SopCategoryMappings = {
  OUT_OF_WINDOW_VISIT: DEFAULT_SOP_FALLBACK,
  DELAYED_LAB_SHIPMENT: DEFAULT_SOP_FALLBACK,
  INFORMED_CONSENT_MISSING: {
    sopCode: 'SOP-IRB-01',
    sopVersion: 'v2.0',
    title: 'Controlled SOP: Immediate IRB Safety & Consent Reporting',
    pageId: 'sop-irb-01',
    relativeUrl: '/wiki/spaces/CLIN/pages/sop-irb-01',
  },
  EHR_SUP_FAILURE: {
    sopCode: 'SOP-EHR-02',
    sopVersion: 'v1.4',
    title: 'Controlled SOP: Non-Prod EHR Build Validation & Release Hold',
    pageId: 'sop-ehr-02',
    relativeUrl: '/wiki/spaces/CLIN/pages/sop-ehr-02',
  },
};

// -----------------------------------------------------------------------------
// Normalization & Escalation Key Helpers
// -----------------------------------------------------------------------------

// Re-export pure normalizers so backend policy callers retain a single import module.
export { normalizeNonEmptyString, normalizeCategoryKey };

/**
 * Normalizes clinical deviation severities from EDC payloads or Jira custom fields
 * into the canonical `MINOR_DEVIATION` | `IRB_REPORTABLE` union, returning `null`
 * for non-clinical records (such as EHR build validations).
 */
export function normalizeDeviationSeverity(rawSeverity: unknown): ClinicalDeviationSeverity | null {
  const normalized = normalizeCategoryKey(rawSeverity);
  if (!normalized) {
    return null;
  }
  if (
    normalized === 'MINOR_DEVIATION' ||
    normalized === 'MINOR' ||
    normalized === 'ROUTINE_MINOR'
  ) {
    return 'MINOR_DEVIATION';
  }
  if (
    normalized === 'IRB_REPORTABLE' ||
    normalized === 'IRB_REPORTABLE_DEVIATION' ||
    normalized === 'IRB'
  ) {
    return 'IRB_REPORTABLE';
  }
  return null;
}

/** Discriminated natural-key inputs used to derive idempotent **Major CAPA** escalation keys. */
export type EscalationKeyTarget =
  | {
      readonly kind: 'MINOR_THRESHOLD';
      readonly trialId: string;
      readonly siteCode: string;
    }
  | {
      readonly kind: 'IRB_REPORTABLE';
      readonly sourceSystem: DeviationSourceSystem;
      readonly externalRecordId: string;
    }
  | {
      readonly kind: 'EHR_SUP_FAILURE';
      readonly changeId: string;
    };

/**
 * Builds the canonical natural escalation key stored on `clinguard.escalationKey`
 * and used as the KVS active-CAPA pointer key to guarantee at-most-once CAPA creation.
 */
export function buildEscalationKey(target: EscalationKeyTarget): string {
  switch (target.kind) {
    case 'MINOR_THRESHOLD':
      return `trial:${target.trialId.trim()}:site:${target.siteCode.trim()}`;
    case 'IRB_REPORTABLE':
      return `irb:${target.sourceSystem}:${target.externalRecordId.trim()}`;
    case 'EHR_SUP_FAILURE':
      return `ehr:${target.changeId.trim()}`;
  }
}

/**
 * Hashes an `escalationKey` into a Jira-safe fallback label (`clinguard-esc-<16-hex>`)
 * so JQL lookups remain reliable even if Jira entity-property indexing lags.
 */
export function buildEscalationJqlLabel(escalationKey: string): string {
  const digest = createHash('sha256').update(escalationKey).digest('hex').slice(0, 16);
  return `clinguard-esc-${digest}`;
}

/** Returns the inclusive UTC lower bound (`now - 30 days`) for the trailing window check. */
export function computeTrailing30DayCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - TRAILING_WINDOW_DAYS * 24 * 60 * 60 * 1000);
}

// -----------------------------------------------------------------------------
// Minor Threshold & Clinical Deviation Escalation Policy
// -----------------------------------------------------------------------------

/** Result of evaluating the 3-in-30 **Minor Deviation** threshold for a `(trialId, siteCode)` pair. */
export type MinorThresholdEvaluation =
  | {
      readonly decision: 'SKIP_MISSING_FIELDS';
      readonly eligibleEvents: readonly DeviationEventCandidate[];
      readonly openCapaKey: null;
    }
  | {
      readonly decision: 'CONSOLIDATE_INTO_OPEN_CAPA';
      readonly eligibleEvents: readonly DeviationEventCandidate[];
      readonly openCapaKey: string;
    }
  | {
      readonly decision: 'OPEN_THRESHOLD_CAPA';
      readonly eligibleEvents: readonly DeviationEventCandidate[];
      readonly openCapaKey: null;
    }
  | {
      readonly decision: 'BELOW_THRESHOLD';
      readonly eligibleEvents: readonly DeviationEventCandidate[];
      readonly openCapaKey: null;
    };

/**
 * Evaluates whether unescalated, non-quarantined **Minor Deviations** for a
 * `(trialId, siteCode)` pair within the trailing 30-day window should consolidate
 * into an open **Major CAPA**, open a new threshold **Major CAPA** (`>= 3`), or wait.
 */
export function evaluateMinorThreshold(params: {
  readonly trialId: string | null | undefined;
  readonly siteCode: string | null | undefined;
  readonly now?: Date;
  readonly events: readonly DeviationEventCandidate[];
  readonly openCapaKey: string | null | undefined;
}): MinorThresholdEvaluation {
  // Require both Trial ID and Site Code so unrelated missing-metadata rows never coalesce.
  const trialId = normalizeNonEmptyString(params.trialId);
  const siteCode = normalizeNonEmptyString(params.siteCode);
  if (!trialId || !siteCode) {
    return {
      decision: 'SKIP_MISSING_FIELDS',
      eligibleEvents: [],
      openCapaKey: null,
    };
  }

  // Filter strictly to non-quarantined, unescalated MINOR_DEVIATION events inside the 30-day cutoff.
  const cutoffMs = computeTrailing30DayCutoff(params.now ?? new Date()).getTime();
  const eligibleEvents = params.events.filter((evt) => {
    if (evt.quarantined || evt.escalatedCapaKey !== null) {
      return false;
    }
    if (evt.trialId?.trim() !== trialId || evt.siteCode?.trim() !== siteCode) {
      return false;
    }
    if (normalizeDeviationSeverity(evt.severity) !== 'MINOR_DEVIATION') {
      return false;
    }
    const occurredMs = Date.parse(evt.occurredAt);
    return Number.isFinite(occurredMs) && occurredMs >= cutoffMs;
  });

  // Consolidate immediately if an active Major CAPA already exists for this (trialId, siteCode).
  const openCapaKey = normalizeNonEmptyString(params.openCapaKey);
  if (openCapaKey) {
    return {
      decision: 'CONSOLIDATE_INTO_OPEN_CAPA',
      eligibleEvents,
      openCapaKey,
    };
  }

  // Otherwise open a new Major CAPA once the rolling 30-day unescalated count reaches 3.
  if (eligibleEvents.length >= MINOR_THRESHOLD_COUNT) {
    return {
      decision: 'OPEN_THRESHOLD_CAPA',
      eligibleEvents,
      openCapaKey: null,
    };
  }

  return {
    decision: 'BELOW_THRESHOLD',
    eligibleEvents,
    openCapaKey: null,
  };
}

/** Discriminated action returned by `evaluateDeviationEscalation` for `escalationConsumer.ts`. */
export type DeviationEscalationDecision =
  | {
      readonly action: 'SKIP_QUARANTINED' | 'SKIP_UNSUPPORTED_SEVERITY' | 'SKIP_MISSING_FIELDS' | 'BELOW_THRESHOLD';
      readonly escalationKey: string | null;
      readonly eligibleEvents: readonly DeviationEventCandidate[];
      readonly existingCapaKey: null;
      readonly slaHours: null;
    }
  | {
      readonly action: 'ALREADY_ESCALATED';
      readonly escalationKey: string;
      readonly eligibleEvents: readonly DeviationEventCandidate[];
      readonly existingCapaKey: string;
      readonly slaHours: number;
    }
  | {
      readonly action: 'OPEN_THRESHOLD_CAPA';
      readonly escalationKey: string;
      readonly eligibleEvents: readonly DeviationEventCandidate[];
      readonly existingCapaKey: null;
      readonly slaHours: typeof MINOR_CAPA_SLA_HOURS;
    }
  | {
      readonly action: 'CONSOLIDATE_INTO_OPEN_CAPA';
      readonly escalationKey: string;
      readonly eligibleEvents: readonly DeviationEventCandidate[];
      readonly existingCapaKey: string;
      readonly slaHours: typeof MINOR_CAPA_SLA_HOURS;
    }
  | {
      readonly action: 'OPEN_IRB_CAPA';
      readonly escalationKey: string;
      readonly eligibleEvents: readonly DeviationEventCandidate[];
      readonly existingCapaKey: null;
      readonly slaHours: typeof IRB_CAPA_SLA_HOURS;
    };

/**
 * Pure escalation decision router for a single clinical **Deviation Event** or **Protocol Deviation**:
 * - Quarantined items fail closed (`SKIP_QUARANTINED`) so PHI-flagged records never escalate.
 * - **IRB-Reportable Deviations** immediately open a 24h **Major CAPA** (idempotent per record key).
 * - **Minor Deviations** delegate to `evaluateMinorThreshold` (3-in-30 rule, 72h SLA).
 */
export function evaluateDeviationEscalation(params: {
  readonly sourceSystem: DeviationSourceSystem;
  readonly externalRecordId: string;
  readonly severity: string;
  readonly trialId: string | null | undefined;
  readonly siteCode: string | null | undefined;
  readonly quarantined: boolean;
  readonly now?: Date;
  readonly eventsInWindow: readonly DeviationEventCandidate[];
  readonly openMinorCapaKey: string | null | undefined;
  readonly existingIrbCapaKey: string | null | undefined;
}): DeviationEscalationDecision {
  // Guard 1: Quarantined records never trigger CAPAs or outbound notifications.
  if (params.quarantined) {
    return {
      action: 'SKIP_QUARANTINED',
      escalationKey: null,
      eligibleEvents: [],
      existingCapaKey: null,
      slaHours: null,
    };
  }

  // Guard 2: Reject unsupported or non-clinical severity strings.
  const normalizedSeverity = normalizeDeviationSeverity(params.severity);
  if (!normalizedSeverity) {
    return {
      action: 'SKIP_UNSUPPORTED_SEVERITY',
      escalationKey: null,
      eligibleEvents: [],
      existingCapaKey: null,
      slaHours: null,
    };
  }

  // Branch A: IRB-Reportable Deviations bypass the 3-in-30 threshold and open a 24h Major CAPA immediately.
  if (normalizedSeverity === 'IRB_REPORTABLE') {
    const escalationKey = buildEscalationKey({
      kind: 'IRB_REPORTABLE',
      sourceSystem: params.sourceSystem,
      externalRecordId: params.externalRecordId,
    });

    const existingIrbCapaKey = normalizeNonEmptyString(params.existingIrbCapaKey);
    if (existingIrbCapaKey) {
      return {
        action: 'ALREADY_ESCALATED',
        escalationKey,
        eligibleEvents: [],
        existingCapaKey: existingIrbCapaKey,
        slaHours: IRB_CAPA_SLA_HOURS,
      };
    }

    return {
      action: 'OPEN_IRB_CAPA',
      escalationKey,
      eligibleEvents: [],
      existingCapaKey: null,
      slaHours: IRB_CAPA_SLA_HOURS,
    };
  }

  // Branch B: Minor Deviations require (trialId, siteCode) and follow the 3-in-30 consolidation/threshold policy.
  const minorEval = evaluateMinorThreshold({
    trialId: params.trialId,
    siteCode: params.siteCode,
    now: params.now,
    events: params.eventsInWindow,
    openCapaKey: params.openMinorCapaKey,
  });

  if (minorEval.decision === 'SKIP_MISSING_FIELDS') {
    return {
      action: 'SKIP_MISSING_FIELDS',
      escalationKey: null,
      eligibleEvents: [],
      existingCapaKey: null,
      slaHours: null,
    };
  }

  const escalationKey = buildEscalationKey({
    kind: 'MINOR_THRESHOLD',
    trialId: params.trialId!,
    siteCode: params.siteCode!,
  });

  if (minorEval.decision === 'CONSOLIDATE_INTO_OPEN_CAPA') {
    return {
      action: 'CONSOLIDATE_INTO_OPEN_CAPA',
      escalationKey,
      eligibleEvents: minorEval.eligibleEvents,
      existingCapaKey: minorEval.openCapaKey,
      slaHours: MINOR_CAPA_SLA_HOURS,
    };
  }

  if (minorEval.decision === 'OPEN_THRESHOLD_CAPA') {
    return {
      action: 'OPEN_THRESHOLD_CAPA',
      escalationKey,
      eligibleEvents: minorEval.eligibleEvents,
      existingCapaKey: null,
      slaHours: MINOR_CAPA_SLA_HOURS,
    };
  }

  return {
    action: 'BELOW_THRESHOLD',
    escalationKey,
    eligibleEvents: minorEval.eligibleEvents,
    existingCapaKey: null,
    slaHours: null,
  };
}

// -----------------------------------------------------------------------------
// Controlled SOP Lookup & HealthIT EHR Validation Gate
// -----------------------------------------------------------------------------

/**
 * Pure **Controlled SOP** lookup normalizing `deviationCategory` against `mappings`
 * and falling back to `DEFAULT_SOP_FALLBACK` (`SOP-GCP-04`) when unmapped.
 */
export function resolveControlledSop(
  deviationCategory: string | null | undefined,
  mappings: SopCategoryMappings = DEFAULT_SOP_CATEGORY_MAPPINGS
): ControlledSopRef {
  const key = normalizeCategoryKey(deviationCategory);
  if (key && mappings[key]) {
    return mappings[key];
  }
  return DEFAULT_SOP_FALLBACK;
}

/** Discriminated gate decision for `TST` and `SUP` **EHR Build Validation** events. */
export type EhrValidationGateDecision =
  | {
      readonly action: 'FLAG_TST_FAILED';
      readonly tstFailed: true;
      readonly openCapa: false;
      readonly escalationKey: null;
      readonly existingCapaKey: null;
      readonly slaHours: null;
    }
  | {
      readonly action: 'CLEAR_TST_FAILED';
      readonly tstFailed: false;
      readonly openCapa: false;
      readonly escalationKey: null;
      readonly existingCapaKey: null;
      readonly slaHours: null;
    }
  | {
      readonly action: 'OPEN_SUP_CAPA_AND_HOLD';
      readonly promotionBlocked: true;
      readonly openCapa: true;
      readonly escalationKey: string;
      readonly existingCapaKey: null;
      readonly slaHours: typeof EHR_CAPA_SLA_HOURS;
    }
  | {
      readonly action: 'HOLD_WITH_EXISTING_SUP_CAPA';
      readonly promotionBlocked: true;
      readonly openCapa: false;
      readonly escalationKey: string;
      readonly existingCapaKey: string;
      readonly slaHours: typeof EHR_CAPA_SLA_HOURS;
    }
  | {
      readonly action: 'RECORD_SUP_PASSED_HOLD_ACTIVE';
      readonly promotionBlocked: true;
      readonly openCapa: false;
      readonly escalationKey: string;
      readonly existingCapaKey: string;
      readonly slaHours: null;
    }
  | {
      readonly action: 'RECORD_SUP_PASSED_NO_HOLD';
      readonly promotionBlocked: false;
      readonly openCapa: false;
      readonly escalationKey: string;
      readonly existingCapaKey: null;
      readonly slaHours: null;
    };

/**
 * Pure deterministic gate evaluator for HealthIT `EHR Build Validation` (`TST` / `SUP`)
 * records. `TST` toggles flags without CAPA creation; `SUP FAILED` requires at most one
 * active Major CAPA per `changeId` and keeps `promotion-blocked` active across `SUP PASSED`
 * until `CAPA Closed` clears the active CAPA.
 */
export function evaluateEhrValidationGate(params: {
  readonly sourceEnv: 'TST' | 'SUP';
  readonly checkStatus: 'PASSED' | 'FAILED';
  readonly changeId: string;
  readonly activeSupCapaKey: string | null | undefined;
}): EhrValidationGateDecision {
  // TST validations only toggle the advisory `tst-failed` label and never block or open a Major CAPA.
  if (params.sourceEnv === 'TST') {
    return params.checkStatus === 'FAILED'
      ? {
          action: 'FLAG_TST_FAILED',
          tstFailed: true,
          openCapa: false,
          escalationKey: null,
          existingCapaKey: null,
          slaHours: null,
        }
      : {
          action: 'CLEAR_TST_FAILED',
          tstFailed: false,
          openCapa: false,
          escalationKey: null,
          existingCapaKey: null,
          slaHours: null,
        };
  }

  // SUP validations govern promotion holds and require at most one active Major CAPA per changeId.
  const escalationKey = buildEscalationKey({
    kind: 'EHR_SUP_FAILURE',
    changeId: params.changeId,
  });
  const activeSupCapaKey = normalizeNonEmptyString(params.activeSupCapaKey);

  if (params.checkStatus === 'FAILED') {
    // Reuse the existing active SUP Major CAPA if one is already open; otherwise open a new 24h CAPA.
    if (activeSupCapaKey) {
      return {
        action: 'HOLD_WITH_EXISTING_SUP_CAPA',
        promotionBlocked: true,
        openCapa: false,
        escalationKey,
        existingCapaKey: activeSupCapaKey,
        slaHours: EHR_CAPA_SLA_HOURS,
      };
    }

    return {
      action: 'OPEN_SUP_CAPA_AND_HOLD',
      promotionBlocked: true,
      openCapa: true,
      escalationKey,
      existingCapaKey: null,
      slaHours: EHR_CAPA_SLA_HOURS,
    };
  }

  // A subsequent SUP PASSED updates status telemetry, but cannot lift `promotion-blocked` until CAPA Closed.
  if (activeSupCapaKey) {
    return {
      action: 'RECORD_SUP_PASSED_HOLD_ACTIVE',
      promotionBlocked: true,
      openCapa: false,
      escalationKey,
      existingCapaKey: activeSupCapaKey,
      slaHours: null,
    };
  }

  return {
    action: 'RECORD_SUP_PASSED_NO_HOLD',
    promotionBlocked: false,
    openCapa: false,
    escalationKey,
    existingCapaKey: null,
    slaHours: null,
  };
}

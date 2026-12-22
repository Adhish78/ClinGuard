/**
 * Pure deterministic domain logic for ClinGuard Rovo/MCP actions.
 *
 * Architecture & Callers:
 * - Imported by `classifyDeviationAction.ts` (`classify-protocol-deviation`) and
 *   `generateNtfDraftAction.ts` (`generate-ntf-draft`), as well as unit tests
 *   in `tests/unit/rovoDomain.test.ts`.
 * - Enforces closed-enum clinical **Deviation Event** / **EHR Build Validation**
 *   classification rules and allowlist-only **Note to File (NTF)** Markdown
 *   rendering without performing I/O or guessing on ambiguous inputs.
 */
import {
  EHR_CAPA_SLA_HOURS,
  IRB_CAPA_SLA_HOURS,
  MINOR_CAPA_SLA_HOURS,
  normalizeCategoryKey,
  normalizeDeviationSeverity,
  normalizeNonEmptyString,
  type ControlledSopRef,
} from '../escalation/escalationPolicy';

// === Deviation Classification Domain ===

/**
 * Closed set of deterministic verdicts emitted by `classifyDeviationDeterministically`.
 * `CLASSIFICATION_INDETERMINATE` signals the caller (and Rovo QA Officer) to request
 * an explicit category code or human QA review rather than guessing severity.
 */
export type DeviationClassificationLabel =
  | 'Minor Deviation'
  | 'IRB-Reportable Deviation'
  | 'EHR_TST_FAILED'
  | 'EHR_SUP_FAILED'
  | 'CLASSIFICATION_INDETERMINATE';

/**
 * Structured deterministic verdict returned by the classification engine, pairing
 * CAPA escalation requirements, SLA target hours, and matched rule provenance.
 */
export interface ClassificationVerdict {
  readonly classification: DeviationClassificationLabel;
  readonly immediateCapaRequired: boolean | null;
  readonly slaHours: number | null;
  readonly sopCategoryKey: string | null;
  readonly matchedRuleCode: string;
  readonly validCategoryCodes: readonly string[];
}

/** Closed-set category codes classified as **Minor Deviation** (3-in-30 threshold eligible). */
export const MINOR_DEVIATION_CATEGORIES = [
  'OUT_OF_WINDOW_VISIT',
  'DELAYED_LAB_SHIPMENT',
  'MISSED_VITAL_SIGN',
  'MINOR_SOURCE_DOC_ERROR',
] as const;

/** Closed-set category codes classified as **IRB-Reportable Deviation** (immediate **Major CAPA**). */
export const IRB_REPORTABLE_CATEGORIES = [
  'INFORMED_CONSENT_MISSING',
  'KIT_MIXUP',
  'RANDOMIZATION_ERROR',
  'SERIOUS_ADVERSE_EVENT_UNREPORTED',
  'ELIGIBILITY_VIOLATION',
  'UNBLINDING_BREACH',
] as const;

/** Closed-set category aliases representing a test-tier (`TST`) **EHR Build Validation** failure. */
export const EHR_TST_CATEGORIES = ['EHR_TST_FAILED', 'TST_FAILED'] as const;

/** Closed-set category aliases representing a staging/support (`SUP`) **EHR Build Validation** failure. */
export const EHR_SUP_CATEGORIES = ['EHR_SUP_FAILED', 'EHR_SUP_FAILURE', 'SUP_FAILED'] as const;

/** Complete closed-set vocabulary returned on indeterminate verdicts to guide caller remediation. */
export const VALID_CLASSIFICATION_CATEGORY_CODES: readonly string[] = [
  ...MINOR_DEVIATION_CATEGORIES,
  ...IRB_REPORTABLE_CATEGORIES,
  ...EHR_TST_CATEGORIES,
  ...EHR_SUP_CATEGORIES,
];

// Precompute O(1) lookup sets for deterministic category classification.
const MINOR_CATEGORY_SET = new Set<string>(MINOR_DEVIATION_CATEGORIES);
const IRB_CATEGORY_SET = new Set<string>(IRB_REPORTABLE_CATEGORIES);
const EHR_TST_SET = new Set<string>(EHR_TST_CATEGORIES);
const EHR_SUP_SET = new Set<string>(EHR_SUP_CATEGORIES);

/**
 * Derives a canonical category code from a short de-identified summary string using
 * strict phrase patterns. Evaluated only when no explicit category code is provided.
 *
 * Rule order prioritizes higher-severity gates (`SUP` blocking failures, `TST`
 * warnings, and **IRB-Reportable Deviation** phrases) before routine minor phrases.
 */
function inferCategoryFromSummary(summary: string | null): string | null {
  if (!summary) {
    return null;
  }
  const lower = summary.toLowerCase();

  // Staging/support (`SUP`) validation failure or promotion block takes highest precedence.
  if (/\bsup\b.*\bfail|\bstaging\b.*\bfail|\bpromotion[- ]blocked\b/.test(lower)) {
    return 'EHR_SUP_FAILURE';
  }

  // Test-tier (`TST`) validation failure flags the EHR Build Change without opening a Major CAPA.
  if (/\btst\b.*\bfail/.test(lower)) {
    return 'EHR_TST_FAILED';
  }

  // Informed consent, kit mix-up, and safety/unblinding phrases map to IRB-Reportable categories.
  if (/\binformed consent\b|\bconsent missing\b/.test(lower)) {
    return 'INFORMED_CONSENT_MISSING';
  }
  if (/\bkit mix[- ]?up\b|\brandomized kit\b|\brandomization error\b/.test(lower)) {
    return 'KIT_MIXUP';
  }
  if (/\birb[- ]reportable\b|\bunblinding\b|\bserious adverse event\b/.test(lower)) {
    return 'SERIOUS_ADVERSE_EVENT_UNREPORTED';
  }

  // Routine protocol window and specimen shipment delays map to Minor Deviation categories.
  if (/\bout[- ]of[- ]window\b|\bvisit window\b/.test(lower)) {
    return 'OUT_OF_WINDOW_VISIT';
  }
  if (/\bdelayed.*lab\b|\blab shipment\b/.test(lower)) {
    return 'DELAYED_LAB_SHIPMENT';
  }
  return null;
}

/**
 * Deterministically classifies a clinical deviation or EHR build validation check
 * using closed category rules and unambiguous phrase rules—never guessing on unknown inputs.
 */
export function classifyDeviationDeterministically(params: {
  readonly deviationCategory?: string | null;
  readonly rawSeverity?: string | null;
  readonly deviationSummary?: string | null;
}): ClassificationVerdict {
  const normalizedCategory = normalizeCategoryKey(params.deviationCategory);
  const normalizedSeverity = normalizeDeviationSeverity(params.rawSeverity);
  const summaryText = normalizeNonEmptyString(params.deviationSummary);

  // Accept only known closed-set category codes; if an explicit unknown category was
  // supplied, keep it null instead of falling back to summary inference (fail closed).
  const effectiveCategory =
    normalizedCategory &&
    (MINOR_CATEGORY_SET.has(normalizedCategory) ||
      IRB_CATEGORY_SET.has(normalizedCategory) ||
      EHR_TST_SET.has(normalizedCategory) ||
      EHR_SUP_SET.has(normalizedCategory))
      ? normalizedCategory
      : normalizedCategory
        ? null
        : inferCategoryFromSummary(summaryText);

  // Gate 1: SUP EHR Build Validation failure blocks promotion and opens an immediate Major CAPA.
  if (effectiveCategory && EHR_SUP_SET.has(effectiveCategory)) {
    return {
      classification: 'EHR_SUP_FAILED',
      immediateCapaRequired: true,
      slaHours: EHR_CAPA_SLA_HOURS,
      sopCategoryKey: 'EHR_SUP_FAILURE',
      matchedRuleCode: 'EHR_SUP_BLOCKING_CAPA',
      validCategoryCodes: VALID_CLASSIFICATION_CATEGORY_CODES,
    };
  }

  // Gate 2: TST EHR Build Validation failure flags the EHR Build Change without an immediate CAPA.
  if (effectiveCategory && EHR_TST_SET.has(effectiveCategory)) {
    return {
      classification: 'EHR_TST_FAILED',
      immediateCapaRequired: false,
      slaHours: null,
      sopCategoryKey: 'EHR_SUP_FAILURE',
      matchedRuleCode: 'EHR_TST_FLAG_ONLY',
      validCategoryCodes: VALID_CLASSIFICATION_CATEGORY_CODES,
    };
  }

  // Gate 3: IRB-Reportable Deviation (by closed category or explicit severity when uncategorized).
  if (
    (effectiveCategory && IRB_CATEGORY_SET.has(effectiveCategory)) ||
    (!normalizedCategory && normalizedSeverity === 'IRB_REPORTABLE')
  ) {
    return {
      classification: 'IRB-Reportable Deviation',
      immediateCapaRequired: true,
      slaHours: IRB_CAPA_SLA_HOURS,
      sopCategoryKey: effectiveCategory ?? 'INFORMED_CONSENT_MISSING',
      matchedRuleCode: 'GCP_IRB_IMMEDIATE_CAPA',
      validCategoryCodes: VALID_CLASSIFICATION_CATEGORY_CODES,
    };
  }

  // Gate 4: Minor Deviation (subject to 3-in-30 site threshold escalation, not immediate CAPA).
  if (
    (effectiveCategory && MINOR_CATEGORY_SET.has(effectiveCategory)) ||
    (!normalizedCategory && normalizedSeverity === 'MINOR_DEVIATION')
  ) {
    return {
      classification: 'Minor Deviation',
      immediateCapaRequired: false,
      slaHours: MINOR_CAPA_SLA_HOURS,
      sopCategoryKey: effectiveCategory ?? 'OUT_OF_WINDOW_VISIT',
      matchedRuleCode: 'GCP_MINOR_THRESHOLD_3_IN_30',
      validCategoryCodes: VALID_CLASSIFICATION_CATEGORY_CODES,
    };
  }

  // Fail closed when inputs are unmapped or ambiguous rather than guessing a compliance verdict.
  return {
    classification: 'CLASSIFICATION_INDETERMINATE',
    immediateCapaRequired: null,
    slaHours: null,
    sopCategoryKey: null,
    matchedRuleCode: 'UNMAPPED_CATEGORY',
    validCategoryCodes: VALID_CLASSIFICATION_CATEGORY_CODES,
  };
}

// === Note to File (NTF) Rendering ===

/** Supported operational purposes for a generated **Note to File (NTF)** memorandum. */
export type NtfPurpose =
  | 'DEVIATION_EXPLANATION'
  | 'CAPA_ROOT_CAUSE'
  | 'SITE_CORRECTIVE_SUMMARY';

/** Closed list of allowed `ntfPurpose` enum values accepted by `generate-ntf-draft`. */
export const VALID_NTF_PURPOSES: readonly NtfPurpose[] = [
  'DEVIATION_EXPLANATION',
  'CAPA_ROOT_CAUSE',
  'SITE_CORRECTIVE_SUMMARY',
];

/**
 * Strictly allowlisted inputs for `renderNtfMarkdown`. All fields must be
 * de-identified metadata or verified **Controlled SOP** / **Electronic Signature** summaries.
 */
export interface NtfDraftRenderInput {
  readonly issueKey: string;
  readonly issueType: string;
  readonly status: string;
  readonly ntfPurpose: NtfPurpose;
  readonly trialId: string | null;
  readonly siteCode: string | null;
  readonly subjectToken: string | null;
  readonly deviationCategory: string | null;
  readonly sopRef: ControlledSopRef;
  readonly sopResolution: 'REMOTE_LINK' | 'KVS_FALLBACK';
  readonly signatureCount: number;
  readonly latestSignatureSummary: string | null;
  readonly additionalDeidentifiedContext: string | null;
}

const PURPOSE_HEADINGS: Record<NtfPurpose, string> = {
  DEVIATION_EXPLANATION: 'Protocol Deviation Explanatory Memorandum',
  CAPA_ROOT_CAUSE: 'Major CAPA Root-Cause & Remediation Memorandum',
  SITE_CORRECTIVE_SUMMARY: 'Clinical Site Corrective Action Summary',
};

/**
 * Normalizes a **Controlled SOP** locator to a relative Confluence path (never emitting an
 * external `https://` URL inside Markdown so `HIPAA_14_URL` Safe-Harbor checks stay clean).
 */
function formatSopRelativePath(relativeUrl: string): string | null {
  const trimmed = relativeUrl.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('/')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.pathname ? `${parsed.pathname}${parsed.search}${parsed.hash}` : null;
  } catch {
    return null;
  }
}

/**
 * Renders an inspection-ready Note to File (NTF) strictly from allowlisted,
 * de-identified metadata and Controlled SOP references (never raw Jira summary/description/comments).
 */
export function renderNtfMarkdown(input: NtfDraftRenderInput): string {
  const sopRelativePath = formatSopRelativePath(input.sopRef.relativeUrl);

  // Assemble deterministic Markdown sections strictly from structured allowlisted fields.
  const lines: string[] = [
    `# Note to File (NTF) — ${PURPOSE_HEADINGS[input.ntfPurpose]}`,
    '',
    '## 1. De-Identified Compliance Reference',
    `- **Work Item:** ${input.issueKey} (${input.issueType}, Status: ${input.status})`,
    `- **Trial ID:** ${input.trialId ?? 'Not specified'}`,
    `- **Site Code:** ${input.siteCode ?? 'Not specified'}`,
    `- **Subject Pseudonym Token:** ${input.subjectToken ?? 'Not applicable'}`,
    `- **Deviation Category:** ${input.deviationCategory ?? 'Not specified'}`,
    '',
    '## 2. Governing Controlled SOP',
    `- **Controlled SOP:** ${input.sopRef.sopCode} ${input.sopRef.sopVersion} — ${input.sopRef.title}`,
    ...(sopRelativePath ? [`- **Controlled SOP Link:** ${sopRelativePath}`] : []),
    `- **Resolution Source:** ${input.sopResolution}`,
    '',
    '## 3. 21 CFR Part 11 Electronic Signature Status',
    `- **Ledger Signatures Recorded:** ${input.signatureCount}`,
    `- **Latest Attestation:** ${input.latestSignatureSummary ?? 'Pending initial Electronic Signature'}`,
    '',
    '## 4. Purpose & De-Identified Operational Context',
  ];

  // Append caller-supplied context (already Safe-Harbor scrubbed) or a neutral SOP boilerplate line.
  if (input.additionalDeidentifiedContext) {
    lines.push(input.additionalDeidentifiedContext);
  } else {
    lines.push(
      `This Note to File documents de-identified operational governance for ${input.issueKey} under ${input.sopRef.sopCode} ${input.sopRef.sopVersion}.`
    );
  }

  // Close with an inspection footer; callers still run a final Safe-Harbor scrub before returning.
  lines.push(
    '',
    '---',
    '*Generated strictly from allowlisted ClinGuard metadata and verified by the 18-identifier HIPAA Safe-Harbor scrubber.*'
  );

  return lines.join('\n');
}

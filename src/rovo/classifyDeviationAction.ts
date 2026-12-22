/**
 * `classify-protocol-deviation` (`GET`) Rovo Agent & MCP action handler.
 *
 * Architecture & Callers:
 * - Exported via `src/index.ts` as `classifyDeviation` and bound in `manifest.yml`
 *   to `classifyDeviationFn` for both `clinguard-qa-officer` and `clinguard-mcp`.
 * - Enforces `context.accountId` + `BROWSE_PROJECTS` (`requireRovoAuthorizedUser`),
 *   fails closed on Safe-Harbor PHI or **Quarantine** state, classifies
 *   deterministically via `classifyDeviationDeterministically`, and resolves the
 *   governing **Controlled SOP** via `resolveControlledSopForCategory`.
 */
import { normalizeNonEmptyString } from '../escalation/escalationPolicy';
import { resolveControlledSopForCategory } from '../escalation/sopMappingStore';
import { scrubJiraPayload, scrubText } from '../privacy/safeHarborScrubber';
import { classifyDeviationDeterministically } from './rovoDomain';
import {
  errorEnvelope,
  extractIssueKeyFromPayloadOrContext,
  extractScalarField,
  isIssueQuarantinedAsUser,
  okEnvelope,
  readJiraIssueAsUser,
  requireRovoAuthorizedUser,
  resolveUserFieldMap,
  type RovoActionEnvelope,
} from './rovoEnvelope';

/** Raw input shape supplied by Rovo Agent, MCP clients, or integration tests. */
export interface ClassifyDeviationPayload {
  readonly issueKey?: unknown;
  readonly deviationCategory?: unknown;
  readonly deviationSummary?: unknown;
  readonly context?: unknown;
}

/** Deterministic classification payload returned on `OK` (and partially on indeterminate verdicts). */
export interface ClassifyDeviationData extends Record<string, unknown> {
  readonly classification: string;
  readonly immediateCapaRequired: boolean | null;
  readonly slaHours: number | null;
  readonly recommendedSopCode: string | null;
  readonly recommendedSopVersion: string | null;
  readonly matchedRuleCode: string;
  readonly issueKey: string | null;
  readonly validCategoryCodes?: readonly string[];
}

/**
 * Classifies a clinical deviation or **EHR Build Validation** signal using closed
 * domain rules without modifying Jira state or persisting records.
 */
export async function classifyDeviationAction(
  payload: ClassifyDeviationPayload | undefined,
  context: Record<string, unknown> | undefined
): Promise<RovoActionEnvelope<ClassifyDeviationData>> {
  const explicitCategory = normalizeNonEmptyString(payload?.deviationCategory);
  const explicitSummary = normalizeNonEmptyString(payload?.deviationSummary);
  const issueResolution = extractIssueKeyFromPayloadOrContext(
    payload as Record<string, unknown> | undefined,
    context
  );

  // 1. Authenticate caller and verify BROWSE_PROJECTS before validating/reading Jira issues.
  const auth = await requireRovoAuthorizedUser(context, {
    issueKey: issueResolution.valid ? issueResolution.issueKey : null,
  });
  if (!auth.ok) {
    return auth.envelope;
  }

  // 2. Reject malformed issueKey values and empty requests that carry no classification input.
  if (issueResolution.provided && !issueResolution.valid) {
    return errorEnvelope(
      'INVALID_INPUT',
      'Invalid Jira issueKey format.',
      'Provide a valid Jira issue key such as CLIN-101.'
    );
  }

  const effectiveIssueKey = issueResolution.issueKey;

  if (!effectiveIssueKey && !explicitCategory && !explicitSummary) {
    return errorEnvelope(
      'INVALID_INPUT',
      'Supply at least one of issueKey, deviationCategory, or deviationSummary.',
      'Provide a valid Jira issueKey, a closed deviationCategory code, or a de-identified deviationSummary.'
    );
  }

  // 3. Fail-closed Safe-Harbor scan on caller-supplied strings before any Jira lookup.
  if (explicitCategory) {
    const catScrub = scrubText(explicitCategory, 'deviationCategory');
    if (!catScrub.clean) {
      return errorEnvelope(
        'BLOCKED_PHI_DETECTED',
        'Potential Protected Health Information (PHI) detected in deviationCategory.',
        'Remove all patient identifiers and pass a de-identified closed category code.',
        { matchedRuleIds: catScrub.matchedRuleIds, fieldLocations: catScrub.fieldLocations }
      );
    }
  }
  if (explicitSummary) {
    const sumScrub = scrubText(explicitSummary, 'deviationSummary');
    if (!sumScrub.clean) {
      return errorEnvelope(
        'BLOCKED_PHI_DETECTED',
        'Potential Protected Health Information (PHI) detected in deviationSummary.',
        'Remove all 18 HIPAA Safe-Harbor identifiers (e.g., MRN, DOB, names, phone numbers) and retry.',
        { matchedRuleIds: sumScrub.matchedRuleIds, fieldLocations: sumScrub.fieldLocations }
      );
    }
  }

  let issueCategory: string | null = null;
  let issueSeverity: string | null = null;
  let issueSummary: string | null = null;

  // 4. When an issueKey is resolved, fetch it via api.asUser() and enforce Quarantine + Safe-Harbor gates.
  if (effectiveIssueKey) {
    const issueResult = await readJiraIssueAsUser(effectiveIssueKey);
    if (!issueResult.ok) {
      return errorEnvelope(
        'NOT_FOUND',
        `Jira issue ${effectiveIssueKey} was not found or is inaccessible.`,
        'Verify the Jira issue key and your project permissions.'
      );
    }

    const { issue } = issueResult;
    const quarantined = await isIssueQuarantinedAsUser(issue.key, issue.fields);
    if (quarantined) {
      return errorEnvelope(
        'BLOCKED_QUARANTINED',
        `Jira issue ${issue.key} is currently under QA Quarantine — PHI Flagged.`,
        'Remediate PHI on the issue and complete QA Reviewer Re-Scan & Clear Quarantine before classifying.'
      );
    }

    // Scrub issue summary and description before extracting any summary text for classification.
    const issueScrub = scrubJiraPayload({
      summary: issue.fields.summary,
      description: issue.fields.description,
    });
    if (!issueScrub.clean) {
      return errorEnvelope(
        'BLOCKED_PHI_DETECTED',
        `Potential PHI detected in Jira issue ${issue.key}; classification blocked fail-closed.`,
        'Quarantine or redact PHI from the Jira issue before running automated classification.',
        { matchedRuleIds: issueScrub.matchedRuleIds, fieldLocations: issueScrub.fieldLocations }
      );
    }

    // Extract category/severity from mapped Jira custom fields first, then generic fallback fields.
    const fieldMap = await resolveUserFieldMap();
    issueCategory =
      (fieldMap.categoryField ? extractScalarField(issue.fields[fieldMap.categoryField]) : null) ??
      extractScalarField(issue.fields.deviationCategory);
    issueSeverity =
      (fieldMap.severityField ? extractScalarField(issue.fields[fieldMap.severityField]) : null) ??
      extractScalarField(issue.fields.deviationSeverity) ??
      extractScalarField(issue.fields.severity);

    // Derive deterministic severity/category fallbacks from ClinGuard governance labels when fields are unset.
    const labels = Array.isArray(issue.fields.labels)
      ? issue.fields.labels.filter((l): l is string => typeof l === 'string')
      : [];
    if (!issueSeverity && labels.some((l) => l.toLowerCase() === 'irb-reportable')) {
      issueSeverity = 'IRB_REPORTABLE';
    }
    if (!issueCategory && labels.some((l) => l.toLowerCase() === 'promotion-blocked')) {
      issueCategory = 'EHR_SUP_FAILURE';
    } else if (!issueCategory && labels.some((l) => l.toLowerCase() === 'tst-failed')) {
      issueCategory = 'EHR_TST_FAILED';
    }

    issueSummary = typeof issue.fields.summary === 'string' ? issue.fields.summary : null;
  }

  // 5. Run pure deterministic classification, preferring explicit inputs over issue-derived fields.
  const verdict = classifyDeviationDeterministically({
    deviationCategory: explicitCategory ?? issueCategory,
    rawSeverity: issueSeverity,
    deviationSummary: explicitSummary ?? issueSummary,
  });

  // Return an error envelope with validCategoryCodes on indeterminate inputs so the agent never guesses.
  if (verdict.classification === 'CLASSIFICATION_INDETERMINATE') {
    return errorEnvelope(
      'CLASSIFICATION_INDETERMINATE',
      'Unable to deterministically classify the deviation from supplied category or summary.',
      'Do not guess severity. Supply one of validCategoryCodes or escalate to a QA Reviewer.',
      {
        classification: verdict.classification,
        immediateCapaRequired: null,
        slaHours: null,
        recommendedSopCode: null,
        recommendedSopVersion: null,
        matchedRuleCode: verdict.matchedRuleCode,
        issueKey: effectiveIssueKey,
        validCategoryCodes: verdict.validCategoryCodes,
      }
    );
  }

  // 6. Resolve the governing Controlled SOP for the classified category and return the bounded envelope.
  const sopRef = await resolveControlledSopForCategory(verdict.sopCategoryKey);

  return okEnvelope({
    classification: verdict.classification,
    immediateCapaRequired: verdict.immediateCapaRequired,
    slaHours: verdict.slaHours,
    recommendedSopCode: sopRef.sopCode,
    recommendedSopVersion: sopRef.sopVersion,
    matchedRuleCode: verdict.matchedRuleCode,
    issueKey: effectiveIssueKey,
  });
}

/**
 * `generate-ntf-draft` (`GET`) Rovo Agent & MCP action handler.
 *
 * Architecture & Callers:
 * - Exported via `src/index.ts` as `generateNtfDraft` and bound in `manifest.yml`
 *   to `generateNtfDraftFn` for `clinguard-qa-officer` and `clinguard-mcp`.
 * - Composes an inspection-ready **Note to File (NTF)** strictly from allowlisted
 *   de-identified metadata (`issuetype`, `status`, `trialId`, `siteCode`,
 *   **Subject Pseudonym Token**, `deviationCategory`, **Part 11** signatures),
 *   resolves the governing **Controlled SOP** via Jira Remote Link or `@forge/kvs`
 *   fallback, and verifies rendered Markdown through the 18-identifier Safe-Harbor scrubber.
 */
import api, { route } from '@forge/api';
import {
  getDeviationEventBySource,
  getLatestDeviationEventByEscalatedCapaKey,
} from '../db/deviationEventsRepo';
import { listLedgerEntriesByIssue } from '../db/part11LedgerRepo';
import {
  normalizeNonEmptyString,
  type ControlledSopRef,
} from '../escalation/escalationPolicy';
import {
  CAPA_META_PROPERTY,
  ISSUE_ROLE_PROPERTY,
} from '../escalation/jiraEscalationClient';
import { resolveControlledSopForCategory } from '../escalation/sopMappingStore';
import { parseControlledSopFromRemoteLinks } from '../part11/jiraSnapshot';
import { resolveGovernedIssueType } from '../part11/signingPolicy';
import { scrubText } from '../privacy/safeHarborScrubber';
import {
  renderNtfMarkdown,
  VALID_NTF_PURPOSES,
  type NtfPurpose,
} from './rovoDomain';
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

/** Input payload for `generate-ntf-draft`. */
export interface GenerateNtfDraftPayload {
  readonly issueKey?: unknown;
  readonly ntfPurpose?: unknown;
  readonly additionalDeidentifiedContext?: unknown;
  readonly context?: unknown;
}

/** Bounded NTF Markdown draft and de-identified provenance returned on `OK`. */
export interface GenerateNtfDraftData extends Record<string, unknown> {
  readonly issueKey: string;
  readonly ntfPurpose: NtfPurpose;
  readonly ntfMarkdown: string;
  readonly sopCode: string;
  readonly sopVersion: string;
  readonly sopTitle: string;
  readonly sopUrl: string;
  readonly sopResolution: 'REMOTE_LINK' | 'KVS_FALLBACK';
  readonly scrubVerified: true;
  readonly metadataSummary: {
    readonly issueType: string;
    readonly status: string;
    readonly trialId: string | null;
    readonly siteCode: string | null;
    readonly subjectToken: string | null;
    readonly deviationCategory: string | null;
    readonly signatureCount: number;
  };
}

// === Input & User-Context Metadata Helpers ===

/** Normalizes `ntfPurpose`, defaulting omitted values to `DEVIATION_EXPLANATION` and rejecting unknown enums. */
function parseNtfPurpose(raw: unknown): NtfPurpose | null {
  const normalized = normalizeNonEmptyString(raw)?.toUpperCase();
  if (!normalized) {
    return 'DEVIATION_EXPLANATION';
  }
  return (VALID_NTF_PURPOSES as readonly string[]).includes(normalized)
    ? (normalized as NtfPurpose)
    : null;
}

/** Reads Jira Remote Issue Links via `api.asUser()` to locate an authoritative linked Confluence **Controlled SOP**. */
async function resolveSopFromRemoteLinksAsUser(
  issueKey: string
): Promise<ControlledSopRef | null> {
  try {
    const res = await api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`);
    if (!res.ok) {
      return null;
    }
    return parseControlledSopFromRemoteLinks(await res.json());
  } catch {
    return null;
  }
}

/** Reads a ClinGuard Jira issue entity property in user context, returning `null` if unset or inaccessible. */
async function readIssuePropertyValueAsUser(
  issueKey: string,
  propertyKey: string
): Promise<unknown> {
  try {
    const res = await api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`);
    if (!res.ok) {
      return null;
    }
    const body = (await res.json()) as { value?: unknown };
    return body.value ?? null;
  } catch {
    return null;
  }
}

/** Resolves an allowlisted metadata string across mapped custom field, named field, CAPA property, and SQL event. */
function resolveAllowlistedField(params: {
  readonly fields: Record<string, unknown>;
  readonly mappedFieldId?: string;
  readonly fallbackFieldKey: string;
  readonly capaMetaValue?: unknown;
  readonly eventValue?: string | null;
}): string | null {
  return (
    (params.mappedFieldId ? extractScalarField(params.fields[params.mappedFieldId]) : null) ??
    extractScalarField(params.fields[params.fallbackFieldKey]) ??
    normalizeNonEmptyString(params.capaMetaValue) ??
    params.eventValue ??
    null
  );
}

// === Main Action Handler ===

/**
 * Generates an inspection-ready **Note to File (NTF)** draft for a Jira compliance
 * work item without fetching free-text summaries, descriptions, or comments.
 */
export async function generateNtfDraftAction(
  payload: GenerateNtfDraftPayload | undefined,
  context: Record<string, unknown> | undefined
): Promise<RovoActionEnvelope<GenerateNtfDraftData>> {
  const issueResolution = extractIssueKeyFromPayloadOrContext(
    payload as Record<string, unknown> | undefined,
    context
  );

  // 1. Authenticate caller and verify BROWSE_PROJECTS scoped to the resolved issueKey.
  const auth = await requireRovoAuthorizedUser(context, {
    issueKey: issueResolution.valid ? issueResolution.issueKey : null,
  });
  if (!auth.ok) {
    return auth.envelope;
  }

  // 2. Validate issueKey, ntfPurpose enum, and scrub optional additionalDeidentifiedContext before Jira reads.
  if (!issueResolution.provided || !issueResolution.valid || !issueResolution.issueKey) {
    return errorEnvelope(
      'INVALID_INPUT',
      'A valid Jira issueKey is required to generate a Note to File (NTF) draft.',
      'Supply an issueKey (e.g., CLIN-101) or invoke from a Jira issue context.'
    );
  }

  const ntfPurpose = parseNtfPurpose(payload?.ntfPurpose);
  if (!ntfPurpose) {
    return errorEnvelope(
      'INVALID_INPUT',
      'Invalid ntfPurpose.',
      `Provide one of: ${VALID_NTF_PURPOSES.join(', ')}.`
    );
  }

  const additionalContext = normalizeNonEmptyString(payload?.additionalDeidentifiedContext);
  if (additionalContext) {
    const ctxScrub = scrubText(additionalContext, 'additionalDeidentifiedContext');
    if (!ctxScrub.clean) {
      return errorEnvelope(
        'BLOCKED_PHI_DETECTED',
        'Potential PHI detected in additionalDeidentifiedContext.',
        'Remove all 18 HIPAA Safe-Harbor identifiers and supply only de-identified context.',
        { matchedRuleIds: ctxScrub.matchedRuleIds, fieldLocations: ctxScrub.fieldLocations }
      );
    }
  }

  // 3. Build an explicit allowlist of Jira fields so summary, description, and comments are never fetched.
  const targetIssueKey = issueResolution.issueKey;
  const fieldMap = await resolveUserFieldMap();
  const allowlistedFieldNames = [
    'issuetype',
    'status',
    'labels',
    fieldMap.trialIdField,
    fieldMap.siteCodeField,
    fieldMap.categoryField,
    fieldMap.subjectTokenField,
    'trialId',
    'siteCode',
    'subjectToken',
    'deviationCategory',
  ].filter((f): f is string => Boolean(f));

  // Explicitly request ONLY allowlisted metadata fields (never summary, description, or comments)
  const issueResult = await readJiraIssueAsUser(
    targetIssueKey,
    Array.from(new Set(allowlistedFieldNames)).join(',')
  );
  if (!issueResult.ok) {
    return errorEnvelope(
      'NOT_FOUND',
      `Jira issue ${targetIssueKey} was not found or is inaccessible.`,
      'Verify the Jira issue key and your project permissions.'
    );
  }

  // 4. Fail closed if the issue is currently under QA Quarantine.
  const { issue } = issueResult;
  const quarantined = await isIssueQuarantinedAsUser(issue.key, issue.fields);
  if (quarantined) {
    return errorEnvelope(
      'BLOCKED_QUARANTINED',
      `Jira issue ${issue.key} is currently under QA Quarantine — PHI Flagged.`,
      'Remediate PHI on the issue and complete QA Reviewer Re-Scan & Clear Quarantine before drafting an NTF.'
    );
  }

  // 5. Gather `clinguard.issueRole`, CAPA metadata, mirrored SQL Deviation Event context, Part 11 signatures, and Remote Links in parallel.
  const [issueRoleProp, rawCapaMeta, jiraEvent, escalatedEvent, ledgerEntries, remoteSop] =
    await Promise.all([
      readIssuePropertyValueAsUser(issue.key, ISSUE_ROLE_PROPERTY),
      readIssuePropertyValueAsUser(issue.key, CAPA_META_PROPERTY),
      getDeviationEventBySource('JIRA', issue.key).catch(() => null),
      getLatestDeviationEventByEscalatedCapaKey(issue.key).catch(() => null),
      listLedgerEntriesByIssue(issue.key),
      resolveSopFromRemoteLinksAsUser(issue.key),
    ]);
  const capaMeta =
    rawCapaMeta && typeof rawCapaMeta === 'object' && !Array.isArray(rawCapaMeta)
      ? (rawCapaMeta as Record<string, unknown>)
      : null;
  const fallbackEvent = jiraEvent ?? escalatedEvent;

  const rawIssueType =
    normalizeNonEmptyString((issue.fields.issuetype as { name?: unknown } | undefined)?.name) ??
    'Work Item';
  const issueLabels = Array.isArray(issue.fields.labels)
    ? issue.fields.labels.filter((l): l is string => typeof l === 'string')
    : [];
  const issueType =
    resolveGovernedIssueType({
      issueRole: issueRoleProp,
      labels: issueLabels,
      issueType: rawIssueType,
    }) ?? rawIssueType;
  const status =
    normalizeNonEmptyString((issue.fields.status as { name?: unknown } | undefined)?.name) ??
    'Open';

  // Resolve each allowlisted field via custom field ID -> named field -> CAPA property -> SQL event fallback.
  const trialId = resolveAllowlistedField({
    fields: issue.fields,
    mappedFieldId: fieldMap.trialIdField,
    fallbackFieldKey: 'trialId',
    capaMetaValue: capaMeta?.trialId,
    eventValue: fallbackEvent?.trialId,
  });

  const siteCode = resolveAllowlistedField({
    fields: issue.fields,
    mappedFieldId: fieldMap.siteCodeField,
    fallbackFieldKey: 'siteCode',
    capaMetaValue: capaMeta?.siteCode,
    eventValue: fallbackEvent?.siteCode,
  });

  const subjectToken = resolveAllowlistedField({
    fields: issue.fields,
    mappedFieldId: fieldMap.subjectTokenField,
    fallbackFieldKey: 'subjectToken',
    eventValue: fallbackEvent?.subjectToken,
  });

  const deviationCategory = resolveAllowlistedField({
    fields: issue.fields,
    mappedFieldId: fieldMap.categoryField,
    fallbackFieldKey: 'deviationCategory',
    eventValue: fallbackEvent?.deviationCategory,
  });

  // Prefer the authoritative Remote Link Controlled SOP; fall back to the KVS category mapping store.
  const sopResolution: 'REMOTE_LINK' | 'KVS_FALLBACK' = remoteSop ? 'REMOTE_LINK' : 'KVS_FALLBACK';
  const resolvedSop = remoteSop ?? (await resolveControlledSopForCategory(deviationCategory));

  // Summarize only the latest Part 11 Electronic Signature using non-PII role/meaning/sequence metadata.
  const latestSig = ledgerEntries[ledgerEntries.length - 1] ?? null;
  const latestSignatureSummary = latestSig
    ? `${latestSig.meaningOfSignature} by ${latestSig.signerRole} at ${latestSig.signedAtUtc} (seq #${latestSig.seqNo})`
    : null;

  // 6. Render the Markdown draft and run a final Safe-Harbor verification pass before returning.
  const ntfMarkdown = renderNtfMarkdown({
    issueKey: issue.key,
    issueType,
    status,
    ntfPurpose,
    trialId,
    siteCode,
    subjectToken,
    deviationCategory,
    sopRef: resolvedSop,
    sopResolution,
    signatureCount: ledgerEntries.length,
    latestSignatureSummary,
    additionalDeidentifiedContext: additionalContext,
  });

  // Defense-in-depth: fail-closed Safe-Harbor scan on the rendered Markdown draft
  const outputScrub = scrubText(ntfMarkdown, 'ntfMarkdown');
  if (!outputScrub.clean) {
    return errorEnvelope(
      'BLOCKED_PHI_DETECTED',
      'Rendered Note to File draft failed Safe-Harbor verification; output withheld.',
      'Ensure all allowlisted clinical metadata fields contain strictly de-identified tokens.',
      { matchedRuleIds: outputScrub.matchedRuleIds, fieldLocations: outputScrub.fieldLocations }
    );
  }

  return okEnvelope({
    issueKey: issue.key,
    ntfPurpose,
    ntfMarkdown,
    sopCode: resolvedSop.sopCode,
    sopVersion: resolvedSop.sopVersion,
    sopTitle: resolvedSop.title,
    sopUrl: resolvedSop.relativeUrl,
    sopResolution,
    scrubVerified: true,
    metadataSummary: {
      issueType,
      status,
      trialId,
      siteCode,
      subjectToken,
      deviationCategory,
      signatureCount: ledgerEntries.length,
    },
  });
}

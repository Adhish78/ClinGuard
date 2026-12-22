/**
 * Pure-TypeScript 18-identifier HIPAA Safe-Harbor scrubber (45 CFR §164.514(b)(2)).
 *
 * Architecture & Callers:
 * - Zero-egress compliance gate (`Runs on Atlassian`); executes synchronously in Node.js
 *   with `node:crypto` SHA-256 hashing and no external API calls.
 * - `ingestionPipeline.ts`: pre-ingestion **Quarantine** gate blocking dirty Mock EDC/EHR
 *   payloads before Teamwork Graph or `deviation_events` writes (before graph `url`
 *   locators are attached so `HIPAA_14_URL` catches unexpected URLs in clinical fields).
 * - `jiraIssueTrigger.ts` & `jiraQuarantineClient.ts`: scans live Jira `summary`,
 *   ADF `description`, `comment.body`, and non-allowlisted custom fields.
 * - `zeroPhiDigest.ts`: second-line scrubber verifying outbound `Zero-PHI Clinical Digest`
 *   messages before `@forge/realtime` and `digest_feed` persistence.
 * - `classifyDeviationAction.ts`, `checkSiteThresholdAction.ts`, `generateNtfDraftAction.ts`:
 *   gates Rovo agent inputs/outputs against raw PHI exposure.
 */
import { createHash } from 'node:crypto';

// -----------------------------------------------------------------------------
// Rule Taxonomy & Result Types
// -----------------------------------------------------------------------------

/**
 * Closed set of 19 rule identifiers covering all 18 HIPAA Safe-Harbor classes
 * (`HIPAA_03` is split into specific calendar dates and ages over 89).
 */
export const SAFE_HARBOR_RULE_IDS = [
  'HIPAA_01_PATIENT_NAME',
  'HIPAA_02_GEO_STREET_ZIP',
  'HIPAA_03_DATE_SPECIFIC',
  'HIPAA_03_AGE_OVER_89',
  'HIPAA_04_PHONE',
  'HIPAA_05_FAX',
  'HIPAA_06_EMAIL',
  'HIPAA_07_SSN',
  'HIPAA_08_MRN',
  'HIPAA_09_HEALTH_PLAN_ID',
  'HIPAA_10_ACCOUNT_NUMBER',
  'HIPAA_11_LICENSE_NUMBER',
  'HIPAA_12_VEHICLE_ID',
  'HIPAA_13_DEVICE_ID',
  'HIPAA_14_URL',
  'HIPAA_15_IP_ADDRESS',
  'HIPAA_16_BIOMETRIC_ID',
  'HIPAA_17_PHOTO_IMAGE',
  'HIPAA_18_OTHER_UNIQUE_ID',
] as const;

/** Union of all HIPAA Safe-Harbor rule identifiers emitted in scrub results and `scrub_audit_log`. */
export type SafeHarborRuleId = (typeof SAFE_HARBOR_RULE_IDS)[number];

/** Single zero-PHI detection finding recording only location, rule ID, and redaction marker. */
export interface ScrubHit {
  readonly fieldLocation: string;
  readonly ruleId: SafeHarborRuleId;
  readonly redactedToken: string;
}

/** Aggregated Safe-Harbor scan outcome including deterministic SHA-256 and redacted excerpt. */
export interface ScrubResult {
  readonly clean: boolean;
  readonly hits: ScrubHit[];
  readonly matchedRuleIds: SafeHarborRuleId[];
  readonly fieldLocations: string[];
  readonly firstFieldLocation: string | null;
  readonly payloadSha256: string;
  readonly redactedExcerpt: string;
}

interface RuleDefinition {
  readonly ruleId: SafeHarborRuleId;
  readonly pattern: RegExp;
}

interface SpanMatch {
  start: number;
  end: number;
  ruleId: SafeHarborRuleId;
}

// -----------------------------------------------------------------------------
// Safe-Token Pre-Masking & 18-Identifier Regex Catalog
// -----------------------------------------------------------------------------

// Order matters for pre-masking: longer compound clinical tokens are masked before shorter keys.
// Controlled SOPs require an explicit version suffix so `SOP-123-45-6789` (SSN) is never masked.
// Reserved PHI prefixes and values following PHI labels are never masked as Jira keys.
const COMPOUND_SAFE_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bSOP-[A-Z0-9-]+\s+v\d+\.\d+(?:\.\d+)?\b/g,
  /\bSUBJ-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/g,
  /\b(?:EPIC-REL|CERNER-CHG)-\d+\b/g,
  /\b(?:ONC|TRIAL)-\d+\b/g,
  /\bSite-\d{2,4}\b/gi,
];

// Matches standard Jira issue keys (e.g., `CLIN-42`) while excluding common PHI/ID prefixes.
const JIRA_KEY_PATTERN =
  /(?<![A-Za-z0-9-])(?!(?:MRN|SSN|DOB|TEL|FAX|ACC|ACCT|LIC|DEV|VIN|BIO|PLAN|HPB|MBR|POL|HICN|MBI|UID|PAT|PT|DL|IMG|DEA|NPI|UDI|SN|TIN|EIN|SOP)-)[A-Z]{2,10}-\d+\b(?!-)/g;

// Prevents masking alphanumeric tokens as Jira keys when preceded by a PHI label (e.g., `Policy AB-1234`).
const PRECEDING_PHI_LABEL_RE =
  /(?:Health\s*Plan|Beneficiary|Member|Subscriber|Policy|Medicare|Medicaid|Account|Acct|Billing\s+Acct|Driver'?s?\s*License|License|Licence|Certificate|Cert|DEA|NPI|DL|Vehicle(?:\s*(?:ID|VIN|Serial))?|VIN|License\s*Plate|Plate|Device|Pacemaker|Implant|Pump|Sensor|UDI|Serial|Biometric(?:\s+Fingerprint)?|Fingerprint|Voiceprint|Retina|Iris|Passport|National\s*ID|Tax\s*ID|TIN|EIN|Unique\s*Identifier|MRN|Medical\s+Record|SSN)(?:\s+(?:ID|No|Number|Ref|File|Hash|Template|#))?(?:[:#-]|\s)+\s*$/i;

// Ordered Safe-Harbor detection rules; note every `/g` RegExp must have `lastIndex = 0` reset per field.
const SAFE_HARBOR_RULES: readonly RuleDefinition[] = [
  {
    ruleId: 'HIPAA_14_URL',
    pattern: /\b(?:https?:\/\/|www\.)[^\s"'<>]+/gi,
  },
  {
    ruleId: 'HIPAA_06_EMAIL',
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    ruleId: 'HIPAA_08_MRN',
    pattern:
      /\b(?:MRN[-\s:#]*[A-Z0-9-]{3,}|Medical\s+Record(?:\s+(?:No|Number|ID))?\s*[:#-]?\s*[A-Z0-9-]{3,})\b/gi,
  },
  {
    ruleId: 'HIPAA_07_SSN',
    pattern: /\b(?:\d{3}-\d{2}-\d{4}|SSN\s*[:#-]?\s*\d{9})\b/gi,
  },
  {
    ruleId: 'HIPAA_05_FAX',
    pattern:
      /\bFax(?:\s*(?:No|Number|#))?\s*[:#-]?\s*(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]?\d{3}[-.\s]?\d{4}\b/gi,
  },
  {
    ruleId: 'HIPAA_04_PHONE',
    pattern:
      /(?:(?:\+?1[-.\s]?)?\(\d{3}\)[-.\s]?\d{3}[-.\s]?\d{4}|\b(?:\+?1[-.\s])?\d{3}[-.\s]\d{3}[-.\s]\d{4})\b/g,
  },
  {
    ruleId: 'HIPAA_15_IP_ADDRESS',
    pattern:
      /(?:\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b|(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4})(?=$|[\s),.;]))/g,
  },
  {
    ruleId: 'HIPAA_09_HEALTH_PLAN_ID',
    pattern:
      /\b(?:Health\s*Plan|Beneficiary|Member|Subscriber|Policy|Medicare|Medicaid|HICN|MBI)\s*(?:(?:ID|No|Number|#)\s*)?(?:[:#-]+\s*|\s+)(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,}\b/gi,
  },
  {
    ruleId: 'HIPAA_10_ACCOUNT_NUMBER',
    pattern:
      /\b(?:Account|Acct|Billing\s+Acct)\s*(?:(?:ID|No|Number|#)\s*)?(?:[:#-]+\s*|\s+)(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,}\b/gi,
  },
  {
    ruleId: 'HIPAA_11_LICENSE_NUMBER',
    pattern:
      /\b(?:Driver'?s?\s*License|License|Licence|Certificate|Cert|DEA|NPI|DL)\s*(?:(?:ID|No|Number|#)\s*)?(?:[:#-]+\s*|\s+)(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,}\b/gi,
  },
  {
    ruleId: 'HIPAA_12_VEHICLE_ID',
    pattern:
      /\b(?:Vehicle\s*(?:ID|VIN|Serial)|VIN|License\s*Plate|Plate)\s*(?:(?:No|Number|#)\s*)?(?:[:#-]+\s*|\s+)(?=[A-HJ-NPR-Z0-9-]*\d)[A-HJ-NPR-Z0-9-]{5,17}\b/gi,
  },
  {
    ruleId: 'HIPAA_13_DEVICE_ID',
    pattern:
      /\b(?:(?:Pacemaker|Implant|Device|Pump|Sensor|UDI)\s*(?:(?:ID|Serial|S\/N|No|Number|#)\s*)?|Serial\s*(?:No|Number|#)\s*)(?:[:#-]+\s*|\s+)(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,}\b/gi,
  },
  {
    ruleId: 'HIPAA_16_BIOMETRIC_ID',
    pattern:
      /\b(?:Biometric(?:\s+Fingerprint)?|Fingerprint|Voiceprint|Retina|Iris|Palm\s*Print|Facial\s+Template)\s*(?:(?:ID|Hash|Template|No|Number|#)\s*)?(?:[:#-]+\s*|\s+)(?=[A-Z0-9-]*\d)[A-Z0-9-]{3,}\b/gi,
  },
  {
    ruleId: 'HIPAA_17_PHOTO_IMAGE',
    pattern:
      /\b(?:Full[- ]?Face\s*Photo(?:graph)?|Facial\s*(?:Photo|Image)|Patient\s*Photo(?:graph)?)(?:\s*(?:ID|Ref|File)?\s*(?:[:#-]+\s*|\s+)[A-Z0-9._-]{3,})?\b/gi,
  },
  {
    ruleId: 'HIPAA_18_OTHER_UNIQUE_ID',
    pattern:
      /\b(?:Passport|National\s*ID|Tax\s*ID|TIN|EIN|Unique\s*Identifier)\s*(?:(?:ID|No|Number|#)\s*)?(?:[:#-]+\s*|\s+)(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,}\b/gi,
  },
  {
    ruleId: 'HIPAA_02_GEO_STREET_ZIP',
    pattern:
      /(?:\b\d{1,6}\s+(?:[A-Z0-9][A-Za-z0-9.'-]*\s+){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|Parkway|Pkwy|Circle|Cir|Place|Pl|Terrace|Ter)\b\.?|\bP\.?\s*O\.?\s*Box\s+\d+\b|\b(?:ZIP(?:\s*Code)?|Postal(?:\s*Code)?)\s*[:#-]?\s*\d{5}(?:-\d{4})?\b|,\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?\b)/gi,
  },
  {
    ruleId: 'HIPAA_03_DATE_SPECIFIC',
    pattern:
      /(?:\b(?:19|20)\d{2}[/-](?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])\b|\b(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](?:19|20)?\d{2}\b|\b(?:DOB|Date\s+of\s+Birth|Birth\s*Date|Admit(?:ted)?\s+Date|Discharge\s+Date)\s*[:#-]?\s*[^\s,;]+)/gi,
  },
  {
    // Month-name dates are case-sensitive so prose like "may 3 times" does not false-positive.
    ruleId: 'HIPAA_03_DATE_SPECIFIC',
    pattern:
      /(?:\b(?:0?[1-9]|[12]\d|3[01])[-\s](?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[-\s,]+(?:19|20)\d{2}\b|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(?:0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?(?:,?\s+(?:19|20)\d{2})?\b)/g,
  },
  {
    ruleId: 'HIPAA_03_AGE_OVER_89',
    pattern:
      /\b(?:(?:age|aged)\s*[:#-]?\s*(?:9\d|1\d{2})\b|(?:9\d|1\d{2})\s*(?:-\s*)?(?:years?\s*-?\s*old|yr\s*old|yrs\s*old|y\/o|yo)\b)/gi,
  },
  {
    ruleId: 'HIPAA_01_PATIENT_NAME',
    pattern:
      /(?:\b(?:Patient(?:\s+Name)?|Subject\s+Name|Pt)\s*[:#-]+\s*[A-Z][a-zA-Z'’-]{0,24}\.?(?:\s+[A-Z][a-zA-Z'’-]{0,24}\.?){0,3}|\b(?:Mr|Mrs|Ms|Miss)\.?\s+[A-Z][a-zA-Z'’-]{0,24}\.?(?:\s+[A-Z][a-zA-Z'’-]{0,24}\.?){0,3}|\b[A-Z][a-zA-Z'’-]{1,24}(?:\s+[A-Z][a-zA-Z'’-]{0,24}\.?){1,2}(?=\s*(?:,\s*(?:age|aged)\s*(?:9\d|1\d{2})|,?\s*\(?\s*(?:DOB|age)\b)))/g,
  },
];

// Caps stored excerpts to fit `scrub_audit_log.redacted_excerpt` (`VARCHAR(512)`).
const MAX_EXCERPT_LEN = 512;

// -----------------------------------------------------------------------------
// ADF Text Extraction & Safe-Token Masking Helpers
// -----------------------------------------------------------------------------

/** Structural type guard distinguishing Atlassian Document Format nodes from plain objects. */
function isAdfNode(value: unknown): value is {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
  content?: unknown[];
} {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && 'type' in value);
}

/** Truncates a redacted excerpt cleanly at `MAX_EXCERPT_LEN` with a trailing ellipsis. */
function truncateExcerpt(text: string): string {
  return text.length > MAX_EXCERPT_LEN
    ? `${text.slice(0, MAX_EXCERPT_LEN - 3)}...`
    : text;
}

/**
 * Flattens Atlassian Document Format (ADF) JSON and plain object custom fields into
 * scannable text while omitting `mention` nodes so clinician `@mentions` are excluded.
 */
export function extractTextFromAdf(node: unknown): string {
  if (node == null) {
    return '';
  }
  if (typeof node === 'string') {
    return node;
  }
  if (typeof node === 'number' || typeof node === 'boolean') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractTextFromAdf).filter(Boolean).join(' ');
  }
  if (typeof node !== 'object') {
    return '';
  }

  // Handle non-ADF plain custom-field objects (e.g., select options) by walking their values.
  if (!isAdfNode(node)) {
    return Object.values(node as Record<string, unknown>)
      .map(extractTextFromAdf)
      .filter(Boolean)
      .join(' ')
      .replace(/[ \t]+/g, ' ')
      .trim();
  }

  // Clinician @mentions are Jira user references, not patient PHI, and must not trip name rules.
  if (node.type === 'mention') {
    return '';
  }
  if (node.type === 'hardBreak') {
    return '\n';
  }

  // Preserve both visible link text and hidden `href` targets so URLs/emails in links are scanned.
  if (node.type === 'text') {
    const textPart = typeof node.text === 'string' ? node.text : '';
    const linkHrefs = Array.isArray(node.marks)
      ? node.marks
          .filter((m) => m?.type === 'link' && typeof m.attrs?.href === 'string')
          .map((m) => String(m.attrs!.href))
      : [];
    return [textPart, ...linkHrefs].filter(Boolean).join(' ');
  }

  // Smart links (`inlineCard` / `blockCard`) carry URLs in `attrs.url` rather than `text`.
  if (node.type === 'inlineCard' || node.type === 'blockCard') {
    const url = node.attrs?.url;
    return typeof url === 'string' ? url : '';
  }

  // Generic container nodes (`doc`, `paragraph`, `bulletList`, `tableCell`, etc.).
  const parts: string[] = [];
  if (typeof node.text === 'string') {
    parts.push(node.text);
  }
  if (Array.isArray(node.content)) {
    const children = node.content.map(extractTextFromAdf).filter(Boolean);
    if (children.length > 0) {
      parts.push(children.join(' '));
    }
  }
  return parts.join(' ').replace(/[ \t]+/g, ' ').trim();
}

/**
 * Replaces allowlisted clinical coordination tokens and Jira issue keys with numbered
 * placeholders (`__SAFE_TOKEN_<n>__`) so Safe-Harbor regexes do not flag them.
 */
function maskSafeClinicalTokens(text: string): {
  masked: string;
  tokens: string[];
} {
  const tokens: string[] = [];
  let masked = text;

  // Step 1: Mask compound clinical identifiers (`SOP-... vX.Y`, `SUBJ-...`, `Site-NNN`, etc.).
  for (const pattern of COMPOUND_SAFE_TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    masked = masked.replace(pattern, (match) => {
      const idx = tokens.length;
      tokens.push(match);
      return `__SAFE_TOKEN_${idx}__`;
    });
  }

  // Step 2: Mask Jira issue keys unless preceded by a PHI label within the lookback window.
  JIRA_KEY_PATTERN.lastIndex = 0;
  masked = masked.replace(JIRA_KEY_PATTERN, (match, offset: number, full: string) => {
    const prefix = full.slice(Math.max(0, offset - 64), offset);
    if (PRECEDING_PHI_LABEL_RE.test(prefix)) {
      return match;
    }
    const idx = tokens.length;
    tokens.push(match);
    return `__SAFE_TOKEN_${idx}__`;
  });

  return { masked, tokens };
}

/** Restores masked safe clinical tokens after PHI spans have been replaced with redaction tags. */
function restoreSafeClinicalTokens(text: string, tokens: readonly string[]): string {
  return text.replace(/__SAFE_TOKEN_(\d+)__/g, (_full, idxStr: string) => {
    const idx = Number(idxStr);
    return tokens[idx] ?? '';
  });
}

/**
 * Sorts and coalesces overlapping/nested regex match spans so excerpt slicing never
 * emits interleaved or duplicated characters around `[REDACTED:<RULE_ID>]`.
 */
function mergeOverlappingSpans(spans: SpanMatch[]): SpanMatch[] {
  if (spans.length <= 1) {
    return spans;
  }

  // Sort by earliest start first, preferring longer spans when two rules start at the same index.
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: SpanMatch[] = [sorted[0]];

  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i];
    const prev = merged[merged.length - 1];
    if (next.start < prev.end) {
      if (next.end > prev.end) {
        prev.end = next.end;
      }
    } else {
      merged.push(next);
    }
  }
  return merged;
}

/**
 * Replaces every matched PHI span with `[REDACTED:<RULE_ID>]`, restores safe tokens,
 * and caps the resulting zero-PHI excerpt to `MAX_EXCERPT_LEN`.
 */
function redactMaskedText(
  masked: string,
  spans: readonly SpanMatch[],
  tokens: readonly string[]
): string {
  const merged = mergeOverlappingSpans([...spans]);
  let cursor = 0;
  let out = '';

  for (const span of merged) {
    out += masked.slice(cursor, span.start);
    out += `[REDACTED:${span.ruleId}]`;
    cursor = span.end;
  }
  out += masked.slice(cursor);

  const restored = restoreSafeClinicalTokens(out, tokens).trim();
  return truncateExcerpt(restored);
}

// -----------------------------------------------------------------------------
// Public Scrubber Entrypoints
// -----------------------------------------------------------------------------

/**
 * Scans a single text or ADF value at `fieldLocation` for all 18 HIPAA identifiers.
 */
export function scrubText(value: unknown, fieldLocation = 'payload'): ScrubResult {
  return scrubFields({ [fieldLocation]: value });
}

/**
 * Scans a map of `{ fieldLocation: value }` (strings or ADF documents) and aggregates
 * matched rule IDs, exact field locations, SHA-256 payload digest, and zero-PHI excerpt.
 */
export function scrubFields(fields: Record<string, unknown>): ScrubResult {
  const hits: ScrubHit[] = [];
  const matchedRuleSet = new Set<SafeHarborRuleId>();
  const fieldLocationSet = new Set<string>();
  const canonicalChunks: string[] = [];
  const redactedFragments: string[] = [];

  for (const [fieldLocation, rawValue] of Object.entries(fields)) {
    const plain = extractTextFromAdf(rawValue).trim();
    if (!plain) {
      continue;
    }

    // Record pre-masking plain text in canonicalChunks so payloadSha256 hashes the true scanned input.
    canonicalChunks.push(`${fieldLocation}:${plain}`);
    const { masked, tokens } = maskSafeClinicalTokens(plain);
    const spans: SpanMatch[] = [];

    // Execute every Safe-Harbor regex against the safe-token-masked text.
    for (const rule of SAFE_HARBOR_RULES) {
      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null = rule.pattern.exec(masked);
      while (match !== null) {
        if (match[0].length > 0) {
          spans.push({
            start: match.index,
            end: match.index + match[0].length,
            ruleId: rule.ruleId,
          });
          matchedRuleSet.add(rule.ruleId);
          fieldLocationSet.add(fieldLocation);
          hits.push({
            fieldLocation,
            ruleId: rule.ruleId,
            redactedToken: `[REDACTED:${rule.ruleId}]`,
          });
        }

        // Defensive guard against zero-width matches advancing lastIndex forever.
        if (match.index === rule.pattern.lastIndex) {
          rule.pattern.lastIndex += 1;
        }
        match = rule.pattern.exec(masked);
      }
    }

    if (spans.length > 0) {
      redactedFragments.push(`${fieldLocation}: ${redactMaskedText(masked, spans, tokens)}`);
    }
  }

  // Hash canonical text and cap combined field excerpts to fit scrub_audit_log.
  const canonicalText = canonicalChunks.join('\n');
  const payloadSha256 = createHash('sha256').update(canonicalText, 'utf8').digest('hex');
  const redactedExcerpt = truncateExcerpt(redactedFragments.join(' | '));

  const fieldLocations = Array.from(fieldLocationSet);
  return {
    clean: hits.length === 0,
    hits,
    matchedRuleIds: Array.from(matchedRuleSet),
    fieldLocations,
    firstFieldLocation: fieldLocations[0] ?? null,
    payloadSha256,
    redactedExcerpt,
  };
}

/** Structured Jira issue/comment payload accepted by `scrubJiraPayload`. */
export interface JiraScrubPayloadInput {
  readonly summary?: unknown;
  readonly description?: unknown;
  readonly commentBody?: unknown;
  readonly comments?: ReadonlyArray<{ id?: string; body?: unknown }>;
  readonly customFields?: Record<string, unknown>;
}

/**
 * Extracts and scrubs Jira issue `summary`, ADF `description`, `comment.body`,
 * optional comment lists, and non-allowlisted custom fields.
 */
export function scrubJiraPayload(
  input: JiraScrubPayloadInput,
  allowlistedCustomFields: ReadonlySet<string> = new Set()
): ScrubResult {
  const fields: Record<string, unknown> = {};

  if (input.summary !== undefined) {
    fields.summary = input.summary;
  }
  if (input.description !== undefined) {
    fields.description = input.description;
  }
  if (input.commentBody !== undefined) {
    fields['comment.body'] = input.commentBody;
  }

  // Label each comment by Jira comment ID (or array index) for precise audit attribution.
  if (input.comments) {
    input.comments.forEach((comment, index) => {
      const key = comment.id ? `comment.${comment.id}.body` : `comments[${index}].body`;
      fields[key] = comment.body;
    });
  }

  // Skip admin-allowlisted custom fields (e.g., structured non-PHI Jira metadata fields).
  if (input.customFields) {
    for (const [fieldKey, fieldValue] of Object.entries(input.customFields)) {
      if (!allowlistedCustomFields.has(fieldKey)) {
        fields[fieldKey] = fieldValue;
      }
    }
  }

  return scrubFields(fields);
}

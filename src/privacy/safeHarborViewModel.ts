/**
 * Pure plain-English presentation formatters for HIPAA Safe-Harbor **Patient-Data Lock**
 * categories, Jira field locations, privacy audit statuses, and fail-closed re-scan guidance.
 *
 * Architecture & Callers:
 * - Zero-I/O, browser-safe module imported by `src/frontend/issue-panel.jsx` and
 *   `src/frontend/admin-page.jsx` (`ADR-0004`).
 * - Translates canonical `HIPAA_*` rule IDs, `scrub_audit_log` statuses/surfaces, and
 *   internal field-location strings into plain-English labels without exposing raw PHI.
 */

const SAFE_HARBOR_RULE_LABELS: Record<string, string> = {
  HIPAA_01_PATIENT_NAME: 'Patient Name',
  HIPAA_02_GEO_STREET_ZIP: 'Street Address / ZIP Code',
  HIPAA_03_DATE_SPECIFIC: 'Specific Date / DOB',
  HIPAA_03_AGE_OVER_89: 'Age Over 89',
  HIPAA_04_PHONE: 'Phone Number',
  HIPAA_05_FAX: 'Fax Number',
  HIPAA_06_EMAIL: 'Email Address',
  HIPAA_07_SSN: 'Social Security Number (SSN)',
  HIPAA_08_MRN: 'Medical Record Number (MRN)',
  HIPAA_09_HEALTH_PLAN_ID: 'Health Plan ID',
  HIPAA_10_ACCOUNT_NUMBER: 'Account Number',
  HIPAA_11_LICENSE_NUMBER: 'Certificate / License Number',
  HIPAA_12_VEHICLE_ID: 'Vehicle ID',
  HIPAA_13_DEVICE_ID: 'Device / Serial ID',
  HIPAA_14_URL: 'Web URL',
  HIPAA_15_IP_ADDRESS: 'IP Address',
  HIPAA_16_BIOMETRIC_ID: 'Biometric ID',
  HIPAA_17_PHOTO_IMAGE: 'Photo / Image ID',
  HIPAA_18_OTHER_UNIQUE_ID: 'Unique Identifier',
};

/** Maps a canonical `HIPAA_*` rule ID to a plain-English patient-data category label. */
export function formatSafeHarborRuleLabel(ruleId: string): string {
  return SAFE_HARBOR_RULE_LABELS[ruleId] ?? ruleId;
}

/** Formats internal Jira field location tokens (`summary`, `comment.999.body`) into plain English. */
export function formatFieldLocationLabel(location: string): string {
  const trimmed = location.trim();
  if (!trimmed) {
    return 'Ticket Field';
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'summary') {
    return 'Summary';
  }
  if (lower === 'description') {
    return 'Description';
  }
  const commentMatch = /^comment\.([^.]+)\.body$/i.exec(trimmed);
  if (commentMatch) {
    return `Comment #${commentMatch[1]}`;
  }
  if (lower.startsWith('customfield_')) {
    return `Custom Field (${trimmed})`;
  }
  return trimmed;
}

/** Formats a fail-closed Safe-Harbor re-scan error into plain-English cleanup guidance. */
export function formatRescanFailureMessage(
  fieldLocations: readonly string[],
  matchedRuleIds: readonly string[]
): string {
  const uniqueLocations = Array.from(
    new Set(fieldLocations.map((loc) => formatFieldLocationLabel(String(loc))))
  );
  const uniqueRules = Array.from(
    new Set(matchedRuleIds.map((rule) => formatSafeHarborRuleLabel(String(rule))))
  );
  const whereText = uniqueLocations.length > 0 ? uniqueLocations.join(', ') : 'the ticket';
  const typeText = uniqueRules.length > 0 ? ` (${uniqueRules.join(', ')})` : '';
  return `Patient data is still present in ${whereText}${typeText}. Remove all patient identifiers from the ticket and comments, then try again.`;
}

/**
 * Translates a `QUARANTINE_PHI_REMAINS` resolver error into plain-English guidance
 * so TOCTOU re-scan rejections inside the Approval Code modal never expose raw field syntax.
 */
export function formatQuarantineRemainsError(err: unknown): string {
  const fallback = 'Failed to submit signature.';
  if (!(err instanceof Error) || !err.message) {
    return fallback;
  }
  if (!err.message.includes('QUARANTINE_PHI_REMAINS')) {
    return err.message;
  }
  const locMatch = /field_location=\[([^\]]*)\]/.exec(err.message);
  const ruleMatch = /matched_rule_ids=\[([^\]]*)\]/.exec(err.message);
  const locations = locMatch?.[1]
    ? locMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const rules = ruleMatch?.[1]
    ? ruleMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  return formatRescanFailureMessage(locations, rules);
}

const QUARANTINE_STATUS_META: Record<
  string,
  { readonly label: string; readonly appearance: 'removed' | 'success' | 'moved' }
> = {
  ACTIVE: { label: 'Locked', appearance: 'removed' },
  CLEARED: { label: 'Unlocked', appearance: 'success' },
  REJECTED_PRE_INGEST: { label: 'Blocked Before Sync', appearance: 'moved' },
};

const SCRUB_SURFACE_LABELS: Record<string, string> = {
  JIRA_TRIGGER: 'Jira Ticket',
  CONNECTOR_INGEST: 'Pre-Sync Data Feed',
  NTF_DRAFT: 'Memo Draft (NTF)',
};

/** Maps a canonical `scrub_audit_log` status (`ACTIVE` | `CLEARED` | `REJECTED_PRE_INGEST`) to plain English. */
export function formatQuarantineStatusLabel(status: string): string {
  return QUARANTINE_STATUS_META[status]?.label ?? status;
}

/** Maps a canonical `scrub_audit_log` status to an `@forge/react` `Lozenge` appearance. */
export function quarantineStatusAppearance(status: string): 'removed' | 'success' | 'moved' {
  return QUARANTINE_STATUS_META[status]?.appearance ?? 'moved';
}

/** Maps a canonical `scrub_audit_log` `sourceSurface` enum to a plain-English origin label. */
export function formatScrubSurfaceLabel(surface: string): string {
  return SCRUB_SURFACE_LABELS[surface] ?? surface;
}

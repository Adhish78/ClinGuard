import { describe, expect, it } from 'vitest';
import {
  SAFE_HARBOR_RULE_IDS,
  scrubFields,
  scrubJiraPayload,
  scrubText,
} from '../../src/privacy/safeHarborScrubber';
import {
  formatFieldLocationLabel,
  formatQuarantineRemainsError,
  formatQuarantineStatusLabel,
  formatRescanFailureMessage,
  formatSafeHarborRuleLabel,
  formatScrubSurfaceLabel,
  quarantineStatusAppearance,
} from '../../src/privacy/safeHarborViewModel';

/**
 * Unit tests for `src/privacy/safeHarborScrubber.ts`.
 *
 * Validates coverage of all 18 HIPAA Safe-Harbor identifier classes (45 CFR §164.514(b)(2)),
 * allowlisted clinical tokens (Trial ID, Site Code, Subject Pseudonym Token, Controlled SOP,
 * year-only dates, `Dr.` titles), Atlassian Document Format (ADF) mention-node omission,
 * and zero-PHI redacted excerpts.
 */
describe('18-identifier HIPAA Safe-Harbor scrubber', () => {
  // Exhaustively assert every HIPAA Safe-Harbor rule ID triggers, records location, and omits raw PHI.
  it('detects all 18 HIPAA Safe-Harbor identifier classes with rule IDs, field locations, and zero-PHI redacted excerpts', () => {
    const cases: Array<{
      label: string;
      ruleId: (typeof SAFE_HARBOR_RULE_IDS)[number];
      input: string;
      rawSecret: string;
    }> = [
      {
        label: '1. Patient-anchored name',
        ruleId: 'HIPAA_01_PATIENT_NAME',
        input: 'Patient: Alice Henderson missed visit 3',
        rawSecret: 'Alice Henderson',
      },
      {
        label: '2. Street address and labeled 5-digit ZIP',
        ruleId: 'HIPAA_02_GEO_STREET_ZIP',
        input: 'Resides at 742 Evergreen Terrace, ZIP: 02139',
        rawSecret: '02139',
      },
      {
        label: '3a. Date more specific than year',
        ruleId: 'HIPAA_03_DATE_SPECIFIC',
        input: 'Consent signed on 2026-04-19 at clinic',
        rawSecret: '2026-04-19',
      },
      {
        label: '3b. Age over 89',
        ruleId: 'HIPAA_03_AGE_OVER_89',
        input: 'Enrolled subject is 92-year-old female',
        rawSecret: '92-year-old',
      },
      {
        label: '4. Telephone number',
        ruleId: 'HIPAA_04_PHONE',
        input: 'Callback at (617) 555-0194 before noon',
        rawSecret: '555-0194',
      },
      {
        label: '5. Fax number',
        ruleId: 'HIPAA_05_FAX',
        input: 'Fax: 617-555-0199 for lab results',
        rawSecret: '617-555-0199',
      },
      {
        label: '6. Email address',
        ruleId: 'HIPAA_06_EMAIL',
        input: 'Contact alice.henderson@hospital.example.org',
        rawSecret: 'alice.henderson@hospital.example.org',
      },
      {
        label: '7. Social Security Number',
        ruleId: 'HIPAA_07_SSN',
        input: 'Submitted SSN 123-45-6789 in intake form',
        rawSecret: '123-45-6789',
      },
      {
        label: '8. Medical Record Number (MRN)',
        ruleId: 'HIPAA_08_MRN',
        input: 'Chart reference MRN-88421 attached',
        rawSecret: 'MRN-88421',
      },
      {
        label: '9. Health plan beneficiary number',
        ruleId: 'HIPAA_09_HEALTH_PLAN_ID',
        input: 'Health Plan ID: HPB-9948271',
        rawSecret: 'HPB-9948271',
      },
      {
        label: '10. Account number',
        ruleId: 'HIPAA_10_ACCOUNT_NUMBER',
        input: 'Billing Account No: ACCT-7781234',
        rawSecret: 'ACCT-7781234',
      },
      {
        label: '11. Certificate/license number',
        ruleId: 'HIPAA_11_LICENSE_NUMBER',
        input: 'Driver License: DL-99281745',
        rawSecret: 'DL-99281745',
      },
      {
        label: '12. Vehicle identifier / plate',
        ruleId: 'HIPAA_12_VEHICLE_ID',
        input: 'Vehicle VIN: 1HGCM82633A004352',
        rawSecret: '1HGCM82633A004352',
      },
      {
        label: '13. Device identifier / serial',
        ruleId: 'HIPAA_13_DEVICE_ID',
        input: 'Pacemaker Serial: DEV-SN-449012',
        rawSecret: 'DEV-SN-449012',
      },
      {
        label: '14. Web URL',
        ruleId: 'HIPAA_14_URL',
        input: 'Uploaded at https://portal.clinic.example.org/patient/99',
        rawSecret: 'https://portal.clinic.example.org/patient/99',
      },
      {
        label: '15a. IPv4 address',
        ruleId: 'HIPAA_15_IP_ADDRESS',
        input: 'Origin IP 192.168.14.22 logged',
        rawSecret: '192.168.14.22',
      },
      {
        label: '15b. IPv6 address',
        ruleId: 'HIPAA_15_IP_ADDRESS',
        input: 'Session from 2001:0db8:85a3:0000:0000:8a2e:0370:7334',
        rawSecret: '2001:0db8:85a3:0000:0000:8a2e:0370:7334',
      },
      {
        label: '16. Biometric identifier',
        ruleId: 'HIPAA_16_BIOMETRIC_ID',
        input: 'Biometric Fingerprint ID: BIO-FP-77412',
        rawSecret: 'BIO-FP-77412',
      },
      {
        label: '17. Full-face photographic image',
        ruleId: 'HIPAA_17_PHOTO_IMAGE',
        input: 'Attached Full-Face Photo: IMG_9042.jpg',
        rawSecret: 'IMG_9042.jpg',
      },
      {
        label: '18. Other unique identifying code',
        ruleId: 'HIPAA_18_OTHER_UNIQUE_ID',
        input: 'Passport Number: P99812345',
        rawSecret: 'P99812345',
      },
    ];

    // Verify every case fails closed, hashes payload with SHA-256, and strips the raw secret from excerpts.
    for (const testCase of cases) {
      const result = scrubText(testCase.input, 'description');
      expect(result.clean, `${testCase.label} should not be clean`).toBe(false);
      expect(result.matchedRuleIds, `${testCase.label} should match ${testCase.ruleId}`).toContain(
        testCase.ruleId
      );
      expect(result.fieldLocations).toEqual(['description']);
      expect(result.firstFieldLocation).toBe('description');
      expect(result.payloadSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(result.redactedExcerpt).not.toContain(testCase.rawSecret);
      expect(result.redactedExcerpt).toContain(`[REDACTED:${testCase.ruleId}]`);
    }
  });

  // Confirm legitimate de-identified identifiers (Site Code, Subject Pseudonym Token, SOP refs) pass clean.
  it('pre-masks legitimate de-identified clinical tokens and allows year-only and Dr. titles without false positives', () => {
    const cleanClinicalNote = [
      'Trial ONC-302 / TRIAL-9901 at Site-014 reported out-of-window visit in 2026.',
      'Pseudonym SUBJ-014-089 reviewed against SOP-GCP-04 v3.2 by Dr. Elena Vance.',
      'Linked EHR Change IDs EPIC-REL-402 and CERNER-CHG-108 under Jira keys CLIN-42 and JSM-109.',
    ].join(' ');

    const result = scrubText(cleanClinicalNote, 'summary');
    expect(result.clean).toBe(true);
    expect(result.matchedRuleIds).toEqual([]);
    expect(result.hits).toEqual([]);
  });

  // ADF `mention` nodes carry Jira user display names and are skipped; prose and custom fields are still scrubbed.
  it('omits ADF mention nodes while still scanning ADF text and non-allowlisted custom fields', () => {
    const cleanAdfPayload = {
      summary: 'Minor visit window drift for SUBJ-014-089 on Trial ONC-302 at Site-014',
      description: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Assigned to ' },
              {
                type: 'mention',
                attrs: { id: '712020:abc-123', text: '@Dr. Marcus Sterling' },
              },
              { type: 'text', text: ' per SOP-GCP-04 v3.2 in 2026.' },
            ],
          },
        ],
      },
      customFields: {
        customfield_10050: 'Site-014',
        customfield_10099: 'Clean de-identified note for CLIN-18',
      },
    };

    const cleanResult = scrubJiraPayload(cleanAdfPayload);
    expect(cleanResult.clean).toBe(true);

    const dirtyAdfPayload = {
      ...cleanAdfPayload,
      commentBody: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'mention', attrs: { id: '712020:abc', text: '@QA Reviewer' } },
              { type: 'text', text: ' Patient: John Miller DOB: 05/14/1982' },
            ],
          },
        ],
      },
      customFields: {
        customfield_10099: 'MRN-88421',
      },
    };

    const dirtyResult = scrubJiraPayload(dirtyAdfPayload);
    expect(dirtyResult.clean).toBe(false);
    expect(dirtyResult.fieldLocations).toContain('comment.body');
    expect(dirtyResult.fieldLocations).toContain('customfield_10099');
    expect(dirtyResult.matchedRuleIds).toContain('HIPAA_01_PATIENT_NAME');
    expect(dirtyResult.matchedRuleIds).toContain('HIPAA_03_DATE_SPECIFIC');
    expect(dirtyResult.matchedRuleIds).toContain('HIPAA_08_MRN');
    expect(dirtyResult.redactedExcerpt).not.toContain('John Miller');
    expect(dirtyResult.redactedExcerpt).not.toContain('05/14/1982');
    expect(dirtyResult.redactedExcerpt).not.toContain('MRN-88421');
  });

  // Pre-ingestion callers (`ingestionPipeline`, `rovo`) pass keyed field maps and expect exact `firstFieldLocation`.
  it('scans arbitrary field maps via scrubFields and reports exact field_location', () => {
    const res = scrubFields({
      'record.subjectToken': 'SUBJ-014-089',
      'record.rawNote': 'Call 555-234-5678 for patient update',
    });

    expect(res.clean).toBe(false);
    expect(res.firstFieldLocation).toBe('record.rawNote');
    expect(res.matchedRuleIds).toContain('HIPAA_04_PHONE');
  });

  // Safe-Harbor allows ages <= 89 and 4-digit years, while flagging age >= 90 and full Month DD, YYYY dates.
  it('permits age 89 and year-only 2026 while flagging age 90 and Month DD, YYYY dates', () => {
    expect(scrubText('Subject age 89 enrolled in 2026 at Site-014', 'note').clean).toBe(true);

    const age90 = scrubText('Subject age 90 enrolled in 2026', 'note');
    expect(age90.clean).toBe(false);
    expect(age90.matchedRuleIds).toContain('HIPAA_03_AGE_OVER_89');

    const monthDay = scrubText('Visit occurred March 12, 2026 at Site-014', 'note');
    expect(monthDay.clean).toBe(false);
    expect(monthDay.matchedRuleIds).toContain('HIPAA_03_DATE_SPECIFIC');
  });

  // Regression cases: embedded SSNs in SOP-like prefixes, space-delimited account numbers, ADF link marks, and prose "may".
  it('catches subtle PHI patterns (SOP-SSN, space-separated IDs, YYYY/MM/DD, DOB names, ADF links, non-ADF objects) without false-flagging prose "may"', () => {
    expect(scrubText('Coordinator may 3 times review Site-014', 'note').clean).toBe(true);

    const sopSsn = scrubText('Ref SOP-123-45-6789 in note', 'note');
    expect(sopSsn.clean).toBe(false);
    expect(sopSsn.matchedRuleIds).toContain('HIPAA_07_SSN');

    const spaceAcct = scrubText('Account 123456 billed on 2026/04/19', 'note');
    expect(spaceAcct.clean).toBe(false);
    expect(spaceAcct.matchedRuleIds).toContain('HIPAA_10_ACCOUNT_NUMBER');
    expect(spaceAcct.matchedRuleIds).toContain('HIPAA_03_DATE_SPECIFIC');

    const dobName = scrubText("Mary O'Connor, DOB: 1980-01-01", 'note');
    expect(dobName.clean).toBe(false);
    expect(dobName.matchedRuleIds).toContain('HIPAA_01_PATIENT_NAME');
    expect(dobName.matchedRuleIds).toContain('HIPAA_03_DATE_SPECIFIC');

    const adfLinkAndObject = scrubJiraPayload({
      description: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: 'chart',
                marks: [{ type: 'link', attrs: { href: 'https://ehr.local/patient/1' } }],
              },
            ],
          },
        ],
      },
      customFields: {
        customfield_10100: { value: 'MRN-88421' },
      },
    });
    expect(adfLinkAndObject.clean).toBe(false);
    expect(adfLinkAndObject.matchedRuleIds).toContain('HIPAA_14_URL');
    expect(adfLinkAndObject.matchedRuleIds).toContain('HIPAA_08_MRN');
  });

  // Format HIPAA Safe-Harbor rule IDs, field locations, and TOCTOU errors in plain English.
  it('formats Safe-Harbor rule categories, field locations, and re-scan failure messages in plain English', () => {
    expect(formatSafeHarborRuleLabel('HIPAA_08_MRN')).toBe('Medical Record Number (MRN)');
    expect(formatSafeHarborRuleLabel('HIPAA_03_DATE_SPECIFIC')).toBe('Specific Date / DOB');
    expect(formatFieldLocationLabel('comment.999.body')).toBe('Comment #999');
    expect(formatFieldLocationLabel('summary')).toBe('Summary');

    const msg = formatRescanFailureMessage(
      ['summary', 'comment.999.body'],
      ['HIPAA_08_MRN', 'HIPAA_07_SSN']
    );
    expect(msg).toContain('Summary');
    expect(msg).toContain('Comment #999');
    expect(msg).toContain('Medical Record Number (MRN)');
    expect(msg).toContain('Social Security Number (SSN)');
    expect(msg).not.toContain('field_location');
    expect(msg).not.toContain('matched_rule_ids');

    const toctouMsg = formatQuarantineRemainsError(
      new Error(
        'QUARANTINE_PHI_REMAINS: Remaining PHI detected in field_location=[comment.999.body] matched_rule_ids=[HIPAA_07_SSN].'
      )
    );
    expect(toctouMsg).toContain('Comment #999');
    expect(toctouMsg).toContain('Social Security Number (SSN)');
    expect(toctouMsg).not.toContain('QUARANTINE_PHI_REMAINS');
  });

  // Format Quarantine Log statuses and source surfaces into plain-English Patient-Data Lock Log labels.
  it('maps scrub_audit_log statuses and source surfaces to plain-English privacy audit labels', () => {
    expect(formatQuarantineStatusLabel('ACTIVE')).toBe('Locked');
    expect(formatQuarantineStatusLabel('CLEARED')).toBe('Unlocked');
    expect(formatQuarantineStatusLabel('REJECTED_PRE_INGEST')).toBe('Blocked Before Sync');

    expect(quarantineStatusAppearance('ACTIVE')).toBe('removed');
    expect(quarantineStatusAppearance('CLEARED')).toBe('success');
    expect(quarantineStatusAppearance('REJECTED_PRE_INGEST')).toBe('moved');

    expect(formatScrubSurfaceLabel('JIRA_TRIGGER')).toBe('Jira Ticket');
    expect(formatScrubSurfaceLabel('CONNECTOR_INGEST')).toBe('Pre-Sync Data Feed');
    expect(formatScrubSurfaceLabel('NTF_DRAFT')).toBe('Memo Draft (NTF)');
  });
});

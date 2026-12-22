import { describe, expect, it } from 'vitest';
import { scrubText } from '../../src/privacy/safeHarborScrubber';
import {
  classifyDeviationDeterministically,
  renderNtfMarkdown,
} from '../../src/rovo/rovoDomain';
import {
  enforceResponseBudget,
  okEnvelope,
  ROVO_RESPONSE_MAX_BYTES,
} from '../../src/rovo/rovoEnvelope';

/**
 * Unit tests for `src/rovo/rovoDomain.ts` and `src/rovo/rovoEnvelope.ts`.
 *
 * Verifies deterministic backend classification (including
 * `CLASSIFICATION_INDETERMINATE` fallback), allowlist-only Note to File (NTF)
 * Markdown rendering, and strict enforcement of Rovo's 256 KB (262,144-byte)
 * JSON response envelope ceiling.
 */
describe('ClinGuard Rovo deterministic domain & 256 KB envelope bounding (unit)', () => {
  // Known categories and EHR keywords map deterministically; unknown inputs yield `CLASSIFICATION_INDETERMINATE`.
  it('classifies closed categories deterministically and returns CLASSIFICATION_INDETERMINATE on ambiguous inputs', () => {
    expect(
      classifyDeviationDeterministically({ deviationCategory: 'OUT_OF_WINDOW_VISIT' })
    ).toMatchObject({
      classification: 'Minor Deviation',
      immediateCapaRequired: false,
      slaHours: 72,
    });

    expect(
      classifyDeviationDeterministically({ deviationCategory: 'KIT_MIXUP' })
    ).toMatchObject({
      classification: 'IRB-Reportable Deviation',
      immediateCapaRequired: true,
      slaHours: 24,
    });

    expect(
      classifyDeviationDeterministically({ deviationSummary: 'SUP validation failed on EPIC-REL-402' })
    ).toMatchObject({
      classification: 'EHR_SUP_FAILED',
      immediateCapaRequired: true,
      slaHours: 24,
    });

    expect(
      classifyDeviationDeterministically({ deviationSummary: 'TST validation failed on EPIC-REL-402' })
    ).toMatchObject({
      classification: 'EHR_TST_FAILED',
      immediateCapaRequired: false,
      slaHours: null,
    });

    expect(
      classifyDeviationDeterministically({
        deviationCategory: 'UNRECOGNIZED_CATEGORY',
        deviationSummary: 'General observation without known category',
      })
    ).toMatchObject({
      classification: 'CLASSIFICATION_INDETERMINATE',
      immediateCapaRequired: null,
      slaHours: null,
    });
  });

  // NTF draft rendering composes inspection-ready Markdown strictly from structured metadata and Controlled SOP refs.
  it('renders Note to File Markdown strictly from allowlisted metadata', () => {
    const md = renderNtfMarkdown({
      issueKey: 'CLIN-120',
      issueType: 'Major CAPA',
      status: 'In Progress',
      ntfPurpose: 'SITE_CORRECTIVE_SUMMARY',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      subjectToken: 'SUBJ-014-089',
      deviationCategory: 'OUT_OF_WINDOW_VISIT',
      sopRef: {
        sopCode: 'SOP-GCP-04',
        sopVersion: 'v3.2',
        title: 'Controlled SOP: GCP Protocol Deviation & CAPA Management',
        pageId: 'sop-gcp-04',
        relativeUrl: '/wiki/spaces/CLIN/pages/sop-gcp-04',
      },
      sopResolution: 'REMOTE_LINK',
      signatureCount: 1,
      latestSignatureSummary: 'Reviewed by QA Reviewer at 2026-12-07T10:00:00.000Z (seq #1)',
      additionalDeidentifiedContext: 'Site re-trained on visit window scheduling.',
    });

    expect(md).toContain('# Note to File (NTF)');
    expect(md).toContain('CLIN-120');
    expect(md).toContain('ONC-302');
    expect(md).toContain('Site-014');
    expect(md).toContain('SUBJ-014-089');
    expect(md).toContain('SOP-GCP-04 v3.2');
    expect(md).toContain('/wiki/spaces/CLIN/pages/sop-gcp-04');
    expect(md).toContain('REMOTE_LINK');
    expect(md).toContain('18-identifier HIPAA Safe-Harbor scrubber');
    expect(scrubText(md, 'ntfMarkdown').clean).toBe(true);

    // Remote Link absolute URLs normalize to relative Confluence paths so Safe-Harbor URL filtering stays clean.
    const remoteUrlNormalized = renderNtfMarkdown({
      issueKey: 'MED-101',
      issueType: 'Major CAPA',
      status: 'Open',
      ntfPurpose: 'CAPA_ROOT_CAUSE',
      trialId: 'ONC-302',
      siteCode: 'Site-014',
      subjectToken: null,
      deviationCategory: 'OUT_OF_WINDOW_VISIT',
      sopRef: {
        sopCode: 'SOP-GCP-04',
        sopVersion: 'v3.2',
        title: 'Controlled SOP: GCP Protocol Deviation & CAPA Management',
        pageId: 'sop-gcp-04',
        relativeUrl: 'https://mock-site.atlassian.net/wiki/spaces/CLIN/pages/sop-gcp-04',
      },
      sopResolution: 'REMOTE_LINK',
      signatureCount: 0,
      latestSignatureSummary: null,
      additionalDeidentifiedContext: null,
    });
    expect(remoteUrlNormalized).toContain('/wiki/spaces/CLIN/pages/sop-gcp-04');
    expect(remoteUrlNormalized).not.toContain('https://');
    expect(scrubText(remoteUrlNormalized, 'ntfMarkdown').clean).toBe(true);
  });

  // Large event lists and NTF strings must trim cleanly under 262,144 UTF-8 bytes with `hasMore` / `truncated` flags.
  it('enforces the <= 256 KB (262,144 bytes) response ceiling on oversized arrays or NTF text', () => {
    const oversizedList = Array.from({ length: 500 }, (_, i) => ({
      id: `evt-${i}`,
      detail: 'x'.repeat(1000),
    }));
    const boundedArrayEnvelope = okEnvelope({
      recentEvents: oversizedList,
      hasMore: false,
    });
    expect(Buffer.byteLength(JSON.stringify(boundedArrayEnvelope), 'utf8')).toBeLessThanOrEqual(
      ROVO_RESPONSE_MAX_BYTES
    );
    expect(boundedArrayEnvelope.data?.hasMore).toBe(true);

    const boundedTextEnvelope = enforceResponseBudget<{
      ntfMarkdown: string;
      truncated?: boolean;
    }>({
      ok: true,
      code: 'OK',
      data: {
        ntfMarkdown: 'A'.repeat(400_000),
      },
    });
    expect(Buffer.byteLength(JSON.stringify(boundedTextEnvelope), 'utf8')).toBeLessThanOrEqual(
      ROVO_RESPONSE_MAX_BYTES
    );
    expect(boundedTextEnvelope.data?.truncated).toBe(true);
  });
});

/**
 * Pure mappers converting de-identified Mock EDC/EHR Simulator records into
 * Atlassian Teamwork Graph `WorkItemObject` (`atlassian:work-item`) and
 * `DocumentObject` (`atlassian:document`) payloads.
 *
 * Architecture & Callers:
 * - Called exclusively by `ingestionPipeline.ts` *after* `SafeHarborScrubber`
 *   clears each record so constructed `https://clinguard-sim.invalid/sim/...`
 *   locator URLs never trigger false-positive `HIPAA_14_URL` **Quarantine** blocks.
 * - Grants workspace-wide visibility (`ATLASSIAN_WORKSPACE`) because ingested
 *   records are already de-identified **Deviation Events**, **EHR Build Validations**,
 *   and **External Clinical Summaries**.
 */
import type { DocumentObject, WorkItemObject } from '@forge/teamwork-graph/out/types';
import type {
  SimDocSummaryRecord,
  SimEdcRecord,
  SimEhrValidationRecord,
} from './simulatorModel';

// -----------------------------------------------------------------------------
// Simulator Graph Locators & Workspace ACL Constants
// -----------------------------------------------------------------------------

/** Non-routable RFC-style `.invalid` synthetic base URL for Teamwork Graph object locators. */
const SIM_BASE_URL = 'https://clinguard-sim.invalid/sim';

/** Grants read access across the Atlassian workspace for de-identified simulator objects. */
const WORKSPACE_PERMISSIONS = [
  {
    accessControls: [
      {
        principals: [{ type: 'ATLASSIAN_WORKSPACE' as const }],
      },
    ],
  },
];

// -----------------------------------------------------------------------------
// Entity Mappers
// -----------------------------------------------------------------------------

/**
 * Maps a de-identified external EDC **Deviation Event** to a Teamwork Graph `atlassian:work-item`.
 */
export function mapEdcRecordToGraphObject(
  record: SimEdcRecord,
  updateSequenceNumber: number
): WorkItemObject {
  return {
    schemaVersion: '2.0',
    id: record.recordId,
    updateSequenceNumber,
    displayName: record.title,
    description: record.summary,
    // Constructed post-scrub so the synthetic locator URL does not trip HIPAA_14_URL.
    url: `${SIM_BASE_URL}/edc/${encodeURIComponent(record.recordId)}`,
    createdAt: record.occurredAt,
    lastUpdatedAt: record.occurredAt,
    permissions: WORKSPACE_PERMISSIONS,
    'atlassian:work-item': {
      status: record.severity === 'IRB_REPORTABLE' ? 'IRB Review' : 'Logged',
      // Atlassian's `TwgWorkItemSubtype` ingestion API requires uppercase enums despite lowercase SDK `.d.ts` types.
      subtype: 'ISSUE' as unknown as WorkItemObject['atlassian:work-item']['subtype'],
      // Encode (trialId, siteCode) in `team` so traceability tables surface site grouping.
      team: `${record.trialId}/${record.siteCode}`,
      workItemProject: {
        id: record.trialId,
        name: `Trial ${record.trialId}`,
      },
    },
  };
}

/**
 * Maps a de-identified **EHR Build Validation** record to a Teamwork Graph `atlassian:work-item`.
 */
export function mapEhrValidationToGraphObject(
  validation: SimEhrValidationRecord,
  updateSequenceNumber: number
): WorkItemObject {
  return {
    schemaVersion: '2.0',
    id: validation.validationId,
    updateSequenceNumber,
    displayName: validation.title,
    description: validation.summary,
    url: `${SIM_BASE_URL}/ehr/${encodeURIComponent(validation.validationId)}`,
    createdAt: validation.occurredAt,
    lastUpdatedAt: validation.occurredAt,
    permissions: WORKSPACE_PERMISSIONS,
    'atlassian:work-item': {
      status: `${validation.sourceEnv} ${validation.checkStatus}`,
      // Atlassian's `TwgWorkItemSubtype` ingestion API requires uppercase enums despite lowercase SDK `.d.ts` types.
      subtype: 'TASK' as unknown as WorkItemObject['atlassian:work-item']['subtype'],
      // Store the Jira EHR Build Change key in `team` to anchor cross-system traceability.
      team: validation.anchorChangeKey,
      workItemProject: {
        id: validation.changeId,
        name: `${validation.ehrVendor} ${validation.changeId}`,
      },
    },
  };
}

/**
 * Maps a de-identified **External Clinical Summary** to a Teamwork Graph `atlassian:document`.
 */
export function mapDocSummaryToGraphObject(
  doc: SimDocSummaryRecord,
  updateSequenceNumber: number
): DocumentObject {
  return {
    schemaVersion: '1.0',
    id: doc.docId,
    updateSequenceNumber,
    displayName: doc.title,
    url: `${SIM_BASE_URL}/summary/${encodeURIComponent(doc.docId)}`,
    createdAt: doc.createdAt,
    lastUpdatedAt: doc.lastUpdatedAt,
    permissions: WORKSPACE_PERMISSIONS,
    'atlassian:document': {
      type: {
        // `@forge/teamwork-graph` v5.4.1 requires uppercase `'DOCUMENT'` category.
        category: 'DOCUMENT',
        mimeType: doc.mimeType,
      },
      content: {
        mimeType: doc.mimeType,
        text: doc.contentText,
      },
    },
  };
}

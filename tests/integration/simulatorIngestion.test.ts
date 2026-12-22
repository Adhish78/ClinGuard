import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createForgeMockState,
  drainQueue,
  installVitestForgeMocks,
  resetForgeMockState,
  type ForgeMockState,
} from '../harness/forgeMocks';

/**
 * Integration tests for the Mock EDC/EHR Simulator ingestion pipeline
 * (`src/simulator/ingestionPipeline.ts`, `src/simulator/teamworkGraphMapper.ts`,
 * `src/handlers/escalationConsumer.ts`).
 *
 * Verifies `@forge/teamwork-graph` object mapping (`ATLASSIAN_WORKSPACE`,
 * `source: 'clinguard-sim'`, uppercase `'DOCUMENT'` category), partial/full
 * `setObjects()` error tracking, idempotent `deviation_events` deduplication
 * (ADR-0003), and pre-ingestion Safe-Harbor Quarantine for dirty payloads.
 */

const state: ForgeMockState = createForgeMockState();

describe('Mock EDC/EHR Simulator ingestion, setObjects rejection tracking & deviation_events deduplication', () => {
  beforeEach(async () => {
    vi.resetModules();
    resetForgeMockState(state);
    installVitestForgeMocks(state);
    const { runSchemaMigrations } = await import('../../src/db/migrations');
    await runSchemaMigrations();
  });

  // Verify Teamwork Graph payload shapes and both partial (`rejectedItems`) and full (`response.error`) failures.
  it('maps clean records to Teamwork Graph with ATLASSIAN_WORKSPACE & source tag, and tracks partial rejections and errors', async () => {
    const { onConnectionChange } = await import('../../src/index');
    const connectionId = 'conn-ingest-001';

    // Step 1: Simulate a partial rejection on `EDC-2026-002` while the other 3 objects succeed.
    state.graphRejectedObjectIds.add('EDC-2026-002');
    const res = await onConnectionChange({
      action: 'CREATED',
      connectionId,
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });

    expect(res.success).toBe(true);
    expect(res.ingestion?.acceptedCount).toBe(3);
    expect(res.ingestion?.rejectedCount).toBe(1);
    expect(res.ingestion?.rejectedItems).toHaveLength(1);
    expect(res.ingestion?.rejectedItems[0].id).toBe('EDC-2026-002');
    expect(res.ingestion?.lastError).toContain('1 Teamwork Graph object(s) rejected');

    expect(state.graphSetObjectsCalls[0].properties).toEqual({ source: 'clinguard-sim' });

    // Step 2: Inspect mapped Teamwork Graph payloads for EDC work-item, EHR task, and External Clinical Summary.
    const edcObj = state.graphObjects.get('EDC-2026-001') as Record<string, unknown>;
    expect(edcObj.schemaVersion).toBe('2.0');
    expect(edcObj['atlassian:work-item']).toMatchObject({
      status: 'Logged',
      subtype: 'ISSUE',
      team: 'ONC-302/Site-014',
    });
    expect(edcObj.permissions).toEqual([
      { accessControls: [{ principals: [{ type: 'ATLASSIAN_WORKSPACE' }] }] },
    ]);

    const ehrObj = state.graphObjects.get('EHR-VAL-402-001') as Record<string, unknown>;
    expect(ehrObj.schemaVersion).toBe('2.0');
    expect(ehrObj['atlassian:work-item']).toMatchObject({
      status: 'TST PASSED',
      subtype: 'TASK',
    });

    const docObj = state.graphObjects.get('SUM-ONC-302-014') as Record<string, unknown>;
    expect(docObj.schemaVersion).toBe('1.0');
    expect(docObj['atlassian:document']).toMatchObject({
      type: { category: 'DOCUMENT', mimeType: 'text/plain' },
    });

    // Step 3: Verify full `response.error` handling surfaces cleanly in `ingestion.lastError`.
    state.graphRejectedObjectIds.clear();
    state.graphSetObjectsError = 'Rate limited by Teamwork Graph';
    const errRes = await onConnectionChange({
      action: 'UPDATED',
      connectionId,
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });
    expect(errRes.ingestion?.success).toBe(false);
    expect(errRes.ingestion?.lastError).toBe('Rate limited by Teamwork Graph');
  });

  // Verify connector batches mirror into Jira `deviation_events` via `escalation-queue` without duplicates or Jira issues.
  it('enqueues clean EDC/EHR records onto escalation-queue and deduplicates deviation_events without creating Jira issues', async () => {
    const { onConnectionChange, escalationConsumer } = await import('../../src/index');
    const connectionId = 'conn-dedup-001';

    // Step 1: Initial sync populates 3 SQL rows (2 EDC Minor Deviations + 1 EHR TST validation).
    await onConnectionChange({
      action: 'CREATED',
      connectionId,
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });

    const firstDrain = await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(firstDrain.processed).toBe(3);
    expect(firstDrain.retried).toBe(0);

    const deviationRows = state.tables.get('deviation_events')?.rows ?? [];
    expect(deviationRows).toHaveLength(3);
    expect(deviationRows.map((r) => `${r.source_system}:${r.external_record_id}`).sort()).toEqual([
      'EDC:EDC-2026-001',
      'EDC:EDC-2026-002',
      'EHR:EHR-VAL-402-001',
    ]);

    // Step 2: Re-syncing the same baseline records must deduplicate cleanly on `(source_system, external_record_id)`.
    await onConnectionChange({
      action: 'UPDATED',
      connectionId,
      configProperties: { sandboxMode: 'clinical-ehr-demo' },
    });

    const secondDrain = await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(secondDrain.processed).toBe(3);
    expect(secondDrain.retried).toBe(0);
    expect(state.tables.get('deviation_events')?.rows).toHaveLength(3);
    expect(state.apiCalls.some((c) => c.method === 'POST' && c.path.includes('/rest/api/3/issue'))).toBe(false);
  });

  // Pre-ingestion Safe-Harbor scrubbing must reject PHI before `graph.setObjects()` or `escalation-queue` enqueue.
  it('blocks dirty PHI payloads pre-ingestion before Teamwork Graph or deviation_events writes', async () => {
    const { ingestSimulatorBatch } = await import('../../src/simulator/ingestionPipeline');
    const { escalationConsumer } = await import('../../src/index');

    // Seed a single tainted EDC record containing MRN and full DOB directly into simulator KVS.
    state.kvs.set('sim:edc-records', [
      {
        recordId: 'EDC-DIRTY-001',
        sourceSystem: 'EDC',
        trialId: 'ONC-302',
        siteCode: 'Site-014',
        subjectToken: 'SUBJ-014-888',
        severity: 'MINOR_DEVIATION',
        deviationCategory: 'OUT_OF_WINDOW_VISIT',
        title: 'Dirty Record',
        summary: 'Patient MRN-88421 DOB: 1984-07-19 missed visit.',
        occurredAt: new Date().toISOString(),
      },
    ]);
    state.kvs.set('sim:ehr-validations', []);
    state.kvs.set('sim:doc-summaries', []);

    // Step 1: Ingestion rejects the dirty record before Teamwork Graph or `deviation_events` receives it.
    const result = await ingestSimulatorBatch('conn-phi-001');
    expect(result.rejectedPhiCount).toBe(1);
    expect(result.cleanCount).toBe(0);
    expect(state.graphObjects.size).toBe(0);

    await drainQueue(state, 'escalation-queue', escalationConsumer);
    expect(state.tables.get('deviation_events')?.rows ?? []).toHaveLength(0);

    // Step 2: Confirm redacted `REJECTED_PRE_INGEST` audit entry and `QA_ONLY` quarantine digest.
    const scrubRows = state.tables.get('scrub_audit_log')?.rows ?? [];
    expect(scrubRows).toHaveLength(1);
    expect(scrubRows[0].status).toBe('REJECTED_PRE_INGEST');
    expect(String(scrubRows[0].redacted_excerpt)).not.toContain('MRN-88421');
    expect(String(scrubRows[0].redacted_excerpt)).not.toContain('1984-07-19');
    expect(String(scrubRows[0].matched_rule_ids)).toContain('HIPAA_08_MRN');
    expect(String(scrubRows[0].matched_rule_ids)).toContain('HIPAA_03_DATE_SPECIFIC');

    const digestRows = state.tables.get('digest_feed')?.rows ?? [];
    expect(digestRows).toHaveLength(1);
    expect(digestRows[0].event_type).toBe('QUARANTINE_RAISED');
    expect(digestRows[0].visibility_scope).toBe('QA_ONLY');
  });
});

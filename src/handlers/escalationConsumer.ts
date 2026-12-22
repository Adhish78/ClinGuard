/**
 * `@forge/events` async consumer for `escalation-queue` (`escalationConsumerFn` in `manifest.yml`,
 * 900s timeout, serialized per partition key via `concurrency: { key, limit: 1 }`).
 *
 * Architecture & Callers:
 * - Consumes `EDC_DEVIATION`, `JIRA_DEVIATION`, and `EHR_VALIDATION` messages produced by
 *   `../simulator/ingestionPipeline` and `./jiraIssueTrigger` (ADR-0003).
 * - Persists records idempotently into Jira-anchored `@forge/sql` `deviation_events`, then
 *   delegates pure policy decisions to `../escalation/escalationPolicy` before creating or
 *   consolidating **Major CAPA** work items, stamping **EHR Build Change** promotion gates,
 *   attaching **Controlled SOP** Remote Links, and publishing **Zero-PHI Clinical Digest** alerts.
 * - Covered by `tests/integration/capaEscalation.test.ts` and `tests/integration/ehrBuildValidation.test.ts`.
 */
import type { AsyncEvent } from '@forge/events';
import {
  countEventsLinkedToCapa,
  getDeviationEventBySource,
  listEhrValidationsForIssueOrChange,
  listTrailing30DayUnescalatedMinorEvents,
  stampEscalatedCapaKey,
  syncJiraDeviationEvent,
  upsertDeviationEvent,
  type StoredDeviationEvent,
  type UpsertDeviationEventResult,
} from '../db/deviationEventsRepo';
import { emitZeroPhiDigest } from '../digests/digestPublisher';
import {
  buildEscalationKey,
  EHR_CAPA_SLA_HOURS,
  evaluateDeviationEscalation,
  evaluateEhrValidationGate,
  IRB_CAPA_SLA_HOURS,
  MINOR_CAPA_SLA_HOURS,
  normalizeDeviationSeverity,
  normalizeNonEmptyString,
  type ControlledSopRef,
} from '../escalation/escalationPolicy';
import {
  attachControlledSopRemoteLink,
  createMajorCapaIssue,
  findActiveCapaByEscalationKey,
  findAnyCapaByEscalationKey,
  linkBlockingCapaToEhrChange,
  linkIssueToCapa,
  syncEhrChangeGateState,
  updateCapaLinkedCount,
} from '../escalation/jiraEscalationClient';
import { resolveControlledSopForCategory } from '../escalation/sopMappingStore';
import type { EscalationQueueMessage } from '../simulator/ingestionPipeline';
import type { SimEhrValidationRecord } from '../simulator/simulatorModel';

// -----------------------------------------------------------------------------
// Consumer Outcome Contracts
// -----------------------------------------------------------------------------

/** Granular compliance action taken after upserting a `deviation_events` row. */
export type EscalationOutcome =
  | 'IGNORED'
  | 'SKIP_QUARANTINED'
  | 'SKIP_MISSING_FIELDS'
  | 'BELOW_THRESHOLD'
  | 'ALREADY_ESCALATED'
  | 'CAPA_TRIGGERED'
  | 'CAPA_UPDATED'
  | 'EHR_STORED';

/** Structured summary returned by `escalationConsumer` for queue telemetry and integration assertions. */
export interface EscalationConsumerResult {
  readonly ok: boolean;
  readonly status: 'UPSERTED' | 'DEDUPLICATED' | 'IGNORED';
  readonly escalationOutcome?: EscalationOutcome;
  readonly capaKey?: string | null;
  readonly detail?: UpsertDeviationEventResult;
}

// -----------------------------------------------------------------------------
// Shared Jira Linking & Digest Helpers
// -----------------------------------------------------------------------------

/** Deduplicates Jira issue keys across contributing events and links each to the **Major CAPA**. */
async function linkEligibleJiraIssues(
  events: readonly { readonly jiraIssueKey?: string | null }[],
  capaKey: string
): Promise<void> {
  const seenKeys = new Set<string>();
  for (const evt of events) {
    const issueKey = normalizeNonEmptyString(evt.jiraIssueKey);
    if (issueKey && !seenKeys.has(issueKey)) {
      seenKeys.add(issueKey);
      await linkIssueToCapa(issueKey, capaKey);
    }
  }
}

/**
 * Completes post-creation wiring for a newly triggered clinical **Major CAPA**:
 * attaches its **Controlled SOP** Confluence Remote Link and emits a `CAPA_TRIGGERED`
 * **Zero-PHI Clinical Digest** (ADR-0002).
 */
async function finalizeTriggeredCapa(params: {
  capaKey: string;
  row: StoredDeviationEvent;
  sopRef: ControlledSopRef;
  thresholdTrigger: string;
  slaHours: number;
  actionRequired: string;
  now: Date;
}): Promise<void> {
  await Promise.all([
    attachControlledSopRemoteLink(params.capaKey, params.sopRef),
    emitZeroPhiDigest({
      eventType: 'CAPA_TRIGGERED',
      visibilityScope: 'GENERAL',
      trialId: params.row.trialId,
      siteCode: params.row.siteCode,
      issueKey: params.row.jiraIssueKey,
      capaKey: params.capaKey,
      thresholdTrigger: params.thresholdTrigger,
      deviationCategory: params.row.deviationCategory,
      sopCode: params.sopRef.sopCode,
      sopVersion: params.sopRef.sopVersion,
      slaHours: params.slaHours,
      actionRequired: params.actionRequired,
      createdAtUtc: params.now.toISOString(),
    }),
  ]);
}

// -----------------------------------------------------------------------------
// Clinical Deviation & 3-in-30 Threshold Escalation
// -----------------------------------------------------------------------------

/**
 * Evaluates an **IRB-Reportable Deviation**, which opens its own dedicated **Major CAPA**
 * immediately (24h SLA) rather than sharing the 3-in-30 **Minor Deviation** pool.
 * Also repairs partial/retried runs where the CAPA issue exists in Jira but `deviation_events`
 * or Remote Link/digest finalization did not yet finish.
 */
async function evaluateIrbDeviation(
  row: StoredDeviationEvent,
  now: Date
): Promise<{ outcome: EscalationOutcome; capaKey: string | null }> {
  // Check whether an IRB Major CAPA already exists in Jira for this `(sourceSystem, externalRecordId)`.
  const irbEscalationKey = buildEscalationKey({
    kind: 'IRB_REPORTABLE',
    sourceSystem: row.sourceSystem,
    externalRecordId: row.externalRecordId,
  });
  const existingIrbCapaKey = await findAnyCapaByEscalationKey(irbEscalationKey);

  const decision = evaluateDeviationEscalation({
    sourceSystem: row.sourceSystem,
    externalRecordId: row.externalRecordId,
    severity: row.severity,
    trialId: row.trialId,
    siteCode: row.siteCode,
    quarantined: row.quarantined,
    now,
    eventsInWindow: [],
    openMinorCapaKey: null,
    existingIrbCapaKey,
  });

  // Resume/deduplicate when an IRB CAPA already exists (e.g., queue retry or minor->IRB upgrade).
  if (decision.action === 'ALREADY_ESCALATED') {
    const linkedCount = await countEventsLinkedToCapa(decision.existingCapaKey);
    if (row.escalatedCapaKey !== decision.existingCapaKey) {
      await stampEscalatedCapaKey([row.id], decision.existingCapaKey);
    }
    if (row.jiraIssueKey) {
      await linkIssueToCapa(row.jiraIssueKey, decision.existingCapaKey);
    }

    // If no SQL event was stamped yet, finish SOP linking and emit the initial CAPA_TRIGGERED digest.
    if (linkedCount === 0) {
      const sopRef = await resolveControlledSopForCategory(row.deviationCategory);
      await finalizeTriggeredCapa({
        capaKey: decision.existingCapaKey,
        row,
        sopRef,
        thresholdTrigger: 'IRB-Reportable Deviation',
        slaHours: IRB_CAPA_SLA_HOURS,
        actionRequired: `Immediate IRB CAPA review due in ${IRB_CAPA_SLA_HOURS}h`,
        now,
      });
      return { outcome: 'CAPA_TRIGGERED', capaKey: decision.existingCapaKey };
    }
    return { outcome: 'ALREADY_ESCALATED', capaKey: decision.existingCapaKey };
  }

  // Create a fresh 24h-SLA IRB Major CAPA, stamp SQL linkage, link Jira issue, and emit digest.
  if (decision.action === 'OPEN_IRB_CAPA') {
    const sopRef = await resolveControlledSopForCategory(row.deviationCategory);
    const created = await createMajorCapaIssue({
      escalationKey: decision.escalationKey,
      capaType: 'IRB_REPORTABLE',
      trialId: row.trialId,
      siteCode: row.siteCode,
      deviationCategory: row.deviationCategory,
      slaHours: IRB_CAPA_SLA_HOURS,
      sopRef,
      triggerRefs: [row.externalRecordId],
      linkedDeviationCount: 1,
      nowIso: now.toISOString(),
    });
    await stampEscalatedCapaKey([row.id], created.key);
    if (row.jiraIssueKey) {
      await linkIssueToCapa(row.jiraIssueKey, created.key);
    }
    await finalizeTriggeredCapa({
      capaKey: created.key,
      row,
      sopRef,
      thresholdTrigger: 'IRB-Reportable Deviation',
      slaHours: IRB_CAPA_SLA_HOURS,
      actionRequired: `Immediate IRB CAPA review due in ${IRB_CAPA_SLA_HOURS}h`,
      now,
    });
    return { outcome: 'CAPA_TRIGGERED', capaKey: created.key };
  }

  return { outcome: 'IGNORED', capaKey: null };
}

/**
 * Evaluates a persisted **Deviation Event** or **Protocol Deviation** against ClinGuard's
 * deterministic escalation rules: **Quarantine** skip -> IRB immediate CAPA -> 3-in-30
 * `(Trial ID, Site Code)` **Minor Deviation** threshold or open-CAPA consolidation.
 */
async function evaluateStoredClinicalDeviation(
  row: StoredDeviationEvent,
  now: Date
): Promise<{ outcome: EscalationOutcome; capaKey: string | null }> {
  // Never escalate or count a quarantined record.
  if (row.quarantined) {
    return { outcome: 'SKIP_QUARANTINED', capaKey: null };
  }

  const severity = normalizeDeviationSeverity(row.severity);
  if (!severity) {
    return { outcome: 'IGNORED', capaKey: null };
  }

  // Evaluate IRB-Reportable BEFORE checking row.escalatedCapaKey so upgrading an already-escalated
  // minor Jira issue to IRB-Reportable still opens its dedicated IRB Major CAPA.
  if (severity === 'IRB_REPORTABLE') {
    return evaluateIrbDeviation(row, now);
  }

  // Minor deviations already linked to a Major CAPA remain idempotent across retries/updates.
  if (row.escalatedCapaKey) {
    return { outcome: 'ALREADY_ESCALATED', capaKey: row.escalatedCapaKey };
  }

  // Minor Deviation threshold path strictly partitioned by (Trial ID, Site Code)
  const trialId = normalizeNonEmptyString(row.trialId);
  const siteCode = normalizeNonEmptyString(row.siteCode);
  if (!trialId || !siteCode) {
    return { outcome: 'SKIP_MISSING_FIELDS', capaKey: null };
  }

  // Query unescalated trailing 30-day Minor rows and any active threshold CAPA in parallel.
  const minorEscalationKey = buildEscalationKey({
    kind: 'MINOR_THRESHOLD',
    trialId,
    siteCode,
  });

  const [eventsInWindow, openMinorCapaKey] = await Promise.all([
    listTrailing30DayUnescalatedMinorEvents(trialId, siteCode),
    findActiveCapaByEscalationKey(minorEscalationKey),
  ]);

  const decision = evaluateDeviationEscalation({
    sourceSystem: row.sourceSystem,
    externalRecordId: row.externalRecordId,
    severity: row.severity,
    trialId,
    siteCode,
    quarantined: row.quarantined,
    now,
    eventsInWindow,
    openMinorCapaKey,
    existingIrbCapaKey: null,
  });

  if (decision.action === 'SKIP_MISSING_FIELDS') {
    return { outcome: 'SKIP_MISSING_FIELDS', capaKey: null };
  }
  if (decision.action === 'BELOW_THRESHOLD') {
    return { outcome: 'BELOW_THRESHOLD', capaKey: null };
  }

  const sopRef = await resolveControlledSopForCategory(row.deviationCategory);

  // When an open 3-in-30 Major CAPA already exists for `(trialId, siteCode)`, consolidate
  // newly arrived Minor events into it and update linked counts rather than opening a duplicate CAPA.
  if (decision.action === 'CONSOLIDATE_INTO_OPEN_CAPA') {
    const existingLinkedCount = await countEventsLinkedToCapa(decision.existingCapaKey);
    const targetEvents =
      decision.eligibleEvents.length > 0 ? decision.eligibleEvents : [row];
    await stampEscalatedCapaKey(
      targetEvents.map((e) => e.id),
      decision.existingCapaKey
    );
    await linkEligibleJiraIssues(targetEvents, decision.existingCapaKey);
    const totalLinked = await countEventsLinkedToCapa(decision.existingCapaKey);
    await updateCapaLinkedCount(decision.existingCapaKey, totalLinked, now.toISOString());

    // Recover interrupted initial CAPA creation if Jira had the CAPA before SQL rows were stamped.
    if (existingLinkedCount === 0) {
      await finalizeTriggeredCapa({
        capaKey: decision.existingCapaKey,
        row,
        sopRef,
        thresholdTrigger: `${targetEvents.length}x Minor Deviation in 30d`,
        slaHours: MINOR_CAPA_SLA_HOURS,
        actionRequired: `PI Sign-Off Due in ${MINOR_CAPA_SLA_HOURS}h`,
        now,
      });
      return { outcome: 'CAPA_TRIGGERED', capaKey: decision.existingCapaKey };
    }

    await emitZeroPhiDigest({
      eventType: 'CAPA_UPDATED',
      visibilityScope: 'GENERAL',
      trialId,
      siteCode,
      issueKey: row.jiraIssueKey,
      capaKey: decision.existingCapaKey,
      thresholdTrigger: `Consolidated +${targetEvents.length} Minor Deviation(s) into open CAPA (total ${totalLinked})`,
      deviationCategory: row.deviationCategory,
      sopCode: sopRef.sopCode,
      sopVersion: sopRef.sopVersion,
      slaHours: MINOR_CAPA_SLA_HOURS,
      actionRequired: `Review newly linked deviation on ${decision.existingCapaKey}`,
      createdAtUtc: now.toISOString(),
    });
    return { outcome: 'CAPA_UPDATED', capaKey: decision.existingCapaKey };
  }

  // Threshold met (>= 3 unescalated Minor Deviations in 30d) with no open CAPA: open a 72h Major CAPA.
  if (decision.action === 'OPEN_THRESHOLD_CAPA') {
    const created = await createMajorCapaIssue({
      escalationKey: decision.escalationKey,
      capaType: 'MINOR_THRESHOLD',
      trialId,
      siteCode,
      deviationCategory: row.deviationCategory,
      slaHours: MINOR_CAPA_SLA_HOURS,
      sopRef,
      triggerRefs: decision.eligibleEvents.map((e) => e.externalRecordId),
      linkedDeviationCount: decision.eligibleEvents.length,
      nowIso: now.toISOString(),
    });

    await stampEscalatedCapaKey(
      decision.eligibleEvents.map((e) => e.id),
      created.key
    );
    await linkEligibleJiraIssues(decision.eligibleEvents, created.key);
    await finalizeTriggeredCapa({
      capaKey: created.key,
      row,
      sopRef,
      thresholdTrigger: `${decision.eligibleEvents.length}x Minor Deviation in 30d`,
      slaHours: MINOR_CAPA_SLA_HOURS,
      actionRequired: `PI Sign-Off Due in ${MINOR_CAPA_SLA_HOURS}h`,
      now,
    });

    return { outcome: 'CAPA_TRIGGERED', capaKey: created.key };
  }

  return { outcome: 'IGNORED', capaKey: null };
}

// -----------------------------------------------------------------------------
// HealthIT EHR Build Validation Gate Evaluation
// -----------------------------------------------------------------------------

/** Attaches the EHR SUP failure **Controlled SOP** link and publishes a `CAPA_TRIGGERED` digest. */
async function finalizeSupTriggeredCapa(params: {
  capaKey: string;
  rec: SimEhrValidationRecord;
  sopRef: ControlledSopRef;
  now: Date;
}): Promise<void> {
  await Promise.all([
    attachControlledSopRemoteLink(params.capaKey, params.sopRef),
    emitZeroPhiDigest({
      eventType: 'CAPA_TRIGGERED',
      visibilityScope: 'GENERAL',
      issueKey: params.rec.anchorChangeKey,
      capaKey: params.capaKey,
      changeKey: params.rec.anchorChangeKey,
      thresholdTrigger: `SUP EHR Build Validation Failed (${params.rec.changeId})`,
      deviationCategory: 'EHR_SUP_FAILURE',
      ehrEnv: 'SUP',
      checkStatus: 'FAILED',
      sopCode: params.sopRef.sopCode,
      sopVersion: params.sopRef.sopVersion,
      slaHours: EHR_CAPA_SLA_HOURS,
      actionRequired: `Resolve SUP Major CAPA ${params.capaKey} & sign CAPA Closed`,
      createdAtUtc: params.now.toISOString(),
    }),
  ]);
}

/**
 * Evaluates a persisted **EHR Build Validation** (`TST` or `SUP`) against the anchored
 * Jira **EHR Build Change** gate state:
 * - `TST` `FAILED` / `PASSED` toggles `tst-failed` without opening a **Major CAPA**.
 * - `SUP` `FAILED` opens at most one active **Major CAPA** per `changeId`, creates a `Blocks`
 *   link to `anchorChangeKey`, and stamps `promotion-blocked`.
 * - `SUP` `PASSED` updates validation status while keeping `promotion-blocked` active until
 *   the blocking **Major CAPA** receives a `CAPA Closed` **Electronic Signature**.
 */
async function evaluateStoredEhrValidation(
  rec: SimEhrValidationRecord,
  row: StoredDeviationEvent,
  inserted: boolean,
  now: Date
): Promise<{ outcome: EscalationOutcome; capaKey: string | null }> {
  // Short-circuit duplicate deliveries unless a failed SUP validation still needs CAPA linkage.
  if (!inserted && (row.escalatedCapaKey !== null || rec.sourceEnv === 'TST' || rec.checkStatus === 'PASSED')) {
    return {
      outcome: row.escalatedCapaKey ? 'ALREADY_ESCALATED' : 'EHR_STORED',
      capaKey: row.escalatedCapaKey,
    };
  }

  const escKey = buildEscalationKey({
    kind: 'EHR_SUP_FAILURE',
    changeId: rec.changeId,
  });

  // Load active SUP Major CAPA (for SUP checks) or prior TST history (to decide CLEARED digest emission).
  const [activeSupCapaKey, priorEvents] = await Promise.all([
    rec.sourceEnv === 'SUP' ? findActiveCapaByEscalationKey(escKey) : Promise.resolve(null),
    rec.sourceEnv === 'TST' && rec.checkStatus === 'PASSED'
      ? listEhrValidationsForIssueOrChange(rec.anchorChangeKey, rec.changeId)
      : Promise.resolve([]),
  ]);

  const decision = evaluateEhrValidationGate({
    sourceEnv: rec.sourceEnv,
    checkStatus: rec.checkStatus,
    changeId: rec.changeId,
    activeSupCapaKey,
  });

  // TST failure: flag the linked EHR Build Change without opening a Major CAPA.
  if (decision.action === 'FLAG_TST_FAILED') {
    await syncEhrChangeGateState({
      anchorChangeKey: rec.anchorChangeKey,
      changeId: rec.changeId,
      tstStatus: 'FAILED',
      tstFailed: true,
      addLabels: ['tst-failed'],
      occurredAtUtc: rec.occurredAt,
    });
    await emitZeroPhiDigest({
      eventType: 'EHR_VALIDATION_FAILED',
      visibilityScope: 'GENERAL',
      issueKey: rec.anchorChangeKey,
      changeKey: rec.anchorChangeKey,
      ehrEnv: 'TST',
      checkStatus: 'FAILED',
      deviationCategory: 'EHR_BUILD_VALIDATION',
      actionRequired: `Remediate TST validation failure on ${rec.changeId}`,
      createdAtUtc: now.toISOString(),
    });
    return { outcome: 'EHR_STORED', capaKey: null };
  }

  // TST passed: clear `tst-failed` and emit `EHR_VALIDATION_CLEARED` only if a prior failure existed.
  if (decision.action === 'CLEAR_TST_FAILED') {
    const syncRes = await syncEhrChangeGateState({
      anchorChangeKey: rec.anchorChangeKey,
      changeId: rec.changeId,
      tstStatus: 'PASSED',
      tstFailed: false,
      removeLabels: ['tst-failed'],
      occurredAtUtc: rec.occurredAt,
    });
    const latestPriorTst = priorEvents.find(
      (evt) => evt.id !== row.id && (evt.severity === 'TST_FAILED' || evt.severity === 'TST_PASSED')
    );
    const hadPriorUnclearTstFailure = latestPriorTst?.severity === 'TST_FAILED';
    if (syncRes.hadTstFailed || hadPriorUnclearTstFailure) {
      await emitZeroPhiDigest({
        eventType: 'EHR_VALIDATION_CLEARED',
        visibilityScope: 'GENERAL',
        issueKey: rec.anchorChangeKey,
        changeKey: rec.anchorChangeKey,
        ehrEnv: 'TST',
        checkStatus: 'PASSED',
        deviationCategory: 'EHR_BUILD_VALIDATION',
        actionRequired: `TST validation passed for ${rec.changeId}; tst-failed cleared`,
        createdAtUtc: now.toISOString(),
      });
    }
    return { outcome: 'EHR_STORED', capaKey: null };
  }

  // SUP failure with no open CAPA: open a 24h SUP Major CAPA, add `Blocks` link, and apply `promotion-blocked`.
  if (decision.action === 'OPEN_SUP_CAPA_AND_HOLD') {
    const sopRef = await resolveControlledSopForCategory('EHR_SUP_FAILURE');
    const created = await createMajorCapaIssue({
      escalationKey: decision.escalationKey,
      capaType: 'EHR_SUP_FAILURE',
      trialId: null,
      siteCode: null,
      ehrChangeId: rec.changeId,
      anchorChangeKey: rec.anchorChangeKey,
      deviationCategory: 'EHR_SUP_FAILURE',
      slaHours: EHR_CAPA_SLA_HOURS,
      sopRef,
      triggerRefs: [rec.validationId],
      linkedDeviationCount: 1,
      nowIso: now.toISOString(),
    });

    await stampEscalatedCapaKey([row.id], created.key);
    await linkBlockingCapaToEhrChange(created.key, rec.anchorChangeKey);
    await syncEhrChangeGateState({
      anchorChangeKey: rec.anchorChangeKey,
      changeId: rec.changeId,
      supStatus: 'FAILED',
      promotionBlocked: true,
      activeSupCapaKey: created.key,
      addLabels: ['promotion-blocked'],
      occurredAtUtc: rec.occurredAt,
    });
    await finalizeSupTriggeredCapa({ capaKey: created.key, rec, sopRef, now });
    return { outcome: 'CAPA_TRIGGERED', capaKey: created.key };
  }

  // Repeated SUP failure while an active SUP Major CAPA is already open: consolidate onto the same CAPA.
  if (decision.action === 'HOLD_WITH_EXISTING_SUP_CAPA') {
    const existingLinkedCount = await countEventsLinkedToCapa(decision.existingCapaKey);
    if (row.escalatedCapaKey !== decision.existingCapaKey) {
      await stampEscalatedCapaKey([row.id], decision.existingCapaKey);
    }
    await linkBlockingCapaToEhrChange(decision.existingCapaKey, rec.anchorChangeKey);
    await syncEhrChangeGateState({
      anchorChangeKey: rec.anchorChangeKey,
      changeId: rec.changeId,
      supStatus: 'FAILED',
      promotionBlocked: true,
      activeSupCapaKey: decision.existingCapaKey,
      addLabels: ['promotion-blocked'],
      occurredAtUtc: rec.occurredAt,
    });

    const sopRef = await resolveControlledSopForCategory('EHR_SUP_FAILURE');
    if (existingLinkedCount === 0) {
      await finalizeSupTriggeredCapa({ capaKey: decision.existingCapaKey, rec, sopRef, now });
      return { outcome: 'CAPA_TRIGGERED', capaKey: decision.existingCapaKey };
    }

    if (inserted) {
      const totalLinked = await countEventsLinkedToCapa(decision.existingCapaKey);
      await updateCapaLinkedCount(decision.existingCapaKey, totalLinked, now.toISOString());
      await emitZeroPhiDigest({
        eventType: 'CAPA_UPDATED',
        visibilityScope: 'GENERAL',
        issueKey: rec.anchorChangeKey,
        capaKey: decision.existingCapaKey,
        changeKey: rec.anchorChangeKey,
        thresholdTrigger: `Additional SUP validation failure on ${rec.changeId}`,
        deviationCategory: 'EHR_SUP_FAILURE',
        ehrEnv: 'SUP',
        checkStatus: 'FAILED',
        sopCode: sopRef.sopCode,
        sopVersion: sopRef.sopVersion,
        slaHours: EHR_CAPA_SLA_HOURS,
        actionRequired: `Hold remains active on ${rec.anchorChangeKey}`,
        createdAtUtc: now.toISOString(),
      });
      return { outcome: 'CAPA_UPDATED', capaKey: decision.existingCapaKey };
    }

    return { outcome: 'ALREADY_ESCALATED', capaKey: decision.existingCapaKey };
  }

  // SUP passed while a prior SUP Major CAPA is still open: record pass status but preserve promotion hold.
  if (decision.action === 'RECORD_SUP_PASSED_HOLD_ACTIVE') {
    await syncEhrChangeGateState({
      anchorChangeKey: rec.anchorChangeKey,
      changeId: rec.changeId,
      supStatus: 'PASSED',
      promotionBlocked: true,
      activeSupCapaKey: decision.existingCapaKey,
      addLabels: ['promotion-blocked'],
      occurredAtUtc: rec.occurredAt,
    });
    return { outcome: 'EHR_STORED', capaKey: decision.existingCapaKey };
  }

  // Clean SUP passed with no open blocking CAPA: record clean SUP status without promotion hold.
  await syncEhrChangeGateState({
    anchorChangeKey: rec.anchorChangeKey,
    changeId: rec.changeId,
    supStatus: 'PASSED',
    promotionBlocked: false,
    activeSupCapaKey: null,
    occurredAtUtc: rec.occurredAt,
  });
  return { outcome: 'EHR_STORED', capaKey: null };
}

// -----------------------------------------------------------------------------
// Queue Consumer Entrypoint
// -----------------------------------------------------------------------------

/**
 * `@forge/events` consumer for `escalation-queue` (`concurrency: { key, limit: 1 }`).
 * Persists normalized external and manual Jira events into `deviation_events` and
 * deterministically evaluates 3-in-30 `(Trial ID, Site Code)` and `IRB-Reportable` CAPA escalation.
 */
export async function escalationConsumer(
  event: AsyncEvent<EscalationQueueMessage>,
  _context: Record<string, unknown>
): Promise<EscalationConsumerResult> {
  // Ignore malformed or empty queue deliveries without throwing retries.
  const body = event?.body;
  if (!body || typeof body !== 'object') {
    return { ok: true, status: 'IGNORED', escalationOutcome: 'IGNORED' };
  }

  const now = new Date();

  // Branch 1: External EDC Deviation Event ingested via Mock EDC/EHR Simulator.
  if (body.kind === 'EDC_DEVIATION' && body.record) {
    const rec = body.record;
    const detail = await upsertDeviationEvent({
      sourceSystem: 'EDC',
      externalRecordId: rec.recordId,
      trialId: rec.trialId,
      siteCode: rec.siteCode,
      subjectToken: rec.subjectToken,
      severity: rec.severity,
      deviationCategory: rec.deviationCategory,
      occurredAt: rec.occurredAt,
      quarantined: false,
    });

    // Reload the persisted row (preserving any existing `escalated_capa_key`) and evaluate escalation.
    const row = await getDeviationEventBySource('EDC', rec.recordId);
    const evalResult = row
      ? await evaluateStoredClinicalDeviation(row, now)
      : { outcome: 'IGNORED' as const, capaKey: null };

    return {
      ok: true,
      status: detail.inserted ? 'UPSERTED' : 'DEDUPLICATED',
      escalationOutcome: evalResult.outcome,
      capaKey: evalResult.capaKey,
      detail,
    };
  }

  // Branch 2: Manual Jira Protocol Deviation synced from `jiraIssueTrigger` or post-Quarantine clearance.
  if (body.kind === 'JIRA_DEVIATION' && body.record) {
    const rec = body.record;
    const synced = await syncJiraDeviationEvent({
      sourceSystem: 'JIRA',
      externalRecordId: rec.issueKey,
      trialId: rec.trialId,
      siteCode: rec.siteCode,
      subjectToken: rec.subjectToken ?? null,
      severity: rec.severity,
      deviationCategory: rec.deviationCategory,
      occurredAt: rec.occurredAt,
      jiraIssueKey: rec.issueKey,
      quarantined: rec.quarantined,
    });

    // Evaluate immediately against the synced SQL row (including severity upgrades to IRB-Reportable).
    const evalResult = await evaluateStoredClinicalDeviation(synced.row, now);
    return {
      ok: true,
      status: synced.inserted ? 'UPSERTED' : 'DEDUPLICATED',
      escalationOutcome: evalResult.outcome,
      capaKey: evalResult.capaKey,
      detail: {
        inserted: synced.inserted,
        deduplicated: synced.deduplicated,
        updated: synced.updated,
        sourceSystem: 'JIRA',
        externalRecordId: rec.issueKey,
      },
    };
  }

  // Branch 3: HealthIT EHR Build Validation (`TST` or `SUP`) from the simulator ingestion pipeline.
  if (body.kind === 'EHR_VALIDATION' && body.record) {
    const rec = body.record;
    const detail = await upsertDeviationEvent({
      sourceSystem: 'EHR',
      externalRecordId: rec.validationId,
      severity: `${rec.sourceEnv}_${rec.checkStatus}`,
      deviationCategory: 'EHR_BUILD_VALIDATION',
      occurredAt: rec.occurredAt,
      jiraIssueKey: rec.anchorChangeKey,
      ehrChangeId: rec.changeId,
      quarantined: false,
    });

    // Reload the persisted row and apply TST flag/clear or SUP CAPA + promotion-hold rules.
    const row = await getDeviationEventBySource('EHR', rec.validationId);
    const evalResult = row
      ? await evaluateStoredEhrValidation(rec, row, detail.inserted, now)
      : { outcome: 'EHR_STORED' as const, capaKey: null };

    return {
      ok: true,
      status: detail.inserted ? 'UPSERTED' : 'DEDUPLICATED',
      escalationOutcome: evalResult.outcome,
      capaKey: evalResult.capaKey,
      detail,
    };
  }

  return { ok: true, status: 'IGNORED', escalationOutcome: 'IGNORED' };
}

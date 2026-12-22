/**
 * Pure UI Kit (`render: native`) Issue Panel for `jira:issuePanel` (`ClinGuard Safety & Sign-Off`).
 *
 * Architecture & Callers:
 * - Declared in `manifest.yml` (`clinguard-issue-panel`, resource `frontend/issuePanel`,
 *   bound to `issuePanelResolverFn`) and mounted strictly on `@forge/react` UI Kit
 *   components in a single progressive vertical flow (ADR-0004).
 * - Communicates with `src/resolvers/issuePanelResolver.ts` via `@forge/bridge` `invoke()`
 *   to manage 21 CFR Part 11 **Electronic Signature** workflows, inline 21 CFR §11.200
 *   **Sign-Off PIN** creation/verification, cryptographic SHA-256 tamper-proof history checks,
 *   conditional **Patient-Data Lock (HIPAA Safe-Harbor)** recovery, and user-context
 *   **Linked Trial & Policy Records** (ADR-0003).
 * - Listens on the `@forge/bridge` client event bus (`CLINGUARD_DIGEST_EVENT`) for
 *   real-time notifications relayed from `src/frontend/realtime-bg.jsx` (ADR-0002), and
 *   launches the `clinguard-qa-officer` Rovo agent via `rovo.open()`.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { events, invoke, rovo } from '@forge/bridge';
import ForgeReconciler, {
  Badge,
  Box,
  Button,
  DynamicTable,
  Heading,
  HelperMessage,
  Icon,
  Inline,
  Label,
  Link,
  LoadingButton,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  ProgressBar,
  RadioGroup,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Textfield,
  useProductContext,
} from '@forge/react';
import { CLINGUARD_DIGEST_EVENT } from '../digests/digestViewModel';
import { formatTraceabilitySourceLabel } from '../graph/teamworkGraphViewModel';
import {
  formatFieldLocationLabel,
  formatQuarantineRemainsError,
  formatRescanFailureMessage,
  formatSafeHarborRuleLabel,
} from '../privacy/safeHarborViewModel';
import {
  compactCardStyle,
  compactRootStyle,
  headerDividerStyle,
  tableScrollContainerStyle,
  toolbarStripStyle,
  topDividerStyle,
  workflowStepActiveRowStyle,
  workflowStepDangerRowStyle,
  workflowStepRowStyle,
  workflowStepWarningRowStyle,
} from './uiStyles';

// -----------------------------------------------------------------------------
// DynamicTable Column Definitions
// -----------------------------------------------------------------------------

/** Column schema for the compact 21 CFR Part 11 `Approval History` table. */
const LEDGER_HISTORY_HEAD = {
  cells: [
    { key: 'seqNo', content: '#' },
    { key: 'meaning', content: 'Approval Step' },
    { key: 'signer', content: 'Signed By' },
    { key: 'signedAtUtc', content: 'Signed At (UTC)' },
    { key: 'sod', content: 'Approval Mode' },
    { key: 'sync', content: 'Sync Status' },
    { key: 'entryHash', content: 'Signature Hash' },
  ],
};

/**
 * Column schema for QA-gated redacted **Patient-Data Lock (HIPAA Safe-Harbor)** hits.
 * Never displays raw patient identifiers.
 */
const QUARANTINE_RECORDS_HEAD = {
  cells: [
    { key: 'createdAt', content: 'Detected (UTC)' },
    { key: 'fieldLocation', content: 'Where Found' },
    { key: 'matchedRuleIds', content: 'Detected Data Type(s)' },
    { key: 'redactedExcerpt', content: 'Redacted Preview' },
  ],
};

/**
 * Column schema for plain-English `Linked Trial & Policy Records` rows.
 * Explicit column percentages paired with `isFixedSize` prevent long titles
 * from crushing the `Reference`, `Status`, or `Source` lozenges.
 */
const TEAMWORK_GRAPH_HEAD = {
  cells: [
    { key: 'domainCategory', content: 'Record Type', width: 17 },
    { key: 'reference', content: 'Reference', width: 14 },
    { key: 'title', content: 'Title', width: 37 },
    { key: 'status', content: 'Status', width: 15 },
    { key: 'source', content: 'Source', width: 17 },
  ],
};

/** Maps internal `ChainVerificationStatus` codes to plain-English section titles and appearances. */
function buildChainBanner(effectiveChain) {
  if (!effectiveChain) {
    return {
      appearance: 'information',
      title: 'Tamper-Proof History Check (21 CFR Part 11)',
      body: 'Click Verify Tamper-Proof History to check the cryptographic signature log and confirm this ticket has not been altered after approval.',
    };
  }
  if (effectiveChain.status === 'LEDGER_TAMPER_DETECTED') {
    const detail = effectiveChain.tamperDetail;
    return {
      appearance: 'error',
      title: 'Tamper-Proof History Check (21 CFR Part 11): Tamper Detected (Hash Mismatch)',
      body: `Integrity check failed at record #${effectiveChain.firstMismatchSeqNo ?? '?'} (${detail?.reason ?? 'HASH_MISMATCH'}, ticket ${detail?.issueKey ?? 'unknown'}). Checked ${effectiveChain.totalEntriesChecked} record(s).`,
    };
  }
  if (effectiveChain.status === 'POST_SIGN_MODIFICATION_DETECTED') {
    const drifted =
      Array.isArray(effectiveChain.changedFields) && effectiveChain.changedFields.length > 0
        ? effectiveChain.changedFields.join(', ')
        : 'signed fields';
    return {
      appearance: 'warning',
      title: 'Tamper-Proof History Check (21 CFR Part 11): Edited After Approval (Jira Drift)',
      body: `The cryptographic signature log is intact (${effectiveChain.totalEntriesChecked} record(s)), but live Jira fields changed after sign-off on: ${drifted}.`,
    };
  }
  return {
    appearance: 'success',
    title: 'Tamper-Proof History Check (21 CFR Part 11): Verified (Chain Intact)',
    body: `Verified ${effectiveChain.totalEntriesChecked} record(s) across the site ledger (${effectiveChain.issueEntriesChecked} on this work item). Last checked: ${effectiveChain.checkedAtUtc}.`,
  };
}

/** Maps a workflow step status descriptor to its matching `@forge/react` `xcss` row style. */
function getWorkflowStepRowStyle(step) {
  if (step.status === 'current') {
    return workflowStepActiveRowStyle;
  }
  if (step.status === 'blocked' && step.badgeAppearance === 'removed') {
    return workflowStepDangerRowStyle;
  }
  if (step.status === 'blocked' && step.badgeAppearance === 'moved') {
    return workflowStepWarningRowStyle;
  }
  return workflowStepRowStyle;
}

/** Maps a workflow step status descriptor to its matching UI Kit `Icon`. */
function renderWorkflowStepIcon(step) {
  if (step.status === 'passed' || step.status === 'signed') {
    return <Icon glyph="check-circle" size="small" label="" color="color.icon.success" />;
  }
  if (step.status === 'current') {
    return <Icon glyph="task-in-progress" size="small" label="" color="color.icon.information" />;
  }
  if (step.status === 'blocked' && step.badgeAppearance === 'removed') {
    return <Icon glyph="lock-locked" size="small" label="" color="color.icon.danger" />;
  }
  if (step.status === 'blocked' && step.badgeAppearance === 'moved') {
    return <Icon glyph="warning" size="small" label="" color="color.icon.warning" />;
  }
  if (step.status === 'blocked') {
    return <Icon glyph="lock-locked" size="small" label="" color="color.icon.subtle" />;
  }
  return <Icon glyph="radio-unchecked" size="small" label="" color="color.icon.subtle" />;
}

/**
 * Pure UI Kit (`render: native`) consolidated `jira:issuePanel` console (`ClinGuard Safety & Sign-Off`).
 * Renders a single progressive vertical flow with conditional **Patient-Data Lock** recovery,
 * vertical workflow step cards + `ProgressBar`, inline **Approval Code (Sign-Off PIN)** modal,
 * auto-expanding `Approval History`, `Tamper-Proof History Check`, and `Linked Trial & Policy Records`.
 */
const IssuePanel = () => {
  const productContext = useProductContext();
  const issueKey = productContext?.extension?.issue?.key ?? null;

  // Core compliance snapshot, loading lifecycle, and top-level feedback banners.
  const [state, setState] = useState(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState(null);
  const [actionNotice, setActionNotice] = useState(null);

  // Inline Approval Code (Sign-Off PIN) sign/unlock modal state.
  const [signModalMeaning, setSignModalMeaning] = useState(null);
  const [signPin, setSignPin] = useState('');
  const [submittingSignOff, setSubmittingSignOff] = useState(false);
  const [signModalError, setSignModalError] = useState(null);

  // Returning-signer Change Approval Code modal state.
  const [pinModalOpen, setPinModalOpen] = useState(false);
  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [savingPin, setSavingPin] = useState(false);
  const [pinModalError, setPinModalError] = useState(null);

  // Live Jira issue & comment Safe-Harbor re-scan state for Patient-Data Lock recovery.
  const [rescanningQuarantine, setRescanningQuarantine] = useState(false);
  const [rescanError, setRescanError] = useState(null);

  // Toggle for Approval History table when 0 signatures exist yet (expanded automatically once >=1 exists).
  const [showEmptyHistory, setShowEmptyHistory] = useState(false);

  // On-demand Tamper-Proof History Check state (`ISSUE` or `GLOBAL` scope).
  const [chainResult, setChainResult] = useState(null);
  const [verifyingChain, setVerifyingChain] = useState(false);

  // Linked Trial & Policy Records state and pagination cursor.
  const [graphState, setGraphState] = useState(null);
  const [loadingGraph, setLoadingGraph] = useState(false);
  const [graphError, setGraphError] = useState(null);

  // 1-click Track with ClinGuard onboarding state for untracked standard Jira issues.
  const [trackRole, setTrackRole] = useState('MAJOR_CAPA');
  const [trackingIssue, setTrackingIssue] = useState(false);

  // ---------------------------------------------------------------------------
  // Data Loaders & Real-Time Event Subscription
  // ---------------------------------------------------------------------------

  const loadTeamworkGraph = useCallback(
    async (cursor = null) => {
      if (!issueKey) {
        return;
      }

      setLoadingGraph(true);
      setGraphError(null);

      try {
        // Persisted Teamwork Graph queries cap page size at `first: 25`.
        const result = await invoke('getIssueTeamworkGraph', {
          issueKey,
          first: 25,
          ...(cursor ? { after: cursor } : {}),
        });

        setGraphState((prev) => {
          if (!cursor || !prev) {
            return result;
          }

          const existingIds = new Set((prev.rows ?? []).map((r) => r.id));
          const mergedRows = [
            ...(prev.rows ?? []),
            ...(result.rows ?? []).filter((r) => !existingIds.has(r.id)),
          ];

          return {
            ...result,
            rows: mergedRows,
          };
        });
      } catch (err) {
        setGraphError(
          err instanceof Error ? err.message : 'Unable to load linked trial and policy records.'
        );
      } finally {
        setLoadingGraph(false);
      }
    },
    [issueKey]
  );

  const loadState = useCallback(async () => {
    if (!issueKey) {
      setLoading(false);
      return;
    }

    setLoading(true);
    setErrorMsg(null);

    try {
      const result = await invoke('getIssueComplianceState', { issueKey });
      setState(result);
      setChainResult(result?.chainVerification ?? null);
      if (!result?.quarantined) {
        setRescanError(null);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load safety and sign-off status.');
    } finally {
      setLoading(false);
    }
  }, [issueKey]);

  useEffect(() => {
    loadState();
    loadTeamworkGraph();
  }, [loadState, loadTeamworkGraph]);

  // Subscribe to real-time digests relayed by `realtime-bg.jsx` (ADR-0002) for this issue.
  useEffect(() => {
    let subscription = null;

    events
      .on(CLINGUARD_DIGEST_EVENT, (payload) => {
        if (!payload || !issueKey) {
          return;
        }

        if (payload.issueKey === issueKey || payload.capaKey === issueKey) {
          if (payload.eventType === 'SIGN_OFF_REJECTED') {
            setErrorMsg(
              payload.actionRequired === 'QUARANTINE_PHI_REMAINS'
                ? 'Unlock blocked: patient data was detected on the ticket before clearance completed. Remove all patient identifiers and try again.'
                : `Approval could not be completed (${payload.actionRequired ?? 'precondition changed'}).`
            );
          } else if (payload.eventType === 'SIGN_OFF_RECORDED') {
            setActionNotice('Approval recorded and synced to the tamper-proof history.');
          } else if (payload.eventType === 'QUARANTINE_CLEARED') {
            setActionNotice(
              'Patient-Data Lock cleared. Complete a fresh Step 1: Reviewed signature before final approval.'
            );
          } else if (payload.eventType === 'QUARANTINE_RAISED') {
            setActionNotice(
              'Patient-Data Lock activated: potential patient identifiers were caught by HIPAA Safe-Harbor scanning.'
            );
          }

          loadState();
        }
      })
      .then((sub) => {
        subscription = sub;
      })
      .catch(() => undefined);

    return () => {
      if (subscription && typeof subscription.unsubscribe === 'function') {
        subscription.unsubscribe();
      }
    };
  }, [issueKey, loadState]);

  // ---------------------------------------------------------------------------
  // User Action Handlers
  // ---------------------------------------------------------------------------

  const handleVerifyChain = async (scope = 'ISSUE') => {
    if (scope === 'ISSUE' && !issueKey) {
      return;
    }

    setVerifyingChain(true);
    setErrorMsg(null);

    try {
      const verified = await invoke('verifyIssuePart11Chain', {
        scope,
        issueKey: scope === 'GLOBAL' ? undefined : issueKey,
      });
      setChainResult(verified);
      const verdictLabel =
        verified.status === 'CHAIN_VALID'
          ? 'Verified (Chain Intact)'
          : verified.status === 'POST_SIGN_MODIFICATION_DETECTED'
            ? 'Edited After Approval (Jira Drift)'
            : 'Tamper Detected (Hash Mismatch)';
      setActionNotice(
        `Tamper-proof history check finished: ${verdictLabel} (${verified.totalEntriesChecked} record(s) checked).`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to verify tamper-proof history.');
    } finally {
      setVerifyingChain(false);
    }
  };

  /** Opens the `clinguard-qa-officer` Rovo agent with a unified Core Walkthrough handoff prompt. */
  const handleOpenRovo = () => {
    rovo
      .open({
        type: 'forge',
        agentKey: 'clinguard-qa-officer',
        agentName: 'ClinGuard QA Officer',
        prompt: issueKey
          ? `Review ${issueKey}: summarize Site-014 30-day deviation history, linked Controlled SOP, and draft a Safe-Harbor Note to File`
          : 'Summarize Site-014 30-day mistakes, linked SOP, and draft a Note to File',
      })
      .catch(() => undefined);
  };

  /** Brings an untracked standard Jira issue under ClinGuard governance in one click. */
  const handleTrackWithClinGuard = async () => {
    if (!issueKey) {
      return;
    }

    setTrackingIssue(true);
    setErrorMsg(null);
    setActionNotice(null);

    try {
      const updated = await invoke('trackIssueWithClinGuard', {
        issueKey,
        issueRole: trackRole,
      });
      setState(updated);
      setChainResult(updated?.chainVerification ?? null);
      setActionNotice(
        `Now tracking ${issueKey} with ClinGuard as ${updated?.supportedIssueType ?? 'Major CAPA'}.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to track work item with ClinGuard.');
    } finally {
      setTrackingIssue(false);
    }
  };

  const openChangeCodeModal = () => {
    setSignModalMeaning(null);
    setSignPin('');
    setSignModalError(null);
    setPinModalError(null);
    setCurrentPin('');
    setNewPin('');
    setPinModalOpen(true);
  };

  const handleEnrollOrUpdatePin = async () => {
    setSavingPin(true);
    setPinModalError(null);

    try {
      await invoke('enrollOrUpdatePin', {
        currentPin,
        newPin,
      });
      setPinModalOpen(false);
      setCurrentPin('');
      setNewPin('');
      setActionNotice('Approval Code (Sign-Off PIN) updated.');
      await loadState();
    } catch (err) {
      setPinModalError(err instanceof Error ? err.message : 'Failed to update Approval Code.');
    } finally {
      setSavingPin(false);
    }
  };

  /**
   * Re-scans live Jira fields and all comments for remaining PHI before opening
   * the Approval Code modal, failing closed if any patient identifiers remain.
   */
  const handleRescanAndPromptPin = async () => {
    if (!issueKey) {
      return;
    }

    setRescanningQuarantine(true);
    setRescanError(null);
    setErrorMsg(null);

    try {
      const scan = await invoke('rescanIssueForQuarantine', { issueKey });

      if (!scan?.clean) {
        const locations = Array.isArray(scan?.fieldLocations) ? scan.fieldLocations : [];
        const rules = Array.isArray(scan?.matchedRuleIds) ? scan.matchedRuleIds : [];
        setRescanError(formatRescanFailureMessage(locations, rules));
        return;
      }

      setSignModalError(null);
      setSignPin('');
      setSignModalMeaning('Quarantine Cleared');
    } catch (err) {
      setRescanError(
        err instanceof Error ? err.message : 'Failed to re-scan work item and comments.'
      );
    } finally {
      setRescanningQuarantine(false);
    }
  };

  /** Submits an inline or existing Approval Code to sign or clear Patient-Data Lock. */
  const handleSubmitSignOff = async () => {
    if (!signModalMeaning || !issueKey) {
      return;
    }

    setSubmittingSignOff(true);
    setSignModalError(null);

    try {
      const pinPayload = pinEnrolled ? { pin: signPin } : { newPin: signPin };
      const res =
        signModalMeaning === 'Quarantine Cleared'
          ? await invoke('rescanAndClearQuarantine', {
              issueKey,
              ...pinPayload,
            })
          : await invoke('submitSignOff', {
              issueKey,
              meaningOfSignature: signModalMeaning,
              ...pinPayload,
            });

      setSignModalMeaning(null);
      setSignPin('');
      setRescanError(null);
      if (res?.pinEnrolledInline) {
        setState((prev) =>
          prev
            ? {
                ...prev,
                pinStatus: {
                  ...prev.pinStatus,
                  enrolled: true,
                },
              }
            : prev
        );
      }
      setActionNotice(
        res?.pinEnrolledInline
          ? `Approval Code created and "${res.meaningOfSignature}" submitted. Refreshing status...`
          : `Signature "${res.meaningOfSignature}" submitted. Refreshing status...`
      );

      setTimeout(() => {
        loadState();
      }, 1200);
    } catch (err) {
      setSignModalError(formatQuarantineRemainsError(err));
    } finally {
      setSubmittingSignOff(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Loading Guard & Table Projections
  // ---------------------------------------------------------------------------

  if (loading && !state) {
    return (
      <Box xcss={compactRootStyle}>
        <Box xcss={compactCardStyle}>
          <Inline space="space.150" alignBlock="center">
            <Spinner size="medium" />
            <Text color="color.text.subtle">Loading ClinGuard Safety & Sign-Off...</Text>
          </Inline>
        </Box>
      </Box>
    );
  }

  const ledgerRows = (state?.ledgerEntries ?? []).map((entry) => ({
    key: entry.id,
    cells: [
      { key: 'seqNo', content: `#${entry.seqNo}` },
      { key: 'meaning', content: entry.meaningOfSignature },
      { key: 'signer', content: `${entry.signerDisplayName} (${entry.signerRole})` },
      { key: 'signedAtUtc', content: entry.signedAtUtc },
      {
        key: 'sod',
        content: (
          <Lozenge appearance={entry.sodOverride ? 'moved' : 'success'}>
            {entry.sodOverride ? 'Demo Override' : 'Strict SoD'}
          </Lozenge>
        ),
      },
      {
        key: 'sync',
        content: (
          <Lozenge appearance={entry.jiraSyncStatus === 'SYNCED' ? 'success' : 'inprogress'}>
            {entry.jiraSyncStatus === 'SYNCED' ? 'Synced' : entry.jiraSyncStatus}
          </Lozenge>
        ),
      },
      { key: 'entryHash', content: `${String(entry.entryHash).slice(0, 12)}...` },
    ],
  }));

  const quarantineRows = (state?.activeQuarantineRecords ?? []).map((rec) => {
    const ruleLabels = Array.isArray(rec.matchedRuleIds)
      ? rec.matchedRuleIds.map((id) => formatSafeHarborRuleLabel(String(id))).join(', ')
      : '';
    return {
      key: rec.id,
      cells: [
        { key: 'createdAt', content: rec.createdAt },
        { key: 'fieldLocation', content: formatFieldLocationLabel(String(rec.fieldLocation ?? '')) },
        {
          key: 'matchedRuleIds',
          content: <Lozenge appearance="removed">{ruleLabels || 'Sensitive Identifier'}</Lozenge>,
        },
        { key: 'redactedExcerpt', content: rec.redactedExcerpt },
      ],
    };
  });

  const teamworkGraphRows = (graphState?.rows ?? []).map((row) => ({
    key: row.id,
    cells: [
      {
        key: 'domainCategory',
        content: <Lozenge appearance="inprogress">{row.domainCategory}</Lozenge>,
      },
      {
        key: 'reference',
        content: row.url ? (
          <Link href={row.url} openNewTab>
            {row.reference}
          </Link>
        ) : (
          row.reference
        ),
      },
      { key: 'title', content: row.title },
      {
        key: 'status',
        content: <Lozenge appearance={row.statusAppearance ?? 'default'}>{row.status}</Lozenge>,
      },
      {
        key: 'source',
        content: (
          <Lozenge appearance={row.source === 'TEAMWORK_GRAPH' ? 'success' : 'default'}>
            {formatTraceabilitySourceLabel(row.source)}
          </Lozenge>
        ),
      },
    ],
  }));

  const pinEnrolled = Boolean(state?.pinStatus?.enrolled);
  const pinLocked = Boolean(state?.pinStatus?.lockout?.locked);
  const viewModel = state?.viewModel ?? null;
  const effectiveChain = chainResult ?? state?.chainVerification ?? null;
  const chainBanner = buildChainBanner(effectiveChain);

  const nextStepAction = viewModel?.nextStepMeaning
    ? (state?.availableActions ?? []).find(
        (action) => action.meaningOfSignature === viewModel.nextStepMeaning
      ) ?? null
    : null;

  const isQuarantineUnlockModal = signModalMeaning === 'Quarantine Cleared';
  const signModalTitle = pinEnrolled
    ? isQuarantineUnlockModal
      ? 'Confirm Approval Code & Unlock'
      : `Confirm Approval: ${signModalMeaning}`
    : isQuarantineUnlockModal
      ? 'Create Approval Code & Unlock'
      : `Create Approval Code & Sign: ${signModalMeaning}`;
  const signModalSubmitLabel = pinEnrolled
    ? isQuarantineUnlockModal
      ? 'Confirm & Unlock'
      : 'Confirm Electronic Signature'
    : isQuarantineUnlockModal
      ? 'Create Approval Code (6–12 digits) & Unlock'
      : 'Create Approval Code (6–12 digits) & Sign';

  const hasLedgerEntries = ledgerRows.length > 0;
  const showLockCard = Boolean(state?.quarantined || rescanError);

  /** Shared helper rendering a binary-attachment manual review reminder when attachments exist. */
  const renderBinaryAttachmentReminder = (guidance) =>
    state?.attachmentCount > 0 ? (
      <SectionMessage title="Binary Attachment Reminder" appearance="warning">
        <Text>
          {`This work item has ${state.attachmentCount} attachment(s). Automated text scanning does not inspect PDFs, images, or binary files—${guidance}`}
        </Text>
      </SectionMessage>
    ) : null;

  // ---------------------------------------------------------------------------
  // Pure UI Kit Single Progressive Vertical Layout
  // ---------------------------------------------------------------------------

  return (
    <Box xcss={compactRootStyle}>
      <Stack space="space.200">
        {/* Status Badge & Action Bar (Jira issuePanel chrome already shows `ClinGuard Safety & Sign-Off`). */}
        <Box xcss={headerDividerStyle}>
          <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace="space.100">
            <Inline space="space.100" alignBlock="center" shouldWrap rowSpace="space.075">
              {state?.supportedIssueType && (
                <Lozenge appearance="inprogress">{state.supportedIssueType}</Lozenge>
              )}
              {state?.status && <Lozenge appearance="default">{state.status}</Lozenge>}
              {state?.unsignedClosure && <Lozenge appearance="moved">Pending Approval</Lozenge>}
              {state?.quarantined && <Lozenge appearance="removed">Patient-Data Lock Active</Lozenge>}
            </Inline>

            <Inline space="space.100" alignBlock="center" shouldWrap rowSpace="space.075">
              <Button appearance="subtle" iconBefore="refresh" onClick={loadState} isDisabled={loading}>
                Refresh
              </Button>
              <Button appearance="default" onClick={handleOpenRovo}>
                Ask ClinGuard QA Officer
              </Button>
            </Inline>
          </Inline>
        </Box>

        {/* Top-level error and success notices */}
        {errorMsg && (
          <SectionMessage title="ClinGuard Action Needed" appearance="error">
            <Text>{errorMsg}</Text>
          </SectionMessage>
        )}

        {actionNotice && (
          <SectionMessage title="ClinGuard Status Update" appearance="success">
            <Text>{actionNotice}</Text>
          </SectionMessage>
        )}

        {/* Untracked standard Jira issues render a 1-click Track with ClinGuard onboarding card. */}
        {state && !state.supportedIssueType ? (
          <Stack space="space.200">
            {state.quarantined && (
              <SectionMessage title="Patient-Data Lock (HIPAA Safe-Harbor)" appearance="error">
                <Text>
                  Sensitive patient identifiers were detected on this work item. Track with ClinGuard below to run Re-Scan & Unlock (Clear Quarantine) once cleaned.
                </Text>
              </SectionMessage>
            )}
            <Box xcss={compactCardStyle}>
              <SectionMessage title="Track with ClinGuard" appearance="information">
                <Stack space="space.150">
                  <Text>
                    {`This Jira ${state.issueType ?? 'work item'} is not yet tracked by ClinGuard. Enable tracking in one click to unlock step-by-step approvals, Patient-Data Lock recovery, and tamper-proof audit history.`}
                  </Text>
                  <RadioGroup
                    name="track-issue-role"
                    value={trackRole}
                    onChange={(e) => setTrackRole(e?.target?.value ?? 'MAJOR_CAPA')}
                    options={[
                      {
                        name: 'track-issue-role',
                        value: 'MAJOR_CAPA',
                        label: 'Investigation (Major CAPA) — Root-cause investigation and Approved & Closed sign-off (Default)',
                      },
                      {
                        name: 'track-issue-role',
                        value: 'EHR_BUILD_CHANGE',
                        label: 'System Change (EHR Build Change) — Release checks and Approved for Prod Release sign-off',
                      },
                    ]}
                  />
                  <Inline space="space.100">
                    <LoadingButton
                      appearance="primary"
                      isLoading={trackingIssue}
                      onClick={handleTrackWithClinGuard}
                    >
                      Track with ClinGuard
                    </LoadingButton>
                  </Inline>
                </Stack>
              </SectionMessage>
            </Box>
          </Stack>
        ) : state?.supportedIssueType ? (
          <Stack space="space.200">
            {/* Concise Role, Approval Mode, and Approval Code Badges */}
            {viewModel && (
              <Box xcss={toolbarStripStyle}>
                <Inline space="space.100" rowSpace="space.075" alignBlock="center" shouldWrap>
                  <Lozenge appearance={viewModel.sodBadgeAppearance}>
                    {viewModel.sodBadgeLabel}
                  </Lozenge>
                  <Lozenge appearance={pinEnrolled ? 'success' : 'moved'}>
                    {pinEnrolled ? 'Approval Code Set' : 'Approval Code Not Set'}
                  </Lozenge>
                  {state?.signerRoles?.length > 0 && (
                    <Lozenge appearance="default">
                      {`Role: ${state.signerRoles.join(', ')}`}
                    </Lozenge>
                  )}
                </Inline>
              </Box>
            )}

            {/* Surface historical demo overrides only when Strict Two-Person Approval is active on this issue. */}
            {!state?.demoSodOverride && state?.sodOverrideCountOnIssue > 0 && viewModel?.sodWarningText && (
              <SectionMessage
                title={viewModel.sodWarningTitle ?? 'Prior Single-User Demo Override Recorded'}
                appearance="warning"
              >
                <Text>{viewModel.sodWarningText}</Text>
              </SectionMessage>
            )}

            {/* Conditional Patient-Data Lock Card: hidden on clean, unlocked work items. */}
            {showLockCard && (
              <SectionMessage title="Patient-Data Lock (HIPAA Safe-Harbor)" appearance="error">
                <Stack space="space.150">
                  <Text>
                    Potential patient identifiers (PHI) were caught by automated HIPAA Safe-Harbor scanning. Sign-offs and outbound alerts are paused until cleaned and unlocked.
                  </Text>
                  <Text size="small" color="color.text.subtle">
                    Cleanup steps: 1) Remove patient names, dates of birth, medical record numbers (MRNs), phone numbers, emails, or SSNs from the summary, description, custom fields, and comments. 2) Click Re-Scan & Unlock (Clear Quarantine) below.
                  </Text>

                  {rescanError && (
                    <SectionMessage title="Re-Scan Blocked — Patient Data Still Present" appearance="warning">
                      <Text>{rescanError}</Text>
                    </SectionMessage>
                  )}

                  {state?.quarantined && state?.isQaReviewer && (
                    <Stack space="space.150">
                      <DynamicTable
                        caption="Detected Patient-Data Categories (Redacted — QA Reviewers Only)"
                        head={QUARANTINE_RECORDS_HEAD}
                        rows={quarantineRows}
                        rowsPerPage={5}
                        emptyView={
                          <Text color="color.text.subtle">No redacted lock details recorded.</Text>
                        }
                      />

                      {renderBinaryAttachmentReminder('verify attachments manually before unlocking.')}

                      {state?.quarantineClearanceEligibility &&
                        !state.quarantineClearanceEligibility.allowed &&
                        state.quarantineClearanceEligibility.reason && (
                          <SectionMessage title="Unlock Blocked" appearance="warning">
                            <Text>{state.quarantineClearanceEligibility.reason}</Text>
                          </SectionMessage>
                        )}

                      <Inline space="space.100" alignBlock="center" shouldWrap rowSpace="space.075">
                        <LoadingButton
                          appearance="primary"
                          isLoading={rescanningQuarantine}
                          isDisabled={
                            pinLocked ||
                            Boolean(
                              state?.quarantineClearanceEligibility &&
                                !state.quarantineClearanceEligibility.allowed
                            )
                          }
                          onClick={handleRescanAndPromptPin}
                        >
                          Re-Scan & Unlock (Clear Quarantine)
                        </LoadingButton>
                      </Inline>
                    </Stack>
                  )}

                  {state?.quarantined && !state?.isQaReviewer && (
                    <Stack space="space.100">
                      {renderBinaryAttachmentReminder(
                        'a QA Reviewer should verify attachments before unlocking.'
                      )}
                      <SectionMessage title="QA Reviewer Required to Unlock" appearance="warning">
                        <Text>
                          Only an authorized QA Reviewer can inspect redacted lock categories and run Re-Scan & Unlock (Clear Quarantine) with an Approval Code (Sign-Off PIN).
                        </Text>
                      </SectionMessage>
                    </Stack>
                  )}
                </Stack>
              </SectionMessage>
            )}

            {/* Vertical Electronic Signature Workflow Cards & Progress Bar */}
            {viewModel && (
              <Box xcss={compactCardStyle}>
                <Stack space="space.150">
                  <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace="space.075">
                    <Heading as="h4" size="small">
                      Electronic Signature Workflow
                    </Heading>
                    <Inline space="space.100" alignBlock="center">
                      <Lozenge appearance={viewModel.workflowSummaryAppearance}>
                        {viewModel.workflowSummaryLabel}
                      </Lozenge>
                      <Text size="small" color="color.text.subtle">
                        21 CFR Part 11
                      </Text>
                    </Inline>
                  </Inline>

                  <ProgressBar
                    appearance={viewModel.progressAppearance}
                    value={viewModel.progressValue}
                    ariaLabel={`Electronic signature progress: ${viewModel.workflowSummaryLabel}`}
                  />

                  <Stack space="space.100">
                    {(viewModel.workflowSteps ?? []).map((step) => {
                      const showStepAction = Boolean(
                        !state.quarantined &&
                          nextStepAction &&
                          viewModel.nextStepButtonLabel &&
                          step.actionMeaning === nextStepAction.meaningOfSignature
                      );
                      return (
                        <Box key={step.id} xcss={getWorkflowStepRowStyle(step)}>
                          <Stack space="space.075">
                            <Stack space="space.050">
                              <Inline
                                spread="space-between"
                                alignBlock="center"
                                shouldWrap
                                rowSpace="space.050"
                              >
                                <Inline space="space.075" alignBlock="center">
                                  {renderWorkflowStepIcon(step)}
                                  <Text size="small" weight="semibold" color="color.text.subtle">
                                    {step.eyebrow}
                                  </Text>
                                </Inline>
                                <Lozenge appearance={step.badgeAppearance}>
                                  {step.badgeLabel}
                                </Lozenge>
                              </Inline>
                              <Text weight="semibold">{step.title}</Text>
                            </Stack>

                            {step.signerSummary ? (
                              <Inline space="space.100" alignBlock="center" shouldWrap rowSpace="space.050">
                                <Text size="small" color="color.text.subtle">
                                  {`Signed by ${step.signerSummary.signerDisplayName} (${step.signerSummary.signerRole}) · ${step.signerSummary.signedAtUtc}`}
                                </Text>
                                {step.signerSummary.sodOverride && (
                                  <Lozenge appearance="moved">Demo Override</Lozenge>
                                )}
                              </Inline>
                            ) : step.description ? (
                              <Text size="small" color="color.text.subtle">
                                {step.description}
                              </Text>
                            ) : null}

                            {showStepAction && (
                              <Stack space="space.075">
                                <Inline space="space.100" alignBlock="center" shouldWrap>
                                  <Button
                                    appearance="primary"
                                    isDisabled={!nextStepAction.allowed || pinLocked}
                                    onClick={() => {
                                      setSignModalError(null);
                                      setSignPin('');
                                      setSignModalMeaning(nextStepAction.meaningOfSignature);
                                    }}
                                  >
                                    {viewModel.nextStepButtonLabel}
                                  </Button>
                                </Inline>
                                {!nextStepAction.allowed &&
                                  nextStepAction.reason &&
                                  step.status === 'current' && (
                                    <Text size="small" color="color.text.subtle">
                                      {nextStepAction.reason}
                                    </Text>
                                  )}
                              </Stack>
                            )}
                          </Stack>
                        </Box>
                      );
                    })}
                  </Stack>

                  {pinLocked && (
                    <SectionMessage title="Approval Code Locked" appearance="error">
                      <Text>
                        {`Too many failed attempts. Signing is locked for ${state.pinStatus.lockout.remainingSeconds}s or until an Admin resets your code in Settings.`}
                      </Text>
                    </SectionMessage>
                  )}

                  {!state.quarantined &&
                    renderBinaryAttachmentReminder('review attachments manually before signing.')}

                  {!state.quarantined && viewModel.workflowComplete && (
                    <SectionMessage title="Approval Complete" appearance="success">
                      <Text>
                        All required 21 CFR Part 11 Electronic Signatures have been recorded for this work item.
                      </Text>
                    </SectionMessage>
                  )}

                  {!state.quarantined && pinEnrolled && (
                    <Box xcss={topDividerStyle}>
                      <Inline space="space.100">
                        <Button
                          appearance="subtle"
                          isDisabled={pinLocked}
                          onClick={openChangeCodeModal}
                        >
                          Change Code
                        </Button>
                      </Inline>
                    </Box>
                  )}
                </Stack>
              </Box>
            )}

            {/* Compact Approval History (auto-expanded once >=1 signature exists, behind toggle when empty) */}
            <Box xcss={compactCardStyle}>
              <Stack space="space.150">
                <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace="space.075">
                  <Inline space="space.100" alignBlock="center">
                    <Heading as="h4" size="small">
                      Approval History
                    </Heading>
                    <Badge appearance={hasLedgerEntries ? 'added' : 'default'}>
                      {ledgerRows.length}
                    </Badge>
                  </Inline>
                  {!hasLedgerEntries && (
                    <Button
                      appearance="subtle"
                      onClick={() => setShowEmptyHistory((prev) => !prev)}
                    >
                      {showEmptyHistory ? 'Hide Approval History' : 'Show Approval History'}
                    </Button>
                  )}
                </Inline>
                {!hasLedgerEntries && !showEmptyHistory && (
                  <Text size="small" color="color.text.subtle">
                    No Electronic Signatures recorded on this work item yet.
                  </Text>
                )}
                {(hasLedgerEntries || showEmptyHistory) && (
                  <DynamicTable
                    label="Approval History"
                    head={LEDGER_HISTORY_HEAD}
                    rows={ledgerRows}
                    rowsPerPage={10}
                    emptyView={
                      <Text color="color.text.subtle">
                        No Electronic Signatures recorded on this work item yet.
                      </Text>
                    }
                  />
                )}
              </Stack>
            </Box>

            {/* 1-Click Tamper-Proof History Check (21 CFR Part 11) */}
            <Box xcss={compactCardStyle}>
              <Stack space="space.150">
                <Inline space="space.100" alignBlock="center">
                  <Icon
                    glyph="shield"
                    size="small"
                    label=""
                    color={
                      effectiveChain?.status === 'LEDGER_TAMPER_DETECTED'
                        ? 'color.icon.danger'
                        : effectiveChain?.status === 'POST_SIGN_MODIFICATION_DETECTED'
                          ? 'color.icon.warning'
                          : effectiveChain?.status === 'CHAIN_VALID'
                            ? 'color.icon.success'
                            : 'color.icon.subtle'
                    }
                  />
                  <Heading as="h4" size="small">
                    Tamper-Proof History Check (21 CFR Part 11)
                  </Heading>
                </Inline>
                <SectionMessage title={chainBanner.title} appearance={chainBanner.appearance}>
                  <Text>{chainBanner.body}</Text>
                </SectionMessage>
                {effectiveChain && effectiveChain.sodOverrideCount > 0 && (
                  <SectionMessage title="Single-User Demo Mode Overrides Recorded" appearance="information">
                    <Text>
                      {`${effectiveChain.sodOverrideCount} signature record(s) in this check were completed in Single-User Demo Mode (self-approval allowed for testing).`}
                    </Text>
                  </SectionMessage>
                )}
                <Inline space="space.100" rowSpace="space.100" shouldWrap>
                  <LoadingButton
                    appearance="default"
                    isLoading={verifyingChain}
                    onClick={() => handleVerifyChain('ISSUE')}
                  >
                    Verify Tamper-Proof History
                  </LoadingButton>
                  <Button
                    appearance="subtle"
                    isDisabled={verifyingChain}
                    onClick={() => handleVerifyChain('GLOBAL')}
                  >
                    Verify Entire Site Ledger
                  </Button>
                </Inline>
              </Stack>
            </Box>

            {/* Plain-English Linked Trial & Policy Records (Teamwork Graph + Jira Links) */}
            <Box xcss={compactCardStyle}>
              <Stack space="space.150">
                <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace="space.100">
                  <Stack space="space.025">
                    <Heading as="h4" size="small">
                      Linked Trial & Policy Records
                    </Heading>
                    <Text size="small" color="color.text.subtle">
                      Cross-system traceability via Teamwork Graph with direct Jira link fallback.
                    </Text>
                  </Stack>

                  <Inline space="space.100" shouldWrap rowSpace="space.075">
                    {graphState?.pageInfo?.hasNextPage && graphState?.pageInfo?.endCursor && (
                      <LoadingButton
                        appearance="default"
                        isLoading={loadingGraph}
                        onClick={() => loadTeamworkGraph(graphState.pageInfo.endCursor)}
                      >
                        Load More
                      </LoadingButton>
                    )}
                    <LoadingButton
                      appearance="subtle"
                      isLoading={loadingGraph}
                      onClick={() => loadTeamworkGraph(null)}
                    >
                      Refresh Records
                    </LoadingButton>
                  </Inline>
                </Inline>

                <Box xcss={toolbarStripStyle}>
                  {graphState ? (
                    <Inline space="space.200" rowSpace="space.075" alignBlock="center" shouldWrap>
                      <Inline space="space.075" alignBlock="center">
                        <Text size="small" color="color.text.subtle">
                          Trial Events
                        </Text>
                        <Badge appearance="default">
                          {graphState.counts?.externalWorkItems ?? 0}
                        </Badge>
                      </Inline>
                      <Inline space="space.075" alignBlock="center">
                        <Text size="small" color="color.text.subtle">
                          Clinical Summaries
                        </Text>
                        <Badge appearance="default">
                          {graphState.counts?.externalDocuments ?? 0}
                        </Badge>
                      </Inline>
                      <Inline space="space.075" alignBlock="center">
                        <Text size="small" color="color.text.subtle">
                          Linked Tickets
                        </Text>
                        <Badge appearance="default">
                          {graphState.counts?.jiraWorkItems ?? 0}
                        </Badge>
                      </Inline>
                      <Inline space="space.075" alignBlock="center">
                        <Text size="small" color="color.text.subtle">
                          Procedure Docs (SOPs)
                        </Text>
                        <Badge appearance="default">
                          {graphState.counts?.confluencePages ?? 0}
                        </Badge>
                      </Inline>
                    </Inline>
                  ) : (
                    <Text size="small" color="color.text.subtle">
                      Loading linked trial events and Procedure Docs (SOPs)...
                    </Text>
                  )}
                </Box>

                {graphError && (
                  <SectionMessage title="Unable to Load Linked Records" appearance="error">
                    <Text>{graphError}</Text>
                  </SectionMessage>
                )}

                {graphState?.twgStatus === 'QUERY_ERROR' && (
                  <SectionMessage title="Showing Direct Jira & Procedure Links" appearance="information">
                    <Text>
                      Cross-system Teamwork Graph links are currently unavailable; showing directly linked Jira tickets and Procedure Docs (SOPs).
                    </Text>
                  </SectionMessage>
                )}

                <Box xcss={tableScrollContainerStyle}>
                  <DynamicTable
                    isFixedSize
                    label="Linked Trial & Policy Records"
                    head={TEAMWORK_GRAPH_HEAD}
                    rows={teamworkGraphRows}
                    rowsPerPage={10}
                    isLoading={loadingGraph}
                    emptyView={
                      <Text color="color.text.subtle">
                        No linked trial events, tickets, or Procedure Docs (SOPs) found for this work item yet.
                      </Text>
                    }
                  />
                </Box>
              </Stack>
            </Box>
          </Stack>
        ) : null}

        {/* Modal 1: Returning-signer Change Approval Code (`type="password"` masks entry in UI Kit). */}
        <ModalTransition>
          {pinModalOpen && (
            <Modal onClose={() => setPinModalOpen(false)}>
              <ModalHeader>
                <ModalTitle>Change Approval Code (Sign-Off PIN)</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.200">
                  <Text color="color.text.subtle">
                    Choose a 6–12 digit numeric Approval Code (Sign-Off PIN). Repeated digits (e.g.
                    000000) and sequential patterns (e.g. 123456) are rejected.
                  </Text>
                  {pinModalError && (
                    <SectionMessage title="Approval Code Error" appearance="error">
                      <Text>{pinModalError}</Text>
                    </SectionMessage>
                  )}
                  <Stack space="space.075">
                    <Label labelFor="current-pin-input">Current Approval Code (Sign-Off PIN)</Label>
                    <Textfield
                      id="current-pin-input"
                      type="password"
                      value={currentPin}
                      onChange={(e) => setCurrentPin(e.target.value)}
                    />
                  </Stack>
                  <Stack space="space.075">
                    <Label labelFor="new-pin-input">New Approval Code (6–12 digits)</Label>
                    <Textfield
                      id="new-pin-input"
                      type="password"
                      value={newPin}
                      onChange={(e) => setNewPin(e.target.value)}
                    />
                    <HelperMessage>
                      6–12 numeric digits. Repeated or sequential numbers are not permitted.
                    </HelperMessage>
                  </Stack>
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button appearance="subtle" onClick={() => setPinModalOpen(false)}>
                  Cancel
                </Button>
                <LoadingButton
                  appearance="primary"
                  isLoading={savingPin}
                  onClick={handleEnrollOrUpdatePin}
                >
                  Save Approval Code
                </LoadingButton>
              </ModalFooter>
            </Modal>
          )}
        </ModalTransition>

        {/* Modal 2: 21 CFR §11.200 inline Approval Code creation (first-time) or verification (returning signer). */}
        <ModalTransition>
          {signModalMeaning && (
            <Modal onClose={() => setSignModalMeaning(null)}>
              <ModalHeader>
                <ModalTitle>{signModalTitle}</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.200">
                  <Text color="color.text.subtle">
                    {pinEnrolled
                      ? `Enter your Approval Code (Sign-Off PIN) to record "${signModalMeaning}" on ${issueKey ?? 'this work item'} under 21 CFR Part 11.`
                      : `First-time sign-off: create a 6–12 digit numeric Approval Code (Sign-Off PIN) to set up your code and record "${signModalMeaning}" on ${issueKey ?? 'this work item'} in one step. Repeated digits (e.g. 000000) and sequences (e.g. 123456) are rejected.`}
                  </Text>
                  {signModalError && (
                    <SectionMessage title="Signature Rejected" appearance="error">
                      <Text>{signModalError}</Text>
                    </SectionMessage>
                  )}
                  <Stack space="space.075">
                    <Label labelFor="sign-pin-input">
                      {pinEnrolled
                        ? 'Approval Code (Sign-Off PIN)'
                        : 'Create Approval Code (Sign-Off PIN, 6–12 digits)'}
                    </Label>
                    <Textfield
                      id="sign-pin-input"
                      type="password"
                      value={signPin}
                      onChange={(e) => setSignPin(e.target.value)}
                    />
                    {!pinEnrolled && (
                      <HelperMessage>
                        Use 6–12 numeric digits. This code will be used for future 21 CFR Part 11 signatures.
                      </HelperMessage>
                    )}
                  </Stack>
                </Stack>
              </ModalBody>
              <ModalFooter>
                {pinEnrolled && (
                  <Button
                    appearance="subtle"
                    isDisabled={submittingSignOff}
                    onClick={openChangeCodeModal}
                  >
                    Change Code
                  </Button>
                )}
                <Button appearance="subtle" onClick={() => setSignModalMeaning(null)}>
                  Cancel
                </Button>
                <LoadingButton
                  appearance="primary"
                  isLoading={submittingSignOff}
                  onClick={handleSubmitSignOff}
                >
                  {signModalSubmitLabel}
                </LoadingButton>
              </ModalFooter>
            </Modal>
          )}
        </ModalTransition>
      </Stack>
    </Box>
  );
};

// -----------------------------------------------------------------------------
// Forge UI Kit Mount Point
// -----------------------------------------------------------------------------

ForgeReconciler.render(
  <React.StrictMode>
    <IssuePanel />
  </React.StrictMode>
);

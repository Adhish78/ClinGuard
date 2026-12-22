/**
 * Pure UI Kit (`render: native`) Console for `jira:adminPage` and `jira:globalPage`
 * (`ClinGuard Clinical Compliance`).
 *
 * Architecture & Callers:
 * - Declared in `manifest.yml` (`clinguard-admin-page`, `clinguard-global-page`,
 *   resource `frontend/adminPage`, bound to `adminPageResolverFn`) and mounted strictly
 *   on `@forge/react` UI Kit components using an in-page 3-tab layout with no
 *   `pages`/`sections` subpages and no Custom UI iframes (ADR-0004).
 * - Communicates exclusively via `@forge/bridge` `invoke()` with
 *   `src/resolvers/adminPageResolver.ts` (all endpoints require Jira
 *   `ADMINISTER_PROJECTS`, with secondary QA Reviewer allowlist gating on
 *   `QA_ONLY` alerts and `scrub_audit_log`).
 * - Layout:
 *   - Permanent "Interactive Demo: Guided Walkthrough" hub above the tabs (2-step Core
 *     Walkthrough + header `Reset Demo` utility + collapsed `Additional Scenarios` drawer)
 *   - 3 consolidated plain-English tabs:
 *     1. `Action Queue`: Unified alerts (`All`, `General Alerts`, `Privacy Lock Alerts (QA Only)`)
 *        with clickable Jira ticket links, plus QA-gated `Patient-Data Lock Log (Privacy Audit)`
 *        (`All`, `Locked`, `Unlocked`, `Blocked Before Sync`).
 *     2. `Data, SOPs & Integrations`: `Synced Trial & Clinic Records` and
 *        `Linked Procedure Docs (SOPs)` up front, plus collapsed-by-default
 *        `Teamwork Graph Query Keys (Optional)`, `Rovo MCP Tool Access (Read-Only)`, and
 *        `Sync Health & Diagnostics` toggle sections.
 *     3. `Settings`: Editable auto-detected target Jira project selector,
 *        `Single-User Demo Mode (Allows Self-Approval)` vs.
 *        `Strict Two-Person Approval (21 CFR Part 11 SoD)` toggle, optional team role
 *        allowlists, and `Reset User Approval Code`.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { invoke, showFlag } from '@forge/bridge';
import ForgeReconciler, {
  Badge,
  Box,
  Button,
  ButtonGroup,
  Checkbox,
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
  SectionMessage,
  Select,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  Textfield,
  Toggle,
  Tooltip,
  User,
} from '@forge/react';
import {
  buildShowFlagOptions,
  digestEventLabel,
  digestScopeLabel,
  formatDigestDescription,
  lozengeAppearanceForDigestEvent,
} from '../digests/digestViewModel';
import { startDigestFlagSubscriptions } from '../digests/realtimeFlagSubscription';
import { normalizeCategoryKey } from '../escalation/categoryNormalization';
import {
  formatFieldLocationLabel,
  formatQuarantineStatusLabel,
  formatSafeHarborRuleLabel,
  formatScrubSurfaceLabel,
  quarantineStatusAppearance,
} from '../privacy/safeHarborViewModel';
import {
  UI_SPACE,
  adminPageRootStyle,
  cardFooterDividerStyle,
  constrainedFieldStyle,
  demoBannerCardStyle,
  demoScenarioRowActiveStyle,
  demoScenarioRowStyle,
  demoStepActiveCardStyle,
  demoStepCardStyle,
  demoSubPanelStyle,
  demoTicketInputStyle,
  fieldItemStyle,
  headerDividerStyle,
  insetPanelStyle,
  roleFieldItemStyle,
  sectionCardStyle,
  statusStripStyle,
  tabPanelBodyStyle,
  tableScrollContainerStyle,
  toolbarStripStyle,
  topDividerStyle,
} from './uiStyles';

/** Builds a concise banner descriptor for the one-click Controlled SOP auto-setup result. */
const buildAutoSetupBannerState = (result, fallbackBaseUrl) => {
  const createdCount = Number(result?.createdCount ?? 0);
  const reusedCount = Number(result?.reusedCount ?? 0);
  const pages = Array.isArray(result?.pages) ? result.pages : [];
  const failedPages = Array.isArray(result?.failedPages) ? result.failedPages : [];
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  const updatedCapaKeys = Array.isArray(result?.updatedCapaKeys) ? result.updatedCapaKeys : [];
  const hasFailures = failedPages.length > 0;
  const hasWarnings = warnings.length > 0;

  let appearance = 'success';
  let title = 'Controlled SOP Pages Ready & Linked';
  if (pages.length === 0 && hasFailures) {
    appearance = 'error';
    title = 'Controlled SOP Auto-Setup Failed';
  } else if (hasFailures) {
    appearance = 'warning';
    title = 'Controlled SOP Auto-Setup Partially Completed';
  } else if (hasWarnings) {
    appearance = 'warning';
    title = 'Controlled SOP Pages Linked (With Warnings)';
  }

  const capaSummarySuffix =
    updatedCapaKeys.length > 0
      ? ` Updated ${updatedCapaKeys.length} open Major CAPA link(s) (${updatedCapaKeys.join(', ')}).`
      : '';

  return {
    appearance,
    title,
    summaryText:
      pages.length > 0
        ? `Created ${createdCount}, reused ${reusedCount} Controlled SOP page(s) and updated Saved SOP Mappings.${capaSummarySuffix}`
        : (result?.message ?? 'No Controlled SOP pages were created or linked.'),
    pages,
    failedPages: hasFailures && pages.length > 0 ? failedPages : [],
    warnings,
    updatedCapaKeys,
    baseUrlForLinks: result?.siteBaseUrl ?? fallbackBaseUrl,
  };
};

/** Builds a clickable Jira browse URL from an issue key and optional site base URL. */
const buildBrowseUrl = (issueKey, baseUrl) => {
  const cleanBase = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  const encodedKey = encodeURIComponent(String(issueKey ?? '').trim());
  return cleanBase ? `${cleanBase}/browse/${encodedKey}` : `/browse/${encodedKey}`;
};

/** Builds a clickable Confluence URL from a relative `/wiki/...` path and optional site base URL. */
const buildConfluencePageUrl = (relativeUrl, baseUrl) => {
  const cleanPath = String(relativeUrl ?? '').trim();
  if (!cleanPath) {
    return '';
  }
  if (/^https?:\/\//i.test(cleanPath)) {
    return cleanPath;
  }
  const cleanBase = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  const normalizedPath = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
  return cleanBase ? `${cleanBase}${normalizedPath}` : normalizedPath;
};

/** Built-in unlinked placeholder SOP pairs matching `DEFAULT_SOP_CATEGORY_MAPPINGS`. */
const DEFAULT_PLACEHOLDER_SOP_KEYS = new Set([
  'sop-gcp-04|/wiki/spaces/clin/pages/sop-gcp-04',
  'sop-irb-01|/wiki/spaces/clin/pages/sop-irb-01',
  'sop-ehr-02|/wiki/spaces/clin/pages/sop-ehr-02',
]);

/** Returns `true` when an SOP mapping is still an unlinked fresh-install placeholder. */
const isPlaceholderSopRef = (ref) => {
  const pageId = String(ref?.pageId ?? '').trim().toLowerCase();
  const relativeUrl = String(ref?.relativeUrl ?? '').trim().replace(/\/+$/, '').toLowerCase();
  return DEFAULT_PLACEHOLDER_SOP_KEYS.has(`${pageId}|${relativeUrl}`);
};

/** Formats simple singular/plural counts for plain-English status banners. */
const pluralize = (count, singular, plural = `${singular}s`) =>
  `${count} ${count === 1 ? singular : plural}`;

/** Converts an ISO-8601 UTC timestamp into a space-separated string so narrow table cells can wrap cleanly. */
const formatUtcTimestamp = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw) {
    return '';
  }
  return raw
    .replace('T', ' ')
    .replace(/\.\d{1,6}Z$/, ' UTC')
    .replace(/Z$/, ' UTC');
};

const JIRA_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;

const SOP_FORM_FIELDS = [
  { id: 'sop-category', field: 'category', label: 'Deviation / Event Category' },
  { id: 'sop-code', field: 'sopCode', label: 'SOP Code' },
  { id: 'sop-version', field: 'sopVersion', label: 'SOP Version' },
  { id: 'sop-page-id', field: 'pageId', label: 'Confluence Page ID' },
  { id: 'sop-title', field: 'title', label: 'Controlled SOP Title' },
  { id: 'sop-url', field: 'relativeUrl', label: 'Relative Confluence URL' },
];

const ROLE_ALLOWLIST_FIELDS = [
  { id: 'crc-accounts', field: 'crcAccountIds', label: 'CRC / Analyst Account IDs (comma-separated)' },
  { id: 'crc-groups', field: 'crcGroupNames', label: 'CRC / Analyst Group Names' },
  { id: 'crc-group-ids', field: 'crcGroupIds', label: 'CRC / Analyst Group IDs' },
  { id: 'qa-accounts', field: 'qaAccountIds', label: 'QA Reviewer Account IDs' },
  { id: 'qa-groups', field: 'qaGroupNames', label: 'QA Reviewer Group Names' },
  { id: 'qa-group-ids', field: 'qaGroupIds', label: 'QA Reviewer Group IDs' },
  { id: 'pi-accounts', field: 'piAccountIds', label: 'PI / Change Lead Account IDs' },
  { id: 'pi-groups', field: 'piGroupNames', label: 'PI / Change Lead Group Names' },
  { id: 'pi-group-ids', field: 'piGroupIds', label: 'PI / Change Lead Group IDs' },
];

/** Builds standardized Step 1 demo hub feedback for newly opened or already-open tickets. */
const buildStep1OpenFeedback = (issueKey, issueUrl, alreadyOpen) =>
  alreadyOpen
    ? {
        title: 'Step 1 Ticket Already Open',
        appearance: 'information',
        message: `Major CAPA ${issueKey} is already active for Trial ONC-302 / Site-014. Run Step 2 next, or click "Reset Demo" in the top-right corner to replay from a clean baseline.`,
        whereToLook: 'Open the ticket in Jira, or check Action Queue → Compliance Alerts.',
        issueKey,
        issueUrl,
      }
    : {
        title: 'Step 1 Complete: Major CAPA Opened',
        appearance: 'success',
        message: `The 3rd Minor Deviation crossed the 3-in-30 threshold and opened Major CAPA ${issueKey} for Trial ONC-302 / Site-014 with its Controlled SOP linked.`,
        whereToLook: 'Run Step 2 next, or open the ticket in Jira and check Action Queue → Compliance Alerts.',
        issueKey,
        issueUrl,
      };

/** Builds plain-English feedback for EHR release checks and secondary clinical scenarios. */
const buildScenarioFeedback = (label, res, fallbackBaseUrl, details) => {
  const anchorKey =
    res?.provisionedAnchorKey || res?.injectedRecord?.anchorChangeKey || null;
  const enqueuedCount = Number(res?.ingestion?.enqueuedCount ?? 0);
  const provisionedNote = res?.provisionedAnchorKey
    ? ` Auto-created EHR Build Change ticket ${res.provisionedAnchorKey}.`
    : '';
  const suffix =
    enqueuedCount > 0
      ? ' Evaluation is running in the background — watch Action Queue → Compliance Alerts for the live update.'
      : ' This record is already synced in Data, SOPs & Integrations → Synced Trial & Clinic Records.';

  return {
    title: details.title,
    appearance: details.appearance ?? 'information',
    message: `${details.summary}${provisionedNote}${suffix}`,
    whereToLook: details.whereToLook,
    issueKey: anchorKey && JIRA_KEY_PATTERN.test(anchorKey) ? anchorKey : null,
    issueUrl:
      anchorKey && JIRA_KEY_PATTERN.test(anchorKey)
        ? buildBrowseUrl(anchorKey, res?.jiraBaseUrl ?? fallbackBaseUrl)
        : null,
  };
};

// -----------------------------------------------------------------------------
// DynamicTable Column Definitions & Polling Constants
// -----------------------------------------------------------------------------
// Native Forge UI Kit (`@forge/react`) provides `DynamicTable` rather than `<Table>`.

/** Column schema for unified plain-English compliance alerts (`digest_feed`). */
const DIGEST_FEED_HEAD = {
  cells: [
    { key: 'createdAtUtc', content: 'Timestamp (UTC)' },
    { key: 'scope', content: 'Alert Scope' },
    { key: 'eventType', content: 'Event' },
    { key: 'context', content: 'Trial / Site' },
    { key: 'keys', content: 'Jira Ticket' },
    { key: 'summaryLine', content: 'Plain-English Summary' },
  ],
};

/** Column schema for QA-gated `Patient-Data Lock Log (Privacy Audit)` (`scrub_audit_log`). */
const QUARANTINE_LOG_HEAD = {
  cells: [
    { key: 'detected', content: 'Detected (UTC)' },
    { key: 'status', content: 'Lock Status' },
    { key: 'source', content: 'Ticket / Source' },
    { key: 'matchedRuleIds', content: 'Detected Data Type(s)' },
    { key: 'redactedExcerpt', content: 'Redacted Preview' },
    { key: 'clearance', content: 'Unlocked By / At' },
  ],
};

/** Column schema for `Synced Trial & Clinic Records` (`@forge/kvs` virtual source). */
const SIM_FIXTURES_HEAD = {
  cells: [
    { key: 'recordType', content: 'Record Type' },
    { key: 'id', content: 'External ID' },
    { key: 'context', content: 'Trial / Site / Change' },
    { key: 'status', content: 'Severity / Check Status' },
    { key: 'graphType', content: 'Category' },
  ],
};

/** Column schema for connector `TaskInfo` and `graph.setObjects` telemetry metrics. */
const SYNC_HEALTH_HEAD = {
  cells: [
    { key: 'metric', content: 'Connector Metric' },
    { key: 'value', content: 'Value' },
  ],
};

/** Column schema for Teamwork Graph objects rejected during `graph.setObjects`. */
const REJECTED_OBJECTS_HEAD = {
  cells: [
    { key: 'id', content: 'Object ID' },
    { key: 'reason', content: 'Rejection Details' },
  ],
};

/**
 * Column schema for `Linked Procedure Docs (SOPs)` mappings.
 * Explicit percentages paired with `isFixedSize` and a fixed-width `Open SOP Page`
 * link label prevent long Confluence paths from clipping or overflowing in Chrome.
 */
const SOP_MAPPINGS_HEAD = {
  cells: [
    { key: 'category', content: 'Deviation / Event Category', width: 23 },
    { key: 'sopCode', content: 'SOP Code', width: 11 },
    { key: 'sopVersion', content: 'Version', width: 7 },
    { key: 'pageId', content: 'Confluence Page ID', width: 10 },
    { key: 'title', content: 'Controlled SOP Title', width: 31 },
    { key: 'relativeUrl', content: 'SOP Page', width: 18 },
  ],
};

/** Column schema for read-only **Rovo MCP** (`clinguard-mcp`) tool catalog. */
const ROVO_MCP_TOOLS_HEAD = {
  cells: [
    { key: 'tool', content: 'MCP Tool Key' },
    { key: 'method', content: 'Access' },
    { key: 'purpose', content: 'What It Checks (Plain English)' },
  ],
};

/** Static tool catalog mirroring `modules.rovo:mcp[0].tools` in `manifest.yml`. */
const ROVO_MCP_TOOL_ROWS = [
  {
    key: 'classify-protocol-deviation',
    cells: [
      { key: 'tool', content: 'classify-protocol-deviation' },
      { key: 'method', content: <Lozenge appearance="success">GET (Read-Only)</Lozenge> },
      {
        key: 'purpose',
        content:
          'Classifies a clinical mistake or software check failure (Minor, IRB-Reportable, TST, or SUP) and returns the linked procedure doc (Controlled SOP).',
      },
    ],
  },
  {
    key: 'check-site-capa-threshold',
    cells: [
      { key: 'tool', content: 'check-site-capa-threshold' },
      { key: 'method', content: <Lozenge appearance="success">GET (Read-Only)</Lozenge> },
      {
        key: 'purpose',
        content:
          'Returns trailing 30-day clinic mistakes vs. the 3-in-30 rule, open formal investigations (Major CAPA), and the linked SOP.',
      },
    ],
  },
  {
    key: 'verify-part11-chain',
    cells: [
      { key: 'tool', content: 'verify-part11-chain' },
      { key: 'method', content: <Lozenge appearance="success">GET (Read-Only)</Lozenge> },
      {
        key: 'purpose',
        content:
          'Checks tamper-proof approval history (21 CFR Part 11 SHA-256 chain) and flags post-sign-off Jira edits.',
      },
    ],
  },
  {
    key: 'generate-ntf-draft',
    cells: [
      { key: 'tool', content: 'generate-ntf-draft' },
      { key: 'method', content: <Lozenge appearance="success">GET (Read-Only)</Lozenge> },
      {
        key: 'purpose',
        content:
          'Drafts a privacy-checked inspection memo (Note to File (NTF)) strictly from allowlisted de-identified fields.',
      },
    ],
  },
];

// Fallback polling cadence for newly persisted Zero-PHI Clinical Digests after demo actions.
const DIGEST_INITIAL_POLL_DELAY_MS = 500;
const DIGEST_POLL_INTERVAL_MS = 1000;
const MAX_DIGEST_POLL_ATTEMPTS = 15;

/** Detects a backend `FORBIDDEN: ADMINISTER_PROJECTS` error returned by admin resolvers. */
const isAdminForbiddenError = (err) => {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /FORBIDDEN:\s*ADMINISTER_PROJECTS/i.test(message);
};

/** Maps `getAdminAccessStatus` denial reasons to plain-English setup instructions. */
const buildAdminAccessDeniedCopy = (reason, httpStatus) => {
  if (reason === 'NO_PROJECT_ACCESS') {
    return {
      appearance: 'warning',
      title: 'Create or Join a Jira Project to Open ClinGuard',
      summary:
        'Your Jira account does not currently have access to any Jira project where it holds the Administer Projects permission. This commonly happens on a brand-new Jira site before the first project is created.',
      steps: [
        '1. If this Jira site has no projects yet, create one Jira project first (the creator is automatically assigned the Administrator role).',
        '2. If projects already exist, ask a Jira site or project administrator to add your account under Project settings → People (or Access on team-managed projects) with the Administrator role.',
        '3. Click Retry Access Check below once your project is ready.',
      ],
    };
  }

  if (reason === 'PERMISSION_CHECK_FAILED') {
    const statusSuffix = Number.isFinite(httpStatus) ? ` (HTTP ${httpStatus})` : '';
    return {
      appearance: 'error',
      title: 'Unable to Verify Jira Project Permissions',
      summary: `ClinGuard could not verify your Administer Projects permission with Jira${statusSuffix}. Access fails closed until Jira confirms your permissions.`,
      steps: [
        '1. Confirm the app installation and user authorization are up to date for this Jira site.',
        '2. Refresh the page or click Retry Access Check below in a moment.',
        '3. If the issue persists, check Forge logs (forge logs -e production) for the permission lookup status.',
      ],
    };
  }

  return {
    appearance: 'warning',
    title: 'Project Administrator Permission Required',
    summary:
      'Opening the Operations Console requires the Jira Administer Projects (ADMINISTER_PROJECTS) permission on at least one project. Site or organization administrator status alone may not grant project administration under custom permission schemes.',
    steps: [
      '1. Open a Jira project and go to Project settings → People (or Access on team-managed projects).',
      '2. Assign your account the Administrator role (or verify your group has Administer Projects in the project permission scheme).',
      '3. Click Retry Access Check below once updated.',
    ],
  };
};

/**
 * Pure UI Kit (`render: native`) `jira:adminPage` / `jira:globalPage` surface.
 */
const AdminPage = () => {
  // ---------------------------------------------------------------------------
  // Component State
  // ---------------------------------------------------------------------------

  // Preflight access state so non-project-admins see one clear setup message instead of 9 errors.
  const [adminAccessState, setAdminAccessState] = useState({
    status: 'checking',
    reason: null,
    httpStatus: null,
  });

  // Top "Interactive Demo" Core Walkthrough strip state.
  const [jiraBaseUrl, setJiraBaseUrl] = useState('');
  const jiraBaseUrlRef = useRef('');
  jiraBaseUrlRef.current = jiraBaseUrl;
  const [demoActiveTicket, setDemoActiveTicket] = useState(null);
  // Tracks a freshly confirmed Step 2 lock so stale Jira reads cannot downgrade it back to unlocked.
  const lastConfirmedLockRef = useRef(null);
  const [testingPatientLock, setTestingPatientLock] = useState(false);
  const [demoFeedback, setDemoFeedback] = useState(null);

  // Tab 1 (`Action Queue`): Unified alerts & QA-gated Patient-Data Lock Log (Privacy Audit).
  const [digestItems, setDigestItems] = useState([]);
  const [digestLoading, setDigestLoading] = useState(false);
  const [digestError, setDigestError] = useState(null);
  const [digestScopeFilter, setDigestScopeFilter] = useState('ALL');
  const digestScopeFilterRef = useRef('ALL');
  digestScopeFilterRef.current = digestScopeFilter;
  const [includeQaOnly, setIncludeQaOnly] = useState(false);
  const seenDigestIdsRef = useRef(new Set());
  const initialDigestBaselineLoadedRef = useRef(false);
  const digestPollRunIdRef = useRef(0);
  const unmountedRef = useRef(false);
  const [latestDigestBanner, setLatestDigestBanner] = useState(null);
  const [realtimeSubStatus, setRealtimeSubStatus] = useState(null);

  const [quarantineItems, setQuarantineItems] = useState([]);
  const [quarantineAuthorized, setQuarantineAuthorized] = useState(true);
  const [quarantineLoading, setQuarantineLoading] = useState(false);
  const [quarantineError, setQuarantineError] = useState(null);
  const [quarantineStatusFilter, setQuarantineStatusFilter] = useState('ALL');
  const quarantineStatusFilterRef = useRef('ALL');
  quarantineStatusFilterRef.current = quarantineStatusFilter;

  // Tab 2 (`Data, SOPs & Integrations`): Synced records, Linked Procedure Docs (SOPs),
  // and collapsed-by-default Query Keys, Rovo MCP, and Sync Health cards.
  const [simStatus, setSimStatus] = useState(null);
  const [simLoading, setSimLoading] = useState(false);
  const [simSyncing, setSimSyncing] = useState(false);
  const [injectingThird, setInjectingThird] = useState(false);
  const [injectingSupFail, setInjectingSupFail] = useState(false);
  const [injectingPreset, setInjectingPreset] = useState(null);
  const [phiTesting, setPhiTesting] = useState(false);
  const [simError, setSimError] = useState(null);
  const [lastSyncResult, setLastSyncResult] = useState(null);
  const [alreadyEscalatedNotice, setAlreadyEscalatedNotice] = useState(null);
  const [dirtyPhiResult, setDirtyPhiResult] = useState(null);
  const [anchorKeyInput, setAnchorKeyInput] = useState('CLIN-EHR-402');
  const [savingAnchorKey, setSavingAnchorKey] = useState(false);
  const [provisioningAnchor, setProvisioningAnchor] = useState(false);
  const [showAdditionalScenarios, setShowAdditionalScenarios] = useState(false);
  const [showTwgQueryKeys, setShowTwgQueryKeys] = useState(false);
  const [showRovoMcpAccess, setShowRovoMcpAccess] = useState(false);
  const [showSyncDiagnostics, setShowSyncDiagnostics] = useState(false);

  // Confirmation modal state for `Reset Demo`.
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [includeJiraAndLedgerCleanup, setIncludeJiraAndLedgerCleanup] = useState(true);
  const [resettingSandbox, setResettingSandbox] = useState(false);
  const [resetModalError, setResetModalError] = useState(null);

  // Linked Procedure Docs (SOPs) stored in `@forge/kvs`.
  const [sopMappings, setSopMappings] = useState({});
  const [sopFallback, setSopFallback] = useState(null);
  const [sopLoading, setSopLoading] = useState(false);
  const [sopSaving, setSopSaving] = useState(false);
  const [sopError, setSopError] = useState(null);
  const [sopSuccessMsg, setSopSuccessMsg] = useState(null);
  const [confluenceSpaces, setConfluenceSpaces] = useState([]);
  const [confluenceSpacesAvailable, setConfluenceSpacesAvailable] = useState(false);
  const [confluenceSpacesLoading, setConfluenceSpacesLoading] = useState(false);
  const [confluenceSpacesErrorCode, setConfluenceSpacesErrorCode] = useState(null);
  const [confluenceSpacesMessage, setConfluenceSpacesMessage] = useState(null);
  const [selectedConfluenceSpaceId, setSelectedConfluenceSpaceId] = useState('');
  const [sopAutoSetupRunning, setSopAutoSetupRunning] = useState(false);
  const [sopAutoSetupResult, setSopAutoSetupResult] = useState(null);
  const [sopAutoSetupError, setSopAutoSetupError] = useState(null);
  const [sopDraft, setSopDraft] = useState({
    category: 'OUT_OF_WINDOW_VISIT',
    sopCode: 'SOP-GCP-04',
    sopVersion: 'v3.2',
    pageId: 'sop-gcp-04',
    title: 'Controlled SOP: GCP Protocol Deviation & CAPA Management',
    relativeUrl: '/wiki/spaces/CLIN/pages/sop-gcp-04',
  });

  // Persisted Teamwork Graph queryKey overrides (`config:twg-query-keys`) inside Technical Diagnostics.
  const [twgQueryKeysState, setTwgQueryKeysState] = useState(null);
  const [issueTraceQueryKeyInput, setIssueTraceQueryKeyInput] = useState('');
  const [sopLinkedQueryKeyInput, setSopLinkedQueryKeyInput] = useState('');
  const [twgKeysSaving, setTwgKeysSaving] = useState(false);
  const [twgKeysError, setTwgKeysError] = useState(null);
  const [twgKeysSuccess, setTwgKeysSuccess] = useState(null);

  // Tab 3 (`Settings`): Target Jira project, Approval Mode toggle, role allowlists, Approval Code reset.
  const [targetProjectKey, setTargetProjectKey] = useState('');
  const [projectKeyInput, setProjectKeyInput] = useState('');
  const [availableProjects, setAvailableProjects] = useState([]);
  const [projectSaving, setProjectSaving] = useState(false);
  const [projectError, setProjectError] = useState(null);
  const [projectSuccess, setProjectSuccess] = useState(null);

  const [demoSodOverride, setDemoSodOverride] = useState(true);
  const [rolesSaving, setRolesSaving] = useState(false);
  const [rolesError, setRolesError] = useState(null);
  const [rolesSuccess, setRolesSuccess] = useState(null);
  const [roleDraft, setRoleDraft] = useState({
    crcAccountIds: '',
    crcGroupNames: '',
    crcGroupIds: '',
    qaAccountIds: '',
    qaGroupNames: '',
    qaGroupIds: '',
    piAccountIds: '',
    piGroupNames: '',
    piGroupIds: '',
  });
  const [resetPinAccountId, setResetPinAccountId] = useState('');
  const [resettingPin, setResettingPin] = useState(false);

  // ---------------------------------------------------------------------------
  // Backend Data Loaders (via `@forge/bridge` invoke)
  // ---------------------------------------------------------------------------

  /** Loads auto-detected or configured target Jira project key and accessible projects. */
  const loadProjectSettings = useCallback(async () => {
    setProjectError(null);
    try {
      const result = await invoke('getProjectSettings');
      const key = result?.projectKey ?? '';
      setTargetProjectKey(key);
      setProjectKeyInput(key);
      setAvailableProjects(Array.isArray(result?.availableProjects) ? result.availableProjects : []);
      return result;
    } catch (err) {
      setProjectError(
        err instanceof Error ? err.message : 'Failed to load target Jira project settings.'
      );
      return null;
    }
  }, []);

  /** Synchronizes the top Demo Hub feedback when live compliance digests arrive. */
  const applyDigestDemoFeedback = useCallback((digest) => {
    const primaryKey = digest?.capaKey || digest?.issueKey || null;
    const primaryUrl = primaryKey ? buildBrowseUrl(primaryKey, jiraBaseUrlRef.current) : null;

    if (
      digest?.eventType === 'CAPA_TRIGGERED' &&
      digest?.capaKey &&
      digest?.trialId === 'ONC-302' &&
      digest?.siteCode === 'Site-014'
    ) {
      setDemoFeedback({
        ...buildStep1OpenFeedback(digest.capaKey, primaryUrl, false),
        digest,
      });
    } else if (digest?.eventType === 'QUARANTINE_RAISED' && digest?.issueKey) {
      setDemoFeedback({
        title: 'Step 2 Complete: Patient-Data Lock Active',
        appearance: 'warning',
        message: `Patient-Data Lock engaged on ${digest.issueKey}. It is hidden from non-QA alerts until cleaned and unlocked.`,
        whereToLook: `Open ${digest.issueKey} in Jira and check ClinGuard Safety & Sign-Off to run Re-Scan & Unlock, or view Action Queue → Patient-Data Lock Log (Privacy Audit).`,
        issueKey: digest.issueKey,
        issueUrl: buildBrowseUrl(digest.issueKey, jiraBaseUrlRef.current),
        digest,
      });
    } else if (digest?.eventType === 'EHR_VALIDATION_FAILED') {
      setDemoFeedback({
        title: 'Test Check Failed (TST): Warning Applied',
        appearance: 'warning',
        message: formatDigestDescription(digest),
        whereToLook:
          'Open the change ticket in Jira or check the ClinGuard Software Release Check (EHR) panel on JSM Portal.',
        issueKey: primaryKey,
        issueUrl: primaryUrl,
        digest,
      });
    } else if (digest?.eventType === 'EHR_VALIDATION_CLEARED') {
      setDemoFeedback({
        title: 'Test Check Passed (TST): Warning Cleared',
        appearance: 'success',
        message: formatDigestDescription(digest),
        whereToLook:
          'Open the change ticket in Jira or check the ClinGuard Software Release Check (EHR) panel on JSM Portal.',
        issueKey: primaryKey,
        issueUrl: primaryUrl,
        digest,
      });
    } else if (digest?.eventType === 'CAPA_TRIGGERED' && digest?.capaKey) {
      setDemoFeedback({
        title: 'Major CAPA Opened',
        appearance: 'warning',
        message: formatDigestDescription(digest),
        whereToLook:
          'Open the Major CAPA in Jira, or review it in Action Queue → Compliance Alerts.',
        issueKey: primaryKey,
        issueUrl: primaryUrl,
        digest,
      });
    }
  }, []);

  /** Surfaces a newly arrived alert as both a native `showFlag()` toast and top-strip banner. */
  const surfaceDigestBanner = useCallback(
    (digest) => {
      if (!digest?.digestId || seenDigestIdsRef.current.has(digest.digestId)) {
        return false;
      }
      seenDigestIdsRef.current.add(digest.digestId);
      try {
        showFlag(buildShowFlagOptions(digest));
      } catch {
        // Top-strip banner remains visible even if host flag API is unavailable.
      }
      setLatestDigestBanner(digest);
      applyDigestDemoFeedback(digest);
      return true;
    },
    [applyDigestDemoFeedback]
  );

  /** Fetches up to 50 recent alerts from `digest_feed`, filtered by visibility scope. */
  const loadDigestFeed = useCallback(
    async (scopeFilter = 'ALL', options = {}) => {
      setDigestLoading(true);
      setDigestError(null);
      try {
        const result = await invoke('getDigestFeed', { scopeFilter, limit: 50 });
        const items = Array.isArray(result?.items) ? result.items : [];
        if (typeof result?.jiraBaseUrl === 'string' && result.jiraBaseUrl) {
          setJiraBaseUrl(result.jiraBaseUrl);
        }
        setDigestItems(items);
        setIncludeQaOnly(Boolean(result?.includeQaOnly));

        // Seed pre-existing rows on initial load so historical alerts do not pop flags on mount.
        if (!initialDigestBaselineLoadedRef.current) {
          for (const item of items) {
            if (item?.digestId) {
              seenDigestIdsRef.current.add(item.digestId);
            }
          }
          initialDigestBaselineLoadedRef.current = true;
        } else if (options.surfaceNewDigests) {
          const minCreatedAtMs =
            typeof options.minCreatedAtMs === 'number' ? options.minCreatedAtMs : 0;
          for (const item of [...items].reverse()) {
            if (!item?.digestId || seenDigestIdsRef.current.has(item.digestId)) {
              continue;
            }
            const createdMs = Date.parse(item.createdAtUtc);
            if (
              minCreatedAtMs === 0 ||
              Number.isNaN(createdMs) ||
              createdMs >= minCreatedAtMs - 10000
            ) {
              const payload = item.payload ?? {
                digestId: item.digestId,
                eventType: item.eventType,
                visibilityScope: item.visibilityScope,
                trialId: item.trialId,
                siteCode: item.siteCode,
                issueKey: item.issueKey,
                capaKey: item.capaKey,
                summaryLine: item.summaryLine,
                createdAtUtc: item.createdAtUtc,
              };
              surfaceDigestBanner(payload);
            }
          }
        }

        return items;
      } catch (err) {
        setDigestError(err instanceof Error ? err.message : 'Failed to load alerts.');
        return [];
      } finally {
        setDigestLoading(false);
      }
    },
    [surfaceDigestBanner]
  );

  /** Loads the active Core Walkthrough Step 1 ticket and Jira base URL for the top demo strip. */
  const loadDemoJourneyState = useCallback(async () => {
    try {
      const result = await invoke('getDemoJourneyState');
      if (typeof result?.jiraBaseUrl === 'string' && result.jiraBaseUrl) {
        setJiraBaseUrl(result.jiraBaseUrl);
      }
      const nextTicket = result?.activeTicket ?? null;
      const recentLock = lastConfirmedLockRef.current;
      const isWithinLockGraceWindow =
        Boolean(recentLock?.issueKey) && Date.now() - recentLock.atMs < 15000;
      if (
        nextTicket &&
        isWithinLockGraceWindow &&
        nextTicket.issueKey === recentLock.issueKey &&
        !nextTicket.quarantined &&
        !nextTicket.quarantineCleared
      ) {
        // Keep the confirmed locked state while Jira read-after-write settles; explicit clearance always passes through.
        setDemoActiveTicket((prev) =>
          prev && prev.issueKey === nextTicket.issueKey && prev.quarantined ? prev : nextTicket
        );
        return nextTicket;
      }
      if (!nextTicket || nextTicket.quarantineCleared || nextTicket.issueKey !== recentLock?.issueKey) {
        lastConfirmedLockRef.current = null;
      }
      setDemoActiveTicket(nextTicket);
      return nextTicket;
    } catch {
      return null;
    }
  }, []);

  /** Loads current `@forge/kvs` synced records and Teamwork Graph connector telemetry. */
  const loadSimulatorStatus = useCallback(async () => {
    setSimLoading(true);
    setSimError(null);
    try {
      const result = await invoke('getSimulatorStatus');
      setSimStatus(result);
      if (result?.syncHealth?.anchorChangeKey) {
        setAnchorKeyInput(result.syncHealth.anchorChangeKey);
      }
    } catch (err) {
      setSimError(err instanceof Error ? err.message : 'Failed to load synced trial records.');
    } finally {
      setSimLoading(false);
    }
  }, []);

  /** Loads accessible global Confluence spaces for the SOP space picker dropdown. */
  const loadConfluenceSpaces = useCallback(async () => {
    setConfluenceSpacesLoading(true);
    setConfluenceSpacesMessage(null);
    setConfluenceSpacesErrorCode(null);
    try {
      const result = await invoke('listConfluenceSpacesForSopSetup');
      const nextSpaces = Array.isArray(result?.spaces) ? result.spaces : [];
      const available = Boolean(result?.available) && nextSpaces.length > 0;
      setConfluenceSpaces(nextSpaces);
      setConfluenceSpacesAvailable(available);
      setConfluenceSpacesErrorCode(result?.errorCode ?? null);
      setConfluenceSpacesMessage(result?.message ?? null);
      if (available) {
        setSelectedConfluenceSpaceId((prev) =>
          prev && nextSpaces.some((space) => space.id === prev)
            ? prev
            : (result?.defaultSpaceId ?? nextSpaces[0].id)
        );
      } else {
        setSelectedConfluenceSpaceId('');
      }
    } catch (err) {
      setConfluenceSpaces([]);
      setConfluenceSpacesAvailable(false);
      setConfluenceSpacesErrorCode('CONFLUENCE_UNAVAILABLE');
      setConfluenceSpacesMessage(
        err instanceof Error
          ? err.message
          : 'Confluence is unavailable on this site. Use the manual SOP mapping form below.'
      );
      setSelectedConfluenceSpaceId('');
    } finally {
      setConfluenceSpacesLoading(false);
    }
  }, []);

  /** Loads admin-configured Linked Procedure Docs (SOPs) and default fallback. */
  const loadSopMappings = useCallback(async () => {
    setSopLoading(true);
    setSopError(null);
    try {
      const result = await invoke('getSopMappings');
      setSopMappings(result?.mappings ?? {});
      setSopFallback(result?.defaultFallback ?? null);
    } catch (err) {
      setSopError(err instanceof Error ? err.message : 'Failed to load Linked Procedure Docs.');
    } finally {
      setSopLoading(false);
    }
  }, []);

  /**
   * Loads optional team role allowlists and the Single-User Demo Mode toggle, flattening
   * stored arrays into comma-separated strings for the UI Kit text fields.
   */
  const loadRolesSodAdmin = useCallback(async () => {
    setRolesError(null);
    try {
      const result = await invoke('getRolesSodAdminState');
      setDemoSodOverride(Boolean(result?.demoSodOverride));
      const allowlists = result?.allowlists ?? {};
      setRoleDraft({
        crcAccountIds: (allowlists.crcAnalysts?.accountIds ?? []).join(', '),
        crcGroupNames: (allowlists.crcAnalysts?.groupNames ?? []).join(', '),
        crcGroupIds: (allowlists.crcAnalysts?.groupIds ?? []).join(', '),
        qaAccountIds: (allowlists.qaReviewers?.accountIds ?? []).join(', '),
        qaGroupNames: (allowlists.qaReviewers?.groupNames ?? []).join(', '),
        qaGroupIds: (allowlists.qaReviewers?.groupIds ?? []).join(', '),
        piAccountIds: (allowlists.piChangeLeads?.accountIds ?? []).join(', '),
        piGroupNames: (allowlists.piChangeLeads?.groupNames ?? []).join(', '),
        piGroupIds: (allowlists.piChangeLeads?.groupIds ?? []).join(', '),
      });
    } catch (err) {
      setRolesError(err instanceof Error ? err.message : 'Failed to load approval settings.');
    }
  }, []);

  /**
   * Loads token-redacted `scrub_audit_log` rows; when the caller lacks QA Reviewer
   * membership, the backend returns `authorized: false` instead of throwing.
   */
  const loadQuarantineLog = useCallback(async (statusFilter = 'ALL') => {
    setQuarantineLoading(true);
    setQuarantineError(null);
    try {
      const result = await invoke('getQuarantineLog', { statusFilter, limit: 50 });
      setQuarantineAuthorized(Boolean(result?.authorized));
      setQuarantineItems(Array.isArray(result?.items) ? result.items : []);
    } catch (err) {
      setQuarantineError(
        err instanceof Error ? err.message : 'Failed to load Patient-Data Lock Log.'
      );
    } finally {
      setQuarantineLoading(false);
    }
  }, []);

  /** Loads persisted Teamwork Graph queryKey overrides (`config:twg-query-keys`). */
  const loadTwgQueryKeys = useCallback(async () => {
    setTwgKeysError(null);
    try {
      const result = await invoke('getTwgQueryKeys');
      setTwgQueryKeysState(result ?? null);
      setIssueTraceQueryKeyInput(result?.issueTraceabilityQueryKey ?? '');
      setSopLinkedQueryKeyInput(result?.sopLinkedCapasQueryKey ?? '');
    } catch (err) {
      setTwgKeysError(
        err instanceof Error ? err.message : 'Failed to load Teamwork Graph query keys.'
      );
    }
  }, []);

  /** Verifies `ADMINISTER_PROJECTS` via a single preflight check before hydrating tabs. */
  const checkAdminAccess = useCallback(async () => {
    setAdminAccessState((prev) => ({
      status: 'checking',
      reason: prev.reason,
      httpStatus: null,
    }));
    try {
      const result = await invoke('getAdminAccessStatus');
      if (result?.authorized === true) {
        setAdminAccessState({ status: 'authorized', reason: null, httpStatus: null });
        return true;
      }
      setAdminAccessState({
        status: 'denied',
        reason: result?.reason ?? 'MISSING_PROJECT_ADMIN',
        httpStatus: typeof result?.httpStatus === 'number' ? result.httpStatus : null,
      });
      return false;
    } catch (err) {
      setAdminAccessState({
        status: 'denied',
        reason: isAdminForbiddenError(err) ? 'MISSING_PROJECT_ADMIN' : 'PERMISSION_CHECK_FAILED',
        httpStatus: null,
      });
      return false;
    }
  }, []);

  // Run the single preflight permission check on mount before loading any console tabs.
  useEffect(() => {
    void checkAdminAccess();
  }, [checkAdminAccess]);

  // Hydrate all 3 tabs and the top Core Walkthrough demo strip only after access is verified.
  useEffect(() => {
    if (adminAccessState.status !== 'authorized') {
      return;
    }
    loadDemoJourneyState();
    loadProjectSettings();
    loadDigestFeed('ALL');
    loadSimulatorStatus();
    loadSopMappings();
    loadConfluenceSpaces();
    loadRolesSodAdmin();
    loadQuarantineLog('ALL');
    loadTwgQueryKeys();
  }, [
    adminAccessState.status,
    loadDemoJourneyState,
    loadProjectSettings,
    loadDigestFeed,
    loadSimulatorStatus,
    loadSopMappings,
    loadConfluenceSpaces,
    loadRolesSodAdmin,
    loadQuarantineLog,
    loadTwgQueryKeys,
  ]);

  // Subscribe to live Zero-PHI Clinical Digest channels only for authorized admins.
  useEffect(() => {
    if (adminAccessState.status !== 'authorized') {
      return undefined;
    }
    unmountedRef.current = false;
    const stopRealtime = startDigestFlagSubscriptions({
      seenDigestIds: seenDigestIdsRef.current,
      onDigest: (digest) => {
        setLatestDigestBanner(digest);
        applyDigestDemoFeedback(digest);
        if (digest?.eventType === 'QUARANTINE_RAISED' && digest?.issueKey) {
          void loadQuarantineLog(quarantineStatusFilterRef.current);
        }
        void loadDemoJourneyState();
        void loadDigestFeed(digestScopeFilterRef.current);
      },
      onStatus: (nextStatus) => {
        setRealtimeSubStatus(nextStatus);
      },
    });
    return () => {
      unmountedRef.current = true;
      digestPollRunIdRef.current += 1;
      stopRealtime();
    };
  }, [
    adminAccessState.status,
    applyDigestDemoFeedback,
    loadDemoJourneyState,
    loadDigestFeed,
    loadQuarantineLog,
  ]);

  // ---------------------------------------------------------------------------
  // Action Handlers
  // ---------------------------------------------------------------------------

  /**
   * Polls `digest_feed` and demo journey state briefly after async `escalation-queue` or
   * comment trigger dispatch so banners and ticket links appear even if `@forge/realtime` lags.
   */
  const pollForNewDigests = useCallback(
    async (actionStartedAtMs, knownBeforeIds) => {
      digestPollRunIdRef.current += 1;
      const runId = digestPollRunIdRef.current;

      for (let attempt = 0; attempt < MAX_DIGEST_POLL_ATTEMPTS; attempt += 1) {
        const delayMs = attempt === 0 ? DIGEST_INITIAL_POLL_DELAY_MS : DIGEST_POLL_INTERVAL_MS;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (unmountedRef.current || digestPollRunIdRef.current !== runId) {
          return;
        }
        const [items] = await Promise.all([
          loadDigestFeed(digestScopeFilterRef.current, {
            surfaceNewDigests: true,
            minCreatedAtMs: actionStartedAtMs,
          }),
          loadDemoJourneyState(),
        ]);
        if (items.some((item) => item?.digestId && !knownBeforeIds.has(item.digestId))) {
          void loadQuarantineLog(quarantineStatusFilterRef.current);
          return;
        }
      }
    },
    [loadDemoJourneyState, loadDigestFeed, loadQuarantineLog]
  );

  /**
   * Shared execution wrapper for simulator/sync actions: manages busy state,
   * updates synced records/telemetry, and polls Action Queue alerts.
   */
  const runSimulatorAction = async (setBusy, actionFn, fallbackError) => {
    setBusy(true);
    setSimError(null);
    setAlreadyEscalatedNotice(null);
    const actionStartedAtMs = Date.now();
    const knownBeforeIds = new Set(seenDigestIdsRef.current);
    try {
      const res = await actionFn();
      setLastSyncResult(res?.ingestion ?? null);
      if (typeof res?.jiraBaseUrl === 'string' && res.jiraBaseUrl) {
        setJiraBaseUrl(res.jiraBaseUrl);
      }
      if (res?.activeTicket !== undefined) {
        setDemoActiveTicket(res.activeTicket);
      }
      if (res?.status) {
        setSimStatus(res.status);
        if (res.status?.syncHealth?.anchorChangeKey) {
          setAnchorKeyInput(res.status.syncHealth.anchorChangeKey);
        }
      }
      if (res?.alreadyEscalatedCapaKey) {
        const activeKey = res?.activeTicket?.issueKey ?? res.alreadyEscalatedCapaKey;
        const activeUrl =
          res?.activeTicket?.issueUrl ?? buildBrowseUrl(activeKey, res?.jiraBaseUrl ?? jiraBaseUrl);
        setAlreadyEscalatedNotice(
          `EDC-2026-003 was already escalated to Major CAPA ${res.alreadyEscalatedCapaKey}. Click "Reset Demo" (with Jira & ledger cleanup checked) to replay from a clean baseline.`
        );
        setDemoFeedback(buildStep1OpenFeedback(activeKey, activeUrl, true));
      }
      if ((res?.ingestion?.enqueuedCount ?? 0) > 0 && !res?.alreadyEscalatedCapaKey) {
        void pollForNewDigests(actionStartedAtMs, knownBeforeIds);
      } else {
        await loadDigestFeed(digestScopeFilter, {
          surfaceNewDigests: true,
          minCreatedAtMs: actionStartedAtMs,
        });
      }
      return res;
    } catch (err) {
      setSimError(err instanceof Error ? err.message : fallbackError);
      return null;
    } finally {
      setBusy(false);
    }
  };

  /** Seeds baseline de-identified EDC/EHR fixtures if empty and runs a Teamwork Graph sync. */
  const handleSyncBaseline = () =>
    runSimulatorAction(
      setSimSyncing,
      () => invoke('syncSimulatorBaseline'),
      'Failed to sync baseline records.'
    );

  /** Step 1: Injects the 3rd **Minor Deviation** at `Site-014` to open one **Major CAPA** investigation. */
  const handleInjectThirdMinor = async () => {
    setDemoFeedback({
      title: 'Step 1 Running: Triggering 3rd Minor Deviation',
      appearance: 'information',
      message:
        'Ingesting the 3rd Minor Deviation for Trial ONC-302 / Site-014 and waiting for the Major CAPA ticket and live alert...',
    });
    const res = await runSimulatorAction(
      setInjectingThird,
      () => invoke('injectThirdMinorDeviation'),
      'Failed to trigger 3rd Minor Deviation.'
    );
    if (!res) {
      setDemoFeedback({
        title: 'Step 1 Failed',
        appearance: 'error',
        message:
          'Could not trigger the 3rd Minor Deviation. Check Data, SOPs & Integrations for connector details.',
      });
    } else if (res.activeTicket && !res.alreadyEscalatedCapaKey) {
      setDemoFeedback(
        buildStep1OpenFeedback(res.activeTicket.issueKey, res.activeTicket.issueUrl, false)
      );
    }
  };

  /** Step 2: Posts sample patient data via `api.asUser()` on the Step 1 ticket (or a standalone demo ticket) and engages live Quarantine. */
  const handleTestPatientDataLock = async () => {
    setTestingPatientLock(true);
    setSimError(null);
    const actionStartedAtMs = Date.now();
    const knownBeforeIds = new Set(seenDigestIdsRef.current);
    try {
      const res = await invoke('testPatientDataLock');
      if (!res?.triggered) {
        setDemoFeedback({
          title: 'Step 2 Failed',
          appearance: 'warning',
          message:
            res?.message ?? 'Could not trigger the Patient-Data Lock test. Please try again.',
        });
        return;
      }

      if (typeof res?.jiraBaseUrl === 'string' && res.jiraBaseUrl) {
        setJiraBaseUrl(res.jiraBaseUrl);
      }
      if (res?.activeTicket !== undefined) {
        setDemoActiveTicket(res.activeTicket);
      }

      if (res?.quarantined) {
        lastConfirmedLockRef.current = {
          issueKey: res.activeTicket?.issueKey ?? res.issueKey ?? null,
          atMs: Date.now(),
        };
        setDemoFeedback({
          title: 'Step 2 Complete: Patient-Data Lock Active',
          appearance: 'warning',
          message:
            res.message ??
            `Patient-Data Lock engaged on ${res.issueKey}. It is hidden from non-QA alerts until cleaned and unlocked.`,
          whereToLook: `Open ${res.issueKey} in Jira and check ClinGuard Safety & Sign-Off to run Re-Scan & Unlock, or view Action Queue → Patient-Data Lock Log (Privacy Audit).`,
          issueKey: res.issueKey,
          issueUrl: res.issueUrl,
        });
        await Promise.all([
          loadDigestFeed(digestScopeFilter, {
            surfaceNewDigests: true,
            minCreatedAtMs: actionStartedAtMs,
          }),
          loadQuarantineLog(quarantineStatusFilter),
        ]);
      } else {
        setDemoFeedback({
          title: 'Step 2 Triggered: Sample Data Posted',
          appearance: 'information',
          message:
            res.message ??
            `Posted sample patient data onto ${res.issueKey} to test Patient-Data Lock protection.`,
          whereToLook: `Open ${res.issueKey} in Jira or check Action Queue → Patient-Data Lock Log (Privacy Audit).`,
          issueKey: res.issueKey,
          issueUrl: res.issueUrl,
        });
        void pollForNewDigests(actionStartedAtMs, knownBeforeIds);
        void loadDemoJourneyState();
        void loadQuarantineLog(quarantineStatusFilter);
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to post sample patient data test comment.';
      setSimError(message);
      setDemoFeedback({
        title: 'Step 2 Failed',
        appearance: 'error',
        message,
      });
    } finally {
      setTestingPatientLock(false);
    }
  };

  /** Injects a staging (`SUP FAILED`) **EHR Build Validation** to open a `SUP` **Major CAPA** and block promotion. */
  const handleInjectSupFailure = async () => {
    setDemoFeedback({
      title: 'Simulating Failed Staging Check (SUP)',
      appearance: 'information',
      message:
        'Submitting a failed staging (SUP) check for EPIC-REL-402 to apply promotion-blocked and open or update a 24-hour Major CAPA...',
    });
    const res = await runSimulatorAction(
      setInjectingSupFail,
      () => invoke('injectSupValidationFailure'),
      'Failed to trigger Staging Check Failed (SUP).'
    );
    if (!res) {
      setDemoFeedback({
        title: 'Staging Check Failed (SUP) Error',
        appearance: 'error',
        message: 'Could not trigger the SUP failure scenario. Check Jira project access and try again.',
      });
      return;
    }
    setDemoFeedback(
      buildScenarioFeedback('SUP_FAILED', res, jiraBaseUrl, {
        title: 'Staging Check Failed (SUP): Promotion Blocked',
        appearance: 'warning',
        summary: 'Applied promotion-blocked on the change ticket and queued a 24-hour blocking Major CAPA (or updated the existing one).',
        whereToLook:
          'Check the linked change ticket, the ClinGuard Software Release Check (EHR) panel on JSM Portal, and Action Queue → Compliance Alerts.',
      })
    );
  };

  /** Runs a secondary clinical or EHR simulator preset (`TST_FAILED`, `TST_PASSED`, `SUP_PASSED`, or `IRB_REPORTABLE`). */
  const handleInjectPreset = async (preset) => {
    const presetMeta = {
      TST_FAILED: {
        label: 'Test Check Failed (TST)',
        runningTitle: 'Simulating Failed Test Check (TST)',
        runningMsg: 'Submitting a failed test (TST) check for EPIC-REL-402...',
        title: 'Test Check Failed (TST): Warning Flagged',
        appearance: 'warning',
        summary: 'Flagged the linked change ticket with tst-failed as a warning only — no Major CAPA is opened.',
        whereToLook:
          'Check the linked change ticket, the ClinGuard Software Release Check (EHR) panel on JSM Portal, and Action Queue → Compliance Alerts.',
      },
      TST_PASSED: {
        label: 'Test Check Passed (TST)',
        runningTitle: 'Simulating Passed Test Check (TST)',
        runningMsg: 'Submitting a passed test (TST) check for EPIC-REL-402...',
        title: 'Test Check Passed (TST): Warning Cleared',
        appearance: 'success',
        summary:
          'Updated test validation status to Passed and cleared any active tst-failed warning flag.',
        whereToLook:
          'Check the linked change ticket, the ClinGuard Software Release Check (EHR) panel on JSM Portal, and Data, SOPs & Integrations → Synced Trial & Clinic Records.',
      },
      SUP_PASSED: {
        label: 'Staging Check Passed (SUP)',
        runningTitle: 'Simulating Passed Staging Check (SUP)',
        runningMsg: 'Submitting a passed staging (SUP) check for EPIC-REL-402...',
        title: 'Staging Check Passed (SUP) Recorded',
        appearance: 'success',
        summary:
          'Updated staging validation status to Passed. If a blocking SUP Major CAPA is still open, keeping the production hold active until that CAPA is signed closed is expected.',
        whereToLook:
          'Check the ClinGuard Software Release Check (EHR) panel on JSM Portal and Data, SOPs & Integrations → Synced Trial & Clinic Records.',
      },
      IRB_REPORTABLE: {
        label: 'IRB-Reportable Deviation',
        runningTitle: 'Triggering IRB-Reportable Deviation',
        runningMsg: 'Ingesting a critical missed-consent deviation for Trial ONC-302 / Site-014...',
        title: 'IRB-Reportable Deviation Triggered',
        appearance: 'warning',
        summary:
          'Queued an immediate 24-hour Major CAPA — unlike Step 1, IRB-Reportable Deviations skip the 3-in-30 threshold.',
        whereToLook: 'Watch Action Queue → Compliance Alerts for the new Major CAPA ticket link.',
      },
    }[preset];

    const presetLabel = presetMeta?.label ?? 'Demo Scenario';

    if (presetMeta) {
      setDemoFeedback({
        title: presetMeta.runningTitle,
        appearance: 'information',
        message: presetMeta.runningMsg,
      });
    }

    const res = await runSimulatorAction(
      (busy) => setInjectingPreset(busy ? preset : null),
      () => invoke('injectSimulatorPreset', { preset }),
      `Failed to run ${presetLabel}.`
    );
    if (!res) {
      setDemoFeedback({
        title: `${presetLabel} Failed`,
        appearance: 'error',
        message: `Could not run ${presetLabel}. Check Data, SOPs & Integrations for connector details.`,
      });
      return;
    }
    if (presetMeta) {
      setDemoFeedback(buildScenarioFeedback(preset, res, jiraBaseUrl, presetMeta));
    }
  };

  /** Binds `sim:anchorChangeKey` to an existing Jira/JSM **EHR Build Change** issue key. */
  const handleSaveAnchorKey = async () => {
    setSavingAnchorKey(true);
    setSimError(null);
    try {
      const res = await invoke('setAnchorChangeKey', { anchorChangeKey: anchorKeyInput });
      if (res?.status) {
        setSimStatus(res.status);
      }
      if (res?.anchorChangeKey) {
        setAnchorKeyInput(res.anchorChangeKey);
        setDemoFeedback({
          title: 'Target EHR Change Ticket Saved',
          appearance: 'success',
          message: `Linked EPIC-REL-402 release checks to Jira/JSM ticket ${res.anchorChangeKey}.`,
          whereToLook: 'Run any EHR Release Check below, then inspect the ticket or its JSM Portal panel.',
          issueKey: JIRA_KEY_PATTERN.test(res.anchorChangeKey) ? res.anchorChangeKey : null,
          issueUrl: JIRA_KEY_PATTERN.test(res.anchorChangeKey)
            ? buildBrowseUrl(res.anchorChangeKey, jiraBaseUrl)
            : null,
        });
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to save target EHR Change ticket key.';
      setSimError(message);
      setDemoFeedback({
        title: 'Could Not Save Target EHR Change Ticket',
        appearance: 'error',
        message,
      });
    } finally {
      setSavingAnchorKey(false);
    }
  };

  /** Ensures a real Jira **EHR Build Change** issue exists for `sim:anchorChangeKey`. */
  const handleProvisionAnchor = async () => {
    setProvisioningAnchor(true);
    setSimError(null);
    try {
      const res = await invoke('provisionAnchorEhrChange');
      if (res?.status) {
        setSimStatus(res.status);
      }
      if (res?.anchorChangeKey) {
        setAnchorKeyInput(res.anchorChangeKey);
        setDemoFeedback({
          title: res.created ? 'Target EHR Change Ticket Created' : 'Target EHR Change Ticket Ready',
          appearance: 'success',
          message: res.created
            ? `Created Jira EHR Build Change ${res.anchorChangeKey} and linked EPIC-REL-402 release checks to it.`
            : `Target EHR Build Change ${res.anchorChangeKey} already exists in Jira and is linked.`,
          whereToLook: 'Run any EHR Release Check below, or open the ticket in Jira.',
          issueKey: JIRA_KEY_PATTERN.test(res.anchorChangeKey) ? res.anchorChangeKey : null,
          issueUrl: JIRA_KEY_PATTERN.test(res.anchorChangeKey)
            ? buildBrowseUrl(res.anchorChangeKey, jiraBaseUrl)
            : null,
        });
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to create Jira EHR Build Change issue.';
      setSimError(message);
      setDemoFeedback({
        title: 'Could Not Create Target EHR Change Ticket',
        appearance: 'error',
        message,
      });
    } finally {
      setProvisioningAnchor(false);
    }
  };

  /** Provisions or reuses ClinGuard's three default Controlled SOP pages in the selected space. */
  const handleAutoSetupDemoSops = async () => {
    if (!selectedConfluenceSpaceId) {
      return;
    }
    setSopAutoSetupRunning(true);
    setSopAutoSetupError(null);
    setSopAutoSetupResult(null);
    setSopError(null);
    setSopSuccessMsg(null);
    try {
      const result = await invoke('autoSetupDemoSopPages', {
        spaceId: selectedConfluenceSpaceId,
      });
      if (typeof result?.siteBaseUrl === 'string' && result.siteBaseUrl) {
        setJiraBaseUrl(result.siteBaseUrl);
      }
      if (result?.mappings) {
        setSopMappings(result.mappings);
      }
      if (result?.defaultFallback) {
        setSopFallback(result.defaultFallback);
      }
      setSopAutoSetupResult(result ?? null);
    } catch (err) {
      setSopAutoSetupError(
        err instanceof Error
          ? err.message
          : 'Failed to auto-create and link demo Controlled SOP pages.'
      );
    } finally {
      setSopAutoSetupRunning(false);
    }
  };

  /** Normalizes the draft category key and saves the Linked Procedure Doc (SOP) mapping. */
  const handleSaveSopMapping = async () => {
    setSopSaving(true);
    setSopError(null);
    setSopSuccessMsg(null);
    try {
      const normalizedCategory = normalizeCategoryKey(sopDraft.category);
      if (!normalizedCategory) {
        throw new Error('Deviation / Event Category is required.');
      }
      const nextMappings = {
        ...sopMappings,
        [normalizedCategory]: {
          sopCode: sopDraft.sopCode.trim(),
          sopVersion: sopDraft.sopVersion.trim(),
          pageId: sopDraft.pageId.trim(),
          title: sopDraft.title.trim(),
          relativeUrl: sopDraft.relativeUrl.trim(),
        },
      };
      const result = await invoke('saveSopMappings', { mappings: nextMappings });
      setSopMappings(result?.mappings ?? nextMappings);
      setSopFallback(result?.defaultFallback ?? sopFallback);
      setSopSuccessMsg(`Saved Linked Procedure Doc (SOP) mapping for ${normalizedCategory}.`);
    } catch (err) {
      setSopError(err instanceof Error ? err.message : 'Failed to save Linked Procedure Doc.');
    } finally {
      setSopSaving(false);
    }
  };

  /** Saves persisted Teamwork Graph queryKey UUIDs to `@forge/kvs` without redeploying. */
  const handleSaveTwgQueryKeys = async () => {
    setTwgKeysSaving(true);
    setTwgKeysError(null);
    setTwgKeysSuccess(null);
    try {
      const result = await invoke('saveTwgQueryKeys', {
        issueTraceabilityQueryKey: issueTraceQueryKeyInput,
        sopLinkedCapasQueryKey: sopLinkedQueryKeyInput,
      });
      setTwgQueryKeysState(result ?? null);
      setIssueTraceQueryKeyInput(result?.issueTraceabilityQueryKey ?? '');
      setSopLinkedQueryKeyInput(result?.sopLinkedCapasQueryKey ?? '');
      setTwgKeysSuccess(
        `Saved persisted Teamwork Graph query keys (Issue Panel: ${result?.effectiveIssueTraceabilityQueryKey ?? 'default'}, SOP Byline: ${result?.effectiveSopLinkedCapasQueryKey ?? 'default'}).`
      );
    } catch (err) {
      setTwgKeysError(
        err instanceof Error ? err.message : 'Failed to save Teamwork Graph query keys.'
      );
    } finally {
      setTwgKeysSaving(false);
    }
  };

  /** Splits comma-separated allowlist text input into trimmed non-empty identifiers. */
  const splitCsv = (raw) =>
    String(raw ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  /** Toggles between Single-User Demo Mode and Strict Two-Person Approval (21 CFR Part 11 SoD). */
  const handleToggleDemoSod = async () => {
    setRolesError(null);
    setRolesSuccess(null);
    try {
      const nextVal = !demoSodOverride;
      const res = await invoke('setDemoSodOverride', { enabled: nextVal });
      setDemoSodOverride(Boolean(res?.demoSodOverride));
      setRolesSuccess(
        res?.demoSodOverride
          ? 'Single-User Demo Mode (Allows Self-Approval) enabled — self-approvals are recorded in the audit ledger.'
          : 'Strict Two-Person Approval (21 CFR Part 11 SoD) enabled — self-approval is blocked.'
      );
    } catch (err) {
      setRolesError(err instanceof Error ? err.message : 'Failed to update Approval Mode.');
    }
  };

  /** Parses CSV fields for all three ClinGuard roles and saves the allowlists to `@forge/kvs`. */
  const handleSaveRoleAllowlists = async () => {
    setRolesSaving(true);
    setRolesError(null);
    setRolesSuccess(null);
    try {
      await invoke('saveRoleAllowlists', {
        crcAnalysts: {
          accountIds: splitCsv(roleDraft.crcAccountIds),
          groupNames: splitCsv(roleDraft.crcGroupNames),
          groupIds: splitCsv(roleDraft.crcGroupIds),
        },
        qaReviewers: {
          accountIds: splitCsv(roleDraft.qaAccountIds),
          groupNames: splitCsv(roleDraft.qaGroupNames),
          groupIds: splitCsv(roleDraft.qaGroupIds),
        },
        piChangeLeads: {
          accountIds: splitCsv(roleDraft.piAccountIds),
          groupNames: splitCsv(roleDraft.piGroupNames),
          groupIds: splitCsv(roleDraft.piGroupIds),
        },
      });
      setRolesSuccess('Saved optional team role allowlists.');
      await loadRolesSodAdmin();
    } catch (err) {
      setRolesError(err instanceof Error ? err.message : 'Failed to save role allowlists.');
    } finally {
      setRolesSaving(false);
    }
  };

  /** Clears a target user's Approval Code (Sign-Off PIN) hash and lockout counter. */
  const handleAdminResetPin = async () => {
    if (!resetPinAccountId.trim()) {
      setRolesError('Target Jira Account ID is required to reset an Approval Code.');
      return;
    }
    setResettingPin(true);
    setRolesError(null);
    setRolesSuccess(null);
    try {
      const res = await invoke('adminResetUserPin', {
        targetAccountId: resetPinAccountId.trim(),
      });
      setRolesSuccess(
        `Approval Code and lockout cleared for ${res.targetAccountId}. The user can create a new code inline on their next sign-off.`
      );
      setResetPinAccountId('');
    } catch (err) {
      setRolesError(err instanceof Error ? err.message : 'Failed to reset User Approval Code.');
    } finally {
      setResettingPin(false);
    }
  };

  /** Sends a synthetic dirty payload (`MRN-88421` + DOB) through the pre-sync Privacy Lock gate. */
  const handleSimulateDirtyPhi = async () => {
    setPhiTesting(true);
    setSimError(null);
    try {
      const res = await invoke('simulateDirtyEdcPayload');
      const detectedTypes = (res?.matchedRuleIds ?? [])
        .map((r) => formatSafeHarborRuleLabel(String(r)))
        .join(', ');
      setDemoFeedback({
        title: 'Blocked Before Sync: Sample Patient Data Caught',
        appearance: 'warning',
        message: `Pre-sync Safe-Harbor checks rejected the payload before it entered Jira or Teamwork Graph. Audit ID: ${res.auditLogId} · Where Found: ${formatFieldLocationLabel(String(res.firstFieldLocation ?? 'payload'))} · Detected: ${detectedTypes || 'Sensitive Identifier'}.`,
        redactedExcerpt: res.redactedExcerpt ?? null,
        whereToLook:
          'Action Queue → Patient-Data Lock Log (Privacy Audit), filtered to Blocked Before Sync.',
      });
      await loadDigestFeed(digestScopeFilter);
      await loadQuarantineLog(quarantineStatusFilter);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to run pre-sync privacy block test.';
      setSimError(message);
      setDemoFeedback({
        title: 'Pre-Sync Privacy Block Test Failed',
        appearance: 'error',
        message,
      });
    } finally {
      setPhiTesting(false);
    }
  };

  /** Opens the Reset Demo confirmation modal with Jira/ledger cleanup pre-checked. */
  const handleOpenResetModal = () => {
    setResetModalError(null);
    setIncludeJiraAndLedgerCleanup(true);
    setResetModalOpen(true);
  };

  /** Executes confirmed Reset Demo baseline reset and refreshes all views. */
  const handleConfirmResetSandbox = async () => {
    setResettingSandbox(true);
    setResetModalError(null);
    setSimError(null);
    try {
      const res = await invoke('resetSandboxBaseline', {
        confirmed: true,
        includeJiraAndLedgerCleanup,
      });
      lastConfirmedLockRef.current = null;
      setDemoActiveTicket(null);
      setDemoFeedback({
        title: 'Demo Reset Complete',
        appearance: 'success',
        message: `Restored baseline trial records (${res.ingestion?.acceptedCount ?? 0} synced), cleaned up ${pluralize(res.cleanedJiraKeys?.length ?? 0, 'Major CAPA')} and ${pluralize(res.deletedDemoEhrKeys?.length ?? 0, 'demo EHR Build Change')}, unlocked ${pluralize(res.unquarantinedJiraKeys?.length ?? 0, 'issue')}, and preserved Approval Codes, team role allowlists, and Linked Procedure Docs.`,
        whereToLook: 'Click "Trigger 3rd Minor Deviation" to replay the Guided Walkthrough.',
      });
      setLatestDigestBanner(null);
      setAlreadyEscalatedNotice(null);
      setLastSyncResult(res?.ingestion ?? null);
      if (res?.status) {
        setSimStatus(res.status);
        if (res.status?.syncHealth?.anchorChangeKey) {
          setAnchorKeyInput(res.status.syncHealth.anchorChangeKey);
        }
      }
      setResetModalOpen(false);
      await Promise.all([
        loadDemoJourneyState(),
        loadDigestFeed(digestScopeFilter),
        loadQuarantineLog(quarantineStatusFilter),
      ]);
    } catch (err) {
      setResetModalError(err instanceof Error ? err.message : 'Failed to reset demo baseline.');
    } finally {
      setResettingSandbox(false);
    }
  };

  /** Validates and persists the target Jira project key in Settings. */
  const handleSaveProjectSettings = async () => {
    setProjectSaving(true);
    setProjectError(null);
    setProjectSuccess(null);
    try {
      const res = await invoke('saveProjectSettings', { projectKey: projectKeyInput });
      const savedKey = res?.projectKey ?? projectKeyInput.trim().toUpperCase();
      setTargetProjectKey(savedKey);
      setProjectKeyInput(savedKey);
      if (Array.isArray(res?.availableProjects)) {
        setAvailableProjects(res.availableProjects);
      }
      setProjectSuccess(`Saved target Jira project key: ${savedKey}.`);
    } catch (err) {
      setProjectError(
        err instanceof Error ? err.message : 'Failed to save target Jira project key.'
      );
    } finally {
      setProjectSaving(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Derived DynamicTable Row Projections
  // ---------------------------------------------------------------------------

  // Unified plain-English alerts with clickable Jira ticket links.
  const digestRows = digestItems.map((item) => {
    const linkedKeys = [item.issueKey, item.capaKey].filter(Boolean);
    const primaryKey = item.capaKey || item.issueKey || null;
    const plainDescription = formatDigestDescription(item.payload ?? item);

    return {
      key: item.digestId,
      cells: [
        { key: 'createdAtUtc', content: item.createdAtUtc },
        {
          key: 'scope',
          content: (
            <Lozenge appearance={item.visibilityScope === 'QA_ONLY' ? 'removed' : 'inprogress'}>
              {digestScopeLabel(item.visibilityScope)}
            </Lozenge>
          ),
        },
        {
          key: 'eventType',
          content: (
            <Lozenge appearance={lozengeAppearanceForDigestEvent(item.eventType)}>
              {digestEventLabel(item.eventType)}
            </Lozenge>
          ),
        },
        {
          key: 'context',
          content: [item.trialId, item.siteCode].filter(Boolean).join(' / ') || '-',
        },
        {
          key: 'keys',
          content: primaryKey ? (
            <Link href={buildBrowseUrl(primaryKey, jiraBaseUrl)} openNewTab>
              {linkedKeys.join(' -> ')}
            </Link>
          ) : (
            '-'
          ),
        },
        { key: 'summaryLine', content: plainDescription },
      ],
    };
  });

  /** Updates the Action Queue alert scope filter and reloads `digest_feed`. */
  const handleDigestScopeChange = (nextScope) => {
    setDigestScopeFilter(nextScope);
    loadDigestFeed(nextScope);
  };

  /** Updates the Patient-Data Lock Log status filter and reloads `scrub_audit_log`. */
  const handleQuarantineFilterChange = (nextStatus) => {
    setQuarantineStatusFilter(nextStatus);
    loadQuarantineLog(nextStatus);
  };

  // QA-gated Patient-Data Lock Log (Privacy Audit) rows in plain English.
  const quarantineLogRows = quarantineItems.map((item) => {
    const targetRef = String(item.targetRef ?? '');
    const isJiraTicket = JIRA_KEY_PATTERN.test(targetRef);
    const detectedTypes = Array.isArray(item.matchedRuleIds)
      ? item.matchedRuleIds.map((ruleId) => formatSafeHarborRuleLabel(String(ruleId))).join(', ')
      : '';
    const sourceLabel = formatScrubSurfaceLabel(String(item.sourceSurface ?? ''));
    const fieldLabel = formatFieldLocationLabel(String(item.fieldLocation ?? ''));
    const clearedByAccountId =
      typeof item.clearedByAccountId === 'string' && item.clearedByAccountId.trim()
        ? item.clearedByAccountId.trim()
        : null;
    const clearedAtLabel = item.clearedAt ? formatUtcTimestamp(item.clearedAt) : null;

    return {
      key: item.id,
      cells: [
        { key: 'detected', content: formatUtcTimestamp(item.createdAt) },
        {
          key: 'status',
          content: (
            <Lozenge appearance={quarantineStatusAppearance(item.status)}>
              {formatQuarantineStatusLabel(item.status)}
            </Lozenge>
          ),
        },
        {
          key: 'source',
          content: (
            <Stack space="space.025">
              {isJiraTicket ? (
                <Link href={buildBrowseUrl(targetRef, jiraBaseUrl)} openNewTab>
                  {targetRef}
                </Link>
              ) : (
                <Text>{targetRef || '-'}</Text>
              )}
              <Text color="color.text.subtle">{`${sourceLabel} · ${fieldLabel}`}</Text>
            </Stack>
          ),
        },
        { key: 'matchedRuleIds', content: detectedTypes || 'Sensitive Identifier' },
        { key: 'redactedExcerpt', content: item.redactedExcerpt },
        {
          key: 'clearance',
          content: item.clearedAt ? (
            <Stack space="space.025">
              {clearedByAccountId ? (
                <Tooltip content={`Account ID: ${clearedByAccountId}`}>
                  <Box>
                    <User accountId={clearedByAccountId} />
                  </Box>
                </Tooltip>
              ) : (
                <Text>QA Reviewer</Text>
              )}
              <Text color="color.text.subtle">{clearedAtLabel}</Text>
            </Stack>
          ) : (
            '-'
          ),
        },
      ],
    };
  });

  const syncHealth = simStatus?.syncHealth ?? null;
  const taskInfo = syncHealth?.taskInfo ?? null;

  // Synced Trial & Clinic Records rows in plain English.
  const fixtureRows = [
    ...(simStatus?.fixtures?.edcRecords ?? []).map((rec) => ({
      key: `edc-${rec.recordId}`,
      cells: [
        { key: 'recordType', content: 'Deviation Event' },
        { key: 'id', content: rec.recordId },
        { key: 'context', content: `${rec.trialId} / ${rec.siteCode} (${rec.subjectToken})` },
        {
          key: 'status',
          content: (
            <Lozenge appearance={rec.severity === 'IRB_REPORTABLE' ? 'removed' : 'inprogress'}>
              {rec.severity === 'IRB_REPORTABLE' ? 'IRB-Reportable Deviation' : 'Minor Deviation'}
            </Lozenge>
          ),
        },
        { key: 'graphType', content: 'Clinical Event' },
      ],
    })),
    ...(simStatus?.fixtures?.ehrValidations ?? []).map((val) => {
      const envLabel = val.sourceEnv === 'TST' ? 'Test Check (TST)' : 'Staging Check (SUP)';
      const statusText = val.checkStatus === 'PASSED' ? 'Passed' : 'Failed';
      return {
        key: `ehr-${val.validationId}`,
        cells: [
          { key: 'recordType', content: 'EHR Build Validation' },
          { key: 'id', content: val.validationId },
          { key: 'context', content: `${val.changeId} -> ${val.anchorChangeKey}` },
          {
            key: 'status',
            content: (
              <Lozenge appearance={val.checkStatus === 'PASSED' ? 'success' : 'removed'}>
                {`${envLabel} ${statusText}`}
              </Lozenge>
            ),
          },
          { key: 'graphType', content: 'System Validation' },
        ],
      };
    }),
    ...(simStatus?.fixtures?.docSummaries ?? []).map((doc) => ({
      key: `doc-${doc.docId}`,
      cells: [
        { key: 'recordType', content: 'External Clinical Summary' },
        { key: 'id', content: doc.docId },
        { key: 'context', content: `${doc.trialId} / ${doc.siteCode}` },
        { key: 'status', content: <Lozenge appearance="default">Summary</Lozenge> },
        { key: 'graphType', content: 'Reference Document' },
      ],
    })),
  ];

  // Connector TaskInfo & setObjects telemetry rows (inside collapsed Sync Health & Diagnostics).
  const syncHealthRows = syncHealth
    ? [
        {
          key: 'connectionId',
          cells: [
            { key: 'metric', content: 'Active Connection ID' },
            { key: 'value', content: syncHealth.connectionId ?? 'Not connected yet' },
          ],
        },
        {
          key: 'sandboxProfile',
          cells: [
            { key: 'metric', content: 'Sandbox Profile (sandboxMode)' },
            { key: 'value', content: syncHealth.sandboxProfile },
          ],
        },
        {
          key: 'anchorChangeKey',
          cells: [
            {
              key: 'metric',
              content: 'Target EHR Change Ticket (configured in Additional Scenarios)',
            },
            { key: 'value', content: syncHealth.anchorChangeKey },
          ],
        },
        {
          key: 'rootTaskId',
          cells: [
            { key: 'metric', content: 'Root Task UUID (rootTaskId)' },
            { key: 'value', content: syncHealth.rootTaskId ?? '-' },
          ],
        },
        {
          key: 'taskCompleted',
          cells: [
            { key: 'metric', content: 'TaskInfo Completion Status' },
            {
              key: 'value',
              content: (
                <Lozenge appearance={taskInfo?.completed ? 'success' : 'moved'}>
                  {taskInfo ? (taskInfo.completed ? 'COMPLETED' : 'PENDING') : 'NO_TASK_INFO'}
                </Lozenge>
              ),
            },
          ],
        },
        {
          key: 'setObjectsCounts',
          cells: [
            { key: 'metric', content: 'graph.setObjects Accepted / Rejected' },
            {
              key: 'value',
              content: `${syncHealth.acceptedCount} accepted / ${syncHealth.rejectedCount} rejected`,
            },
          ],
        },
        {
          key: 'lastRunAt',
          cells: [
            { key: 'metric', content: 'Last Sync Run (UTC)' },
            { key: 'value', content: syncHealth.lastRunAt ?? '-' },
          ],
        },
        {
          key: 'enqueuedCount',
          cells: [
            { key: 'metric', content: 'Events Enqueued to escalation-queue' },
            { key: 'value', content: String(syncHealth.enqueuedCount ?? 0) },
          ],
        },
      ]
    : [];

  // Details for any Teamwork Graph objects rejected during `graph.setObjects`.
  const rejectedObjectRows = (syncHealth?.rejectedItems ?? []).map((item, idx) => ({
    key: `${item.id}-${idx}`,
    cells: [
      { key: 'id', content: item.id },
      {
        key: 'reason',
        content: (item.errors ?? []).map((e) => `${e.key}: ${e.message}`).join('; ') || 'Rejected',
      },
    ],
  }));

  // Linked Procedure Docs (SOPs) rows keyed by normalized deviation/validation category.
  const confluenceSpaceOptions = confluenceSpaces.map((space) => ({
    label: `${space.key} (${space.name})`,
    value: space.id,
  }));
  const confluenceSpacePlaceholder = confluenceSpacesLoading
    ? 'Loading spaces...'
    : confluenceSpacesErrorCode === 'NO_GLOBAL_SPACES'
      ? 'No accessible shared spaces'
      : 'Confluence spaces unavailable';
  const autoSetupBanner = sopAutoSetupResult
    ? buildAutoSetupBannerState(sopAutoSetupResult, jiraBaseUrl)
    : null;
  const sopMappingRows = Object.entries(sopMappings).map(([category, ref]) => {
    const fullSopUrl = buildConfluencePageUrl(ref.relativeUrl, jiraBaseUrl);
    const isPlaceholder = isPlaceholderSopRef(ref);
    let sopPageCell = '-';
    if (ref.relativeUrl) {
      if (isPlaceholder) {
        sopPageCell = (
          <Tooltip
            content={`Default placeholder (${ref.relativeUrl}). Use Auto-Create & Link Demo SOP Pages or save a real Confluence Page ID above.`}
          >
            <Box>
              <Lozenge appearance="default">Not Linked Yet</Lozenge>
            </Box>
          </Tooltip>
        );
      } else if (/^https?:\/\//i.test(fullSopUrl)) {
        sopPageCell = (
          <Tooltip content={ref.relativeUrl}>
            <Box>
              <Link href={fullSopUrl} openNewTab>
                Open SOP Page
              </Link>
            </Box>
          </Tooltip>
        );
      } else {
        sopPageCell = (
          <Tooltip content={ref.relativeUrl}>
            <Text>Link Ready</Text>
          </Tooltip>
        );
      }
    }

    return {
      key: category,
      cells: [
        { key: 'category', content: category },
        { key: 'sopCode', content: ref.sopCode },
        { key: 'sopVersion', content: ref.sopVersion },
        { key: 'pageId', content: ref.pageId },
        { key: 'title', content: ref.title },
        { key: 'relativeUrl', content: sopPageCell },
      ],
    };
  });

  // Derived state for the cohesive Demo Hub (Core Walkthrough + Additional Scenarios).
  const isDemoActionBusy =
    injectingThird ||
    testingPatientLock ||
    resettingSandbox ||
    injectingSupFail ||
    injectingPreset !== null ||
    phiTesting ||
    simSyncing;
  const step1Done = Boolean(demoActiveTicket?.issueKey && !demoActiveTicket?.isStandalone);
  const step2Locked = Boolean(demoActiveTicket?.quarantined);
  const step2Cleared = Boolean(!step2Locked && demoActiveTicket?.quarantineCleared);
  const step2Done = step2Locked || step2Cleared;
  // Derive Track 1 step telemetry from non-baseline simulator runs (does not inspect Jira CAPA closure).
  const ehrPresetRuns = (simStatus?.fixtures?.ehrValidations ?? []).filter(
    (val) => val?.validationId && val.validationId !== 'EHR-VAL-402-001'
  );
  const hasTstFailedRun = ehrPresetRuns.some(
    (val) => val.sourceEnv === 'TST' && val.checkStatus === 'FAILED'
  );
  const hasSupFailedRun = ehrPresetRuns.some(
    (val) => val.sourceEnv === 'SUP' && val.checkStatus === 'FAILED'
  );
  const hasSupPassedRun = ehrPresetRuns.some(
    (val) => val.sourceEnv === 'SUP' && val.checkStatus === 'PASSED'
  );
  const hasTstPassedRun = ehrPresetRuns.some(
    (val) => val.sourceEnv === 'TST' && val.checkStatus === 'PASSED'
  );
  const latestTstRun = [...ehrPresetRuns].reverse().find((val) => val.sourceEnv === 'TST');
  const latestSupRun = [...ehrPresetRuns].reverse().find((val) => val.sourceEnv === 'SUP');
  const tstCurrentlyFailed = latestTstRun?.checkStatus === 'FAILED';
  const supPassedAfterFail = hasSupFailedRun && latestSupRun?.checkStatus === 'PASSED';
  const tstPassedAfterFail = hasTstFailedRun && latestTstRun?.checkStatus === 'PASSED';
  const ehrNextStep = !hasTstFailedRun
    ? 1
    : !hasSupFailedRun
      ? 2
      : !supPassedAfterFail
        ? 3
        : tstCurrentlyFailed
          ? 4
          : null;
  const activeAnchorKey = String(syncHealth?.anchorChangeKey ?? anchorKeyInput ?? '').trim();
  const isBoundAnchorTicket = JIRA_KEY_PATTERN.test(activeAnchorKey);
  const activeDemoBanner = demoFeedback
    ? { kind: 'feedback', ...demoFeedback }
    : latestDigestBanner
      ? {
          kind: 'digest',
          title: buildShowFlagOptions(latestDigestBanner).title,
          appearance:
            latestDigestBanner.visibilityScope === 'QA_ONLY' ? 'warning' : 'success',
          message: formatDigestDescription(latestDigestBanner),
          whereToLook: null,
          issueKey: latestDigestBanner.capaKey || latestDigestBanner.issueKey || null,
          issueUrl:
            latestDigestBanner.capaKey || latestDigestBanner.issueKey
              ? buildBrowseUrl(
                  latestDigestBanner.capaKey || latestDigestBanner.issueKey,
                  jiraBaseUrl
                )
              : null,
          redactedExcerpt: null,
          digest: latestDigestBanner,
        }
      : null;

  // ---------------------------------------------------------------------------
  // Pure UI Kit Render Tree (Preflight Gate + Demo Hub + 3 Consolidated Tabs + Reset Modal)
  // ---------------------------------------------------------------------------

  if (adminAccessState.status === 'checking') {
    return (
      <Box xcss={adminPageRootStyle}>
        <Stack space="space.200">
          <Box xcss={headerDividerStyle}>
            <Stack space={UI_SPACE.subtitle}>
              <Heading as="h2" size="medium">
                Operations Console
              </Heading>
              <Text size="small" color="color.text.subtle">
                Checking Jira project administrator access...
              </Text>
            </Stack>
          </Box>
        </Stack>
      </Box>
    );
  }

  if (adminAccessState.status === 'denied') {
    const accessCopy = buildAdminAccessDeniedCopy(
      adminAccessState.reason,
      adminAccessState.httpStatus
    );
    return (
      <Box xcss={adminPageRootStyle}>
        <Stack space="space.250">
          <Box xcss={headerDividerStyle}>
            <Stack space={UI_SPACE.subtitle}>
              <Heading as="h2" size="medium">
                Operations Console
              </Heading>
              <Text size="small" color="color.text.subtle">
                Review action alerts and privacy audits, manage trial records and SOP rules, and
                configure 21 CFR Part 11 approval settings.
              </Text>
            </Stack>
          </Box>
          <SectionMessage title={accessCopy.title} appearance={accessCopy.appearance}>
            <Stack space={UI_SPACE.subtitle}>
              <Text>{accessCopy.summary}</Text>
              <Stack space={UI_SPACE.tight}>
                {accessCopy.steps.map((step) => (
                  <Text key={step} size="small">
                    {step}
                  </Text>
                ))}
              </Stack>
              <Inline space={UI_SPACE.subtitle}>
                <Button appearance="primary" onClick={() => void checkAdminAccess()}>
                  Retry Access Check
                </Button>
              </Inline>
            </Stack>
          </SectionMessage>
        </Stack>
      </Box>
    );
  }

  return (
    <Box xcss={adminPageRootStyle}>
      <Stack space="space.300" grow="fill">
        {/* Top Header */}
        <Box xcss={headerDividerStyle}>
          <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace={UI_SPACE.subtitle}>
            <Stack space={UI_SPACE.subtitle}>
              <Heading as="h2" size="medium">
                Operations Console
              </Heading>
              <Text size="small" color="color.text.subtle">
                Review action alerts and privacy audits, manage trial records and SOP rules, and
                configure 21 CFR Part 11 approval settings.
              </Text>
            </Stack>
          </Inline>
        </Box>

        {/* Permanent "Interactive Demo: Guided Walkthrough" Hub */}
        <Box xcss={demoBannerCardStyle}>
          <Stack space={UI_SPACE.group}>
            {/* Hub Header: Title + Active Demo Ticket Status + Reset Demo Utility */}
            <Inline spread="space-between" alignBlock="start" shouldWrap rowSpace={UI_SPACE.subtitle}>
              <Stack space={UI_SPACE.subtitle}>
                <Inline space={UI_SPACE.subtitle} alignBlock="center">
                  <Icon glyph="flag-filled" size="small" label="" color="color.icon.information" />
                  <Heading as="h3" size="medium">
                    Interactive Demo: Guided Walkthrough
                  </Heading>
                </Inline>
                <Text size="small" color="color.text.subtle">
                  Follow two quick steps on Trial ONC-302 / Site-014: trigger a 3-in-30 CAPA
                  escalation, lock exposed patient data, and review the audit trail below.
                </Text>
              </Stack>

              <Inline space={UI_SPACE.subtitle} alignBlock="center" shouldWrap rowSpace={UI_SPACE.compact}>
                {demoActiveTicket?.issueKey && (
                  <Box xcss={statusStripStyle}>
                    <Inline space={UI_SPACE.subtitle} alignBlock="center" shouldWrap rowSpace={UI_SPACE.compact}>
                      <Text size="small" color="color.text.subtle">
                        Active Demo Ticket:
                      </Text>
                      <Link
                        href={
                          demoActiveTicket.issueUrl ||
                          buildBrowseUrl(demoActiveTicket.issueKey, jiraBaseUrl)
                        }
                        openNewTab
                      >
                        {demoActiveTicket.issueKey}
                      </Link>
                      <Lozenge
                        appearance={
                          step2Locked ? 'removed' : step2Cleared ? 'success' : 'inprogress'
                        }
                      >
                        {step2Locked
                          ? 'Patient-Data Locked'
                          : step2Cleared
                            ? 'Unlocked'
                            : 'Open'}
                      </Lozenge>
                    </Inline>
                  </Box>
                )}
                <Button
                  appearance="danger"
                  isDisabled={isDemoActionBusy}
                  onClick={handleOpenResetModal}
                >
                  Reset Demo
                </Button>
              </Inline>
            </Inline>

            {/* Core Walkthrough: Two Guided Side-by-Side Steps */}
            <Stack space={UI_SPACE.card}>
              <Stack space={UI_SPACE.tight}>
                <Inline space={UI_SPACE.subtitle} alignBlock="center" shouldWrap rowSpace={UI_SPACE.tight}>
                  <Text size="small" weight="semibold" color="color.text.subtle">
                    CORE WALKTHROUGH
                  </Text>
                  <Lozenge appearance="default">Trial ONC-302 · Site-014</Lozenge>
                </Inline>
                <Text size="small" color="color.text.subtle">
                  Two Minor Deviations are already loaded. Adding a 3rd crosses the 3-in-30 limit
                  and triggers escalation.
                </Text>
              </Stack>

              <Inline space={UI_SPACE.group} rowSpace={UI_SPACE.card} alignBlock="stretch" shouldWrap>
                {/* Step 1 Card */}
                <Box xcss={!step1Done ? demoStepActiveCardStyle : demoStepCardStyle}>
                  <Stack space={UI_SPACE.card}>
                    <Stack space={UI_SPACE.tight}>
                      <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace={UI_SPACE.tight}>
                        <Text size="small" weight="semibold" color="color.text.subtle">
                          STEP 1 OF 2
                        </Text>
                        <Lozenge
                          appearance={injectingThird ? 'inprogress' : step1Done ? 'success' : 'new'}
                        >
                          {injectingThird
                            ? 'Running'
                            : step1Done
                              ? `Done · ${demoActiveTicket.issueKey}`
                              : 'Next Step'}
                        </Lozenge>
                      </Inline>
                      <Heading as="h4" size="small">
                        Trigger 3-in-30 Escalation
                      </Heading>
                    </Stack>
                    <Text size="small" color="color.text.subtle">
                      Adds a 3rd Minor Deviation to cross the 3-in-30 threshold, automatically open a
                      Major CAPA investigation, and link its Controlled SOP.
                    </Text>
                    <Inline space={UI_SPACE.subtitle} alignBlock="center" shouldWrap rowSpace={UI_SPACE.compact}>
                      <LoadingButton
                        appearance={!step1Done ? 'primary' : 'default'}
                        isLoading={injectingThird}
                        isDisabled={isDemoActionBusy && !injectingThird}
                        onClick={handleInjectThirdMinor}
                      >
                        Trigger 3rd Minor Deviation
                      </LoadingButton>
                    </Inline>
                    <Box xcss={cardFooterDividerStyle}>
                      <Text size="small" color="color.text.subtle">
                        Where to look: New Jira ticket and Action Queue → Compliance Alerts.
                      </Text>
                    </Box>
                  </Stack>
                </Box>

                {/* Step 2 Card */}
                <Box xcss={step1Done && !step2Done ? demoStepActiveCardStyle : demoStepCardStyle}>
                  <Stack space={UI_SPACE.card}>
                    <Stack space={UI_SPACE.tight}>
                      <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace={UI_SPACE.tight}>
                        <Text size="small" weight="semibold" color="color.text.subtle">
                          STEP 2 OF 2
                        </Text>
                        <Lozenge
                          appearance={
                            testingPatientLock
                              ? 'inprogress'
                              : step2Locked
                                ? 'removed'
                                : step2Cleared
                                  ? 'success'
                                  : step1Done
                                    ? 'new'
                                    : 'default'
                          }
                        >
                          {testingPatientLock
                            ? 'Running'
                            : step2Locked
                              ? 'Locked'
                              : step2Cleared
                                ? 'Done · Unlocked'
                                : step1Done
                                  ? 'Next Step'
                                  : 'Ready'}
                        </Lozenge>
                      </Inline>
                      <Heading as="h4" size="small">
                        Test Live Patient-Data Lock
                      </Heading>
                    </Stack>
                    <Text size="small" color="color.text.subtle">
                      Posts sample patient data (MRN-88421, DOB) onto the Step 1 ticket — or a new
                      demo ticket if Step 1 hasn&apos;t run — to trigger a Patient-Data Lock and
                      hide it from non-QA alerts.
                    </Text>
                    <Inline space={UI_SPACE.subtitle} alignBlock="center" shouldWrap rowSpace={UI_SPACE.compact}>
                      <LoadingButton
                        appearance={step1Done && !step2Done ? 'primary' : 'default'}
                        isLoading={testingPatientLock}
                        isDisabled={isDemoActionBusy && !testingPatientLock}
                        onClick={handleTestPatientDataLock}
                      >
                        Test Patient-Data Lock
                      </LoadingButton>
                    </Inline>
                    <Box xcss={cardFooterDividerStyle}>
                      <Text size="small" color="color.text.subtle">
                        Where to look: ClinGuard Safety &amp; Sign-Off panel on the locked ticket
                        and Action Queue → Patient-Data Lock Log (Privacy Audit).
                      </Text>
                    </Box>
                  </Stack>
                </Box>
              </Inline>
            </Stack>

            {/* Single Unified Outcome Banner (covers Steps 1–2, Additional Scenarios, Reset, Errors & Live Alerts) */}
            {activeDemoBanner && (
              <SectionMessage
                title={activeDemoBanner.title}
                appearance={activeDemoBanner.appearance}
              >
                <Stack space={UI_SPACE.subtitle}>
                  <Text>{activeDemoBanner.message}</Text>
                  {activeDemoBanner.redactedExcerpt && (
                    <Text size="small" color="color.text.subtle">
                      {`Redacted Preview: ${activeDemoBanner.redactedExcerpt}`}
                    </Text>
                  )}
                  {activeDemoBanner.whereToLook && (
                    <Text size="small" color="color.text.subtle">
                      {`Where to look: ${activeDemoBanner.whereToLook}`}
                    </Text>
                  )}
                  <Inline space={UI_SPACE.subtitle} rowSpace={UI_SPACE.compact} alignBlock="center" shouldWrap>
                    {activeDemoBanner.digest && (
                      <Lozenge
                        appearance={
                          activeDemoBanner.digest.visibilityScope === 'QA_ONLY'
                            ? 'removed'
                            : 'inprogress'
                        }
                      >
                        {digestScopeLabel(activeDemoBanner.digest.visibilityScope)}
                      </Lozenge>
                    )}
                    {activeDemoBanner.digest && (
                      <Lozenge
                        appearance={lozengeAppearanceForDigestEvent(
                          activeDemoBanner.digest.eventType
                        )}
                      >
                        {digestEventLabel(activeDemoBanner.digest.eventType)}
                      </Lozenge>
                    )}
                    {activeDemoBanner.issueKey && (
                      <Link
                        href={
                          activeDemoBanner.issueUrl ||
                          buildBrowseUrl(activeDemoBanner.issueKey, jiraBaseUrl)
                        }
                        openNewTab
                      >
                        {`Open ${activeDemoBanner.issueKey} in Jira`}
                      </Link>
                    )}
                    <Button
                      appearance="subtle"
                      onClick={() => {
                        setDemoFeedback(null);
                        setLatestDigestBanner(null);
                      }}
                    >
                      Dismiss
                    </Button>
                  </Inline>
                </Stack>
              </SectionMessage>
            )}

            {/* Collapsed-by-Default: Additional Scenarios (3 Tracks) */}
            <Box xcss={topDividerStyle}>
              <Stack space={UI_SPACE.card}>
                <Stack space={UI_SPACE.tight}>
                  <Inline space={UI_SPACE.subtitle} alignBlock="center" shouldWrap rowSpace={UI_SPACE.tight}>
                    <Button
                      appearance="subtle"
                      iconBefore={showAdditionalScenarios ? 'chevron-down' : 'chevron-right'}
                      onClick={() => setShowAdditionalScenarios((prev) => !prev)}
                    >
                      {showAdditionalScenarios
                        ? 'Hide Additional Scenarios'
                        : 'Additional Scenarios'}
                    </Button>
                    <Badge appearance="default">3 tracks</Badge>
                  </Inline>
                  <Text size="small" color="color.text.subtle">
                    Independent scenarios for EHR release gates, urgent IRB escalations, and pre-sync
                    privacy blocking.
                  </Text>
                </Stack>

                {showAdditionalScenarios && (
                  <Stack space={UI_SPACE.group}>
                    {/* Track 1: EHR Release Checks (Non-Production Gates) + Target Ticket Config */}
                    <Box xcss={demoSubPanelStyle}>
                      <Stack space={UI_SPACE.group}>
                        <Stack space={UI_SPACE.subtitle}>
                          <Inline space={UI_SPACE.subtitle} alignBlock="center" shouldWrap rowSpace={UI_SPACE.tight}>
                            <Heading as="h4" size="small">
                              1. EHR Release Checks (Non-Production Gates)
                            </Heading>
                            <Lozenge appearance="default">EPIC-REL-402</Lozenge>
                          </Inline>
                          <Text size="small" color="color.text.subtle">
                            Simulate Epic test (TST) and staging (SUP) checks linked to a Jira or JSM
                            EHR Build Change ticket, then view release status in the ClinGuard
                            Software Release Check (EHR) panel on JSM Portal.
                          </Text>
                        </Stack>

                        {/* Target EHR Change Ticket configuration placed directly beside the checks that use it */}
                        <Box xcss={insetPanelStyle}>
                          <Stack space={UI_SPACE.subtitle}>
                            <Inline
                              spread="space-between"
                              alignBlock="center"
                              shouldWrap
                              rowSpace={UI_SPACE.compact}
                            >
                              <Label labelFor="sim-anchor-change-key">
                                Target EHR Change Ticket (Jira / JSM)
                              </Label>
                              {isBoundAnchorTicket ? (
                                <Inline space={UI_SPACE.compact} alignBlock="center">
                                  <Lozenge appearance="success">Linked</Lozenge>
                                  <Link
                                    href={buildBrowseUrl(activeAnchorKey, jiraBaseUrl)}
                                    openNewTab
                                  >
                                    {`Open ${activeAnchorKey}`}
                                  </Link>
                                </Inline>
                              ) : (
                                <Lozenge appearance="moved">
                                  {`Placeholder: ${activeAnchorKey || 'CLIN-EHR-402'}`}
                                </Lozenge>
                              )}
                            </Inline>
                            <Inline
                              space={UI_SPACE.subtitle}
                              rowSpace={UI_SPACE.subtitle}
                              alignBlock="center"
                              shouldWrap
                            >
                              <Box xcss={demoTicketInputStyle}>
                                <Textfield
                                  id="sim-anchor-change-key"
                                  value={anchorKeyInput}
                                  onChange={(e) => setAnchorKeyInput(e.target.value)}
                                />
                              </Box>
                              <LoadingButton
                                appearance="default"
                                isLoading={savingAnchorKey}
                                isDisabled={provisioningAnchor || isDemoActionBusy}
                                onClick={handleSaveAnchorKey}
                              >
                                Save Ticket Key
                              </LoadingButton>
                              <LoadingButton
                                appearance="default"
                                isLoading={provisioningAnchor}
                                isDisabled={savingAnchorKey || isDemoActionBusy}
                                onClick={handleProvisionAnchor}
                              >
                                Create EHR Change Ticket
                              </LoadingButton>
                            </Inline>
                            <HelperMessage>
                              Used by the four checks below. If left at placeholder CLIN-EHR-402,
                              running any check automatically creates a ticket in your target Jira
                              project.
                            </HelperMessage>
                          </Stack>
                        </Box>

                        <Stack space={UI_SPACE.card}>
                          <Text size="small" color="color.text.subtle">
                            Walkthrough order: Step 1 TST Failure → Step 2 SUP Failure → Step 3 SUP
                            Pass (hold stays active) → Close SUP CAPA in Jira → Step 4 TST Pass →
                            Sign Approved for Prod Release.
                          </Text>

                          <Inline space={UI_SPACE.card} rowSpace={UI_SPACE.card} alignBlock="stretch" shouldWrap>
                            <Box xcss={ehrNextStep === 1 ? demoScenarioRowActiveStyle : demoScenarioRowStyle}>
                              <Stack space={UI_SPACE.card}>
                                <Stack space={UI_SPACE.tight}>
                                  <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace={UI_SPACE.tight}>
                                    <Text size="small" weight="semibold" color="color.text.subtle">
                                      STEP 1 OF 4
                                    </Text>
                                    <Lozenge
                                      appearance={
                                        injectingPreset === 'TST_FAILED'
                                          ? 'inprogress'
                                          : tstCurrentlyFailed
                                            ? 'moved'
                                            : tstPassedAfterFail
                                              ? 'success'
                                              : ehrNextStep === 1
                                                ? 'new'
                                                : 'default'
                                      }
                                    >
                                      {injectingPreset === 'TST_FAILED'
                                        ? 'Running'
                                        : tstCurrentlyFailed
                                          ? 'Warning Logged'
                                          : tstPassedAfterFail
                                            ? 'Done'
                                            : hasTstFailedRun
                                              ? 'Recorded'
                                              : ehrNextStep === 1
                                                ? 'Next Step'
                                                : 'Ready'}
                                    </Lozenge>
                                  </Inline>
                                  <Text weight="semibold">Test Check Failed (TST)</Text>
                                  <Text size="small" color="color.text.subtle">
                                    Warning only: flags the ticket with tst-failed. No Major CAPA is
                                    opened.
                                  </Text>
                                </Stack>
                                <Inline space={UI_SPACE.subtitle}>
                                  <LoadingButton
                                    appearance="default"
                                    isLoading={injectingPreset === 'TST_FAILED'}
                                    isDisabled={isDemoActionBusy && injectingPreset !== 'TST_FAILED'}
                                    onClick={() => handleInjectPreset('TST_FAILED')}
                                  >
                                    Run TST Failure
                                  </LoadingButton>
                                </Inline>
                              </Stack>
                            </Box>

                            <Box xcss={ehrNextStep === 2 ? demoScenarioRowActiveStyle : demoScenarioRowStyle}>
                              <Stack space={UI_SPACE.card}>
                                <Stack space={UI_SPACE.tight}>
                                  <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace={UI_SPACE.tight}>
                                    <Text size="small" weight="semibold" color="color.text.subtle">
                                      STEP 2 OF 4
                                    </Text>
                                    <Lozenge
                                      appearance={
                                        injectingSupFail
                                          ? 'inprogress'
                                          : hasSupFailedRun && !supPassedAfterFail
                                            ? 'moved'
                                            : ehrNextStep === 2
                                              ? 'new'
                                              : 'default'
                                      }
                                    >
                                      {injectingSupFail
                                        ? 'Running'
                                        : hasSupFailedRun
                                          ? 'Recorded'
                                          : ehrNextStep === 2
                                            ? 'Next Step'
                                            : 'Ready'}
                                    </Lozenge>
                                  </Inline>
                                  <Text weight="semibold">Staging Check Failed (SUP)</Text>
                                  <Text size="small" color="color.text.subtle">
                                    Blocks production (promotion-blocked) and opens a 24-hour Major
                                    CAPA (or updates the existing one).
                                  </Text>
                                </Stack>
                                <Inline space={UI_SPACE.subtitle}>
                                  <LoadingButton
                                    appearance="default"
                                    isLoading={injectingSupFail}
                                    isDisabled={isDemoActionBusy && !injectingSupFail}
                                    onClick={handleInjectSupFailure}
                                  >
                                    Run SUP Failure
                                  </LoadingButton>
                                </Inline>
                              </Stack>
                            </Box>
                          </Inline>

                          <Inline space={UI_SPACE.card} rowSpace={UI_SPACE.card} alignBlock="stretch" shouldWrap>
                            <Box xcss={ehrNextStep === 3 ? demoScenarioRowActiveStyle : demoScenarioRowStyle}>
                              <Stack space={UI_SPACE.card}>
                                <Stack space={UI_SPACE.tight}>
                                  <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace={UI_SPACE.tight}>
                                    <Text size="small" weight="semibold" color="color.text.subtle">
                                      STEP 3 OF 4
                                    </Text>
                                    <Lozenge
                                      appearance={
                                        injectingPreset === 'SUP_PASSED'
                                          ? 'inprogress'
                                          : supPassedAfterFail
                                            ? 'success'
                                            : ehrNextStep === 3
                                              ? 'new'
                                              : 'default'
                                      }
                                    >
                                      {injectingPreset === 'SUP_PASSED'
                                        ? 'Running'
                                        : supPassedAfterFail
                                          ? 'Passed · Hold Check'
                                          : hasSupPassedRun
                                            ? 'Recorded'
                                            : ehrNextStep === 3
                                              ? 'Next Step'
                                              : 'Ready'}
                                    </Lozenge>
                                  </Inline>
                                  <Text weight="semibold">Staging Check Passed (SUP)</Text>
                                  <Text size="small" color="color.text.subtle">
                                    Records Passed status, but keeps any active hold until the blocking
                                    CAPA is signed closed.
                                  </Text>
                                </Stack>
                                <Inline space={UI_SPACE.subtitle}>
                                  <LoadingButton
                                    appearance="default"
                                    isLoading={injectingPreset === 'SUP_PASSED'}
                                    isDisabled={isDemoActionBusy && injectingPreset !== 'SUP_PASSED'}
                                    onClick={() => handleInjectPreset('SUP_PASSED')}
                                  >
                                    Run SUP Pass
                                  </LoadingButton>
                                </Inline>
                              </Stack>
                            </Box>

                            <Box xcss={ehrNextStep === 4 ? demoScenarioRowActiveStyle : demoScenarioRowStyle}>
                              <Stack space={UI_SPACE.card}>
                                <Stack space={UI_SPACE.tight}>
                                  <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace={UI_SPACE.tight}>
                                    <Text size="small" weight="semibold" color="color.text.subtle">
                                      STEP 4 OF 4
                                    </Text>
                                    <Lozenge
                                      appearance={
                                        injectingPreset === 'TST_PASSED'
                                          ? 'inprogress'
                                          : tstPassedAfterFail
                                            ? 'success'
                                            : ehrNextStep === 4
                                              ? 'new'
                                              : 'default'
                                      }
                                    >
                                      {injectingPreset === 'TST_PASSED'
                                        ? 'Running'
                                        : tstPassedAfterFail
                                          ? 'Cleared'
                                          : hasTstPassedRun
                                            ? 'Recorded'
                                            : ehrNextStep === 4
                                              ? 'Next Step'
                                              : 'Ready'}
                                    </Lozenge>
                                  </Inline>
                                  <Text weight="semibold">Test Check Passed (TST)</Text>
                                  <Text size="small" color="color.text.subtle">
                                    Clears any active tst-failed warning flag and records Passed
                                    status before final sign-off.
                                  </Text>
                                </Stack>
                                <Inline space={UI_SPACE.subtitle}>
                                  <LoadingButton
                                    appearance="default"
                                    isLoading={injectingPreset === 'TST_PASSED'}
                                    isDisabled={isDemoActionBusy && injectingPreset !== 'TST_PASSED'}
                                    onClick={() => handleInjectPreset('TST_PASSED')}
                                  >
                                    Run TST Pass
                                  </LoadingButton>
                                </Inline>
                              </Stack>
                            </Box>
                          </Inline>
                        </Stack>
                      </Stack>
                    </Box>

                    {/* Track 2 & Track 3 side-by-side */}
                    <Inline space={UI_SPACE.group} rowSpace={UI_SPACE.card} alignBlock="stretch" shouldWrap>
                      {/* Track 2: Immediate Critical Escalation */}
                      <Box xcss={demoStepCardStyle}>
                        <Stack space={UI_SPACE.card}>
                          <Stack space={UI_SPACE.subtitle}>
                            <Heading as="h4" size="small">
                              2. Immediate Critical Escalation
                            </Heading>
                            <Text size="small" color="color.text.subtle">
                              A single IRB-Reportable Deviation (missed informed consent) skips the
                              3-in-30 rule and immediately opens a 24-hour Major CAPA.
                            </Text>
                          </Stack>
                          <Inline space={UI_SPACE.subtitle}>
                            <LoadingButton
                              appearance="default"
                              isLoading={injectingPreset === 'IRB_REPORTABLE'}
                              isDisabled={isDemoActionBusy && injectingPreset !== 'IRB_REPORTABLE'}
                              onClick={() => handleInjectPreset('IRB_REPORTABLE')}
                            >
                              Trigger IRB-Reportable Deviation
                            </LoadingButton>
                          </Inline>
                          <Box xcss={cardFooterDividerStyle}>
                            <Text size="small" color="color.text.subtle">
                              Where to look: New Major CAPA in Action Queue → Compliance Alerts.
                            </Text>
                          </Box>
                        </Stack>
                      </Box>

                      {/* Track 3: Pre-Sync Privacy Blocking */}
                      <Box xcss={demoStepCardStyle}>
                        <Stack space={UI_SPACE.card}>
                          <Stack space={UI_SPACE.subtitle}>
                            <Heading as="h4" size="small">
                              3. Pre-Sync Privacy Blocking
                            </Heading>
                            <Text size="small" color="color.text.subtle">
                              Sends sample patient data (MRN-88421, DOB) through pre-sync checks and
                              blocks it before it reaches Jira or Teamwork Graph.
                            </Text>
                          </Stack>
                          <Inline space={UI_SPACE.subtitle}>
                            <LoadingButton
                              appearance="default"
                              isLoading={phiTesting}
                              isDisabled={isDemoActionBusy && !phiTesting}
                              onClick={handleSimulateDirtyPhi}
                            >
                              Test Pre-Sync Privacy Block
                            </LoadingButton>
                          </Inline>
                          <Box xcss={cardFooterDividerStyle}>
                            <Text size="small" color="color.text.subtle">
                              Where to look: Action Queue → Patient-Data Lock Log (Privacy Audit),
                              filtered to Blocked Before Sync.
                            </Text>
                          </Box>
                        </Stack>
                      </Box>
                    </Inline>
                  </Stack>
                )}
              </Stack>
            </Box>
          </Stack>
        </Box>

        {/* 3 Consolidated Plain-English Tabs */}
        <Tabs id="clinguard-admin-tabs">
          <TabList>
            <Tab>Action Queue</Tab>
            <Tab>Data, SOPs & Integrations</Tab>
            <Tab>Settings</Tab>
          </TabList>

          {/* Tab 1: Action Queue (Unified Alerts + QA-Gated Patient-Data Lock Log) */}
          <TabPanel>
            <Box xcss={tabPanelBodyStyle}>
              <Stack space="space.250" grow="fill">
                {/* Unified Plain-English Alerts */}
                <Box xcss={sectionCardStyle}>
                  <Stack space="space.200">
                    <Stack space="space.075">
                      <Inline space="space.100" alignBlock="center">
                        <Heading as="h3" size="medium">
                          Compliance Alerts
                        </Heading>
                        <Badge appearance="default">{digestItems.length}</Badge>
                      </Inline>
                      <Text size="small" color="color.text.subtle">
                        Live and historical Zero-PHI Clinical Digest alerts. Every alert contains only
                        de-identified trial, site, and ticket details verified by HIPAA Safe-Harbor.
                      </Text>
                    </Stack>

                    {digestError && (
                      <SectionMessage title="Alerts Error" appearance="error">
                        <Text>{digestError}</Text>
                      </SectionMessage>
                    )}

                    <Box xcss={toolbarStripStyle}>
                      <Inline
                        spread="space-between"
                        alignBlock="center"
                        shouldWrap
                        rowSpace="space.100"
                      >
                        <ButtonGroup label="Filter alerts">
                          <Button
                            appearance={digestScopeFilter === 'ALL' ? 'primary' : 'default'}
                            onClick={() => handleDigestScopeChange('ALL')}
                          >
                            All
                          </Button>
                          <Button
                            appearance={digestScopeFilter === 'GENERAL' ? 'primary' : 'default'}
                            onClick={() => handleDigestScopeChange('GENERAL')}
                          >
                            General Alerts
                          </Button>
                          {includeQaOnly && (
                            <Button
                              appearance={digestScopeFilter === 'QA_ONLY' ? 'primary' : 'default'}
                              onClick={() => handleDigestScopeChange('QA_ONLY')}
                            >
                              Privacy Lock Alerts (QA Only)
                            </Button>
                          )}
                        </ButtonGroup>

                        <Button
                          appearance="default"
                          iconBefore="refresh"
                          isDisabled={digestLoading}
                          onClick={() => loadDigestFeed(digestScopeFilter)}
                        >
                          Refresh Alerts
                        </Button>
                      </Inline>
                    </Box>

                    <DynamicTable
                      label="Compliance Alerts"
                      head={DIGEST_FEED_HEAD}
                      rows={digestRows}
                      rowsPerPage={10}
                      isLoading={digestLoading}
                      emptyView={<Text color="color.text.subtle">No compliance alerts recorded yet.</Text>}
                    />
                  </Stack>
                </Box>

                {/* QA-Gated Patient-Data Lock Log (Privacy Audit) */}
                <Box xcss={sectionCardStyle}>
                  <Stack space="space.200">
                    <Stack space="space.075">
                      <Inline space="space.100" alignBlock="center">
                        <Icon glyph="lock-locked" size="small" label="" color="color.icon.subtle" />
                        <Heading as="h3" size="medium">
                          Patient-Data Lock Log (Privacy Audit)
                        </Heading>
                        {quarantineAuthorized && (
                          <Badge appearance="default">{quarantineItems.length}</Badge>
                        )}
                      </Inline>
                      <Text size="small" color="color.text.subtle">
                        Redacted audit log of patient identifiers caught in Jira tickets or blocked before
                        data sync. Raw patient data is never stored; access is restricted to QA Reviewers.
                      </Text>
                    </Stack>

                    {quarantineError && (
                      <SectionMessage title="Privacy Audit Error" appearance="error">
                        <Text>{quarantineError}</Text>
                      </SectionMessage>
                    )}

                    {!quarantineAuthorized && (
                      <SectionMessage title="QA Reviewer Authorization Required" appearance="warning">
                        <Text>
                          Your account is not in the configured QA Reviewer allowlist, so Patient-Data
                          Lock Log entries are hidden.
                        </Text>
                      </SectionMessage>
                    )}

                    {quarantineAuthorized && (
                      <Stack space="space.150">
                        <Box xcss={toolbarStripStyle}>
                          <Inline
                            spread="space-between"
                            alignBlock="center"
                            shouldWrap
                            rowSpace="space.100"
                          >
                            <ButtonGroup label="Filter privacy audit status">
                              <Button
                                appearance={quarantineStatusFilter === 'ALL' ? 'primary' : 'default'}
                                onClick={() => handleQuarantineFilterChange('ALL')}
                              >
                                All
                              </Button>
                              <Button
                                appearance={
                                  quarantineStatusFilter === 'ACTIVE' ? 'primary' : 'default'
                                }
                                onClick={() => handleQuarantineFilterChange('ACTIVE')}
                              >
                                Locked
                              </Button>
                              <Button
                                appearance={
                                  quarantineStatusFilter === 'CLEARED' ? 'primary' : 'default'
                                }
                                onClick={() => handleQuarantineFilterChange('CLEARED')}
                              >
                                Unlocked
                              </Button>
                              <Button
                                appearance={
                                  quarantineStatusFilter === 'REJECTED_PRE_INGEST'
                                    ? 'primary'
                                    : 'default'
                                }
                                onClick={() => handleQuarantineFilterChange('REJECTED_PRE_INGEST')}
                              >
                                Blocked Before Sync
                              </Button>
                            </ButtonGroup>

                            <Button
                              appearance="default"
                              iconBefore="refresh"
                              isDisabled={quarantineLoading}
                              onClick={() => loadQuarantineLog(quarantineStatusFilter)}
                            >
                              Refresh Privacy Audit
                            </Button>
                          </Inline>
                        </Box>

                        <Box xcss={tableScrollContainerStyle}>
                          <DynamicTable
                            label="Patient-Data Lock Log (Privacy Audit)"
                            head={QUARANTINE_LOG_HEAD}
                            rows={quarantineLogRows}
                            rowsPerPage={10}
                            isLoading={quarantineLoading}
                            emptyView={
                              <Text color="color.text.subtle">No privacy lock events recorded yet.</Text>
                            }
                          />
                        </Box>
                      </Stack>
                    )}
                  </Stack>
                </Box>
              </Stack>
            </Box>
          </TabPanel>

          {/* Tab 2: Data, SOPs & Integrations */}
          <TabPanel>
            <Box xcss={tabPanelBodyStyle}>
              <Stack space="space.250" grow="fill">
                {simError && (
                  <SectionMessage title="Trial Data Action Error" appearance="error">
                    <Text>{simError}</Text>
                  </SectionMessage>
                )}

                {alreadyEscalatedNotice && (
                  <SectionMessage title="3rd Minor Deviation Already Escalated" appearance="warning">
                    <Text>{alreadyEscalatedNotice}</Text>
                  </SectionMessage>
                )}

                {/* 1. Synced Trial & Clinic Records (Up Front) */}
                <Box xcss={sectionCardStyle}>
                  <Stack space="space.200">
                    <Inline
                      spread="space-between"
                      alignBlock="center"
                      shouldWrap
                      rowSpace="space.100"
                    >
                      <Stack space="space.050">
                        <Inline space="space.100" alignBlock="center" rowSpace="space.075" shouldWrap>
                          <Heading as="h3" size="medium">
                            Synced Trial & Clinic Records
                          </Heading>
                          <Badge appearance="default">{fixtureRows.length}</Badge>
                          <Lozenge
                            appearance={
                              syncHealth?.connectionId
                                ? syncHealth.rejectedCount > 0
                                  ? 'moved'
                                  : 'success'
                                : 'default'
                            }
                          >
                            {syncHealth?.connectionId
                              ? syncHealth.acceptedCount > 0
                                ? `Graph Sync: ${syncHealth.acceptedCount} accepted`
                                : 'Graph Connector: Connected'
                              : 'Graph Connector: Not Connected'}
                          </Lozenge>
                        </Inline>
                        <Text size="small" color="color.text.subtle">
                          Strictly de-identified Deviation Event, EHR Build Validation, and External Clinical
                          Summary records synced for compliance tracking.
                        </Text>
                      </Stack>
                      <Inline space="space.100" rowSpace="space.075" shouldWrap>
                        <LoadingButton
                          appearance="primary"
                          isLoading={simSyncing}
                          onClick={handleSyncBaseline}
                        >
                          Sync Baseline Records
                        </LoadingButton>
                        <Button
                          appearance="default"
                          iconBefore="refresh"
                          isDisabled={simLoading || simSyncing}
                          onClick={loadSimulatorStatus}
                        >
                          Refresh Records
                        </Button>
                      </Inline>
                    </Inline>

                    {lastSyncResult && (
                      <SectionMessage
                        title="Baseline Sync Completed"
                        appearance={
                          lastSyncResult.rejectedCount > 0 || !lastSyncResult.success
                            ? 'warning'
                            : 'success'
                        }
                      >
                        <Text>
                          {`Scanned ${lastSyncResult.totalScanned} record(s): ${lastSyncResult.acceptedCount} accepted, ${lastSyncResult.rejectedCount} rejected; ${lastSyncResult.enqueuedCount} queued for rule evaluation.`}
                        </Text>
                      </SectionMessage>
                    )}

                    <DynamicTable
                      label="Synced Trial & Clinic Records"
                      head={SIM_FIXTURES_HEAD}
                      rows={fixtureRows}
                      rowsPerPage={10}
                      isLoading={simLoading}
                      emptyView={
                        <Text color="color.text.subtle">
                          No synced trial records yet. Click Sync Baseline Records to initialize.
                        </Text>
                      }
                    />
                  </Stack>
                </Box>

                {/* 2. Linked Procedure Docs (SOPs) (Up Front) */}
                <Box xcss={sectionCardStyle}>
                  <Stack space="space.200">
                    <Stack space="space.075">
                      <Inline space="space.100" alignBlock="center">
                        <Heading as="h3" size="medium">
                          Linked Procedure Docs (SOPs)
                        </Heading>
                        <Badge appearance="default">{sopMappingRows.length}</Badge>
                      </Inline>
                      <Text size="small" color="color.text.subtle">
                        Maps clinical deviation and system validation categories to authoritative Confluence
                        Controlled SOP pages linked automatically when a Major CAPA opens.
                        {sopFallback
                          ? ` Default fallback: ${sopFallback.sopCode} ${sopFallback.sopVersion} (${sopFallback.relativeUrl}).`
                          : ''}
                      </Text>
                    </Stack>

                    {sopError && (
                      <SectionMessage title="Linked Procedure Doc Error" appearance="error">
                        <Text>{sopError}</Text>
                      </SectionMessage>
                    )}

                    {sopSuccessMsg && (
                      <SectionMessage title="Linked Procedure Doc Saved" appearance="success">
                        <Text>{sopSuccessMsg}</Text>
                      </SectionMessage>
                    )}

                    <Box xcss={insetPanelStyle}>
                      <Stack space="space.150">
                        <Stack space="space.050">
                          <Heading as="h4" size="small">
                            Confluence Space for Controlled SOPs
                          </Heading>
                          <Text size="small" color="color.text.subtle">
                            Select a shared Confluence space (defaults to CLIN when available).
                            Confluence setup is optional and never blocks Jira workflows.
                          </Text>
                        </Stack>

                        {!confluenceSpacesLoading &&
                          !confluenceSpacesAvailable &&
                          confluenceSpacesMessage && (
                            <SectionMessage
                              title="Confluence Setup Unavailable"
                              appearance={
                                confluenceSpacesErrorCode === 'CONFLUENCE_FORBIDDEN' ||
                                confluenceSpacesErrorCode === 'CONFLUENCE_SCOPE_MISSING'
                                  ? 'warning'
                                  : 'information'
                              }
                            >
                              <Text>{confluenceSpacesMessage}</Text>
                            </SectionMessage>
                          )}

                        <Inline space="space.150" rowSpace="space.100" alignBlock="end" shouldWrap>
                          <Box xcss={fieldItemStyle}>
                            <Stack space="space.050">
                              <Label labelFor="confluence-sop-space-select">
                                Confluence Space
                              </Label>
                              <Select
                                id="confluence-sop-space-select"
                                isDisabled={
                                  confluenceSpacesLoading ||
                                  sopAutoSetupRunning ||
                                  !confluenceSpacesAvailable
                                }
                                placeholder={confluenceSpacePlaceholder}
                                options={confluenceSpaceOptions}
                                value={
                                  confluenceSpaceOptions.find(
                                    (opt) => opt.value === selectedConfluenceSpaceId
                                  ) ?? null
                                }
                                onChange={(selected) => {
                                  if (selected?.value) {
                                    setSelectedConfluenceSpaceId(String(selected.value));
                                  }
                                }}
                              />
                            </Stack>
                          </Box>

                          <LoadingButton
                            appearance="primary"
                            isLoading={sopAutoSetupRunning}
                            isDisabled={
                              confluenceSpacesLoading ||
                              !confluenceSpacesAvailable ||
                              !selectedConfluenceSpaceId
                            }
                            onClick={handleAutoSetupDemoSops}
                          >
                            Auto-Create & Link Demo SOP Pages
                          </LoadingButton>

                          <Button
                            appearance="default"
                            iconBefore="refresh"
                            isDisabled={confluenceSpacesLoading || sopAutoSetupRunning}
                            onClick={loadConfluenceSpaces}
                          >
                            Refresh Spaces
                          </Button>
                        </Inline>

                        {sopAutoSetupError && (
                          <SectionMessage title="Auto-Setup Failed" appearance="error">
                            <Text>{sopAutoSetupError}</Text>
                          </SectionMessage>
                        )}

                        {autoSetupBanner && (
                          <SectionMessage
                            title={autoSetupBanner.title}
                            appearance={autoSetupBanner.appearance}
                          >
                            <Stack space="space.075">
                              <Text>{autoSetupBanner.summaryText}</Text>
                              {autoSetupBanner.pages.length > 0 && (
                                <Inline space="space.150" rowSpace="space.050" shouldWrap>
                                  {autoSetupBanner.pages.map((page) => (
                                    <Link
                                      key={`${page.sopCode}-${page.pageId}`}
                                      href={buildConfluencePageUrl(
                                        page.relativeUrl,
                                        autoSetupBanner.baseUrlForLinks
                                      )}
                                      openNewTab
                                    >
                                      {`${page.sopCode} ${page.sopVersion} (${page.action === 'CREATED' ? 'Created' : 'Reused'})`}
                                    </Link>
                                  ))}
                                </Inline>
                              )}
                              {autoSetupBanner.failedPages.length > 0 && (
                                <Stack space="space.050">
                                  {autoSetupBanner.failedPages.map((failure) => (
                                    <Text key={failure.sopCode} size="small">
                                      {`${failure.sopCode} failed: ${failure.message}`}
                                    </Text>
                                  ))}
                                </Stack>
                              )}
                              {autoSetupBanner.warnings.length > 0 && (
                                <Stack space="space.050">
                                  {autoSetupBanner.warnings.map((warning, idx) => (
                                    <Text key={idx} size="small">
                                      {warning}
                                    </Text>
                                  ))}
                                </Stack>
                              )}
                            </Stack>
                          </SectionMessage>
                        )}
                      </Stack>
                    </Box>

                    <Box xcss={insetPanelStyle}>
                      <Stack space="space.200">
                        <Inline space="space.200" rowSpace="space.150" alignBlock="start" shouldWrap>
                          {SOP_FORM_FIELDS.map(({ id, field, label }) => (
                            <Box key={id} xcss={fieldItemStyle}>
                              <Stack space="space.050">
                                <Label labelFor={id}>{label}</Label>
                                <Textfield
                                  id={id}
                                  value={sopDraft[field]}
                                  onChange={(e) =>
                                    setSopDraft((prev) => ({ ...prev, [field]: e.target.value }))
                                  }
                                />
                              </Stack>
                            </Box>
                          ))}
                        </Inline>
                        <Inline space="space.150" rowSpace="space.100" shouldWrap>
                          <LoadingButton
                            appearance="primary"
                            isLoading={sopSaving}
                            onClick={handleSaveSopMapping}
                          >
                            Save SOP Mapping
                          </LoadingButton>
                          <Button
                            appearance="default"
                            iconBefore="refresh"
                            isDisabled={sopLoading || sopSaving}
                            onClick={loadSopMappings}
                          >
                            Refresh Mappings
                          </Button>
                        </Inline>
                      </Stack>
                    </Box>

                    <Box xcss={tableScrollContainerStyle}>
                      <DynamicTable
                        isFixedSize
                        caption="Saved SOP Mappings"
                        head={SOP_MAPPINGS_HEAD}
                        rows={sopMappingRows}
                        rowsPerPage={10}
                        isLoading={sopLoading}
                        emptyView={
                          <Text color="color.text.subtle">No Linked Procedure Docs configured yet.</Text>
                        }
                      />
                    </Box>
                  </Stack>
                </Box>

                {/* 3. Collapsed-by-Default: Teamwork Graph Query Keys (Optional) */}
                <Box xcss={sectionCardStyle}>
                  <Stack space={UI_SPACE.card}>
                    <Stack space={UI_SPACE.tight}>
                      <Inline space={UI_SPACE.subtitle} alignBlock="center">
                        <Button
                          appearance="subtle"
                          iconBefore={showTwgQueryKeys ? 'chevron-down' : 'chevron-right'}
                          onClick={() => setShowTwgQueryKeys((prev) => !prev)}
                        >
                          {showTwgQueryKeys
                            ? 'Hide Teamwork Graph Query Keys (Optional)'
                            : 'Teamwork Graph Query Keys (Optional)'}
                        </Button>
                      </Inline>
                      <Text size="small" color="color.text.subtle">
                        Override built-in persisted query keys for Jira Issue Panel and Confluence SOP
                        traversals.
                      </Text>
                    </Stack>

                    {showTwgQueryKeys && (
                      <Box xcss={topDividerStyle}>
                        <Stack space="space.150">
                          <Text size="small" color="color.text.subtle">
                            Paste UUID query keys registered in Atlassian Teamwork Graph Query Builder to
                            enable live customQuery traversals without redeploying. Leave blank to use
                            the built-in defaults with Jira/SOP REST fallback.
                          </Text>
                          {twgKeysError && (
                            <SectionMessage title="Query Key Configuration Error" appearance="error">
                              <Text>{twgKeysError}</Text>
                            </SectionMessage>
                          )}
                          {twgKeysSuccess && (
                            <SectionMessage title="Query Keys Saved" appearance="success">
                              <Text>{twgKeysSuccess}</Text>
                            </SectionMessage>
                          )}
                          <Inline
                            space="space.200"
                            rowSpace="space.150"
                            alignBlock="start"
                            shouldWrap
                          >
                            <Box xcss={fieldItemStyle}>
                              <Stack space="space.050">
                                <Label labelFor="twg-issue-trace-key">
                                  Issue Traceability Query Key (Jira Issue Panel)
                                </Label>
                                <Textfield
                                  id="twg-issue-trace-key"
                                  placeholder={
                                    twgQueryKeysState?.defaults?.issueTraceabilityQueryKey ??
                                    'clinguard-issue-traceability-v1'
                                  }
                                  value={issueTraceQueryKeyInput}
                                  onChange={(e) => setIssueTraceQueryKeyInput(e.target.value)}
                                />
                              </Stack>
                            </Box>
                            <Box xcss={fieldItemStyle}>
                              <Stack space="space.050">
                                <Label labelFor="twg-sop-linked-key">
                                  SOP Linked CAPAs Query Key (Confluence SOP Byline)
                                </Label>
                                <Textfield
                                  id="twg-sop-linked-key"
                                  placeholder={
                                    twgQueryKeysState?.defaults?.sopLinkedCapasQueryKey ??
                                    'clinguard-sop-linked-capas-v1'
                                  }
                                  value={sopLinkedQueryKeyInput}
                                  onChange={(e) => setSopLinkedQueryKeyInput(e.target.value)}
                                />
                              </Stack>
                            </Box>
                          </Inline>
                          <Inline space="space.100" rowSpace="space.075" alignBlock="center" shouldWrap>
                            <LoadingButton
                              appearance="primary"
                              isLoading={twgKeysSaving}
                              onClick={handleSaveTwgQueryKeys}
                            >
                              Save Query Keys
                            </LoadingButton>
                            <Lozenge appearance="default">
                              {`Active Issue Key: ${twgQueryKeysState?.effectiveIssueTraceabilityQueryKey ?? 'clinguard-issue-traceability-v1'}`}
                            </Lozenge>
                            <Lozenge appearance="default">
                              {`Active SOP Key: ${twgQueryKeysState?.effectiveSopLinkedCapasQueryKey ?? 'clinguard-sop-linked-capas-v1'}`}
                            </Lozenge>
                          </Inline>
                        </Stack>
                      </Box>
                    )}
                  </Stack>
                </Box>

                {/* 4. Collapsed-by-Default: Rovo MCP Tool Access (Read-Only) */}
                <Box xcss={sectionCardStyle}>
                  <Stack space={UI_SPACE.card}>
                    <Stack space={UI_SPACE.tight}>
                      <Inline space={UI_SPACE.subtitle} alignBlock="center">
                        <Button
                          appearance="subtle"
                          iconBefore={showRovoMcpAccess ? 'chevron-down' : 'chevron-right'}
                          onClick={() => setShowRovoMcpAccess((prev) => !prev)}
                        >
                          {showRovoMcpAccess
                            ? 'Hide Rovo MCP Tool Access (Read-Only)'
                            : 'Rovo MCP Tool Access (Read-Only)'}
                        </Button>
                      </Inline>
                      <Text size="small" color="color.text.subtle">
                        Exposes @ClinGuard QA Officer&apos;s four read-only checks via MCP (zero-PHI,
                        &lt;= 256 KB).
                      </Text>
                    </Stack>

                    {showRovoMcpAccess && (
                      <Box xcss={topDividerStyle}>
                        <Stack space="space.150">
                          <Text size="small" color="color.text.subtle">
                            ClinGuard exposes the same four read-only checks used by @ClinGuard QA
                            Officer over Model Context Protocol (MCP) for compatible AI clients.
                            Every call enforces Jira user permissions, 18-identifier HIPAA
                            Safe-Harbor checks (fail-closed), and a 256 KB response cap.
                          </Text>
                          <Inline space="space.100" rowSpace="space.075" alignBlock="center" shouldWrap>
                            <Lozenge appearance="inprogress">Server: clinguard-mcp</Lozenge>
                            <Lozenge appearance="default">Tag: cguard</Lozenge>
                            <Lozenge appearance="success">4 Read-Only GET Tools</Lozenge>
                            <Lozenge appearance="default">Zero-PHI · &lt;= 256 KB</Lozenge>
                          </Inline>
                          <DynamicTable
                            caption="Rovo MCP Tool Catalog"
                            head={ROVO_MCP_TOOLS_HEAD}
                            rows={ROVO_MCP_TOOL_ROWS}
                          />
                        </Stack>
                      </Box>
                    )}
                  </Stack>
                </Box>

                {/* 5. Collapsed-by-Default: Sync Health & Diagnostics */}
                <Box xcss={sectionCardStyle}>
                  <Stack space={UI_SPACE.card}>
                    <Stack space={UI_SPACE.tight}>
                      <Inline space={UI_SPACE.subtitle} alignBlock="center">
                        <Button
                          appearance="subtle"
                          iconBefore={showSyncDiagnostics ? 'chevron-down' : 'chevron-right'}
                          onClick={() => setShowSyncDiagnostics((prev) => !prev)}
                        >
                          {showSyncDiagnostics
                            ? 'Hide Sync Health & Diagnostics'
                            : 'Sync Health & Diagnostics'}
                        </Button>
                      </Inline>
                      <Text size="small" color="color.text.subtle">
                        Live Teamwork Graph connector TaskInfo, setObjects telemetry, and realtime push
                        status.
                      </Text>
                    </Stack>

                    {showSyncDiagnostics && (
                      <Box xcss={topDividerStyle}>
                        <Stack space="space.200">
                          <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace="space.100">
                            <Text size="small" color="color.text.subtle">
                              Displays live TaskInfo completion state and graph.setObjects
                              accepted/rejected telemetry for the ClinGuard EDC &amp; EHR Sandbox
                              connector.
                            </Text>
                            <Button
                              appearance="default"
                              iconBefore="refresh"
                              isDisabled={simLoading}
                              onClick={loadSimulatorStatus}
                            >
                              Refresh Sync Health
                            </Button>
                          </Inline>

                          {syncHealth?.lastError && (
                            <SectionMessage
                              title="Teamwork Graph Connector Sync Health"
                              appearance="warning"
                            >
                              <Text>{`Last Error: ${syncHealth.lastError}`}</Text>
                            </SectionMessage>
                          )}

                          {realtimeSubStatus && realtimeSubStatus.state !== 'connected' && (
                            <SectionMessage title="Realtime Push Fallback Active" appearance="information">
                              <Text>
                                {`Live @forge/realtime subscription status (${realtimeSubStatus.state}): ${realtimeSubStatus.message ?? realtimeSubStatus.reason ?? 'Fallback polling is active after actions.'}`}
                              </Text>
                            </SectionMessage>
                          )}

                          <DynamicTable
                            caption="Connector TaskInfo & setObjects Telemetry"
                            head={SYNC_HEALTH_HEAD}
                            rows={syncHealthRows}
                            isLoading={simLoading}
                            emptyView={
                              <Text color="color.text.subtle">No connector sync health recorded yet.</Text>
                            }
                          />

                          {rejectedObjectRows.length > 0 && (
                            <DynamicTable
                              caption="Rejected Teamwork Graph Objects"
                              head={REJECTED_OBJECTS_HEAD}
                              rows={rejectedObjectRows}
                            />
                          )}
                        </Stack>
                      </Box>
                    )}
                  </Stack>
                </Box>
              </Stack>
            </Box>
          </TabPanel>

          {/* Tab 3: Settings */}
          <TabPanel>
            <Box xcss={tabPanelBodyStyle}>
              <Stack space="space.250" grow="fill">
                {/* 1. Target Jira Project (Auto-Detected & Editable) */}
                <Box xcss={sectionCardStyle}>
                  <Stack space="space.200">
                    <Stack space="space.075">
                      <Heading as="h3" size="medium">
                        Target Jira Project
                      </Heading>
                      <Text size="small" color="color.text.subtle">
                        {`Active target Jira project for Major CAPA investigations and queries: ${targetProjectKey || 'Auto-detecting...'}`}
                      </Text>
                    </Stack>

                    {projectError && (
                      <SectionMessage title="Target Jira Project Error" appearance="error">
                        <Text>{projectError}</Text>
                      </SectionMessage>
                    )}
                    {projectSuccess && (
                      <SectionMessage title="Target Jira Project Saved" appearance="success">
                        <Text>{projectSuccess}</Text>
                      </SectionMessage>
                    )}

                    <Box xcss={insetPanelStyle}>
                      <Inline space="space.200" rowSpace="space.150" alignBlock="start" shouldWrap>
                        {availableProjects.length > 0 && (
                          <Box xcss={fieldItemStyle}>
                            <Stack space="space.050">
                              <Label labelFor="target-jira-project-select">
                                Select from Accessible Jira Projects
                              </Label>
                              <Select
                                id="target-jira-project-select"
                                options={availableProjects.map((p) => ({
                                  label: `${p.key} (${p.name})`,
                                  value: p.key,
                                }))}
                                value={
                                  availableProjects
                                    .map((p) => ({ label: `${p.key} (${p.name})`, value: p.key }))
                                    .find((opt) => opt.value === projectKeyInput.trim().toUpperCase()) ??
                                  null
                                }
                                onChange={(selected) => {
                                  if (selected?.value) {
                                    setProjectKeyInput(selected.value);
                                  }
                                }}
                              />
                            </Stack>
                          </Box>
                        )}
                        <Box xcss={fieldItemStyle}>
                          <Stack space="space.050">
                            <Label labelFor="target-jira-project-key">Target Jira Project Key</Label>
                            <Textfield
                              id="target-jira-project-key"
                              value={projectKeyInput}
                              onChange={(e) => setProjectKeyInput(e.target.value)}
                            />
                          </Stack>
                        </Box>
                      </Inline>
                    </Box>

                    <Inline space="space.150" rowSpace="space.100" shouldWrap>
                      <LoadingButton
                        appearance="primary"
                        isLoading={projectSaving}
                        onClick={handleSaveProjectSettings}
                      >
                        Save Target Project
                      </LoadingButton>
                      <Button
                        appearance="default"
                        iconBefore="refresh"
                        isDisabled={projectSaving}
                        onClick={loadProjectSettings}
                      >
                        Refresh Project Settings
                      </Button>
                    </Inline>
                  </Stack>
                </Box>

                {/* 2. Approval Mode (Single-User Demo Mode vs Strict Two-Person Approval) */}
                <Box xcss={sectionCardStyle}>
                  <Stack space="space.150">
                    <Heading as="h3" size="medium">
                      Approval Mode (21 CFR Part 11 Segregation of Duties)
                    </Heading>

                    {rolesError && (
                      <SectionMessage title="Settings Error" appearance="error">
                        <Text>{rolesError}</Text>
                      </SectionMessage>
                    )}

                    {rolesSuccess && (
                      <SectionMessage title="Settings Updated" appearance="success">
                        <Text>{rolesSuccess}</Text>
                      </SectionMessage>
                    )}

                    <Box xcss={toolbarStripStyle}>
                      <Inline space="space.150" rowSpace="space.100" alignBlock="center" shouldWrap>
                        <Toggle
                          id="demo-sod-override-toggle"
                          label="Single-User Demo Mode (Allows Self-Approval)"
                          isChecked={demoSodOverride}
                          onChange={handleToggleDemoSod}
                        />
                        <Lozenge appearance={demoSodOverride ? 'moved' : 'success'}>
                          {demoSodOverride
                            ? 'Single-User Demo Mode (Allows Self-Approval)'
                            : 'Strict Two-Person Approval (21 CFR Part 11 SoD)'}
                        </Lozenge>
                      </Inline>
                    </Box>

                    <Text size="small" color="color.text.subtle">
                      {demoSodOverride
                        ? 'Enabled by default for single-user evaluation: allows one user to complete both Reviewed and final approval (logged as a demo self-approval override). Turn off to require Strict Two-Person Approval (21 CFR Part 11 SoD).'
                        : 'Strict Two-Person Approval (21 CFR Part 11 SoD) is active: review and final sign-off must be completed by two different users, and issue authors cannot self-approve.'}
                    </Text>
                  </Stack>
                </Box>

                {/* 3. Optional Team Role Allowlists */}
                <Box xcss={sectionCardStyle}>
                  <Stack space="space.200">
                    <Stack space="space.075">
                      <Heading as="h3" size="medium">
                        Team Role Allowlists (Optional)
                      </Heading>
                      <Text size="small" color="color.text.subtle">
                        Optionally restrict CRC / Analyst, QA Reviewer, and PI / Change Lead sign-off roles
                        by Jira Account IDs, group names, or group IDs (comma-separated). Leave blank to use
                        standard Jira Edit Issues and Project Admin permissions.
                      </Text>
                    </Stack>

                    <Box xcss={insetPanelStyle}>
                      <Inline space="space.200" rowSpace="space.150" alignBlock="start" shouldWrap>
                        {ROLE_ALLOWLIST_FIELDS.map(({ id, field, label }) => (
                          <Box key={id} xcss={roleFieldItemStyle}>
                            <Stack space="space.050">
                              <Label labelFor={id}>{label}</Label>
                              <Textfield
                                id={id}
                                value={roleDraft[field]}
                                onChange={(e) =>
                                  setRoleDraft((prev) => ({ ...prev, [field]: e.target.value }))
                                }
                              />
                            </Stack>
                          </Box>
                        ))}
                      </Inline>
                    </Box>

                    <Inline space="space.150" rowSpace="space.100" shouldWrap>
                      <LoadingButton
                        appearance="primary"
                        isLoading={rolesSaving}
                        onClick={handleSaveRoleAllowlists}
                      >
                        Save Role Allowlists
                      </LoadingButton>
                      <Button
                        appearance="default"
                        iconBefore="refresh"
                        onClick={loadRolesSodAdmin}
                      >
                        Refresh Roles & Settings
                      </Button>
                    </Inline>
                  </Stack>
                </Box>

                {/* 4. Reset User Approval Code */}
                <Box xcss={sectionCardStyle}>
                  <Stack space="space.150">
                    <Stack space="space.075">
                      <Heading as="h3" size="medium">
                        Reset User Approval Code
                      </Heading>
                      <Text size="small" color="color.text.subtle">
                        Clears a user&apos;s enrolled Approval Code (Sign-Off PIN) and lockout counter
                        without ever revealing their previous code.
                      </Text>
                    </Stack>

                    <Box xcss={constrainedFieldStyle}>
                      <Stack space="space.075">
                        <Label labelFor="reset-pin-account">Target User Jira Account ID</Label>
                        <Textfield
                          id="reset-pin-account"
                          value={resetPinAccountId}
                          onChange={(e) => setResetPinAccountId(e.target.value)}
                        />
                        <HelperMessage>
                          The user will create a new 6–12 digit code inline on their next sign-off.
                        </HelperMessage>
                      </Stack>
                    </Box>

                    <Inline space="space.100">
                      <LoadingButton
                        appearance="warning"
                        isLoading={resettingPin}
                        onClick={handleAdminResetPin}
                      >
                        Reset User Approval Code
                      </LoadingButton>
                    </Inline>
                  </Stack>
                </Box>
              </Stack>
            </Box>
          </TabPanel>
        </Tabs>

        {/* Confirmation modal gating destructive Step 3 Reset Demo execution. */}
        <ModalTransition>
          {resetModalOpen && (
            <Modal onClose={() => (!resettingSandbox ? setResetModalOpen(false) : undefined)}>
              <ModalHeader>
                <ModalTitle>Confirm Reset Demo</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.200">
                  <Text>
                    Restores baseline trial records, refreshes synced Teamwork Graph objects, and
                    clears demo alerts, privacy audit rows, and deviation event counters.
                  </Text>
                  <SectionMessage title="Preserved Credentials & Governance Rules" appearance="information">
                    <Text>
                      Preserves active connector bindings, enrolled Approval Codes (Sign-Off PINs),
                      team role allowlists, and Linked Procedure Docs (SOPs).
                    </Text>
                  </SectionMessage>
                  <Checkbox
                    id="reset-include-jira-ledger"
                    isChecked={includeJiraAndLedgerCleanup}
                    onChange={(e) => setIncludeJiraAndLedgerCleanup(Boolean(e?.target?.checked))}
                    label="Also delete demo Major CAPA and EHR Build Change tickets, clear Patient-Data Locks and release holds, and wipe demo Part 11 ledger entries"
                  />
                  {resetModalError && (
                    <SectionMessage title="Reset Error" appearance="error">
                      <Text>{resetModalError}</Text>
                    </SectionMessage>
                  )}
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button
                  appearance="subtle"
                  isDisabled={resettingSandbox}
                  onClick={() => setResetModalOpen(false)}
                >
                  Cancel
                </Button>
                <LoadingButton
                  appearance="danger"
                  isLoading={resettingSandbox}
                  onClick={handleConfirmResetSandbox}
                >
                  Confirm Reset Demo
                </LoadingButton>
              </ModalFooter>
            </Modal>
          )}
        </ModalTransition>
      </Stack>
    </Box>
  );
};

// Mount the UI Kit AdminPage tree inside React.StrictMode for Forge's native runtime.
ForgeReconciler.render(
  <React.StrictMode>
    <AdminPage />
  </React.StrictMode>
);

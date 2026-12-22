import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static source-guard tests for UI Kit surfaces (`issue-panel.jsx`,
 * `admin-page.jsx`, `portal-panel.jsx`, `sop-byline.jsx`) and `sopBylineResolver.ts`.
 *
 * Enforces ADR-0004 (no raw HTML/DOM tags or `<Table>`), ADR-0003 (Confluence
 * byline resolver never touches Jira `@forge/sql` or `asApp()`), and presence
 * of key compliance controls across tabs and modals.
 */

/** Strips JS/JSX `/* ... *\/` and line `//` comments so guard regexes inspect executable code only. */
function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('Pure UI Kit surface contracts for issue-panel and admin-page', () => {
  const issuePanelJsx = stripJsComments(
    fs.readFileSync(path.resolve(__dirname, '../../src/frontend/issue-panel.jsx'), 'utf8')
  );
  const adminPageJsx = stripJsComments(
    fs.readFileSync(path.resolve(__dirname, '../../src/frontend/admin-page.jsx'), 'utf8')
  );

  // Verify single progressive pure UI Kit layout (`ProgressBar` + vertical step cards, `Modal`, `DynamicTable`) with no duplicate title, 4-tab switcher, or HTML tags.
  it('issue-panel.jsx uses single progressive pure UI Kit layout without duplicate panel heading, Tabs, ProgressTracker, HTML tags, or <Table>', () => {
    expect(issuePanelJsx).toContain('Loading ClinGuard Safety & Sign-Off...');
    expect(issuePanelJsx).not.toMatch(/<Heading[^>]*>\s*ClinGuard Safety & Sign-Off\s*<\/Heading>/);
    expect(issuePanelJsx).not.toContain('<Tabs');
    expect(issuePanelJsx).not.toContain('TabList');
    expect(issuePanelJsx).not.toContain('TabPanel');
    expect(issuePanelJsx).not.toContain('ProgressTracker');
    expect(issuePanelJsx).toContain('ProgressBar');
    expect(issuePanelJsx).toContain('workflowSteps');
    expect(issuePanelJsx).toContain('Modal');
    expect(issuePanelJsx).toContain('type="password"');
    expect(issuePanelJsx).toContain('Lozenge');
    expect(issuePanelJsx).toContain('DynamicTable');
    expect(issuePanelJsx).toContain('rovo');
    expect(issuePanelJsx).not.toMatch(/<(div|span|strong|p|input|table|Table)\b/);
  });

  // Verify Tamper-Proof History Check and auto-expanding / toggleable Approval History table.
  it('issue-panel.jsx includes Tamper-Proof History Check, Approval History toggle, and integrity verdicts', () => {
    expect(issuePanelJsx).toContain('Approval History');
    expect(issuePanelJsx).not.toContain('caption="Approval History"');
    expect(issuePanelJsx).toContain('label="Approval History"');
    expect(issuePanelJsx).toContain('Show Approval History');
    expect(issuePanelJsx).toContain('Tamper-Proof History Check (21 CFR Part 11)');
    expect(issuePanelJsx).toContain('Verify Tamper-Proof History');
    expect(issuePanelJsx).toContain('Verify Entire Site Ledger');
    expect(issuePanelJsx).toContain('verifyIssuePart11Chain');
    expect(issuePanelJsx).toContain('CHAIN_VALID');
    expect(issuePanelJsx).toContain('POST_SIGN_MODIFICATION_DETECTED');
    expect(issuePanelJsx).toContain('LEDGER_TAMPER_DETECTED');
  });

  // Verify consolidated 3-tab Operations Console (under ClinGuard Clinical Compliance), Settings, and pure UI Kit compliance.
  it('admin-page.jsx renders Operations Console with 3 consolidated tabs, Settings, and no legacy tabs or HTML tags', () => {
    expect(adminPageJsx).toContain('Operations Console');
    expect(adminPageJsx).not.toContain('ClinGuard Clinical Compliance');
    expect(adminPageJsx).not.toContain('ClinGuard Sandbox & QA Administration');
    expect(adminPageJsx).not.toContain('Schema & Migrations');
    expect(adminPageJsx).not.toContain('sql:schemaVersion');
    expect(adminPageJsx).not.toContain('getMigrationStatus');
    expect(adminPageJsx).not.toContain('runAndVerifyMigrations');
    expect(adminPageJsx).not.toContain('<Tab>Simulator Cockpit</Tab>');
    expect(adminPageJsx).not.toContain('<Tab>Connector Sync Health</Tab>');
    expect(adminPageJsx).not.toContain('<Tab>Quarantine Log</Tab>');
    expect(adminPageJsx).not.toContain('<Tab>Zero-PHI Digest Feed</Tab>');
    expect(adminPageJsx).not.toContain('<Tab>Controlled SOP Mappings</Tab>');
    expect(adminPageJsx).not.toContain('<Tab>Roles, SoD & PIN Admin</Tab>');

    const tabMatches = adminPageJsx.match(/<Tab>/g) ?? [];
    const tabPanelMatches = adminPageJsx.match(/<TabPanel>/g) ?? [];
    expect(tabMatches).toHaveLength(3);
    expect(tabPanelMatches).toHaveLength(3);
    expect(adminPageJsx).toContain('<Tab>Action Queue</Tab>');
    expect(adminPageJsx).toContain('<Tab>Data, SOPs & Integrations</Tab>');
    expect(adminPageJsx).toContain('<Tab>Settings</Tab>');

    expect(adminPageJsx).toContain('getProjectSettings');
    expect(adminPageJsx).toContain('saveProjectSettings');
    expect(adminPageJsx).toContain('<Select');
    expect(adminPageJsx).toContain('Toggle');
    expect(adminPageJsx).toContain('setDemoSodOverride');
    expect(adminPageJsx).toContain('Single-User Demo Mode (Allows Self-Approval)');
    expect(adminPageJsx).toContain('Strict Two-Person Approval (21 CFR Part 11 SoD)');
    expect(adminPageJsx).toContain('saveRoleAllowlists');
    expect(adminPageJsx).toContain('Reset User Approval Code');
    expect(adminPageJsx).toContain('adminResetUserPin');
    expect(adminPageJsx).not.toMatch(/<(div|span|strong|p|input|table|Table)\b/);
  });

  // Verify inline Approval Code creation + returning-signer Change Code option without a separate pre-enrollment wall.
  it('issue-panel.jsx presents inline Approval Code creation on sign-off/unlock and subtle Change Code for returning signers', () => {
    expect(issuePanelJsx).toContain('Create Approval Code (6–12 digits) & Sign');
    expect(issuePanelJsx).toContain('Create Approval Code (6–12 digits) & Unlock');
    expect(issuePanelJsx).toContain('Change Code');
    expect(issuePanelJsx).toContain('newPin');
    expect(issuePanelJsx).not.toContain('Enroll Sign-Off PIN');
    expect(issuePanelJsx).not.toContain('Enroll a Sign-Off PIN on the Sign-Off tab');
  });

  // Verify conditional Patient-Data Lock card surfaces cleanup instructions, attachment reminders, and PIN-gated unlock.
  it('issue-panel.jsx renders conditional Patient-Data Lock (HIPAA Safe-Harbor) card without clean-state banner, with Re-Scan & Unlock (Clear Quarantine)', () => {
    expect(issuePanelJsx).toContain('Patient-Data Lock (HIPAA Safe-Harbor)');
    expect(issuePanelJsx).not.toContain('Safe-Harbor Clean');
    expect(issuePanelJsx).toContain('Re-Scan & Unlock (Clear Quarantine)');
    expect(issuePanelJsx).toContain('rescanIssueForQuarantine');
    expect(issuePanelJsx).toContain('rescanAndClearQuarantine');
    expect(issuePanelJsx).toContain('Binary Attachment Reminder');
    expect(issuePanelJsx).toContain('activeQuarantineRecords');
    expect(issuePanelJsx).toContain('formatRescanFailureMessage');
    expect(issuePanelJsx).toContain('formatQuarantineRemainsError');
    expect(issuePanelJsx).toContain('state?.status');
  });

  // Verify permanent "Interactive Demo: Guided Walkthrough" hub renders above admin tabs with Step 1–2 cards, unified banner, header Reset Demo, and collapsed Additional Scenarios drawer.
  it('admin-page.jsx renders permanent Interactive Demo hub above tabs with Additional Scenarios, clickable Link, and plain-English digest badges', () => {
    const stripIndex = adminPageJsx.indexOf('Interactive Demo: Guided Walkthrough');
    const tabsIndex = adminPageJsx.indexOf('<Tabs id="clinguard-admin-tabs">');
    expect(stripIndex).toBeGreaterThan(-1);
    expect(tabsIndex).toBeGreaterThan(stripIndex);
    expect(adminPageJsx).not.toContain('Try the 3-Step Demo');
    expect(adminPageJsx).not.toContain('More Demo Scenarios');
    expect(adminPageJsx).toContain('Additional Scenarios');
    expect(adminPageJsx).not.toContain('Demo Scenarios (Advanced)');
    expect(adminPageJsx).toMatch(
      /const\s+\[showAdditionalScenarios,\s*setShowAdditionalScenarios\]\s*=\s*useState\(false\)/
    );
    const additionalScenariosIdx = adminPageJsx.indexOf('showAdditionalScenarios &&');
    expect(additionalScenariosIdx).toBeGreaterThan(stripIndex);
    expect(additionalScenariosIdx).toBeLessThan(tabsIndex);

    expect(adminPageJsx).toContain('Trigger 3rd Minor Deviation');
    expect(adminPageJsx).not.toContain('1. Trigger 3rd Minor Deviation');
    expect(adminPageJsx).toContain('Test Patient-Data Lock');
    expect(adminPageJsx).not.toContain('2. Test Patient-Data Lock');
    expect(adminPageJsx).not.toContain('Requires Step 1');
    expect(adminPageJsx).not.toContain('Run Step 1 first to open a ticket for this test.');
    expect(adminPageJsx).toContain("'Ready'");
    expect(adminPageJsx).toContain('!demoActiveTicket?.isStandalone');
    expect(adminPageJsx).toContain('quarantineCleared');
    expect(adminPageJsx).toContain('Done · Unlocked');
    expect(adminPageJsx).toContain('lastConfirmedLockRef');
    expect(adminPageJsx).toContain('Reset Demo');
    expect(adminPageJsx).not.toContain('3. Reset Demo');
    expect(adminPageJsx).toContain('activeDemoBanner');
    expect(adminPageJsx).toContain('getDemoJourneyState');
    expect(adminPageJsx).toContain('testPatientDataLock');
    expect(adminPageJsx).toContain('<Link');
    expect(adminPageJsx).toContain('digestEventLabel');
    expect(adminPageJsx).toContain('digestScopeLabel');
    expect(adminPageJsx).toContain('formatDigestDescription');
  });

  // Verify Action Queue unifies plain-English alerts and QA-gated Patient-Data Lock Log (Privacy Audit).
  it('admin-page.jsx Action Queue renders unified plain-English alerts and QA-gated Patient-Data Lock Log (Privacy Audit)', () => {
    expect(adminPageJsx).toContain('General Alerts');
    expect(adminPageJsx).toContain('Privacy Lock Alerts (QA Only)');
    expect(adminPageJsx).toContain('Patient-Data Lock Log (Privacy Audit)');
    expect(adminPageJsx).not.toContain('caption="Compliance Alerts"');
    expect(adminPageJsx).toContain('label="Compliance Alerts"');
    expect(adminPageJsx).not.toContain('caption="Patient-Data Lock Log (Privacy Audit)"');
    expect(adminPageJsx).toContain('label="Patient-Data Lock Log (Privacy Audit)"');
    expect(adminPageJsx).toContain('getQuarantineLog');
    expect(adminPageJsx).toContain('REJECTED_PRE_INGEST');
    expect(adminPageJsx).toContain('Blocked Before Sync');
    expect(adminPageJsx).toContain('formatQuarantineStatusLabel');
    expect(adminPageJsx).toContain('formatScrubSurfaceLabel');
    expect(adminPageJsx).toContain('formatSafeHarborRuleLabel');
    expect(adminPageJsx).toContain('formatFieldLocationLabel');
    expect(adminPageJsx).toContain('tableScrollContainerStyle');
    expect(adminPageJsx).not.toContain('auditClearanceCellStyle');
    expect(adminPageJsx).not.toContain('redactedPreviewCellStyle');
    expect(adminPageJsx).toContain('<User accountId=');
    expect(adminPageJsx).toContain('<Tooltip content=');
    const lockLogTableStart = adminPageJsx.indexOf('label="Patient-Data Lock Log (Privacy Audit)"');
    const lockLogTableSnippet = adminPageJsx.slice(lockLogTableStart, lockLogTableStart + 350);
    expect(lockLogTableSnippet).not.toContain('isFixedSize');
    expect(adminPageJsx).toMatch(/\{quarantineAuthorized\s*&&\s*\(/);
  });

  // Verify Data, SOPs & Integrations surfaces records + SOPs up front while collapsing optional integrations & diagnostics.
  it('admin-page.jsx Data, SOPs & Integrations shows records and SOPs up front and orders optional cards cleanly', () => {
    expect(adminPageJsx).toContain('Synced Trial & Clinic Records');
    expect(adminPageJsx).not.toContain('caption="Synced Trial & Clinic Records"');
    expect(adminPageJsx).toContain('label="Synced Trial & Clinic Records"');
    expect(adminPageJsx).toContain('Linked Procedure Docs (SOPs)');
    expect(adminPageJsx).toContain('caption="Saved SOP Mappings"');
    expect(adminPageJsx).not.toContain('caption="Linked Procedure Docs (SOPs)"');
    expect(adminPageJsx).toContain('listConfluenceSpacesForSopSetup');
    expect(adminPageJsx).toContain('autoSetupDemoSopPages');
    expect(adminPageJsx).toContain('Auto-Create & Link Demo SOP Pages');
    expect(adminPageJsx).toContain('confluence-sop-space-select');
    expect(adminPageJsx).toContain('Refresh Spaces');
    expect(adminPageJsx).toContain('Confluence Setup Unavailable');
    expect(adminPageJsx).toContain('Controlled SOP Pages Ready & Linked');
    expect(adminPageJsx).toContain('Controlled SOP Pages Linked (With Warnings)');
    expect(adminPageJsx).toContain('updatedCapaKeys');
    expect(adminPageJsx).toContain('Controlled SOP Auto-Setup Partially Completed');
    expect(adminPageJsx).toContain('Controlled SOP Auto-Setup Failed');
    expect(adminPageJsx.indexOf('confluence-sop-space-select')).toBeLessThan(
      adminPageJsx.indexOf('Save SOP Mapping')
    );
    expect(adminPageJsx.indexOf('Auto-Create & Link Demo SOP Pages')).toBeLessThan(
      adminPageJsx.indexOf('Save SOP Mapping')
    );
    expect(adminPageJsx).not.toContain('Trial Data & Rules');
    expect(adminPageJsx).toContain('Teamwork Graph Query Keys (Optional)');
    expect(adminPageJsx).toContain('Rovo MCP Tool Access (Read-Only)');
    expect(adminPageJsx).toContain('Sync Health & Diagnostics');
    expect(adminPageJsx).not.toContain('Technical Sync & Graph Diagnostics');
    expect(adminPageJsx).toContain('Target EHR Change Ticket (configured in Additional Scenarios)');
    expect(adminPageJsx).toMatch(
      /const\s+\[showTwgQueryKeys,\s*setShowTwgQueryKeys\]\s*=\s*useState\(false\)/
    );
    expect(adminPageJsx).toMatch(
      /const\s+\[showRovoMcpAccess,\s*setShowRovoMcpAccess\]\s*=\s*useState\(false\)/
    );
    expect(adminPageJsx).toMatch(
      /const\s+\[showSyncDiagnostics,\s*setShowSyncDiagnostics\]\s*=\s*useState\(false\)/
    );
    const tabsIndex = adminPageJsx.indexOf('<Tabs id="clinguard-admin-tabs">');
    const twgIdx = adminPageJsx.indexOf('showTwgQueryKeys &&');
    const mcpIdx = adminPageJsx.indexOf('showRovoMcpAccess &&');
    const syncIdx = adminPageJsx.indexOf('showSyncDiagnostics &&');
    expect(twgIdx).toBeGreaterThan(tabsIndex);
    expect(mcpIdx).toBeGreaterThan(twgIdx);
    expect(syncIdx).toBeGreaterThan(mcpIdx);
    expect(adminPageJsx.indexOf('id="twg-issue-trace-key"')).toBeGreaterThan(twgIdx);
    expect(adminPageJsx.indexOf('id="twg-issue-trace-key"')).toBeLessThan(mcpIdx);
    expect(adminPageJsx.indexOf('caption="Rovo MCP Tool Catalog"')).toBeGreaterThan(mcpIdx);
    expect(adminPageJsx.indexOf('caption="Rovo MCP Tool Catalog"')).toBeLessThan(syncIdx);
    expect(
      adminPageJsx.indexOf('caption="Connector TaskInfo & setObjects Telemetry"')
    ).toBeGreaterThan(syncIdx);
    expect(adminPageJsx).toContain('1. EHR Release Checks (Non-Production Gates)');
    expect(adminPageJsx).toContain('2. Immediate Critical Escalation');
    expect(adminPageJsx).toContain('3. Pre-Sync Privacy Blocking');
    expect(adminPageJsx).toContain('Target EHR Change Ticket (Jira / JSM)');
    expect(adminPageJsx).toContain('Run TST Failure');
    expect(adminPageJsx).toContain('Run SUP Failure');
    expect(adminPageJsx).toContain('Run SUP Pass');
    expect(adminPageJsx).toContain('Run TST Pass');
    const step1Idx = adminPageJsx.indexOf('STEP 1 OF 4');
    const step2Idx = adminPageJsx.indexOf('STEP 2 OF 4');
    const step3Idx = adminPageJsx.indexOf('STEP 3 OF 4');
    const step4Idx = adminPageJsx.indexOf('STEP 4 OF 4');
    expect(step1Idx).toBeGreaterThan(-1);
    expect(step2Idx).toBeGreaterThan(step1Idx);
    expect(step3Idx).toBeGreaterThan(step2Idx);
    expect(step4Idx).toBeGreaterThan(step3Idx);
    expect(adminPageJsx.indexOf('Run TST Failure')).toBeGreaterThan(step1Idx);
    expect(adminPageJsx.indexOf('Run SUP Failure')).toBeGreaterThan(step2Idx);
    expect(adminPageJsx.indexOf('Run SUP Pass')).toBeGreaterThan(step3Idx);
    expect(adminPageJsx.indexOf('Run TST Pass')).toBeGreaterThan(step4Idx);
    expect(adminPageJsx).toContain('Trigger IRB-Reportable Deviation');
    expect(adminPageJsx).toContain('Test Pre-Sync Privacy Block');
    expect(adminPageJsx).toContain('simulateDirtyEdcPayload');
    expect(adminPageJsx).toContain('setAnchorChangeKey');
    expect(adminPageJsx).toContain('provisionAnchorEhrChange');
    expect(adminPageJsx).toContain('getTwgQueryKeys');
    expect(adminPageJsx).toContain('saveTwgQueryKeys');
  });

  // Verify Step 3 Reset Demo requires Modal confirmation and explicit opt-in checkbox before wiping Jira/ledger state.
  it('admin-page.jsx renders Reset Demo confirmation <Modal /> with Jira CAPA & Part 11 ledger option', () => {
    expect(adminPageJsx).toContain('Confirm Reset Demo');
    expect(adminPageJsx).toContain('ModalTransition');
    expect(adminPageJsx).toContain('<Modal');
    expect(adminPageJsx).toContain('Checkbox');
    expect(adminPageJsx).toContain('Part 11 ledger');
    expect(adminPageJsx).toContain('Major CAPA');
    expect(adminPageJsx).toContain('resetSandboxBaseline');
    expect(adminPageJsx).toContain('includeJiraAndLedgerCleanup');
  });

  // Verify Linked Trial & Policy Records links directly via UI Kit `<Link>` without Cypher/queryKey jargon.
  it('issue-panel.jsx renders plain-English Linked Trial & Policy Records without Cypher or queryKey jargon', () => {
    expect(issuePanelJsx).toContain('Linked Trial & Policy Records');
    expect(issuePanelJsx).not.toContain('caption="Linked Trial & Policy Records"');
    expect(issuePanelJsx).toContain('label="Linked Trial & Policy Records"');
    expect(issuePanelJsx).toContain('tableScrollContainerStyle');
    expect(issuePanelJsx).toContain('isFixedSize');
    expect(issuePanelJsx).toContain('getIssueTeamworkGraph');
    expect(issuePanelJsx).toContain('<Link');
    expect(issuePanelJsx).toContain('formatTraceabilitySourceLabel');
    expect(issuePanelJsx).not.toContain('Executed persisted Cypher');
    expect(issuePanelJsx).not.toContain('queryKey');
  });

  // Verify Rovo Agent launcher targets `clinguard-qa-officer` via `@forge/bridge` `rovo.open()`.
  it('issue-panel.jsx wires Ask ClinGuard QA Officer button via rovo.open() targeting clinguard-qa-officer', () => {
    expect(issuePanelJsx).toContain('Ask ClinGuard QA Officer');
    expect(issuePanelJsx).not.toContain('Ask Rovo');
    expect(issuePanelJsx).toContain('rovo');
    expect(issuePanelJsx).toContain("agentKey: 'clinguard-qa-officer'");
  });

  // Verify untracked standard Jira issues render 1-click Track with ClinGuard onboarding card.
  it('issue-panel.jsx renders 1-click Track with ClinGuard onboarding card with Major CAPA default and EHR Build Change option', () => {
    expect(issuePanelJsx).toContain('Track with ClinGuard');
    expect(issuePanelJsx).toContain('trackIssueWithClinGuard');
    expect(issuePanelJsx).toContain('MAJOR_CAPA');
    expect(issuePanelJsx).toContain('EHR_BUILD_CHANGE');
    expect(issuePanelJsx).toContain('RadioGroup');
  });

  // Verify ADR-0003 boundary and plain-English Procedure Doc Status (Controlled SOP) pure UI Kit surface.
  it('sop-byline.jsx renders Procedure Doc Status (Controlled SOP) in pure UI Kit with Linked Investigations, plain-English source lozenges, and calm fallback notice', () => {
    const sopBylineJsx = stripJsComments(
      fs.readFileSync(path.resolve(__dirname, '../../src/frontend/sop-byline.jsx'), 'utf8')
    );
    const sopBylineResolverTs = stripJsComments(
      fs.readFileSync(path.resolve(__dirname, '../../src/resolvers/sopBylineResolver.ts'), 'utf8')
    );

    // Avoid repeating the Confluence modal chrome title inside the byline body.
    expect(sopBylineJsx).not.toContain('<Heading as="h3">Procedure Doc Status (Controlled SOP)</Heading>');
    expect(sopBylineJsx).not.toContain('Controlled SOP Governance');
    expect(sopBylineJsx).toContain('Linked Investigations (Major CAPA)');
    expect(sopBylineJsx).not.toContain('caption="Linked Investigations (Major CAPA)"');
    expect(sopBylineJsx).toContain('label="Linked Investigations (Major CAPA)"');
    expect(sopBylineJsx).toContain('Investigation');
    expect(sopBylineJsx).toContain('Summary');
    expect(sopBylineJsx).toContain('Status');
    expect(sopBylineJsx).toContain('Link Source');
    expect(sopBylineJsx).toContain('formatTraceabilitySourceLabel');
    expect(sopBylineJsx).toContain('Showing Direct Jira Links');
    expect(sopBylineJsx).toContain('Showing direct Jira links while Teamwork Graph sync is unavailable.');
    expect(sopBylineJsx).toContain('Teamwork Graph has no linked investigations for this procedure doc yet');
    expect(sopBylineJsx).not.toContain('Persisted query');
    expect(sopBylineJsx).not.toContain('Teamwork Graph Query Notice');
    expect(sopBylineJsx).toContain('getSopBylineState');
    expect(sopBylineJsx).toContain('<Link');
    expect(sopBylineJsx).toContain('Lozenge');
    expect(sopBylineJsx).toContain('DynamicTable');
    expect(sopBylineJsx).toContain('tableScrollContainerStyle');
    expect(sopBylineJsx).toContain('isFixedSize');
    expect(sopBylineJsx).not.toMatch(/<(div|span|strong|p|a|input|table|Table)\b/);

    expect(sopBylineResolverTs).not.toContain('@forge/sql');
    expect(sopBylineResolverTs).not.toMatch(/from\s+['"]\.\.\/(db|part11|simulator|privacy)\//);
    expect(sopBylineResolverTs).not.toMatch(/adminPageResolver|issuePanelResolver/);
    expect(sopBylineResolverTs).not.toContain('asApp(');
  });

  // Verify every named import from `@forge/react` across all frontend modules exists in the package's runtime JS exports (prevents React #130).
  it('all @forge/react named imports in src/frontend/* match actual JS exports in @forge/react/out', () => {
    const forgeReactOut = path.resolve(__dirname, '../../node_modules/@forge/react/out');
    const exportFiles = [
      path.join(forgeReactOut, 'index.js'),
      path.join(forgeReactOut, 'components/index.js'),
      path.join(forgeReactOut, 'components/ui-kit-components.js'),
    ];
    const exportedNames = new Set<string>();
    for (const filePath of exportFiles) {
      const jsSource = fs.readFileSync(filePath, 'utf8');
      for (const match of jsSource.matchAll(/(?:exports\.([A-Za-z0-9_$]+)\s*=|Object\.defineProperty\(exports,\s*['"]([A-Za-z0-9_$]+)['"])/g)) {
        const name = match[1] ?? match[2];
        if (name && name !== '__esModule') {
          exportedNames.add(name);
        }
      }
    }

    const frontendDir = path.resolve(__dirname, '../../src/frontend');
    const frontendFiles = fs
      .readdirSync(frontendDir)
      .filter((name) => name.endsWith('.jsx') || name.endsWith('.ts'));

    for (const fileName of frontendFiles) {
      const source = stripJsComments(fs.readFileSync(path.join(frontendDir, fileName), 'utf8'));
      const importMatch = source.match(
        /import\s+(?:[A-Za-z0-9_$]+\s*,\s*)?\{([^}]*)\}\s+from\s+['"]@forge\/react['"]/
      );
      if (!importMatch) {
        continue;
      }
      const importedNames = importMatch[1]
        .split(',')
        .map((part) => part.trim().split(/\s+as\s+/)[0].trim())
        .filter(Boolean);

      for (const name of importedNames) {
        expect(
          exportedNames.has(name),
          `Expected @forge/react runtime JS to export "${name}" (imported in ${fileName})`
        ).toBe(true);
      }
    }
  });

  // Verify JSM portal panel renders plain-English ClinGuard Software Release Check (EHR) in pure UI Kit without Quarantine/Rovo/TWG leakage.
  it('portal-panel.jsx renders ClinGuard Software Release Check (EHR) with plain-English check labels in pure UI Kit', () => {
    const portalPanelJsx = stripJsComments(
      fs.readFileSync(path.resolve(__dirname, '../../src/frontend/portal-panel.jsx'), 'utf8')
    );

    expect(portalPanelJsx).toContain('<Heading as="h3">ClinGuard Software Release Check (EHR)</Heading>');
    expect(portalPanelJsx).not.toContain('ClinGuard EHR Validation');
    expect(portalPanelJsx).toContain('Test Check (TST):');
    expect(portalPanelJsx).toContain('Staging Check (SUP):');
    expect(portalPanelJsx).toContain('Production Release:');
    expect(portalPanelJsx).toContain('status.tstStatusLabel');
    expect(portalPanelJsx).toContain('status.supStatusLabel');
    expect(portalPanelJsx).toContain('status.holdLabel');
    expect(portalPanelJsx).toContain('SectionMessage');
    expect(portalPanelJsx).toContain('Lozenge');
    expect(portalPanelJsx).not.toMatch(/rovo/i);
    expect(portalPanelJsx).not.toContain('requestTeamworkGraph');
    expect(portalPanelJsx).not.toMatch(/quarantine/i);
    expect(portalPanelJsx).not.toMatch(/<(div|span|strong|p|a|input|table|Table)\b/);
  });

  // Verify every `space.*` token across `src/frontend/*` exists in `@forge/react`'s Space union (prevents silent 0px collapse like `space.125`).
  it('all space.* tokens used in src/frontend/* are valid @forge/react Space tokens', () => {
    const componentsDts = fs.readFileSync(
      path.resolve(__dirname, '../../node_modules/@forge/react/out/types/components.d.ts'),
      'utf8'
    );
    const spaceUnionMatch = componentsDts.match(/export type Space = ([^;]+);/);
    expect(spaceUnionMatch, 'Expected export type Space in @forge/react components.d.ts').not.toBeNull();
    const validTokens = new Set(
      [...spaceUnionMatch![1].matchAll(/'(space\.[0-9]+)'/g)].map((m) => m[1])
    );
    expect(validTokens.size).toBeGreaterThan(0);

    const frontendDir = path.resolve(__dirname, '../../src/frontend');
    const frontendFiles = fs
      .readdirSync(frontendDir)
      .filter((name) => name.endsWith('.jsx') || name.endsWith('.ts'));

    for (const fileName of frontendFiles) {
      const source = stripJsComments(fs.readFileSync(path.join(frontendDir, fileName), 'utf8'));
      const usedTokens = [...source.matchAll(/space\.[0-9]+/g)].map((m) => m[0]);
      for (const token of usedTokens) {
        expect(
          validTokens.has(token),
          `Invalid UI Kit Space token "${token}" used in ${fileName}`
        ).toBe(true);
      }
    }
  });

  // Verify preflight ADMINISTER_PROJECTS setup gate blocks parallel tab loads and shows plain-English guidance.
  it('admin-page.jsx runs getAdminAccessStatus preflight before hydrating tabs and handles missing project admin', () => {
    expect(adminPageJsx).toContain('getAdminAccessStatus');
    expect(adminPageJsx).toContain('NO_PROJECT_ACCESS');
    expect(adminPageJsx).toContain('MISSING_PROJECT_ADMIN');
    expect(adminPageJsx).toContain('PERMISSION_CHECK_FAILED');
    expect(adminPageJsx).toContain('Retry Access Check');
    expect(adminPageJsx).toContain("adminAccessState.status !== 'authorized'");
    expect(adminPageJsx).toContain('Checking Jira project administrator access...');
  });

  // Verify Saved SOP Mappings guards against Chrome table overflow and avoids dead links on fresh-install placeholders.
  it('admin-page.jsx wraps Saved SOP Mappings in tableScrollContainerStyle with isFixedSize, Open SOP Page, and Not Linked Yet placeholders', () => {
    const savedSopIdx = adminPageJsx.indexOf('caption="Saved SOP Mappings"');
    expect(savedSopIdx).toBeGreaterThan(-1);
    const savedSopSnippet = adminPageJsx.slice(Math.max(0, savedSopIdx - 200), savedSopIdx + 120);
    expect(savedSopSnippet).toContain('tableScrollContainerStyle');
    expect(savedSopSnippet).toContain('isFixedSize');
    expect(adminPageJsx).toContain('isPlaceholderSopRef');
    expect(adminPageJsx).toContain('Not Linked Yet');
    expect(adminPageJsx).toContain('Open SOP Page');
  });

  // Verify collapsed Rovo MCP Tool Access card displays the read-only Rovo MCP tool catalog.
  it('admin-page.jsx renders read-only Rovo MCP tool catalog inside Rovo MCP Tool Access card', () => {
    expect(adminPageJsx).toContain('Rovo MCP Tool Access (Read-Only)');
    expect(adminPageJsx).toContain('Server: clinguard-mcp');
    expect(adminPageJsx).toContain('Tag: cguard');
    expect(adminPageJsx).toContain('classify-protocol-deviation');
    expect(adminPageJsx).toContain('check-site-capa-threshold');
    expect(adminPageJsx).toContain('verify-part11-chain');
    expect(adminPageJsx).toContain('generate-ntf-draft');
  });
});

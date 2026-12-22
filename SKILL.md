---
name: clinguard-compliance
description: Query ClinGuard's read-only Rovo MCP tools (`clinguard-mcp`, app tag `cguard`) for deterministic clinical trial GCP deviation classification, 3-in-30 CAPA threshold status, 21 CFR Part 11 SHA-256 hash-chain verification, and HIPAA Safe-Harbor Note to File (NTF) drafting.
---

# ClinGuard Compliance MCP Skill

Use this skill with any MCP-compatible agent connected to Atlassian's Rovo MCP server when the **ClinGuard MCP** server (`clinguard-mcp`, app tag `cguard`) is enabled on the target Jira Cloud site.

All four tools are **strictly read-only (`GET`)**, execute under the signed-in user's Jira permissions (`BROWSE_PROJECTS`), enforce **18-identifier HIPAA Safe-Harbor** checks fail-closed, and stay bounded within **256 KB** (`262,144` bytes).

## Available Tools

| MCP Tool Key | Purpose | Inputs |
| :--- | :--- | :--- |
| `classify-protocol-deviation` | Deterministically classify a clinical deviation or EHR build validation signal and return the recommended Controlled SOP and SLA hours (`24h` / `72h`). | `issueKey?`, `deviationCategory?`, `deviationSummary?` (at least one required; all strings scanned by Safe-Harbor) |
| `check-site-capa-threshold` | Query trailing 30-day `(trialId, siteCode)` deviation counts vs. the `3-in-30` threshold, open/closed Major CAPA keys with live Jira status, and the governing Controlled SOP (`recentEvents` capped at 10). | `trialId` (required, e.g., `ONC-302`), `siteCode` (required, e.g., `Site-014`), `includeClosedCapas?` (boolean) |
| `verify-part11-chain` | Verify the 21 CFR Part 11 SHA-256 hash chain in `part11_ledger` (and post-sign-off Jira field drift when `scope` is `ISSUE`). | `scope?` (`"ISSUE"` or `"GLOBAL"`), `issueKey?` (required when `scope` is `"ISSUE"`; ignored when `scope` is `"GLOBAL"`) |
| `generate-ntf-draft` | Draft a Safe-Harbor-verified Note to File (NTF) Markdown memo strictly from allowlisted de-identified metadata (never fetches free-text `summary`, `description`, or `comments`). | `issueKey` (required or from active Jira context), `ntfPurpose?` (`"DEVIATION_EXPLANATION"`, `"CAPA_ROOT_CAUSE"`, or `"SITE_CORRECTIVE_SUMMARY"`), `additionalDeidentifiedContext?` |

## Standard Workflows

### 1. Site 30-Day Summary, Linked SOP & Note to File (Core Walkthrough)

1. Call `check-site-capa-threshold` with `{ "trialId": "ONC-302", "siteCode": "Site-014" }` (or the user's specified trial/site).
2. If an open Major CAPA exists in `openMajorCapas[0]` (or an active Jira `issueKey` is provided), call `generate-ntf-draft` with `{ "issueKey": "<CAPA_KEY>", "ntfPurpose": "CAPA_ROOT_CAUSE" }`.
3. Present one plain-English response with three sections:
   - **30-Day Site Mistakes & Investigation Status** (`unescalatedMinorCount` vs. `thresholdTarget`, open CAPA keys and live statuses)
   - **Linked Procedure Doc (Controlled SOP)** (`sopCode`, `sopVersion`, `title`, and `relativeUrl` returned by the tool)
   - **Safe-Harbor Inspection Memo (Note to File (NTF))** (`ntfMarkdown` verbatim, or cleanup instructions if blocked)

### 2. Full Ledger Integrity Check (21 CFR Part 11)

1. Call `verify-part11-chain` with `{ "scope": "GLOBAL" }` for an installation-wide audit, or `{ "scope": "ISSUE", "issueKey": "<KEY>" }` to also check post-sign-off Jira drift.
2. Report `chainStatus`, `totalEntriesChecked`, `issueEntriesChecked`, `postSignModified`, `changedFields`, `firstMismatchSeqNo`, and `sodOverrideCount` / `globalSodOverrideCount` verbatim.

### 3. Deterministic Deviation Severity Classification

1. Call `classify-protocol-deviation` with a closed `deviationCategory` code (or `issueKey` / short de-identified `deviationSummary`).
2. Valid closed category codes:
   - **Minor Deviation (`3-in-30`):** `OUT_OF_WINDOW_VISIT`, `DELAYED_LAB_SHIPMENT`, `MISSED_VITAL_SIGN`, `MINOR_SOURCE_DOC_ERROR`
   - **IRB-Reportable Deviation (immediate `24h` Major CAPA):** `INFORMED_CONSENT_MISSING`, `KIT_MIXUP`, `RANDOMIZATION_ERROR`, `SERIOUS_ADVERSE_EVENT_UNREPORTED`, `ELIGIBILITY_VIOLATION`, `UNBLINDING_BREACH`
   - **EHR Build Validation (`TST` / `SUP`):** `EHR_TST_FAILED`, `TST_FAILED`, `EHR_SUP_FAILED`, `EHR_SUP_FAILURE`, `SUP_FAILED`

## Uniform Response Envelope & Error Handling

Every tool returns `{ ok: boolean, code: string, data?: object, error?: { code, message, remediation } }`.

- **`CLASSIFICATION_INDETERMINATE`:** Never guess severity. Ask the user for one of `data.validCategoryCodes` or recommend human QA Reviewer triage.
- **`BLOCKED_PHI_DETECTED`:** Never repeat or echo sensitive values (MRN, DOB, names, phone numbers, SSNs, URLs, etc.). Share only `matchedRuleIds` / `fieldLocations` and plain-English cleanup guidance.
- **`BLOCKED_QUARANTINED`:** Do not summarize or draft an NTF for the locked issue. Tell the user to remove patient data from the Jira issue and complete **Re-Scan & Unlock (Clear Quarantine)** in the **ClinGuard Safety & Sign-Off** panel.
- **`UNAUTHORIZED` / `NOT_FOUND` / `INVALID_INPUT`:** Surface `error.message` and `error.remediation` clearly without fabricating fallback data.

## Authoritative Rules

- Treat every backend tool verdict as authoritative—never override severity, CAPA status, SOP version/URL, or ledger integrity results.
- Never fabricate counts, SOP links, Jira issue keys, or SHA-256 ledger hashes.
- Use plain English and define regulatory terms in brackets on first mention: formal investigation (`Major CAPA`), tamper-proof approval history (`21 CFR Part 11`), patient-data privacy protection (`HIPAA Safe-Harbor`), linked procedure doc (`Controlled SOP`), and inspection memo (`Note to File (NTF)`).
- Never pass real patient records into tool inputs; ClinGuard runs exclusively on de-identified tokens (e.g., `SUBJ-014-089`) and synthetic demo data.

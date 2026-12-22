# ClinGuard

**Clinical Trial Governance, HIPAA Safe-Harbor Quarantine & 21 CFR Part 11 e-Signatures — 100% Inside Atlassian Cloud**

> **Atlassian Codegeist 2026** · Category: **Apps for Specialized Industries** · Bonus Targets: **Teamwork Graph**, **Rovo Agent**, and **Rovo MCP**

ClinGuard runs regulated clinical-trial and hospital IT workflows natively inside Jira, Jira Service Management (JSM), Confluence, Rovo, and Teamwork Graph with **zero external network egress** (*Runs on Atlassian*).

> [!NOTE]
> **100% Synthetic Data by Design:** ClinGuard never connects to real hospital systems or real patient records. All trial deviations (`ONC-302`, `Site-014`, `SUBJ-014-*`), hospital software checks (`EPIC-REL-402`), and patient-data leak tests (`MRN-88421`, `DOB: 1984-07-19`) are synthetic fixtures generated inside Forge `@forge/kvs` ([./src/simulator/simulatorModel.ts](./src/simulator/simulatorModel.ts)).

---

## Why ClinGuard

Clinical research and hospital IT teams hit three compliance walls when using standard Jira:

1. **HIPAA-safe emails leave teams blind:** Organizations under an Atlassian **BAA** strip issue details from notification emails (*"Issue was updated"*). ClinGuard leaves HIPAA-safe emails untouched and pushes allowlisted, Safe-Harbor-verified **Zero-PHI Clinical Digest** banners in-app via `@forge/realtime` and **`Action Queue`**.
2. **Routine mistakes hide dangerous patterns:** Flooding Jira with every minor trial slip-up creates noise, while spreadsheets hide recurring site risk. ClinGuard ingests de-identified **Deviation Events** quietly until deterministic rules (`3-in-30` Minor threshold, immediate **IRB-Reportable Deviation**, or staging **EHR Build Validation** failure) open **one** consolidated **Major CAPA** linked to a **Controlled SOP**.
3. **Standard Jira approvals fail FDA audits:** Editable comments and Jira's 180-day audit log do not satisfy **21 CFR Part 11**. ClinGuard locks approvals behind an inline 6–12 digit **Approval Code (Sign-Off PIN)** and appends every signature to a SHA-256 hash-chained `@forge/sql` ledger (`part11_ledger`) with one-click tamper and post-sign-off drift checks.

### Where ClinGuard Lives in Atlassian

All five UI surfaces use **100% pure UI Kit (`@forge/react`, `render: native`)**, paired with a Rovo Agent & MCP server:

| Surface | Manifest Key | Purpose |
| :--- | :--- | :--- |
| **ClinGuard Clinical Compliance** | `clinguard-admin-page` (`jira:adminPage`) & `clinguard-global-page` (`jira:globalPage`) | Pure UI Kit console: permanent **`Interactive Demo: Guided Walkthrough`** hub (2-step Core Walkthrough + header **`Reset Demo`** + collapsed **`Additional Scenarios`** with 3 tracks) + 3 tabs (**`Action Queue`**, **`Data, SOPs & Integrations`**, **`Settings`**). |
| **ClinGuard Safety & Sign-Off** | `clinguard-issue-panel` (`jira:issuePanel`) | Pure UI Kit progressive issue view: **`Track with ClinGuard`**, conditional **`Patient-Data Lock (HIPAA Safe-Harbor)`**, progress bar + vertical approval step cards (with status badges, role hints, and cycle-fresh signer details), inline Approval Code modal, **`Approval History`**, **`Tamper-Proof History Check (21 CFR Part 11)`**, **`Linked Trial & Policy Records`**, and **`Ask ClinGuard QA Officer`**. |
| **Realtime Digest Listener** | `clinguard-realtime-bg` (`jira:issueViewBackgroundScript`) | Invisible pure UI Kit subscriber on token-gated `@forge/realtime` channels surfacing native `showFlag()` Zero-PHI toast banners. |
| **ClinGuard Software Release Check (EHR)** | `clinguard-portal-panel` (`jiraServiceManagement:portalRequestDetailPanel`) | Pure UI Kit read-only JSM portal view of `Test Check (TST)`, `Staging Check (SUP)`, and `Production Release` holds (hides internal CAPAs, Quarantine logs, and Rovo). |
| **Procedure Doc Status (Controlled SOP)** | `clinguard-sop-byline` (`confluence:contentBylineItem`) | Pure UI Kit Confluence popup showing SOP status and **`Linked Investigations (Major CAPA)`** via Teamwork Graph with direct Jira Link fallback. |
| **ClinGuard QA Officer & MCP** | `clinguard-qa-officer` (`rovo:agent`) & `clinguard-mcp` (`rovo:mcp`, tag `cguard`) | Rovo copilot governed by [./assets/qa-officer-prompt.md](./assets/qa-officer-prompt.md) and 4 read-only `GET` tools (`<= 256 KB`), never echoing PHI or overriding backend verdicts. |

---

## Plain-English Guide to Technical Terms

If you are not from a hospital, clinical-trial, regulatory, or software background, here is what every specialized term in this README and the app means in everyday English.

### 1. Healthcare Privacy & Government Rules

| Term | Pure Plain-English Meaning |
| :--- | :--- |
| **HIPAA** | A U.S. federal privacy law (*Health Insurance Portability and Accountability Act*) that strictly protects patients' medical records and personal health details from being exposed or shared without authorization. |
| **PHI** *(Protected Health Information)* | Any detail that can connect a real person to their medical care—such as a patient's name, birthday, hospital ID number, phone number, email address, home address, or Social Security Number. |
| **De-identified / Zero-PHI** | Data that has had all personal patient clues stripped out so no one reading it can tell which real person it belongs to. |
| **HIPAA Safe-Harbor (18 Identifiers)** | An official U.S. privacy checklist naming 18 specific kinds of personal details (names, exact dates, Medical Record Numbers, phone numbers, emails, SSNs, web links, IP addresses, etc.). Removing all 18 makes data privacy-safe. |
| **BAA** *(Business Associate Agreement)* | A legal privacy contract between a healthcare organization and a software provider (like Atlassian). Under a BAA, Atlassian makes notification emails intentionally blank (*"Issue was updated"*) so private patient text is never accidentally emailed out. |
| **FDA** | The *U.S. Food and Drug Administration*—the government agency that oversees drug studies, clinical trials, and medical safety rules. |
| **21 CFR Part 11** | The FDA's official rulebook for computer records and digital signatures. It requires that electronic approvals prove who signed, what they meant by signing, and that nobody can silently change the record afterward. |
| **GCP** *(Good Clinical Practice)* | The international quality and safety standard for running clinical trials so patient rights are protected and study results are trustworthy. |
| **IRB** *(Institutional Review Board)* / **IRB-Reportable** | An independent ethics committee that watches over patient safety in a clinical study. An **IRB-Reportable** mistake is serious enough (such as forgetting to get a patient's signed consent) that it must be investigated immediately rather than waiting. |

### 2. Clinical Trial & Quality Operations

| Term | Pure Plain-English Meaning |
| :--- | :--- |
| **EDC** *(Electronic Data Capture)* | The software system clinic staff use during a medical study to record patient visit dates, lab shipments, and study events. |
| **MRN** *(Medical Record Number)* & **DOB** *(Date of Birth)* | A hospital's unique chart number for a patient and their birthday. Both are private patient identifiers that ClinGuard automatically catches and blocks if someone types them into a ticket. |
| **Subject Pseudonym Token** *(e.g., `SUBJ-014-089`)* | A safe, made-up code name used in place of a patient's real name or hospital number so teams can track study work without exposing anyone's identity. |
| **Protocol Deviation / Deviation Event** | Anytime a clinical study does not follow its approved plan—for example, a follow-up visit happens a few days late or a lab sample ships behind schedule. External feed records are tracked quietly as *Deviation Events*; manually logged Jira tickets are *Protocol Deviations*. |
| **Minor Deviation & the `3-in-30` Rule** | A routine, low-risk slip-up that does not harm a patient. Instead of creating noisy tickets for every single one, ClinGuard counts them quietly; if the same clinic makes **3 minor mistakes within 30 days**, it automatically opens one formal investigation. |
| **Major CAPA** *(Corrective and Preventive Action)* | A formal investigation ticket opened when mistakes repeat too often or a serious issue occurs. Its purpose is to document what went wrong, fix it, and prevent it from happening again. |
| **Controlled SOP** *(Standard Operating Procedure)* | An official, version-numbered instruction manual (stored in Confluence) that tells staff the exact approved steps to follow when handling a trial mistake or software check. |
| **Note to File (NTF)** | A formal written explanation memo placed in a study's permanent record so future auditors or inspectors can clearly understand what happened and how it was resolved. |
| **SLA** *(Service Level Agreement, e.g., `24h` / `72h`)* | The target deadline by which a team must act on an open investigation (`24 hours` for urgent safety/staging blocks; `72 hours` for routine `3-in-30` investigations). |
| **Synthetic Data** | Realistic fake test data (such as `MRN-88421` or `Site-014`) created solely for demos and testing—never real patients or real hospital records. |

### 3. Hospital Software (EHR) & Privacy Locks

| Term | Pure Plain-English Meaning |
| :--- | :--- |
| **EHR** *(Electronic Health Record)* | The digital medical chart and hospital software system (such as Epic) that doctors and nurses use every day. |
| **EHR Build Change / Validation** | A planned update to hospital software (`EHR Build Change`) and the automated safety checks (`EHR Build Validation`) that test whether the update works before it reaches real clinics. |
| **`TST`, `SUP`, and `PROD` Environments** | Three separate stages of hospital software: **`TST`** (early testing sandbox), **`SUP`** (final staging/dress-rehearsal environment—failures here freeze release), and **`PROD`** (live hospital software used for real patient care). |
| **Quarantine (Patient-Data Lock)** | An automatic safety lock. If private patient info is spotted in incoming data, ClinGuard blocks it at the door; if someone pastes private patient info into a Jira ticket, ClinGuard locks the ticket, hides restricted details, and pauses approvals until the info is removed and a reviewer unlocks it. |

### 4. Security, Digital Approvals & Audit Trails

| Term | Pure Plain-English Meaning |
| :--- | :--- |
| **SHA-256 Hash Chain / Ledger** | A tamper-proof digital logbook. Each approval gets a unique mathematical fingerprint (*SHA-256 hash*) that also includes the previous approval's fingerprint—like sealed links in a chain. If anyone alters or deletes an older entry, the chain breaks and the tamper check catches it immediately. |
| **Segregation of Duties (SoD)** | A "two-sets-of-eyes" safety rule: the person who creates or reviews an investigation cannot be the same person who gives final sign-off. *(Relaxed by default in **Single-User Demo Mode** so one person can test the whole demo alone.)* |
| **Approval Code (Sign-Off PIN)** | A personal 6–12 digit secret number that you enter when signing off, proving it is really you approving at that moment (in addition to already being logged into Jira). |
| **Zero External Egress (*"Runs on Atlassian"*)** | ClinGuard never sends your data out to external websites, outside AI servers, or third-party databases. Everything runs and stays strictly inside Atlassian's cloud. |

### 5. Atlassian & App Platform Terms

| Term | Pure Plain-English Meaning |
| :--- | :--- |
| **Jira, JSM & Confluence** | Atlassian's core work tools: **Jira** tracks tasks and investigations, **JSM** (*Jira Service Management*) is the IT service portal for requesting software changes, and **Confluence** is the team wiki where official SOP manuals live. |
| **Rovo Agent & MCP** *(Model Context Protocol)* | **Rovo** is Atlassian's built-in AI assistant (`@ClinGuard QA Officer`). **MCP** is a standard, read-only tool interface that lets the AI fetch real compliance facts and counts from ClinGuard instead of guessing. |
| **Teamwork Graph & Cypher (`queryKey`)** | **Teamwork Graph** is Atlassian's behind-the-scenes connection map linking related items across Jira, Confluence, and external feeds. **Cypher** is the graph search language used for saved (`persisted`) lookups. |
| **UI Kit (`render: native`)** | Atlassian's built-in screen components so ClinGuard renders natively inside Jira and Confluence without embedding external mini-webpages. |
| **`@forge/sql`, `@forge/kvs`, `@forge/realtime`, `@forge/events`** | Atlassian Forge's built-in backend services used by ClinGuard: a structured database (`@forge/sql`, powered by TiDB), a quick settings/test-data store (`@forge/kvs`), live pop-up alert banners (`@forge/realtime`), and background work queues (`@forge/events`) so approvals run one-by-one in strict order. |

---

## 60-Second Zero-Config Setup

### Prerequisites

* **Node.js 24.x** (matches `nodejs24.x` in [./manifest.yml](./manifest.yml))
* **Atlassian Forge CLI** (`npm install -g @forge/cli`, authenticated via `forge login`)
* Target Atlassian Cloud site with **Jira** (required) and **at least one Jira project** where the evaluating account holds the **Administer Projects (`ADMINISTER_PROJECTS`)** role (on a brand-new Jira site, create one project first — the creator receives this automatically); **JSM**, **Confluence**, and **Rovo** are optional.

### Install, Test, Lint & Deploy

Run from the `clinguard` app directory (use `.cmd` shims in Windows PowerShell):

```powershell
npm.cmd install
npm.cmd test      # runs tsc --noEmit && vitest run
forge.cmd deploy
forge.cmd install
```

> [!NOTE]
> **Upgrading an existing installation after Confluence scope changes:** Deploy with `forge.cmd deploy -e development --approve MAJOR_VERSION_RULE` (or your target environment), then run `forge.cmd install --upgrade` on both your **Jira** and **Confluence** installations to grant the granular `read:space:confluence` and `write:page:confluence` scopes.

*(See [Build, Test & Lint Commands](#build-test--lint-commands) below for `typecheck`, `forge.cmd lint`, and `forge.cmd eligibility`.)*

### Zero-Configuration First Open

Once installed, open **Apps → `ClinGuard Clinical Compliance`** (or **Jira Settings → Apps → `ClinGuard Clinical Compliance`**). Everything needed for the **Core Walkthrough** initializes automatically:

* **Auto Database & Baseline Seeding:** First load of **`ClinGuard Clinical Compliance`** or **`ClinGuard Safety & Sign-Off`** creates all four `@forge/sql` tables (`part11_ledger`, `deviation_events`, `scrub_audit_log`, `digest_feed`) and seeds baseline `ONC-302` / `Site-014` records once—no manual migration step required.
* **Auto Project Detection:** ClinGuard selects `CLIN` if accessible, or automatically picks and saves the first accessible Jira project (view or change anytime under **`Settings → Target Jira Project`**).
* **Standard Issue-Type Fallback:** No custom Jira issue types are required. ClinGuard prefers `Major CAPA` / `EHR Build Change` if present and otherwise falls back cleanly to `Task` → `Bug` → first non-subtask type stamped with `clinguard.issueRole` and canonical labels (`clinguard-capa`, `clinguard-ehr-change`). Any existing standard issue can also be enrolled via **`Track with ClinGuard`**.
* **Single-User Demo Mode (Default):** **`Single-User Demo Mode (Allows Self-Approval)`** is enabled by default so one evaluator account can sign both Step 1 (`Reviewed`) and Step 2 (`Approved & Closed` / `Approved for Prod Release`, recorded as `CAPA Closed` / `Approved for Prod EHR`), logging `sod_override = 1` in the ledger. Switch to **`Strict Two-Person Approval (21 CFR Part 11 SoD)`** anytime in **`Settings`**.
* **Inline Approval Code Setup:** First-time signers create their 6–12 digit **`Approval Code (Sign-Off PIN)`** directly inside the sign-off or unlock modal—no separate pre-enrollment screen required.

> [!IMPORTANT]
> **Testing via a shareable link or fresh Jira account (`ADMINISTER_PROJECTS` required):** The **`ClinGuard Clinical Compliance`** console (available under both **Apps** and **Jira Settings → Apps**) requires Jira's project-level **`Administer Projects` (`ADMINISTER_PROJECTS`)** permission on **at least one project** in the target site. Note that creating a brand-new Jira site with **no projects yet** — or inviting a secondary test account without granting it the **Administrator** role on a project — causes Jira to return `"havePermission": false` (even for some Site/Org Admins under custom permission schemes). ClinGuard displays a guided setup message with a **Retry Access Check** button when this happens. To fix it:
> 1. **Fresh empty site:** Create one Jira project first (the creator is automatically assigned **Administrator**).
> 2. **Existing site / secondary account:** Open **Project settings → People** (or **Access** on team-managed projects) and assign your account the **Administrator** role.
> 3. **Quick verification:** Visit `https://<your-site>.atlassian.net/rest/api/3/mypermissions?permissions=ADMINISTER_PROJECTS` while signed in as that account and confirm `"havePermission": true`. *(Issue panels and JSM portal panels only require `BROWSE_PROJECTS`.)*

### Optional Setup Extensions (Not Required for the Core Walkthrough)

* **Optional — Confluence Controlled SOP Linking:** Needed only to link live Confluence SOP pages and open the **`Procedure Doc Status (Controlled SOP)`** popup. *(Confluence remains optional via `compatibility.confluence.required: false`; after deploying `read:space:confluence` and `write:page:confluence`, run `forge.cmd install --upgrade` on both Jira and Confluence.)*
  * **One-Click Setup (Recommended):** Under **`Data, SOPs & Integrations → Linked Procedure Docs (SOPs)`**, choose a global space in the Confluence space picker dropdown (defaults to `CLIN` when present, or the first accessible global space; click **`Refresh Spaces`** anytime) and click **`Auto-Create & Link Demo SOP Pages`**. Running strictly in your user context (`api.asUser()`), ClinGuard idempotently creates or reuses `SOP-GCP-04 v3.2`, `SOP-IRB-01 v2.0`, and `SOP-EHR-02 v1.4` with synthetic zero-PHI content, stamps `clinguard-sop-byline-props`, merges all four default category mappings into `@forge/kvs` (preserving custom mappings), and refreshes **Controlled SOP** remote links on already-open **Major CAPA** work items while leaving closed (`Done`) records untouched. If Confluence is unavailable or scopes have not been upgraded yet, ClinGuard degrades gracefully with a plain-English notice while Jira workflows keep working.
  * **Manual Alternative:** Create and publish a Confluence page (e.g., `Controlled SOP: GCP Protocol Deviation & CAPA Management`), copy its numeric Page ID from the URL, and save the mapping under **`Data, SOPs & Integrations → Linked Procedure Docs (SOPs)`** (e.g., category `OUT_OF_WINDOW_VISIT`, `SOP-GCP-04`, `v3.2`, Page ID, and `/wiki/spaces/<SPACE>/pages/<PAGE_ID>`).
* **Optional — Teamwork Graph Connector (`graph:connector`):** Core escalation, `@forge/sql`, Quarantine, Part 11 sign-offs, and direct Jira links work without connecting the connector. To ingest external objects into Teamwork Graph, open **Atlassian Administration → Apps → Sites → _your site_ → Connected apps**, select your installed ClinGuard app → **View app details** → **Connections**, click **Connect** on **ClinGuard EDC & EHR Sandbox**, assign a connector nickname, enter any non-empty **Sandbox Profile** (such as `clinical-ehr-demo`), and click **`Sync Baseline Records`** under **`Data, SOPs & Integrations`**. Persisted Cypher query keys can optionally be configured under **`Data, SOPs & Integrations → Teamwork Graph Query Keys (Optional)`**.
* **Optional — Issue Security Quarantine Level (Company-Managed Projects):** Create an Issue Security level named `QA Quarantine - PHI Flagged`, associate the scheme with your target project, and grant **Set Issue Security** in its permission scheme. If omitted, ClinGuard still enforces Quarantine via labels, properties, sign-off locks, and `scrub_audit_log`.

---

## 3-Minute Core Walkthrough Demo

Follow this continuous walkthrough on any freshly installed Jira site (~3 minutes total). By default, **`Single-User Demo Mode (Allows Self-Approval)`** is enabled so one evaluator account can run every step alone; unfamiliar regulatory terms are defined in [Plain-English Guide to Technical Terms](#plain-english-guide-to-technical-terms).

### Step 1 — Trigger the 3rd Minor Deviation (~45s)

* **What to do & observe:**
  1. Open **Apps → `ClinGuard Clinical Compliance`**.
  2. In the permanent **`Interactive Demo: Guided Walkthrough`** hub at the top, click **`Trigger 3rd Minor Deviation`** in the **Core Walkthrough** Step 1 card.
     * **Observe:** A live **`ClinGuard Alert: Investigation Opened`** toast banner (and a corresponding row under **`Action Queue → Compliance Alerts`**) containing only de-identified trial, site, SOP, and ticket metadata, plus exactly **one** **`Major CAPA`** ticket link in **`Active Demo Ticket:`** (`Open`).
  3. Click the **`Active Demo Ticket:`** link (or **`Open <KEY> in Jira`** in the unified outcome banner) and open **`ClinGuard Safety & Sign-Off`** (via **View app actions** if not already visible).
     * **Observe:** A `0 of 2 signed` summary badge, thin progress bar, and 3 vertical step cards (**`PRE-CHECK · Privacy Scan`** → `Passed`, **`STEP 1 OF 2 · Reviewed`** → `Next Step`, **`STEP 2 OF 2 · Approved & Closed`** → `Waiting`) with no lock warning card shown.
  4. *(Optional Teamwork Graph check)* Connect **ClinGuard EDC & EHR Sandbox** first, then check **`Data, SOPs & Integrations → Synced Trial & Clinic Records`** and **`Linked Trial & Policy Records`** on the ticket.
     * **Observe:** **`Graph Sync: <N> accepted`** on **`Synced Trial & Clinic Records`** and **`Source: Teamwork Graph`** vs. **`Jira Link`** rows under **`Linked Trial & Policy Records`** (see [Teamwork Graph Integration (Bonus Target)](#teamwork-graph-integration-bonus-target)).
* **What is happening:**
  ClinGuard seeds baseline records if empty, appends the 3rd **Minor Deviation** (`EDC-2026-003`) for `ONC-302` / `Site-014`, runs the pre-ingestion HIPAA Safe-Harbor scrubber, and dispatches the record onto `escalation-queue` (partitioned by `trial:ONC-302:site:Site-014` with `limit: 1`). Together with the two seeded baseline records (`EDC-2026-001`, `EDC-2026-002`) in `deviation_events`, the count crosses the **3-in-30** threshold. ClinGuard creates **one** consolidated **`Major CAPA`** ticket linked to `SOP-GCP-04 v3.2`, stamps `escalated_capa_key` on all three SQL rows, and broadcasts a Zero-PHI **`CAPA_TRIGGERED`** alert via `@forge/realtime`.
* **Why it is happening:**
  Real clinics generate noise when every minor slip-up opens a ticket, yet miss systemic patterns when events stay hidden in spreadsheets. This step shows quiet ingestion turning into deterministic, deduplicated escalation—with rich in-app alerts that leave HIPAA-safe blank notification emails untouched.

### Step 2 — Trigger & Clear a Live Patient-Data Lock (~60s)

* **What to do & observe:**
  1. Return to **`ClinGuard Clinical Compliance`** and click **`Test Patient-Data Lock`** in the **Core Walkthrough** Step 2 card *(always enabled: uses the Step 1 ticket when open, or creates a standalone demo `Protocol Deviation` ticket if run first; you can also manually paste `Patient MRN-88421 DOB 1984-07-19` into any tracked Jira ticket description or comment)*.
     * **Observe:** **`Patient-Data Lock Active`** badge on the ticket, persistent **`ClinGuard Privacy Lock: Patient Info Caught`** toast banner, and a redacted entry under **`Action Queue → Patient-Data Lock Log (Privacy Audit)`** (visible only to authorized QA Reviewers).
  2. Switch back to the ticket's **`ClinGuard Safety & Sign-Off`** panel and inspect the red **`Patient-Data Lock (HIPAA Safe-Harbor)`** card.
     * **Observe:** Normal approval buttons stay hidden/paused while the lock card shows cleanup steps and redacted categories (e.g., `Medical Record Number (MRN)`, `Specific Date / DOB`).
  3. Delete or edit out `MRN-88421` and `DOB 1984-07-19` from the comment/description in Jira.
  4. Click **`Re-Scan & Unlock (Clear Quarantine)`**.
  5. In **`Create Approval Code & Unlock`** *(or **`Confirm Approval Code & Unlock`** for returning signers)*, enter a 6–12 digit numeric code (no repeated digits like `000000` or sequences like `123456`) and click **`Create Approval Code (6–12 digits) & Unlock`** *(or **`Confirm & Unlock`**)*.
     * **Observe:** The lock card disappears, **`Approval History`** records `Quarantine Cleared`, and the workflow resets to `0 of 2 signed` (**`PRE-CHECK · Privacy Scan`** → `Passed`, **`STEP 1 OF 2 · Reviewed`** → `Next Step`).
* **What is happening:**
  The button posts the synthetic comment under your user context (`api.asUser()`) and runs `jiraIssueTrigger` directly (because Forge suppresses `selfGenerated: true` app-originated events under `ignoreSelf: true`). The 18-identifier Safe-Harbor scrubber flags the MRN and DOB, engages **Quarantine** (labels, properties, optional issue security level, and sign-off lock), writes a redacted `ACTIVE` row to `scrub_audit_log` (never storing the raw MRN or DOB), and pushes a persistent **`QA_ONLY`** alert (`isAutoDismiss: false`). When you click **`Re-Scan & Unlock`**, ClinGuard re-scans live ticket fields and comments first—failing closed if any PHI remains—before allowing an **Electronic Signature** (`Quarantine Cleared`), which removes the lock and invalidates any earlier `Reviewed` signature so the ticket must be re-reviewed.
* **Why it is happening:**
  Even with clean upstream feeds, humans can paste PHI directly into Jira. This step proves defense-in-depth: approvals pause immediately, non-QA users cannot read lock details or unlock the ticket, and clearance itself requires verified cleanup plus an audited approval event.

### Step 3 — Complete 2-Step FDA-Ready Approval & Tamper Check (~45s)

* **What to do & observe:**
  1. On **`ClinGuard Safety & Sign-Off`**, click **`Sign Step 1: Reviewed`** and confirm with your 6–12 digit **Approval Code (Sign-Off PIN)** (creating it inline if not yet enrolled).
  2. Click **`Sign Step 2: Approved & Closed`** and confirm with your Approval Code.
  3. Inspect the auto-expanded **`Approval History`** table.
     * **Observe:** Columns displaying `#`, `Approval Step` (`Quarantine Cleared`, `Reviewed`, `CAPA Closed`), `Signed By`, `Signed At (UTC)`, `Approval Mode` (`Demo Override` vs. `Strict SoD`), `Sync Status` (`Synced`), and truncated `Signature Hash`.
  4. Under **`Tamper-Proof History Check (21 CFR Part 11)`**, click **`Verify Tamper-Proof History`** *(optionally click **`Verify Entire Site Ledger`** to scan all records across the site)*.
     * **Observe:** **`Tamper-Proof History Check (21 CFR Part 11): Verified (Chain Intact)`** banner confirming total site records checked and records on this ticket (plus an informational notice when `sod_override` rows are present).
* **What is happening:**
  Each submission checks your scrypt-hashed PIN (stored in `@forge/kvs`, locked for 15 minutes after 5 failed attempts), enforces **Segregation of Duties** (recording `sod_override = 1` in default **`Single-User Demo Mode`**), and enqueues the request onto `part11-ledger-queue` (`concurrency: { key: 'part11-ledger-global', limit: 1 }`). The single-writer consumer re-validates live Jira preconditions to prevent race conditions, computes a SHA-256 hash chaining the new row to the previous row's hash, appends it to `@forge/sql` (`part11_ledger`), and transitions the CAPA to Done on `CAPA Closed`. The verifier walks the full hash chain checking sequence continuity, `prev_hash` linkage, and recomputed hashes—and in issue scope also compares the signed snapshot digest against live Jira fields for post-sign-off drift.
* **Why it is happening:**
  Editable Jira comments and time-limited audit logs cannot satisfy **21 CFR Part 11**. Serializing appends eliminates hash-chain forks in `@forge/sql` (which lacks multi-statement transactions), while snapshot hashing detects silent post-approval edits.

### Step 4 — Unified Rovo QA Officer Summary & Note to File (~30s)

* **What to do & observe:**
  1. Click **`Ask ClinGuard QA Officer`** in the **`ClinGuard Safety & Sign-Off`** header (or open **`@ClinGuard QA Officer`** in Rovo).
  2. Select the first conversation starter: **`Summarize Site-014 30-day mistakes, linked SOP, and draft a Note to File`**.
     * **Observe:** A single plain-English response structured into three parts: **30-Day Site Mistakes & Investigation Status**, **Linked Procedure Doc (Controlled SOP)**, and **Safe-Harbor Inspection Memo (Note to File (NTF))**.
  3. *(Optional — requires Confluence SOP setup)* Open the linked **Controlled SOP** page (`SOP-GCP-04 v3.2`) and click **`Procedure Doc Status (Controlled SOP)`** in the page byline.
     * **Observe:** **`Active Procedure Doc (Controlled SOP)`** status and **`Linked Investigations (Major CAPA)`** showing the `Site-014` CAPA with its honest link source badge (**`Teamwork Graph`** vs. **`Jira Link`**).
  4. *(Optional — Rovo MCP Bonus Check)* The exact same read-only `GET` actions are exposed via **`clinguard-mcp`** (`rovo:mcp`, tag `cguard`). Invoke `check-site-capa-threshold` (`trialId: "ONC-302"`, `siteCode: "Site-014"`) or `verify-part11-chain` (`scope: "GLOBAL"`) from a **Rovo Studio** custom agent or connected third-party MCP client—see [Rovo MCP Integration (Bonus Target)](#rovo-mcp-integration-bonus-target).
* **What is happening:**
  Governed by [./assets/qa-officer-prompt.md](./assets/qa-officer-prompt.md), the agent calls two deterministic, read-only `GET` actions (`check-site-capa-threshold` and `generate-ntf-draft`)—the same tools exported through **`clinguard-mcp`**—capped at `<= 256 KB` rather than reasoning from memory. Backend policy computes the 30-day counts, SOP reference, and Safe-Harbor-verified **Note to File (NTF)** draft; the system prompt forbids overriding backend verdicts, inventing hashes/links, or echoing PHI. *(In Confluence, the byline popup queries Teamwork Graph strictly in your user context and falls back to direct Jira links automatically.)*
* **Why it is happening:**
  Regulated teams cannot accept hallucinated counts, fabricated SOP links, or leaked patient details from an AI assistant. Grounding both Rovo and external MCP agents in read-only deterministic tools turns compliance state into audit-ready plain English safely.

### Reset Demo Between Runs

* **What to do & observe:**
  1. In **`ClinGuard Clinical Compliance → Interactive Demo: Guided Walkthrough`**, click **`Reset Demo`** in the top-right header.
  2. In the **`Confirm Reset Demo`** modal, keep the demo tickets, locks, and Part 11 ledger cleanup checkbox selected and click **`Confirm Reset Demo`**.
     * **Observe:** A **`Demo Reset Complete`** confirmation in the unified outcome banner showing restored baseline records and cleaned Jira keys—while preserving your **Approval Codes (Sign-Off PINs)**, **Team Role Allowlists**, active connector binding, and **Linked Procedure Docs (SOPs)**.
* **What is happening:**
  Executes a deterministic cross-store reset in safe order—deletes demo Jira `Major CAPA` (`clinguard-capa`) and `EHR Build Change` (`clinguard-ehr-change`) tickets, clears `clinguard-quarantined` locks and anchor holds/`Blocks` links, restores the 2 baseline `Site-014` records and `EPIC-REL-402` baseline, refreshes Teamwork Graph objects tagged `source: 'clinguard-sim'`, deletes operational SQL rows (`digest_feed`, `scrub_audit_log`, `deviation_events`, and `part11_ledger` when checked), and only *after* cleanup dispatches baseline `escalation-queue` events so async workers cannot race against deletion.

---

## Additional Scenarios

These three independent tracks live inside the collapsed-by-default **`ClinGuard Clinical Compliance → Interactive Demo: Guided Walkthrough → Additional Scenarios`** drawer (`3 tracks`). They showcase secondary regulatory gates, failure modes, and architectural boundaries beyond the Core Walkthrough.

### Track 1 — Hospital EHR Release Gates & Non-Auto-Clearing Staging Freeze (`EPIC-REL-402`)

1. **Scenario overview:**
   Demonstrates how ClinGuard tracks non-production hospital software checks (`TST` and `SUP`) for change `EPIC-REL-402`, escalates staging failures into a blocking `24h` **`Major CAPA`**, keeps production release frozen even after a later green `SUP` pass run, and projects a stripped-down read-only status into the JSM portal.
2. **Why it matters:**
   In Hospital IT, a flaky staging test passing on retry does **not** prove the underlying defect was investigated. Allowing a green re-run to silently lift a release hold hides root causes and breaks change-control traceability. Conversely, internal QA investigations and Quarantine details should not leak onto an external-facing JSM request portal.
3. **Starting context:**
   * ClinGuard installed and initialized (baseline includes passing `EHR-VAL-402-001` for `TST → SUP` on `EPIC-REL-402`).
   * **Optional JSM Portal check:** If your site uses JSM, bind **`Target EHR Change Ticket (Jira / JSM)`** to an existing JSM request key via **`Save Ticket Key`** before starting. If left at placeholder `CLIN-EHR-402`, running any of the four checks automatically creates a real Jira **`EHR Build Change`** ticket in your configured target project.
4. **Step-by-step walkthrough & what to observe:**
   1. Expand **`Interactive Demo: Guided Walkthrough → Additional Scenarios`**.
   2. Under **`1. EHR Release Checks (Non-Production Gates)`**, click **`Run TST Failure`** (**`STEP 1 OF 4`**). Open the linked **`EHR Build Change`** ticket (via the **`Open <KEY>`** link in the **Target EHR Change Ticket** strip or the outcome banner, and optionally the JSM portal request) to inspect the warning state.
      * **Observe:** `tst-failed` label on the change ticket and **`Test Warning (TST Failed)`** in the portal (`Test Check (TST): Failed`), with **no** **`Major CAPA`** created.
   3. Click **`Run SUP Failure`** (**`STEP 2 OF 4`**). Open the newly created `24h` **`Major CAPA`** ticket (`SOP-EHR-02 v1.4`) and note the `Blocks` link to the linked change ticket.
      * **Observe:** A single `24h` **`Major CAPA`** linked to `SOP-EHR-02 v1.4`, `promotion-blocked` label, `Blocks` link, and **`Blocked (Promotion Blocked)`** in the portal (`Staging Check (SUP): Failed`).
   4. Click **`Run SUP Pass`** (**`STEP 3 OF 4`**). Return to the linked change ticket (and JSM portal view, if configured).
      * **Observe:** `Staging Check (SUP)` updates to **`Passed`**, yet **`Blocked (Promotion Blocked)`** remains active with guidance explaining that release stays blocked until `CAPA Closed` is signed—and **no** internal CAPA key appears in the JSM portal.
   5. Open the blocking **`Major CAPA`**, complete **`Sign Step 1: Reviewed`** and **`Sign Step 2: Approved & Closed`** with your Approval Code.
      * **Observe:** `promotion-blocked` clears and the change ticket advances to **`Awaiting Approval (Part 11 Sign-Off)`**.
   6. Click **`Run TST Pass`** (**`STEP 4 OF 4`**) if `tst-failed` is still active from step 2, then return to the linked **`EHR Build Change`** ticket and complete **`Sign Step 1: Reviewed`** and **`Sign Step 2: Approved for Prod Release`**. *(The UI cards highlight the next recommended check using simulator check telemetry; they do not track whether the `SUP` `Major CAPA` has been closed in Jira.)*
      * **Observe:** After **`Run TST Pass`**, `tst-failed` label and `clinguard.ehrGate.tstFailed` clear, `Test Check (TST)` updates to **`Passed`**, and an **`EHR_VALIDATION_CLEARED`** (`System Check Passed`) alert is emitted if a prior `TST` failure was active—without lifting any active `SUP` `promotion-blocked` hold. After signing on the **`EHR Build Change`** ticket, it advances to **`Approved for Production (Prod EHR)`**.
5. **What's happening behind the scenes:**
   * `evaluateEhrValidationGate()` in [./src/escalation/escalationPolicy.ts](./src/escalation/escalationPolicy.ts) applies asymmetric rules: `TST` toggles only the `tst-failed` label and `clinguard.ehrGate.tstFailed` flag without opening a CAPA (`Run TST Failure` sets it; `Run TST Pass` triggers `CLEAR_TST_FAILED` to clear it), whereas `SUP FAILED` opens at most **one** active `24h` **`Major CAPA`** per `changeId` (`ehr:EPIC-REL-402`), attaches a `Blocks` issue link, and stamps `promotion-blocked`.
   * Running **`Run SUP Pass`** while an active `SUP` CAPA remains open returns `RECORD_SUP_PASSED_HOLD_ACTIVE`: it updates `supStatus` telemetry to `PASSED`, **never** removes `promotion-blocked`.
   * In [./src/part11/signingPolicy.ts](./src/part11/signingPolicy.ts) (Gate 4: `EHR_VALIDATION_GATE_ACTIVE`), **`Approved for Prod EHR`** is blocked whenever **either** `tst-failed` or `promotion-blocked` is active—even if a user previously signed `Reviewed`. Once the `SUP` CAPA receives `CAPA Closed`, `part11LedgerConsumer` clears `promotion-blocked` and invalidates any pre-closure signatures from the prior release cycle (`latestSupCapaClosedSeqNo`), forcing a fresh `Reviewed` + **`Approved for Prod Release`**.
   * On the JSM portal, [./src/resolvers/portalViewModel.ts](./src/resolvers/portalViewModel.ts) returns a closed `PortalReleaseStatusDto` enforcing strict precedence (`PROMOTION_BLOCKED` > `TST_FAILED` > `APPROVED_FOR_PROD_EHR` > `AWAITING_PROD_SIGNOFF`), deliberately stripping internal `activeSupCapaKey`, raw labels, Quarantine logs, and Rovo controls.
6. **Expected outcome:**
   You should understand ClinGuard's asymmetric safety-latch design: non-prod warnings flag release eligibility without spamming CAPAs, staging failures require formal `CAPA Closed` sign-off that a green re-run cannot bypass, and customer-facing portal status stays strictly separated from internal QA data.

### Track 2 — Immediate Ethics-Board Escalation (`IRB-Reportable Deviation`)

1. **Scenario overview:**
   Demonstrates severity-based routing: injecting a single **`IRB-Reportable Deviation`** (`INFORMED_CONSENT_MISSING`) bypasses the **`3-in-30`** counter and opens an immediate `24h` **`Major CAPA`** linked to `SOP-IRB-01 v2.0`.
2. **Why it matters:**
   Volume-based thresholds work well for routine low-risk mistakes (late visits, delayed lab shipments), but waiting for *three* ethics or consent failures before escalating is unacceptable for patient safety and regulatory reporting.
3. **Starting context:**
   * Works immediately from a clean baseline or after **`Reset Demo`**. Prior **`Minor Deviation`** counts for `Site-014` do not matter—even with zero unescalated minor events in the 30-day window, the IRB rule fires immediately.
4. **Step-by-step walkthrough & what to observe:**
   1. Expand **`Interactive Demo: Guided Walkthrough → Additional Scenarios`**.
   2. Under **`2. Immediate Critical Escalation`**, click **`Trigger IRB-Reportable Deviation`**.
   3. Wait briefly for the live alert in the unified outcome banner or refresh **`Action Queue → Compliance Alerts`**.
      * **Observe:** A **`ClinGuard Alert: Investigation Opened`** banner/row displaying `IRB-Reportable Deviation`, **`Procedure SOP-IRB-01 v2.0`**, and `Immediate IRB CAPA review due in 24h`.
   4. Open the created **`Major CAPA`** ticket and inspect its **`Linked Trial & Policy Records`** section and **`ClinGuard Safety & Sign-Off`** panel.
      * **Observe:** A dedicated **`Major CAPA`** separate from any **`3-in-30`** CAPA, linked to `SOP-IRB-01 v2.0` (visible under **`Linked Trial & Policy Records`**).
   5. *(Optional)* Click **`Trigger IRB-Reportable Deviation`** again.
      * **Observe:** The sequence suffix increments (`-002`) and opens a separate per-event IRB CAPA instead of merging into the first one.
5. **What's happening behind the scenes:**
   * `createIrbReportablePresetRecord()` creates an `EDC-2026-IRB-###` record (`severity: 'IRB_REPORTABLE'`, `deviationCategory: 'INFORMED_CONSENT_MISSING'`).
   * Inside `evaluateDeviationEscalation()` ([./src/escalation/escalationPolicy.ts](./src/escalation/escalationPolicy.ts)), the `IRB_REPORTABLE` branch runs *before* the `3-in-30` threshold check, deriving an idempotent per-record escalation key (`irb:EDC:EDC-2026-IRB-###`) rather than a shared site key (`trial:ONC-302:site:Site-014`).
   * It resolves the governing SOP dynamically by normalized category (`INFORMED_CONSENT_MISSING` → `SOP-IRB-01 v2.0`), sets `slaHours = 24` (vs. `72h` for `3-in-30` minor escalations), attaches the Confluence Remote Link, and emits a `CAPA_TRIGGERED` **Zero-PHI Clinical Digest**. *(If a Jira issue is later upgraded from Minor to IRB-Reportable, `escalationConsumer` evaluates IRB first so it still gets its own dedicated `24h` CAPA.)*
6. **Expected outcome:**
   You should see how deterministic policy routing separates volume-based pattern detection (`72h`, shared per-site CAPA) from critical safety/ethics failures (`24h`, immediate dedicated per-event CAPA), with category-driven SOP mapping and idempotent queue keys preventing duplicate retries.

### Track 3 — Front-Door Privacy Rejection (`Pre-Sync Privacy Block`)

1. **Scenario overview:**
   Demonstrates the **fail-closed ingestion boundary**: a synthetic external EDC payload containing `MRN-88421` and `DOB: 1984-07-19` is intercepted and dropped *before* entering Teamwork Graph or `@forge/sql` `deviation_events`, while recording a redacted **`Blocked Before Sync`** audit entry and emitting a `QA_ONLY` alert.
2. **Why it matters:**
   Contrast this with Core Walkthrough Step 2 (which protects against PHI pasted *after* data is already in Jira): external data feeds should never contaminate downstream search indexes, Teamwork Graph objects, or compliance tables in the first place.
3. **Starting context:**
   * ClinGuard installed and initialized. Your account must hold QA Reviewer access (granted by default when Role Allowlists are blank) to view **`Patient-Data Lock Log (Privacy Audit)`** and `QA_ONLY` alerts.
4. **Step-by-step walkthrough & what to observe:**
   1. Expand **`Interactive Demo: Guided Walkthrough → Additional Scenarios`**.
   2. Under **`3. Pre-Sync Privacy Blocking`**, click **`Test Pre-Sync Privacy Block`**.
      * **Observe:** An immediate **`Blocked Before Sync: Sample Patient Data Caught`** banner below the Core Walkthrough listing `Audit ID`, `Where Found` (`rawNote`), detected categories (`Medical Record Number (MRN)`, `Specific Date / DOB`), a redacted preview with raw values masked out, and where to inspect the row.
   3. Open **`Action Queue → Patient-Data Lock Log (Privacy Audit)`** and click the **`Blocked Before Sync`** filter button.
      * **Observe:** A new row with source **`Pre-Sync Data Feed`**.
   4. Open **`Data, SOPs & Integrations → Synced Trial & Clinic Records`**.
      * **Observe:** `EDC-PHI-LEAK-TEST` is completely absent from **`Synced Trial & Clinic Records`**, Teamwork Graph, and `deviation_events` (and no Jira ticket or CAPA is created).
5. **What's happening behind the scenes:**
   * `ingestSimulatorBatch()` ([./src/simulator/ingestionPipeline.ts](./src/simulator/ingestionPipeline.ts)) runs `partitionCleanRecords()` and the 18-identifier HIPAA Safe-Harbor scrubber (`scrubFields()`) on every clinical, EHR, and summary payload **before** Teamwork Graph URLs are constructed (ensuring locator URLs never mask or collide with `HIPAA_14_URL` checks) and before `graph.setObjects()` or `escalation-queue` dispatch occurs.
   * When `scrubResult.clean === false`, `recordPreIngestionQuarantine()` drops the record from the clean batch, writes only a SHA-256 fingerprint, matched rule IDs, and a redacted excerpt to `scrub_audit_log` (`source_surface = 'CONNECTOR_INGEST'`, `status = 'REJECTED_PRE_INGEST'`), and emits a `QA_ONLY` **`QUARANTINE_RAISED`** digest. Raw MRN/DOB values never leave the ingestion gate.
6. **Expected outcome:**
   You should understand ClinGuard's two-layer HIPAA Safe-Harbor defense: **pre-ingestion rejection** prevents dirty external records from ever persisting (this scenario), while **in-place Jira Quarantine** catches and locks human-pasted PHI inside live tickets (Core Walkthrough Step 2).

---

## Supporting Controls

These controls support administration, auditing, role enforcement, diagnostics, and manual onboarding across ClinGuard's UI surfaces.

### `Action Queue` (Alerts & Privacy Audit)

Located at **`ClinGuard Clinical Compliance → Action Queue`**. Use it to monitor live and historical Zero-PHI events without relying on blank HIPAA-safe emails.

* **`Compliance Alerts`:** Displays up to 50 recent `digest_feed` entries with clickable Jira ticket links and plain-English summaries. Filter with **`All`**, **`General Alerts`**, or **`Privacy Lock Alerts (QA Only)`** (the QA filter appears only when you are authorized as a QA Reviewer).
* **`Patient-Data Lock Log (Privacy Audit)`:** QA-gated, redacted `scrub_audit_log` table—raw PHI is never stored. Filter by **`All`**, **`Locked`** (`ACTIVE`), **`Unlocked`** (`CLEARED`), or **`Blocked Before Sync`** (`REJECTED_PRE_INGEST`). Use this when investigating Step 2 locks, Scenario 3 rejections, or verifying who unlocked a ticket and when.

### `Settings` (Project, SoD Mode, Roles & PIN Admin)

Located at **`ClinGuard Clinical Compliance → Settings`**. Use it to configure site-wide governance rules and evaluate production authorization behavior.

* **`Target Jira Project`:** Shows the auto-detected or saved project key (`CLIN` when accessible, otherwise the first accessible project) where **`Major CAPA`** and provisioned **`EHR Build Change`** tickets are created. Select from the dropdown or enter a project key and click **`Save Target Project`**.
* **`Approval Mode (21 CFR Part 11 Segregation of Duties)`:**
  * **`Single-User Demo Mode (Allows Self-Approval)`** *(default)*: Lets one account sign both Step 1 (`Reviewed`) and final approval (`CAPA Closed` / `Approved for Prod EHR`), recording `sod_override = 1` (`Demo Override`) in `part11_ledger`.
  * **`Strict Two-Person Approval (21 CFR Part 11 SoD)`:** Turn the toggle off to enforce production dual-signer rules (`signingPolicy.ts` Gate 6)—the `Reviewed` signer cannot perform final approval, and the Jira issue reporter cannot execute final approval or `Quarantine Cleared`. Any historical demo overrides remain flagged on the issue panel.
* **`Team Role Allowlists (Optional)`:** Comma-separated Jira Account IDs, group names, or group IDs for **`CRC / Analyst`**, **`QA Reviewer`**, and **`PI / Change Lead`**. Leave blank to fall back to standard Jira Edit Issues and Project Admin permissions; populate them when testing role-gated `Patient-Data Lock Log` access or strict multi-user approvals.
* **`Reset User Approval Code`:** Clears a user's scrypt-hashed **Approval Code (Sign-Off PIN)** and 15-minute lockout counter by Jira Account ID without revealing their old code. Use when a signer forgets their PIN or gets locked out after 5 consecutive failed attempts.

### `Teamwork Graph Query Keys (Optional)`, `Rovo MCP Tool Access (Read-Only)` & `Sync Health & Diagnostics`

Located as three separate collapsed-by-default cards under **`ClinGuard Clinical Compliance → Data, SOPs & Integrations`**:

* **`Teamwork Graph Query Keys (Optional)`:** Lets admins paste registered Teamwork Graph Query Builder UUIDs for **`Issue Traceability Query Key (Jira Issue Panel)`** and **`SOP Linked CAPAs Query Key (Confluence SOP Byline)`** without redeploying. Leave blank to use built-in defaults (`clinguard-issue-traceability-v1`, `clinguard-sop-linked-capas-v1`) with automatic Jira/SOP REST fallback.
* **`Rovo MCP Tool Access (Read-Only)`:** Displays the read-only **`clinguard-mcp`** server summary (`Tag: cguard`, `4 Read-Only GET Tools`, `Zero-PHI · <= 256 KB`) and tool catalog mirroring **`@ClinGuard QA Officer`**.
* **`Sync Health & Diagnostics`:** Reports active `Connection ID`, `Sandbox Profile (sandboxMode)`, `Target EHR Change Ticket (configured in Additional Scenarios)`, `Root Task UUID (rootTaskId)`, `TaskInfo Completion Status` (`COMPLETED` / `PENDING` / `NO_TASK_INFO`), **`graph.setObjects Accepted / Rejected`** counts, `Last Sync Run (UTC)`, `Events Enqueued to escalation-queue`, and any rejected object error details. Also surfaces a notice when `@forge/realtime` falls back to polling.

### `1-Click Existing Issue Onboarding` (`Track with ClinGuard`)

Located on any untracked Jira issue inside **`ClinGuard Safety & Sign-Off`**. Use it when enrolling an existing standard Jira ticket (e.g., `Task` or `Bug`) into ClinGuard governance without creating a new issue type.

* Choose **`Investigation (Major CAPA)`** *(default — root-cause investigation and `Approved & Closed` sign-off)* or **`System Change (EHR Build Change)`** *(release checks and `Approved for Prod Release` sign-off)* and click **`Track with ClinGuard`** to stamp the canonical role metadata and enable the approval workflow, Patient-Data Lock recovery, and tamper-proof audit history.

### `EHR Portal Anchoring Controls`

Located inside **`Interactive Demo: Guided Walkthrough → Additional Scenarios → 1. EHR Release Checks (Non-Production Gates)`** under **`Target EHR Change Ticket (Jira / JSM)`**. Use **`Save Ticket Key`** to bind `EPIC-REL-402` checks to an existing Jira/JSM issue key, or **`Create EHR Change Ticket`** to auto-create a Jira change ticket in the target project. Once linked, the strip shows a `Linked` lozenge and clickable **`Open <KEY>`** link. See [Track 1 — Hospital EHR Release Gates & Non-Auto-Clearing Staging Freeze (`EPIC-REL-402`)](#track-1--hospital-ehr-release-gates--non-auto-clearing-staging-freeze-epic-rel-402) for full walkthrough details.

### `Demo Reset Control`

See [Reset Demo Between Runs](#reset-demo-between-runs) in the Core Walkthrough section for the full reset sequence and exact list of cleared vs. preserved stores.

---

## Teamwork Graph Integration (Bonus Target)

ClinGuard uses Atlassian **Teamwork Graph** as its **de-identified cross-system traceability layer** connecting external clinical/EHR feeds, Jira investigations, and Confluence SOP procedure docs—while keeping background rule evaluation strictly on Jira-anchored `@forge/sql` per [ADR-0003](./docs/adr/0003-jira-anchored-storage-partitioning.md).

```mermaid
flowchart LR
  KVS["Mock EDC/EHR Feed (@forge/kvs)"] --> SCRUB["Safe-Harbor Gate (18 Identifiers)"]
  SCRUB -- "Rejected (no PHI stored)" --> AUDIT["scrub_audit_log + QA_ONLY Alert"]
  SCRUB -- "Clean + .invalid URL" --> GRAPH["graph.setObjects() (Teamwork Graph)"]
  SCRUB -- "Clean event" --> QUEUE["escalation-queue (@forge/events)"]
  QUEUE --> SQL["Jira @forge/sql (deviation_events)"]
  SQL --> CAPA["Major CAPA / EHR Hold + SOP Link"]
  GRAPH --> TWGQ["requestTeamworkGraph() (asUser, customQuery)"]
  CAPA --> REST["Jira / Confluence REST Fallback"]
  TWGQ --> UI["Jira Issue Panel & Confluence SOP Byline"]
  REST --> UI
```

### 1. Connector Lifecycle & Safe-Harbor-First Ingestion (`graph:connector`)

Registered as `clinguard-edc-connector` (**ClinGuard EDC & EHR Sandbox**) in [./manifest.yml](./manifest.yml) with `syncFidelity: mirror`, `replicatesPermissions: false`, and `supportsIncrementalSync: false`:

* **Lifecycle handlers ([./src/handlers/connector.ts](./src/handlers/connector.ts)):** Implements `validateConnection` (read-only `@forge/kvs` check), `onConnectionChange` (`CREATED` / `UPDATED` / `DELETED`, scheduling daily full-mirror sync via `graph.scheduleOrUpdateTask`), and idempotent `taskRunner` completion reporting (`graph.updateTaskStatus` using SDK failure reason enums).
* **Pre-URL scrubbing ([./src/simulator/ingestionPipeline.ts](./src/simulator/ingestionPipeline.ts)):** Every external record passes the 18-identifier HIPAA Safe-Harbor scrubber **before** synthetic `https://clinguard-sim.invalid/sim/...` locator URLs are built (so locator URLs never mask `HIPAA_14_URL` checks) and before `graph.setObjects()` runs in chunks of 100 tagged `source: 'clinguard-sim'` for clean reset via `graph.deleteObjectsByProperties()`.

| Source Record | Teamwork Graph Type | Schema | Mapping Highlights |
| :--- | :--- | :--- | :--- |
| **`Deviation Event`** (`EDC-*`) | `atlassian:work-item` | `2.0` | `subtype: 'ISSUE'`, `team: '<trialId>/<siteCode>'`, `status: 'Logged'` or `'IRB Review'`, `ATLASSIAN_WORKSPACE` access control |
| **`EHR Build Validation`** (`EHR-VAL-*`) | `atlassian:work-item` | `2.0` | `subtype: 'TASK'`, `team: '<anchorChangeKey>'`, `status: '<TST|SUP> <PASSED|FAILED>'`, `ATLASSIAN_WORKSPACE` access control |
| **`External Clinical Summary`** (`SUM-*`) | `atlassian:document` | `1.0` | `type.category: 'DOCUMENT'`, de-identified `text/plain` content, `ATLASSIAN_WORKSPACE` access control |

*(Full mappers live in [./src/simulator/teamworkGraphMapper.ts](./src/simulator/teamworkGraphMapper.ts).)*

### 2. User-Context Persisted `customQuery` Layer

[./src/graph/teamworkGraphClient.ts](./src/graph/teamworkGraphClient.ts) queries Teamwork Graph strictly inside interactive user sessions (`api.asUser().requestTeamworkGraph()`), enforces `first <= 25` cursor pagination, supports environment-specific UUID `queryKey` overrides via KVS (`config:twg-query-keys`), and **blocks raw `cypherQuery` strings at runtime**:

| Profile | Default `queryKey` | `queryParams` Passed | GraphQL Node Types Fetched | UI Consumer |
| :--- | :--- | :--- | :--- | :--- |
| **`ISSUE_TRACEABILITY`** | `clinguard-issue-traceability-v1` | `issueKey`, `issueId`, `issueAri` | `ExternalWorkItem`, `ExternalDocument`, `JiraWorkItem`, `ConfluencePage` | **`ClinGuard Safety & Sign-Off`** → **`Linked Trial & Policy Records`** |
| **`SOP_LINKED_CAPAS`** | `clinguard-sop-linked-capas-v1` | `pageId`, `pageAri`, optional `sopCode` | `JiraWorkItem`, `ConfluencePage` | **`Procedure Doc Status (Controlled SOP)`** → **`Linked Investigations (Major CAPA)`** |

### 3. Honest Hybrid Architecture & REST Fallback

* **Why `@forge/sql` runs background escalations:** `requestTeamworkGraph()` is unsupported in app context (`asApp()`), so async `@forge/events` workers read Jira-anchored `deviation_events` for deterministic `3-in-30`, `IRB-Reportable`, and `SUP` gate decisions.
* **Why REST fallback stays active:** On the Jira Issue Panel and Confluence SOP Byline, ClinGuard merges user-context Jira/Confluence Remote Links whenever custom persisted UUID `queryKey`s are not registered or graph indexing lags behind a freshly created ticket. The **`Source`** / **`Link Source`** badge always reports honestly: **`Teamwork Graph`** for graph-returned nodes vs. **`Jira Link`** for REST fallback rows.
* **No silent fabrication:** Rovo/MCP tools (`./src/rovo/`) read deterministic SQL/Jira/KVS state directly rather than calling `requestTeamworkGraph()`.

### 4. Quick Verification for Evaluators

1. Open **Atlassian Administration → Apps → Sites → _your site_ → Connected apps**, select your installed ClinGuard app → **View app details** → **Connections**, click **Connect** on **ClinGuard EDC & EHR Sandbox**, assign a connector nickname, enter any non-empty **Sandbox Profile** (e.g., `clinical-ehr-demo`), and save.
2. Open **`ClinGuard Clinical Compliance → Data, SOPs & Integrations`** and click **`Sync Baseline Records`**.
3. Confirm the compact **`Graph Sync: <N> accepted`** lozenge next to **`Synced Trial & Clinic Records`**.
4. Expand **`Sync Health & Diagnostics`** to inspect **`TaskInfo Completion Status`** (`COMPLETED`) and **`graph.setObjects Accepted / Rejected`**, and optionally expand **`Teamwork Graph Query Keys (Optional)`** to paste registered Teamwork Graph Query Builder UUIDs to light up live **`Source: Teamwork Graph`** rows without redeploying.
5. Run [Track 3 — Front-Door Privacy Rejection (`Pre-Sync Privacy Block`)](#track-3--front-door-privacy-rejection-pre-sync-privacy-block) to verify dirty PHI payloads are rejected *before* reaching Teamwork Graph.

---

## Rovo MCP Integration (Bonus Target)

ClinGuard exposes its deterministic compliance checks through Atlassian's **Model Context Protocol (MCP)** server using the Forge **`rovo:mcp`** module (`clinguard-mcp`, app discovery tag **`cguard`**) in [./manifest.yml](./manifest.yml). External MCP-compatible agents and other Rovo agents get the exact same read-only (`actionVerb: GET`), Safe-Harbor-gated tool surface as **`@ClinGuard QA Officer`**—without any write access, raw PHI exposure, or external network egress.

```mermaid
flowchart LR
  CLIENT["Rovo Agent / External MCP Client"] --> MCP["rovo:mcp (clinguard-mcp, tag: cguard)"]
  MCP --> AUTH["User Auth (accountId + BROWSE_PROJECTS)"]
  AUTH --> SCRUB["Safe-Harbor & Quarantine Gate (Fail-Closed)"]
  SCRUB --> ACTIONS["4 Deterministic GET Actions (src/rovo/)"]
  ACTIONS --> STORES["@forge/sql · Jira REST (asUser) · @forge/kvs"]
  STORES --> ENV["Bounded Envelope (ok/code/data/error <= 256 KB)"]
  ENV --> CLIENT
```

### 1. Read-Only MCP Tools (`clinguard-mcp`)

| MCP Tool Key | Handler | Inputs | Authoritative Source & Purpose |
| :--- | :--- | :--- | :--- |
| **`classify-protocol-deviation`** | [./src/rovo/classifyDeviationAction.ts](./src/rovo/classifyDeviationAction.ts) | `issueKey?`, `deviationCategory?`, `deviationSummary?` | Deterministically classifies GCP deviations (`Minor` / `IRB-Reportable`) and EHR validation failures (`TST` / `SUP`) and returns the governing **Controlled SOP** and SLA (`24h` / `72h`). |
| **`check-site-capa-threshold`** | [./src/rovo/checkSiteThresholdAction.ts](./src/rovo/checkSiteThresholdAction.ts) | `trialId` *(required)*, `siteCode` *(required)*, `includeClosedCapas?` | Reads trailing 30-day `deviation_events` in `@forge/sql`, counts unescalated minors vs. the `3-in-30` limit, lists open/closed **Major CAPA** keys with live Jira status, and caps `recentEvents` at 10. |
| **`verify-part11-chain`** | [./src/rovo/verifyPart11ChainAction.ts](./src/rovo/verifyPart11ChainAction.ts) | `scope?` (`ISSUE` \| `GLOBAL`), `issueKey?` | Walks `part11_ledger` in `ORDER BY seq_no ASC` batches of 500 to verify SHA-256 chain integrity, `sodOverride` counts, and post-sign-off Jira field drift (ignores contextual `issueKey` when `scope` is `GLOBAL`). |
| **`generate-ntf-draft`** | [./src/rovo/generateNtfDraftAction.ts](./src/rovo/generateNtfDraftAction.ts) | `issueKey` *(or active context)*, `ntfPurpose?`, `additionalDeidentifiedContext?` | Composes a Safe-Harbor-verified **Note to File (NTF)** Markdown draft strictly from allowlisted metadata—never fetching free-text `summary`, `description`, or `comments`—with Remote Link or KVS **Controlled SOP** resolution. |

### 2. Fail-Closed Privacy & Response Envelope

Every tool shares [./src/rovo/rovoEnvelope.ts](./src/rovo/rovoEnvelope.ts) and returns a uniform `{ ok, code, data, error }` payload bounded to **`<= 256 KB` (`262,144` bytes)** UTF-8:

* **Per-user Jira authorization:** Rejects unauthenticated calls and enforces `BROWSE_PROJECTS` via `requireRovoAuthorizedUser` before reading `@forge/sql`, `@forge/kvs`, or Jira (`api.asUser()`).
* **Deterministic non-guessing error codes:**
  * `BLOCKED_PHI_DETECTED` — caller input, Jira payload, or rendered NTF draft tripped the 18-identifier HIPAA Safe-Harbor scrubber (returns only `matchedRuleIds` / `fieldLocations`, never raw PHI).
  * `BLOCKED_QUARANTINED` — target Jira issue is under **Patient-Data Lock**; caller must remediate and run **`Re-Scan & Unlock`** first.
  * `CLASSIFICATION_INDETERMINATE` — returns closed `validCategoryCodes` so AI agents never guess severity.
  * `UNAUTHORIZED` / `NOT_FOUND` / `INVALID_INPUT` — structured message + remediation guidance.

### 3. Open-Source Third-Party Agent Skill (`SKILL.md`)

ClinGuard includes a portable **[./SKILL.md](./SKILL.md)** following the open agent-skill format so teams can load ClinGuard's exact tool workflows, closed category codes, and anti-override safety rules directly into third-party MCP agents (matching the guidance in `rovo:mcp` hackathon submissions).

### 4. Quick Verification for Evaluators

Note: `rovo:mcp` is a Forge Preview module—run `forge.cmd eligibility` after deploying to confirm status. You can also view the read-only **`Rovo MCP Tool Access (Read-Only)`** summary card under **`ClinGuard Clinical Compliance → Data, SOPs & Integrations`**.

#### Option A — Test Inside Rovo Studio (No External Client Needed)

1. Open Jira and click **Ask Rovo** in the top menu.
2. Open the **agent selector → Create agent → skip to manual step**.
3. Under **Tools**, click **Add tools**, scroll to **Connected apps**, select **ClinGuard**, add the 4 tools (`Classify Protocol Deviation`, `Check Site CAPA Threshold`, `Verify Part 11 Chain`, `Generate NTF Draft`), name the agent, and click **Publish**.
4. Chat with your custom agent and run the sample prompts below *(optional: confirm execution in **Developer Console → Logs**)*.

#### Option B — Connect a Third-Party MCP Client (OAuth 2.1 Preview)

1. **Enable external MCP exposure (disabled by default per site):** Open **Atlassian Administration → Apps → Sites → _your site_ → Connected apps**, select **ClinGuard**, open its app details, and under **Tools** toggle **ON** the 4 tools.
2. **Add the remote MCP endpoint URL** (`https://mcp.atlassian.com/forge/<appId>` — UUID from `app.id` in [./manifest.yml](./manifest.yml)):

   ```text
   https://mcp.atlassian.com/forge/ae3fe0a4-0943-4d85-8542-ff96b81b0935
   ```

   For example, in **Claude Code**:

   ```powershell
   claude mcp add --transport http clinguard-mcp https://mcp.atlassian.com/forge/ae3fe0a4-0943-4d85-8542-ff96b81b0935
   ```

3. Run `/mcp` (or connect in your MCP client), complete the Atlassian **OAuth 2.1** consent screen for your installed site, and confirm all 4 tools appear.

#### Sample Checks (Option A or Option B)

* `check-site-capa-threshold`: `{ "trialId": "ONC-302", "siteCode": "Site-014" }` → returns `ok: true`, counts vs. `3-in-30`, open **Major CAPA** key, and linked **Controlled SOP**.
* `verify-part11-chain`: `{ "scope": "GLOBAL" }` → returns `ok: true` with `chainStatus` and `totalEntriesChecked`.
* `classify-protocol-deviation`: `{ "deviationCategory": "INFORMED_CONSENT_MISSING" }` → returns `ok: true`, `IRB-Reportable Deviation`, `immediateCapaRequired: true`, and `slaHours: 24`.
* **Fail-closed PHI guard:** call `classify-protocol-deviation` with `{ "deviationSummary": "Patient MRN-88421" }` → returns `ok: false`, `code: "BLOCKED_PHI_DETECTED"`, without echoing `MRN-88421`.

---

## Reference Appendix

### Canonical Domain Glossary

ClinGuard presents plain-English labels in the UI while preserving canonical regulatory domain concepts in backend code, `part11_ledger` snapshots, and [./GLOSSARY.md](./GLOSSARY.md):

| Canonical Term | Plain-English UI Equivalent & Meaning |
| :--- | :--- |
| **Deviation Event** vs. **Protocol Deviation** | External de-identified trial event (Graph + `deviation_events`) vs. manually tracked Jira compliance issue. |
| **Minor Deviation** vs. **IRB-Reportable Deviation** | Routine mistake (`3-in-30` threshold) vs. critical safety/consent failure (immediate `24h` **Major CAPA**). |
| **Major CAPA** | Formal investigation ticket (`72h` or `24h` SLA) requiring **Electronic Signature** closure (`CAPA Closed`). |
| **Controlled SOP** & **Note to File (NTF)** | Versioned Confluence procedure doc (**Linked Procedure Doc**) and Safe-Harbor explanation memo. |
| **EHR Build Validation** & **EHR Build Change** | `Test Check (TST)` / `Staging Check (SUP)` runs gating an EHR system change (`Approved for Prod Release` / `Approved for Production (Prod EHR)`, recorded as `Approved for Prod EHR`). |
| **Quarantine** & **Zero-PHI Clinical Digest** | **Patient-Data Lock (HIPAA Safe-Harbor)** isolation and allowlist-only in-app compliance alerts. |
| **Electronic Signature**, **Sign-Off PIN**, & **SoD** | SHA-256 hash-chained approval via **Approval Code (Sign-Off PIN)** under **Strict Two-Person Approval** or **Single-User Demo Mode**. |

### Architecture Decision Records (ADRs) & Project Layout

* [0001: Serialize Part 11 Ledger Appends via `@forge/events` Over `@forge/sql`](./docs/adr/0001-serialized-sql-part11-ledger.md)
* [0002: Deliver Parallel Zero-PHI Clinical Digests via `@forge/realtime`](./docs/adr/0002-parallel-zero-phi-realtime-digests.md)
* [0003: Anchor Storage in Jira `@forge/sql` with `@forge/kvs` Virtual Source and User-Context Teamwork Graph](./docs/adr/0003-jira-anchored-storage-partitioning.md)
* [0004: Standardize All Five UI Surfaces on Pure UI Kit (`@forge/react` v10+)](./docs/adr/0004-pure-ui-kit-all-surfaces.md)

```text
clinguard/
├── manifest.yml                 # Forge runtime (nodejs24.x, 512MB, arm64), scopes, connector, Rovo/MCP, queues, 5 UI surfaces
├── SKILL.md                     # Portable third-party MCP agent skill for clinguard-mcp (tag: cguard)
├── package.json                 # Scripts (typecheck, test, lint) & Forge dependencies
├── assets/                      # SVG icons & static anti-override Rovo prompt (qa-officer-prompt.md)
├── src/
│   ├── index.ts                 # Barrel exporting all 18 manifest.yml function handlers
│   ├── auth/                    # Role allowlists, Jira permission checks, QA Reviewer gating
│   ├── db/                      # Lazy appInit, TiDB DDL migrations, SQL client & repositories
│   ├── digests/                 # Closed-DTO Zero-PHI digest builder, realtime publisher & view model
│   ├── escalation/              # 3-in-30 & EHR gate policies, Jira escalation client, SLA monitor, Confluence SOP auto-setup, SOP/project store
│   ├── frontend/                # 5 pure UI Kit (render: native) JSX surfaces
│   ├── graph/                   # User-context Teamwork Graph client, Jira traceability & view model
│   ├── handlers/                # Connector lifecycle, triggers, escalation consumer & single-writer ledger consumer
│   ├── part11/                  # SHA-256 ledger crypto, signing policy, Sign-Off PIN scrypt store, chain verifier & view model
│   ├── privacy/                 # 18-identifier HIPAA Safe-Harbor scrubber, Quarantine client & view model
│   ├── resolvers/               # Isolated @forge/resolver backends for all 5 UI surfaces
│   ├── rovo/                    # Deterministic Rovo/MCP domain logic, 256 KB envelope & 4 GET action handlers
│   └── simulator/               # @forge/kvs Mock EDC/EHR Virtual Source, ingestion pipeline & baseline reset
└── tests/
    ├── harness/forgeMocks.ts    # Stateful in-memory Forge SDK mock harness
    ├── unit/                    # Pure domain, policy, scrubber, SQL, view-model, UI guard & manifest tests
    └── integration/             # End-to-end & multi-store integration tests across all Forge handlers
```

### Build, Test & Lint Commands

Run from the `clinguard` app directory (Windows PowerShell `.cmd` shims):

```powershell
npm.cmd run typecheck   # tsc --noEmit
npm.cmd test            # tsc --noEmit && vitest run (offline via ./tests/harness/forgeMocks.ts)
forge.cmd lint          # run outside sandbox with Forge CLI access to the registered app
forge.cmd eligibility   # verify Runs on Atlassian status after deploy
```

### Zero-Egress Platform Boundaries

* **Zero External Network Egress & Least-Privilege Scopes:** `permissions.external` is omitted in [./manifest.yml](./manifest.yml); all simulated clinical/EHR records live in Forge `@forge/kvs`. Confluence remains optional (`compatibility.confluence.required: false`), and auto-setup adds only granular `read:space:confluence` and `write:page:confluence` scopes (no `write:space:confluence`, no classic Confluence scopes).
* **Technical Controls, Not Legal Certification:** ClinGuard provides technical safeguards alongside an organization's Atlassian Cloud **BAA**; software alone does not constitute formal FDA validation or legal certification.
* **Why Native Emails Stay Blank:** Forge `trigger` handlers execute post-commit and cannot alter Jira's outbound notification emails, so ClinGuard keeps HIPAA-safe emails active and delivers Zero-PHI alerts in-app via `@forge/realtime` and **`Action Queue`**.
* **Preview Modules & Single-Writer Queue:** `@forge/sql` (TiDB) and `rovo:mcp` are Forge Preview modules—run `forge.cmd eligibility` after deploying to confirm *Runs on Atlassian* status. Because `@forge/sql` lacks multi-statement transactions, `part11_ledger` writes serialize on `part11-ledger-queue` (`concurrency.limit: 1`).
* **User-Context Graph Queries & Fallback:** `requestTeamworkGraph()` requires an active user session (`asUser()`), so background escalations read Jira-anchored `@forge/sql` (`deviation_events`). Interactive panels cap graph queries at `first <= 25` and fall back automatically to direct Jira/SOP REST links when custom persisted Cypher `queryKey`s are not configured under **`Teamwork Graph Query Keys (Optional)`**.

---

## Project Context, Synthetic Data & Production Readiness

*(Core clinical, privacy, and Atlassian terms—such as `HIPAA`, `PHI`, `BAA`, `EDC`, `EHR`, `SOP`, `MRN`, `DOB`, `IRB`, `SLA`, `MCP`, `SoD`, `JSM`, `TST`/`SUP`/`PROD`, `SHA-256`, and `21 CFR Part 11`—are defined earlier in [Plain-English Guide to Technical Terms](#plain-english-guide-to-technical-terms). Less common acronyms introduced below are expanded on first use or listed in the collapsible quick reference at the end of this section.)*

### Hackathon Context & Scope

ClinGuard was built for **Atlassian Codegeist 2026** (*Apps for Specialized Industries*, alongside the **Teamwork Graph**, **Rovo Agent**, and **Rovo MCP** bonus targets). The goal was to deliver a complete, end-to-end compliance workflow that evaluators can install and run in minutes with zero external services, while still exercising real engineering primitives rather than mocked UI screens. That shaped what made it into the repository: deterministic escalation policies, a real 19-rule Safe-Harbor scrubber, live Jira quarantine mechanics, a serialized SHA-256 `@forge/sql` ledger, `scrypt`-hashed approval codes, Teamwork Graph ingestion and query clients, Rovo/MCP read-only tools, and an offline integration harness ([./tests/harness/forgeMocks.ts](./tests/harness/forgeMocks.ts)).

To stay deployable inside a single zero-egress Forge app and approachable for a short evaluation window, several real-world enterprise layers were intentionally simplified or left out. Rather than shipping external connectors to live clinical or hospital IT systems, requiring pre-configured Jira custom issue types and security schemes, or asking evaluators to switch between two Jira user accounts, the app defaults to standard issue-type fallbacks, optional Confluence/Teamwork Graph setup, and **Single-User Demo Mode** (while keeping the strict two-person **Segregation of Duties** path implemented and toggleable). Capabilities such as live external single sign-on step-up authentication, binary attachment scanning, regulatory agency export packages, and multi-site portfolio reporting sit outside the hackathon scope.

### Key Assumptions

Several deliberate assumptions let ClinGuard stay self-contained inside Atlassian Cloud without misrepresenting how regulated software behaves. First, the design assumes the host organization already operates under an Atlassian Cloud **Business Associate Agreement (BAA)** with HIPAA-safe notification emails turned on; ClinGuard complements that baseline rather than attempting to replace Atlassian's platform security or email pipeline. Second, it assumes Jira is always present while JSM, Confluence, and Teamwork Graph connector registration are optional (`compatibility.confluence.required: false` in [./manifest.yml](./manifest.yml)), which is why every cross-product workflow degrades gracefully to Jira REST links and `@forge/sql` when optional modules are absent or unconfigured.

On the operational side, ClinGuard assumes that clinical and EHR source records arriving over integration feeds use stable external identifiers (`recordId`, `validationId`, `docId`), consistent `UPPER_SNAKE_CASE` deviation categories, and de-identified tokens (`ONC-302`, `Site-014`, `SUBJ-014-*`) rather than free-form EHR exports. It also assumes that an installation's approval volume fits comfortably behind a single-writer `@forge/events` ledger queue (`limit: 1`) and that internal compliance roles map cleanly onto three groups (**Clinical Research Coordinator (CRC) / Analyst**, **Quality Assurance (QA) Reviewer**, and **Principal Investigator (PI) / Change Lead**)—with default Jira permission fallbacks when explicit allowlists are left empty so first-time evaluation never stalls on access configuration.

### Synthetic Data — Why & How

ClinGuard uses 100% synthetic data because connecting a hackathon submission to real EDC platforms, hospital EHR systems, or patient charts would be legally impermissible, unsafe for public evaluation, and incompatible with our strict zero-egress posture (no `permissions.external` block). Equally important, external test servers create deployment fragility and authentication friction for judges trying to reproduce a workflow across fresh Jira sites. Keeping synthetic sources entirely inside Forge `@forge/kvs` makes every scenario reproducible, isolated per installation, and safely resettable without risking real PHI or leaving dangling external state.

There are no static spreadsheet/JSON sample datasets or standalone command-line generator scripts in this repository. Instead, all synthetic data is constructed programmatically by typed TypeScript factory functions in [./src/simulator/simulatorModel.ts](./src/simulator/simulatorModel.ts) and persisted lazily in `@forge/kvs` by [./src/simulator/simulatorStore.ts](./src/simulator/simulatorStore.ts) (`@forge/storage` is unavailable inside `graph:connector` handlers). Each record type mirrors the minimal structured envelope of a regulated upstream feed:

* **EDC Deviation Events (`SimEdcRecord`):** Represent de-identified trial events across fields such as `trialId`, `siteCode`, `subjectToken`, `severity` (`MINOR_DEVIATION` or `IRB_REPORTABLE`), `deviationCategory`, and `occurredAt`. Relative timestamps computed via `daysAgoIso()` place two baseline minor deviations (`EDC-2026-001` at `-10d` and `EDC-2026-002` at `-4d`) inside the rolling 30-day window for `ONC-302` / `Site-014`, leaving the `3-in-30` threshold unbreached at rest so injecting `EDC-2026-003` deterministically crosses it. Preset builders also generate sequential `IRB_REPORTABLE` consent failures (`EDC-2026-IRB-###`) and a dirty intake test payload (`EDC-PHI-LEAK-TEST`) carrying a synthetic `rawNote` (`MRN-88421` and `DOB: 1984-07-19`).
* **EHR Build Validations (`SimEhrValidationRecord`):** Model non-production hospital software gate checks (`TST` → `SUP` and `SUP` → `PROD`) bound to change `EPIC-REL-402` and a configurable Jira anchor key (default `CLIN-EHR-402`). The baseline starts with a single passing `TST` validation (`EHR-VAL-402-001` at `-2d`), while preset builders emit `TST` or `SUP` `FAILED`/`PASSED` runs to exercise asymmetric release freezes.
* **External Clinical Summaries (`SimDocSummaryRecord`):** Provide one de-identified `text/plain` monitoring digest (`SUM-ONC-302-014`) mapped as an `atlassian:document` (`1.0`) alongside `atlassian:work-item` (`2.0`) records in [./src/simulator/teamworkGraphMapper.ts](./src/simulator/teamworkGraphMapper.ts), all tagged `{ source: 'clinguard-sim' }` for clean deletion and assigned non-routable `https://clinguard-sim.invalid/sim/...` locator web addresses.

Two small pieces of synthetic content also live outside `simulatorModel.ts`: [./src/resolvers/adminPageResolver.ts](./src/resolvers/adminPageResolver.ts) holds the inline comment payload (`Patient MRN-88421 DOB 1984-07-19`) used to trigger live Jira quarantine directly under `api.asUser()`, and [./src/escalation/confluenceSopSetup.ts](./src/escalation/confluenceSopSetup.ts) renders clean, synthetic Confluence `storage` XHTML bodies when provisioning optional demo SOP pages. Crucially, every simulator record still passes through the real ingestion pipeline ([./src/simulator/ingestionPipeline.ts](./src/simulator/ingestionPipeline.ts)): `scrubFields()` executes *before* locator URLs are attached (so synthetic URLs never mask `HIPAA_14_URL` hits), dirty payloads are dropped into `scrub_audit_log` with only a SHA-256 fingerprint and redacted excerpt, and clean records proceed through `graph.setObjects()` (batched at 100) and `escalation-queue` just as external records would.

In terms of realism, the data accurately captures the **control-flow shapes** that stress governance logic—time-windowed clustering, pseudonymous tokens vs. raw MRN/DOB leaks, asymmetric `TST`/`SUP` promotion gates, and cross-system traceability linking Confluence SOPs, Jira tickets, and external feeds. Where it intentionally diverges from reality is **volume, schema richness, and noise**: real EDC platforms (such as Medidata Rave or Veeva Vault) and EHR data standards (**Health Level Seven v2 (HL7 v2)** and **Fast Healthcare Interoperability Resources (FHIR)**) emit thousands of nested, inconsistent, occasionally duplicated or back-dated records with vendor-specific codes, partial corrections, attachments, and messy free text. Because of that, synthetic fixtures are ideal for repeatable hackathon verification, privacy safety, and deterministic regression testing via [./src/simulator/sandboxReset.ts](./src/simulator/sandboxReset.ts), but they cannot measure false-positive/false-negative accuracy of PHI detection on authentic clinical prose or validate throughput under production burst loads.

### Engineering Decisions & Trade-Offs

Most of ClinGuard's structural choices reflect a deliberate trade-off between **strict Atlassian Forge runtime constraints** and **tamper-evident, zero-egress compliance guarantees**—documented individually in [ADR-0001](./docs/adr/0001-serialized-sql-part11-ledger.md) through [ADR-0004](./docs/adr/0004-pure-ui-kit-all-surfaces.md) (*Architecture Decision Records*). Choosing `@forge/sql` (powered by TiDB) for the compliance store gives relational indexing and bounded pagination, but TiDB's Forge runtime lacks multi-statement transactions, foreign keys, `JSON` columns, SQL `SHA2(...)`, and bound `LIMIT ?` parameters. We accepted those constraints in exchange for staying 100% inside Atlassian Cloud: [./src/db/schema.ts](./src/db/schema.ts) uses `CHAR(36)` universally unique identifier (`UUID`) keys, `TEXT`/`VARCHAR` columns, inline `UNIQUE` constraints as a database-level fork backstop, Node.js `node:crypto` SHA-256 hashing, and a single-writer `@forge/events` queue to serialize ledger appends. That guarantees a gap-free installation-wide hash chain at the cost of serializing concurrent sign-offs through one queue partition.

A similar pragmatism shaped the privacy and authentication layers. Running a pure-TypeScript pattern-matching (regex) scrubber ([./src/privacy/safeHarborScrubber.ts](./src/privacy/safeHarborScrubber.ts)) keeps PHI inspection synchronous, deterministic, and zero-egress—never shipping suspicious text to an external large language model or data loss prevention service—while pre-masking clinical tokens (`SOP-... vX.Y`, `SUBJ-...`, `Site-NNN`, Jira keys) and excluding Atlassian Document Format (`ADF`) `@mention` nodes to curb false positives. The trade-off is lower recall on unstructured prose compared to a domain-tuned **Natural Language Processing / Named Entity Recognition (NLP/NER)** model. For 21 CFR §11.200 re-authentication, [./src/part11/pinPolicy.ts](./src/part11/pinPolicy.ts) and [./src/part11/pinStore.ts](./src/part11/pinStore.ts) store per-user salted `scrypt` Approval Code (Personal Identification Number) hashes (`N=16384, r=8, p=1`) in encrypted `kvs.setSecret` storage with constant-time checks and 5-attempt/15-minute lockouts; that works out of the box without an external identity provider, though an enterprise deployment would prefer federated single sign-on (OpenID Connect) step-up authentication. Finally, working with evolving Forge software development kits required targeted compatibility guards—such as keeping flat SQL predicates for our offline mock harness, querying project-scoped Jira security levels instead of admin-only scheme endpoints, and sending uppercase `ISSUE`/`TASK` subtypes to Teamwork Graph ingestion despite lowercase TypeScript definitions in `@forge/teamwork-graph` `v5.4.1`.

### Real-World Application

In a real hospital IT or clinical operations environment, ClinGuard's core compliance engine—Safe-Harbor scrubbing, Jira quarantine, deterministic escalation, SLA monitoring, hash-chained signatures, and read-only Rovo/MCP queries—would remain largely unchanged, while its **edges** would be replaced with production integrations and stricter organizational controls. The `@forge/kvs` simulator in [./src/simulator/](./src/simulator/) would be swapped for authenticated ingestion adapters connected to validated EDC and **Clinical Trial Management System (CTMS)** platforms (for trial deviations), automated build and test pipelines (for `TST`/`SUP`/`PROD` EHR checks), and enterprise document repositories (for real controlled SOP metadata), ideally running inside **Forge Remote** or an isolated private cloud network where mutual TLS, OAuth 2.0 connectivity, and higher compute budgets are available under a BAA.

Adopting the app in production would also require operational hardening that is intentionally optional in the demo. Administrators would switch off **Single-User Demo Mode**, bind **Team Role Allowlists** to managed Jira or identity-provider groups, configure real company-managed Issue Security schemes (`QA Quarantine — PHI Flagged`) with restricted browse permissions, and map custom Jira project/SOP categories rather than relying on `CLIN-EHR-402` or fallback issue types. For regulatory inspections, teams would pair the app with periodic archival of `part11_ledger` checkpoints to external write-once, read-many archival storage or a centralized security monitoring platform, formalize a **Computer System Validation (CSV)** package (**Installation, Operational, and Performance Qualification (`IQ/OQ/PQ`)** protocols and vendor SOPs), and complete legal/compliance review—since technical controls inside Forge support compliance under a BAA rather than granting FDA validation by themselves.

### Limitations & Future Scope

Being explicit about what the current build does not cover is especially important for regulated software:

* **Pattern-based PHI detection boundaries:** `HIPAA_01_PATIENT_NAME` only matches labeled (`Patient:`, `Subject Name:`, `Pt:`), honorific (`Mr.`/`Mrs.`/`Ms.`/`Miss`), or age/`DOB`-adjacent name patterns, so bare unlabeled patient names—as well as non-English formats, obfuscated text, or typos—can evade regex scrubbing. Likewise, [./src/handlers/jiraIssueTrigger.ts](./src/handlers/jiraIssueTrigger.ts) inspects text and ADF fields only; it does not scan binary attachments (PDFs, images, spreadsheets, or **Digital Imaging and Communications in Medicine (DICOM)** medical image files), and [./src/part11/jiraSnapshot.ts](./src/part11/jiraSnapshot.ts) tracks `attachmentCount` rather than hashing attachment file contents for post-sign-off drift.
* **Single-writer ledger & preview dependencies:** Both `@forge/sql` (TiDB) and `rovo:mcp` are Forge Preview modules whose *Runs on Atlassian* eligibility must be re-verified after deployment via `forge.cmd eligibility`. The global `part11-ledger-queue` (`limit: 1`) prevents chain forks but would introduce queuing latency under high concurrent sign-off bursts across large multi-site enterprises, and the current implementation has not been load-tested against live Atlassian Cloud rate limits or large multi-year ledger tables.
* **Operational breadth & validation gaps:** All automated tests run offline against [./tests/harness/forgeMocks.ts](./tests/harness/forgeMocks.ts) rather than a live Atlassian tenant or automated build/test pipeline. The app currently targets one configured Jira project at a time with English-only UI labels, lacks multi-trial analytics dashboards, regulatory export generators (such as FDA inspection bundles or signed PDF snapshots), automated SOP effective-date/re-training reviews, and cross-site federation.

Natural next steps would replace the simulator with real **Clinical Data Interchange Standards Consortium (CDISC)**, FHIR, and EDC connector adapters, add privacy-preserving NLP/NER and attachment optical character recognition inside a BAA-covered Forge Remote boundary, incorporate content hashes for Jira attachments into `IssueCanonicalSnapshot`, support batched/Merkle-anchored Part 11 checkpoints for external write-once archival and higher write throughput, and build formal **Good Practice (`GxP`)** validation suites running against ephemeral Atlassian Cloud test sites.

<details>
<summary><strong>Acronym & Short-Form Quick Reference (This Section)</strong></summary>

| Short Form | Full Form & Plain-English Meaning |
| :--- | :--- |
| **ADF** | *Atlassian Document Format* — Structured format Jira uses to store rich descriptions and comments. |
| **ADR** | *Architecture Decision Record* — Short document capturing why a major technical choice was made. |
| **CDISC** | *Clinical Data Interchange Standards Consortium* — Global data standards used for clinical trial submissions. |
| **CRC** | *Clinical Research Coordinator* — Site staff member who manages day-to-day trial records and visits. |
| **CSV** | *Computer System Validation* — Formal FDA-expected testing proving regulated software works reliably (not the spreadsheet file format). |
| **CTMS** | *Clinical Trial Management System* — Software used to track clinical study sites, schedules, and compliance. |
| **DICOM** | *Digital Imaging and Communications in Medicine* — Standard file format for medical scans such as X-rays or MRIs. |
| **FHIR** | *Fast Healthcare Interoperability Resources* — Modern standard for exchanging electronic health records between systems. |
| **GxP** | *Good Practice* guidelines — Umbrella term covering regulated clinical, lab, and manufacturing quality rules (`x` = area). |
| **HL7 v2** | *Health Level Seven version 2* — Widely used messaging standard connecting older and modern hospital systems. |
| **IQ/OQ/PQ** | *Installation, Operational, and Performance Qualification* — Three formal validation stages verifying software setup, features, and real-world stability. |
| **JSON** | *JavaScript Object Notation* — Common text format for structured data exchange. |
| **NLP / NER** | *Natural Language Processing / Named Entity Recognition* — AI techniques that understand text and spot names, dates, or IDs without rigid rules. |
| **OAuth 2.0** | *Open Authorization 2.0* — Standard protocol allowing one app to connect to another without sharing raw passwords. |
| **PI** | *Principal Investigator* — Lead doctor or researcher responsible for a clinical study and final approvals. |
| **QA** | *Quality Assurance* — Independent review team verifying privacy, procedures, and compliance rules are followed. |
| **REST** | *Representational State Transfer* — Standard web API style used by Jira and Confluence for reading and updating records. |
| **SQL** | *Structured Query Language* — Language used to store, filter, and audit records in relational tables. |
| **TLS** | *Transport Layer Security* — Encryption protecting data traveling between systems (*mutual TLS* verifies both sides). |
| **UUID** | *Universally Unique Identifier* — 128-bit random ID used as database primary keys without central numbering bottlenecks. |
| **XHTML** | *Extensible Hypertext Markup Language* — Strict markup format Confluence uses internally for stored page bodies. |

</details>

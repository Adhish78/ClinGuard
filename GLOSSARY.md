# ClinGuard

ClinGuard governs clinical trial Good Clinical Practice (GCP) deviation tracking, HealthIT Electronic Health Record (EHR) build change control, HIPAA Safe-Harbor digest sanitization, and 21 CFR Part 11 electronic sign-offs inside Atlassian Cloud without external data egress.

## Language

### Clinical Trial Operations

**Deviation Event**:
A de-identified record of an unplanned departure from a clinical trial protocol ingested from an external Electronic Data Capture (EDC) feed.
_Avoid_: Protocol Deviation (for external EDC records), PD issue

**Protocol Deviation**:
A manually logged or quarantined departure from a clinical trial protocol tracked directly as an internal compliance work item, never auto-created for clean external **Deviation Event** records.
_Avoid_: Deviation Event, Major Deviation

**Minor Deviation**:
A routine **Deviation Event** or **Protocol Deviation** (such as an out-of-window visit or delayed lab shipment) that does not compromise subject safety or consent and escalates to a **Major CAPA** only when recurring site thresholds are breached.
_Avoid_: Low-severity deviation, Routine PD

**IRB-Reportable Deviation**:
A critical **Deviation Event** or **Protocol Deviation** (such as missed informed consent or a randomized kit mix-up) that compromises subject safety, rights, or data integrity and deterministically opens a **Major CAPA** immediately.
_Avoid_: Major Deviation, Critical PD

**Major CAPA**:
A formal Corrective and Preventive Action work item opened deterministically when **Minor Deviation** thresholds are breached, an **IRB-Reportable Deviation** occurs, or a staging **EHR Build Validation** fails, requiring root-cause analysis and 21 CFR Part 11 **Electronic Signature** closure.
_Avoid_: EHR CAPA, Major Deviation

**External Clinical Summary**:
A de-identified external protocol or validation summary document ingested alongside a **Deviation Event** or **EHR Build Validation** for cross-system search and traceability, distinct from a **Controlled SOP**.
_Avoid_: Controlled SOP, External SOP

**Controlled SOP**:
A versioned, authoritative Standard Operating Procedure page governed in Confluence that prescribes how a **Major CAPA** or **EHR Build Change** must be executed.
_Avoid_: External Clinical Summary, Checklist doc

**Note to File (NTF)**:
An inspection-ready explanatory memorandum drafted against a **Controlled SOP** to document context, root cause, and corrective actions for a **Deviation Event** or **Major CAPA** without exposing Protected Health Information.
_Avoid_: Audit comment, Investigation note

**Site Code**:
The de-identified clinical trial site identifier (such as `Site-014`) used to group **Deviation Event** counts and construct a **Zero-PHI Clinical Digest**.
_Avoid_: Clinic name, Hospital address, Facility ID

**Subject Pseudonym Token**:
A non-reversible coded study subject identifier used in place of direct patient identifiers across every **Deviation Event** and **External Clinical Summary**.
_Avoid_: MRN, Patient ID, Subject Name

### HealthIT EHR Change Control

**EHR Build Validation**:
A non-production EHR release verification check executed in test (`TST`) or staging/support (`SUP`) environments; `TST` failures flag the linked **EHR Build Change**, while `SUP` failures block promotion and open a **Major CAPA**.
_Avoid_: EHR Build Change, Prod test

**EHR Build Change**:
A tracked service change request governing the promotion of an EHR configuration or build artifact toward production, subject to **EHR Build Validation** gates and **Electronic Signature** approval.
_Avoid_: EHR Build Validation, Release ticket

### Privacy, Quarantine & Digests

**Quarantine**:
The protective isolation triggered when high-confidence Protected Health Information is detected: pre-ingestion payloads are rejected before entering the graph or compliance ledger, while existing work items are restricted in-place under a confidential security level with outbound digests suppressed.
_Avoid_: Ingestion Rejection (as a separate domain concept), Soft delete

**Zero-PHI Clinical Digest**:
An actionable notification assembled exclusively from allowlisted structured fields (such as study code, **Site Code**, **Major CAPA** key, and **Controlled SOP** version) and verified clean by the 18-identifier HIPAA Safe-Harbor scrubber prior to in-app delivery.
_Avoid_: Redacted email, Sanitized comment

### 21 CFR Part 11 Compliance

**Electronic Signature**:
An immutable, SHA-256 hash-chained attestation appended to the compliance ledger after verifying both the signer's authenticated session identity and their **Sign-Off PIN**, bound to a specific **Meaning of Signature**.
_Avoid_: Approval comment, Transition sign-off

**Meaning of Signature**:
The explicit, closed-set regulatory intent attested by an **Electronic Signature**, restricted to `Reviewed`, `Approved for Prod EHR`, `CAPA Closed`, or `Quarantine Cleared`.
_Avoid_: Approval reason, Free-text sign-off note

**Sign-Off PIN**:
The app-managed secret credential enrolled per user and verified server-side alongside session identity to satisfy two-component 21 CFR §11.200 re-authentication for an **Electronic Signature**.
_Avoid_: Account password, TOTP token

**Segregation of Duties (SoD)**:
The compliance separation rule preventing the same individual from performing sequential review and final approval on a **Major CAPA** or **EHR Build Change**, or from granting final **Electronic Signature** closure/release/clearance on a work item they authored.
_Avoid_: Dual-control bypass, Self-approval

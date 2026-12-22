# 0003. Anchor Storage in Jira `@forge/sql` with `@forge/kvs` Virtual Source and User-Context Teamwork Graph

Atlassian Forge enforces three platform boundaries across our target products: `@forge/sql` is partitioned per Atlassian product (Jira cannot share tables with Confluence), `@forge/storage` is unavailable inside `graph:connector` handlers (which require `@forge/kvs`), and `requestTeamworkGraph()` is strictly user-context only (unsupported via `asApp()` in background jobs). ClinGuard therefore anchors its entire `@forge/sql` compliance store (`deviation_events`, `part11_ledger`, `scrub_audit_log`, `digest_feed`) in Jira, hosts the de-identified Mock EDC/EHR Simulator Virtual Source in `@forge/kvs`, mirrors ingested external records from the connector pipeline into Jira's `@forge/sql` for deterministic background escalation, and serves Confluence SOP governance (`confluence:contentBylineItem`) exclusively via Confluence/Jira REST APIs and user-context `requestTeamworkGraph()`.

## Considered Options

- **Querying Teamwork Graph from `@forge/events` background consumers:** Rejected because `requestTeamworkGraph()` fails in app context (`asApp()`).
- **Direct `@forge/sql` access from Confluence modules:** Rejected because Confluence's `@forge/sql` instance is isolated from Jira's database.
- **Auto-creating Jira `Protocol Deviation` issues for every EDC ingestion:** Rejected because high-volume minor deviations would flood Jira; external ingestions remain `Deviation Event` objects in Teamwork Graph and `deviation_events` until escalation creates a `Major CAPA`.

## Consequences

- Every `graph:connector` ingestion batch must idempotently sync both `graph.setObjects()` and Jira-side `@forge/sql` `deviation_events` (via `@forge/events`).
- Cross-product queries linking `Controlled SOP` Confluence pages to `Major CAPA` issues rely on native Jira Remote Issue Links indexed by Teamwork Graph (`ConfluencePage` <-> `JiraWorkItem`), queried only in interactive user sessions.

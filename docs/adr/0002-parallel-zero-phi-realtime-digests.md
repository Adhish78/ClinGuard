# 0002. Deliver Parallel Zero-PHI Clinical Digests via `@forge/realtime`

Forge `trigger` handlers (`avi:jira:created:issue`, `avi:jira:updated:issue`) execute asynchronously after an issue commit and cannot intercept or suppress Jira's native outbound emails, while external Slack/Teams webhook relays require `permissions.external.fetch.backend` and forfeit **Runs on Atlassian** zero-egress eligibility. Organizations therefore keep Atlassian's native HIPAA-safe notifications enabled (keeping outbound emails contextless) while ClinGuard publishes allowlist-composed, Safe-Harbor-verified `Zero-PHI Clinical Digest` alerts natively inside Jira via `@forge/realtime` (`publishGlobal()` + `signRealtimeToken()`) and `jira:issueViewBackgroundScript` + an in-panel Digest Feed.

## Considered Options

- **External Slack/Teams webhook relay:** Rejected for the MVP because `permissions.external.fetch.backend` breaks the hard zero-egress ("Runs on Atlassian") invariant and introduces external PHI-egress risk.
- **Modifying Jira issue fields/emails before dispatch:** Rejected because Forge `trigger` runs post-commit and cannot suppress or rewrite native Jira notification emails.
- **Polling from UI panels:** Rejected because polling burns Forge invocations and delays urgent **Major CAPA** and **Quarantine** alerts.

## Consequences

- `@forge/realtime` `publish()` is unsupported inside async `@forge/events` consumers, so consumers use `publishGlobal()` paired with server-signed channel tokens (`signRealtimeToken()`) so quarantined issue details cannot leak across unauthorized users.
- In-app banners appear only when a user has a Jira issue view open (`jira:issueViewBackgroundScript`), complemented by the persisted Digest Feed in the issue/admin panels.

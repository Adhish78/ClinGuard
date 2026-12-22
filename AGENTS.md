# ClinGuard Forge App Rules

ClinGuard is a zero-egress Atlassian Forge (`nodejs24.x`) app combining a strict TypeScript backend (`src/**/*.ts`) and pure UI Kit frontend (`src/frontend/*.jsx`, `@forge/react` `render: native`).

## Build, Test & Forge CLI (Windows)
- Invoke `npm.cmd`, `npx.cmd`, and `forge.cmd` in PowerShell (`*.ps1` shims are blocked by execution policy).
- Run `npm.cmd test` (`tsc --noEmit && vitest run`) in `./clinguard/`.
- Run `forge.cmd lint` as a standalone command outside the sandbox whenever linting `manifest.yml` or app code (`@forge/cli` reads user AppData config).
- Keep all tests and SDK mocks under `./tests/` outside `./src/` so test code is never bundled into Forge deployments.

## UI Kit (`@forge/react` `render: native`)
- Use only components exported by `@forge/react`; never use HTML tags (`<div>`, `<strong>`), `react` DOM components, `@forge/ui`, or a `<Table>` component (use `DynamicTable` instead).
- `@forge/bridge` does not export `FlagAppearance`; use `NonNullable<FlagOptions['appearance']>` in TypeScript. Leave `appearance` unset on persistent `showFlag()` alerts (`isAutoDismiss: false`) when users need a close button.

## Forge Runtime, Storage & Auth Contracts
- Prefer `api.asUser()` in user-invoked resolvers; whenever using `api.asApp()` in a user context, enforce Jira permissions explicitly via `/rest/api/3/mypermissions`.
- Keep all `@forge/sql` (`part11_ledger`, `deviation_events`, `scrub_audit_log`, `digest_feed`), `@forge/kvs`, and entity-property REST calls in backend modules—never expose storage directly to frontend modules.
- **Jira Issue Security (`read:jira-work` scope):** Look up security levels via `GET /rest/api/3/project/${projectKey}/securitylevel` (never `GET /rest/api/3/issuesecurityschemes`, which requires `manage:jira-project` and fails `forge lint`), and only `PUT` `fields.security` on clearance when a quarantine security level was actually applied or is active.
- **TiDB / `@forge/sql` invariants:** single-statement prepared `?` queries only, `CHAR(36)` UUID primary keys, `TEXT`/`VARCHAR` instead of `JSON` columns, `node:crypto` SHA-256 instead of SQL `SHA2(...)`, and never bind `LIMIT ?` (TiDB rejects bound `LIMIT` params with `ERROR 1210: Incorrect arguments to LIMIT`; clamp via `clampSqlLimit()` and interpolate `LIMIT ${safeLimit}` as an integer literal).
- **`forgeMocks.ts` SQL subset:** Keep `@forge/sql` `WHERE` clauses as flat `AND` conjunctions with at most one `ORDER BY <col> [ASC|DESC]` column (handle `OR` unions and secondary sort keys in TypeScript) so queries stay compatible with `./tests/harness/forgeMocks.ts`.
- **`@forge/resolver` testing:** `@forge/resolver` overwrites `context.accountId` with `backendRuntimePayload?.principal?.accountId`. Integration tests covering authenticated resolvers must pass the 2nd argument: `resolver(req, { installContext, principal: { accountId } })`.
- **`@forge/realtime`:** Async consumers must use `publishGlobal()` (not `publish()`). Both `signRealtimeToken()` (`{ token, expiresAt, errors }`) and `publishGlobal()` (`{ eventId, eventTimestamp, errors }`) require identical `claims` objects between publisher and subscriber.
- **`@forge/teamwork-graph` (`v5.4.1`) & Safe-Harbor invariants:**
  - `scheduleInterval.timeUnit` must be plural (`'minutes' | 'hours' | 'days'`), not singular (`'minute' | 'hour' | 'day'`).
  - `updateTaskStatus` `failureReason` must use the SDK enum (`'ENTITY_NOT_FOUND' | 'RETRY_LIMIT_EXCEEDED' | 'NON_RETRYABLE_ERROR' | 'UNAUTHORIZED' | 'AUTH_TOKEN_REVOKED' | 'AUTH_TOKEN_EXPIRED' | 'RATE_LIMITED' | 'RETRYABLE_ERROR'`), never `'INTERNAL_ERROR'`.
  - `atlassian:document` `type.category` must be uppercase (`'DOCUMENT'`) to satisfy `@forge/teamwork-graph` TypeScript types.
  - `atlassian:work-item` `subtype` must be uppercase (`'ISSUE'`, `'TASK'`, etc.) at runtime to satisfy Atlassian's `TwgWorkItemSubtype` ingestion API (even though `@forge/teamwork-graph` `v5.4.1` `.d.ts` types it lowercase), and `atlassian:work-item` `schemaVersion` must be `'2.0'` (while `atlassian:document` uses `'1.0'`).
  - Construct Teamwork Graph object `url` locators *after* pre-ingestion `SafeHarborScrubber` checks on clinical fields so `HIPAA_14_URL` continues catching unexpected URLs inside clinical payloads without rejecting valid graph objects.
  - **Teamwork Graph GraphQL (`requestTeamworkGraph()`):** Execute persisted `customQuery` (`queryKey`, `first <= 25`, never raw `cypherQuery`) strictly via `api.asUser().requestTeamworkGraph()` or `@forge/bridge`. Unlike connector ingestion (`DocumentObject.type: { category, mimeType }`), GraphQL `ExternalDocument.type` is a scalar `String` and `mimeType` is under `content { mimeType }`.

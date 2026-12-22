# 0001. Serialize Part 11 Ledger Appends via `@forge/events` Over `@forge/sql`

`@forge/sql` (TiDB-backed Preview module) does not support multi-statement SQL transactions or foreign keys, and Jira Cloud's default 180-day audit log and editable issue comments cannot satisfy 21 CFR Part 11 tamper-evidence and retention requirements. We therefore persist all `Electronic Signature` records in a dedicated `@forge/sql` `part11_ledger` table and serialize hash-chain appends (`prev_hash` -> `entry_hash`) at the application layer using a `@forge/events` queue configured with `concurrency: { key, limit: 1 }`.

## Considered Options

- **Jira comments / custom fields or Atlassian Cloud audit logs:** Rejected because comments/fields are mutable and lack cryptographic chaining, and default Cloud audit logs roll off after 180 days.
- **Direct unserialized `@forge/sql` inserts:** Rejected because concurrent sign-offs without SQL transactions can race on `prev_hash` and fork the SHA-256 chain.
- **`@forge/kvs` list/array append:** Rejected because relational queries, per-issue filtering, and 5 MB-safe verification scans scale poorly in key-value documents.

## Consequences

- `part11_ledger` maintains a **single installation-wide SHA-256 chain** (`seq_no = 1, 2, 3...`, genesis `prev_hash = '0'.repeat(64)`) rather than isolated per-issue chains, preventing silent deletion of an entire issue's signature history.
- Sign-off resolvers verify identity, role, SoD, and **Sign-Off PIN** synchronously, then enqueue an idempotent (`request_id`) append job onto a single-writer `@forge/events` queue (`concurrency: { key: 'part11-ledger-global', limit: 1 }`) that re-validates preconditions, inserts the row (protected at the DB layer by `UNIQUE (seq_no)` and `UNIQUE (prev_hash)`), runs Jira transitions/hold-clearing, and notifies the UI via `@forge/realtime`.
- `@forge/sql` remains in Preview, so `forge eligibility` must be verified after deployment to confirm **Runs on Atlassian** status.

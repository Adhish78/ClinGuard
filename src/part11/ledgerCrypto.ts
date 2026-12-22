/**
 * Canonical SHA-256 hashing primitives for 21 CFR Part 11 `part11_ledger` rows
 * (`old_value_digest`, `new_value_digest`, and `entry_hash` from genesis `'0'.repeat(64)`).
 *
 * Architecture & Callers:
 * - Zero-egress Node.js `node:crypto` module (ADR-0001); never delegates hashing to TiDB `SHA2(...)`.
 * - `part11RoleAuth.ts` & `part11LedgerRepo.ts`: import `SignerRole` and `MeaningOfSignature`
 *   closed-set regulatory types.
 * - `jiraSnapshot.ts`: calls `sha256Hex` to hash live issue `summary` and `description`.
 * - `part11LedgerConsumer.ts`: calls `computeSnapshotDigest`, `canonicalJsonStringify`, and
 *   `computeLedgerEntryHash` when serializing `part11_ledger` appends via `@forge/events`.
 * - `chainVerifier.ts`: recomputes `computeLedgerEntryHash` and `computeSnapshotDigest`
 *   to detect SQL tampering or post-sign-off Jira drift.
 */
import { createHash } from 'node:crypto';

// -----------------------------------------------------------------------------
// Chain Genesis, Closed-Set Roles & Signature Meanings
// -----------------------------------------------------------------------------

/** Sentinel `prev_hash` (`64` zero hex chars) anchored by ledger row `seq_no = 1` (ADR-0001). */
export const GENESIS_PREV_HASH = '0'.repeat(64);

/** Version discriminator included in every hashed entry payload for future schema evolution. */
export const LEDGER_HASH_SCHEMA_VERSION = 1 as const;

/** Closed set of ClinGuard compliance roles permitted to execute **Electronic Signatures**. */
export const SIGNER_ROLES = [
  'CRC / Analyst',
  'QA Reviewer',
  'PI / Change Lead',
] as const;

/** Regulatory role union (`CRC / Analyst`, `QA Reviewer`, `PI / Change Lead`). */
export type SignerRole = (typeof SIGNER_ROLES)[number];

/** Closed set of 21 CFR §11.50 **Meaning of Signature** values enforced across ClinGuard. */
export const SIGNATURE_MEANINGS = [
  'Reviewed',
  'CAPA Closed',
  'Approved for Prod EHR',
  'Quarantine Cleared',
] as const;

/** Regulatory intent union bound into every `part11_ledger` cryptographic digest. */
export type MeaningOfSignature = (typeof SIGNATURE_MEANINGS)[number];

// -----------------------------------------------------------------------------
// Canonical Snapshot & Ledger Hash Payload Types
// -----------------------------------------------------------------------------

/** Linked Confluence **Controlled SOP** reference captured inside an issue snapshot. */
export interface IssueSnapshotSopRef {
  readonly sopCode: string;
  readonly sopVersion: string;
}

/**
 * Deterministic, PHI-free representation of a Jira work item hashed into `old_value_digest`
 * and `new_value_digest` (free-text `summary`/`description` are hashed before assembly).
 */
export interface IssueCanonicalSnapshot {
  readonly issueKey: string;
  readonly issueType: string;
  readonly status: string;
  readonly summarySha256: string;
  readonly descriptionSha256: string;
  readonly sopRef: IssueSnapshotSopRef | null;
  readonly quarantined: boolean;
  readonly validationStatus: {
    readonly tstFailed: boolean;
    readonly promotionBlocked: boolean;
  };
  readonly priorSignatureCount: number;
}

/** Complete ordered field set hashed into `part11_ledger.entry_hash`. */
export interface LedgerEntryHashInput {
  readonly schemaVersion: typeof LEDGER_HASH_SCHEMA_VERSION;
  readonly seqNo: number;
  readonly prevHash: string;
  readonly issueKey: string;
  readonly signerAccountId: string;
  readonly signerDisplayName: string;
  readonly signerRole: SignerRole;
  readonly meaningOfSignature: MeaningOfSignature;
  readonly signedAtUtc: string;
  readonly oldValueDigest: string;
  readonly newValueDigest: string;
  readonly sodOverride: boolean;
}

// -----------------------------------------------------------------------------
// Deterministic Canonicalization & SHA-256 Hashing
// -----------------------------------------------------------------------------

/** Computes lowercase hex SHA-256 digest of a UTF-8 string using Node.js `node:crypto`. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Recursively sorts object keys and omits `undefined` properties so structurally equal
 * objects always serialize to identical bytes regardless of property insertion order.
 */
function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const propVal = (value as Record<string, unknown>)[key];
      if (propVal !== undefined) {
        sorted[key] = canonicalizeValue(propVal);
      }
    }
    return sorted;
  }
  return value;
}

/** Produces a deterministic JSON string with lexicographically sorted object keys. */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

/** Computes the SHA-256 digest of an `IssueCanonicalSnapshot` (`old_value_digest` / `new_value_digest`). */
export function computeSnapshotDigest(snapshot: IssueCanonicalSnapshot): string {
  return sha256Hex(canonicalJsonStringify(snapshot));
}

/**
 * Computes the tamper-evident SHA-256 `entry_hash` linking `seqNo`, `prevHash`,
 * signer attribution, **Meaning of Signature**, state digests, and `sodOverride`.
 */
export function computeLedgerEntryHash(input: LedgerEntryHashInput): string {
  return sha256Hex(
    canonicalJsonStringify({
      schemaVersion: input.schemaVersion,
      seqNo: input.seqNo,
      prevHash: input.prevHash,
      issueKey: input.issueKey,
      signerAccountId: input.signerAccountId,
      signerDisplayName: input.signerDisplayName,
      signerRole: input.signerRole,
      meaningOfSignature: input.meaningOfSignature,
      signedAtUtc: input.signedAtUtc,
      oldValueDigest: input.oldValueDigest,
      newValueDigest: input.newValueDigest,
      sodOverride: Boolean(input.sodOverride),
    })
  );
}

/**
 * Pure runtime-agnostic Zero-PHI Clinical Digest event & scope constants (`ADR-0002`).
 *
 * Kept free of `node:*` and Forge backend imports so both Node backend builders
 * (`zeroPhiDigest.ts`) and browser UI Kit bundles (`digestViewModel.ts`) share one source of truth.
 */

/** Closed set of ClinGuard operational events permitted in a **Zero-PHI Clinical Digest**. */
export const DIGEST_EVENT_TYPES = [
  'CAPA_TRIGGERED',
  'CAPA_UPDATED',
  'CAPA_OVERDUE',
  'CAPA_UNSIGNED_CLOSURE',
  'EHR_VALIDATION_FAILED',
  'EHR_VALIDATION_CLEARED',
  'QUARANTINE_RAISED',
  'QUARANTINE_CLEARED',
  'NTF_DRAFT_READY',
  'SIGN_OFF_RECORDED',
  'SIGN_OFF_REJECTED',
] as const;

/** Union of valid digest event identifiers. */
export type DigestEventType = (typeof DIGEST_EVENT_TYPES)[number];

/** Audience visibility scopes separating general alerts from QA-restricted **Quarantine** events. */
export const DIGEST_VISIBILITY_SCOPES = ['GENERAL', 'QA_ONLY'] as const;

/** Union of valid digest audience scopes. */
export type DigestVisibilityScope = (typeof DIGEST_VISIBILITY_SCOPES)[number];

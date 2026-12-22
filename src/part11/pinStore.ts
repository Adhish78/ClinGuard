/**
 * `@forge/kvs` secret storage and lockout management for per-user **Sign-Off PINs**,
 * keyed strictly by server-verified `context.accountId`.
 *
 * Architecture & Callers:
 * - Credentials are stored encrypted via `kvs.setSecret` / `kvs.getSecret` (never in
 *   plain KVS, Jira properties, or `@forge/sql` tables) so even admin resets never read hashes.
 * - `issuePanelResolver.ts`: checks PIN enrollment/lockout status (`getUserPinStatus`),
 *   enrolls/rotates PINs (`enrollOrUpdateUserPin`), and verifies PIN challenges
 *   (`verifyAndConsumePinAttempt`) synchronously before enqueuing `part11-ledger-queue`.
 * - `adminPageResolver.ts`: calls `adminResetUserPin` for locked-out users.
 */
import { kvs } from '@forge/kvs';
import {
  evaluatePinLockout,
  hashSignOffPin,
  PIN_MAX_FAILED_ATTEMPTS,
  recordPinAttemptFailure,
  validatePinComplexity,
  verifySignOffPin,
  type PinLockoutEvaluation,
  type PinLockoutState,
  type StoredPinCredential,
} from './pinPolicy';

// -----------------------------------------------------------------------------
// KVS Key Builders & Public Status Types
// -----------------------------------------------------------------------------

/** Secret KVS key holding a user's salted `scrypt` **Sign-Off PIN** credential. */
export function pinCredKvsKey(accountId: string): string {
  return `pin:cred:${accountId}`;
}

/** Standard KVS key holding failed-attempt counts and lockout expiry for `accountId`. */
export function pinLockoutKvsKey(accountId: string): string {
  return `pin:lockout:${accountId}`;
}

/** Public PIN status summary safe to return to UI Kit panels (never includes hashes or salts). */
export interface UserPinStatus {
  readonly enrolled: boolean;
  readonly enrolledAtUtc: string | null;
  readonly updatedAtUtc: string | null;
  readonly lockout: PinLockoutEvaluation;
}

// -----------------------------------------------------------------------------
// Status, Verification, Enrollment & Admin Reset
// -----------------------------------------------------------------------------

/** Reads PIN enrollment metadata and evaluates current lockout state for `accountId`. */
export async function getUserPinStatus(
  accountId: string,
  nowMs: number = Date.now()
): Promise<UserPinStatus> {
  const [cred, lockoutRaw] = await Promise.all([
    kvs.getSecret<StoredPinCredential>(pinCredKvsKey(accountId)),
    kvs.get<PinLockoutState>(pinLockoutKvsKey(accountId)),
  ]);
  return {
    enrolled: Boolean(cred?.hashHex && cred?.saltHex),
    enrolledAtUtc: cred?.enrolledAtUtc ?? null,
    updatedAtUtc: cred?.updatedAtUtc ?? null,
    lockout: evaluatePinLockout(lockoutRaw, nowMs),
  };
}

/**
 * Verifies a user's **Sign-Off PIN** challenge for 21 CFR §11.200 re-authentication.
 * Enforces enrollment and lockout gates, clears prior failure counters on success,
 * and persists incremented failure/lockout state on mismatch.
 */
export async function verifyAndConsumePinAttempt(
  accountId: string,
  candidatePin: string,
  nowMs: number = Date.now()
): Promise<void> {
  const [cred, lockoutRaw] = await Promise.all([
    kvs.getSecret<StoredPinCredential>(pinCredKvsKey(accountId)),
    kvs.get<PinLockoutState>(pinLockoutKvsKey(accountId)),
  ]);

  if (!cred?.hashHex || !cred?.saltHex) {
    throw new Error('PIN_NOT_ENROLLED: Enroll a 6-12 digit Sign-Off PIN before signing.');
  }

  // Reject immediately without testing candidatePin while a 15-minute lockout is active.
  const lockout = evaluatePinLockout(lockoutRaw, nowMs);
  if (lockout.locked) {
    throw new Error(
      `PIN_LOCKED: Too many failed Sign-Off PIN attempts. Try again in ${lockout.remainingSeconds}s or request an Admin PIN reset.`
    );
  }

  // Verify scrypt hash in constant time; reset lockout counter if prior failures existed.
  const valid = await verifySignOffPin(candidatePin, cred);
  if (valid) {
    if (lockoutRaw && lockoutRaw.failedAttempts > 0) {
      await kvs.delete(pinLockoutKvsKey(accountId));
    }
    return;
  }

  // Persist incremented failure state and surface remaining attempts or lockout error.
  const nextLockout = recordPinAttemptFailure(lockoutRaw, nowMs);
  await kvs.set(pinLockoutKvsKey(accountId), nextLockout);

  if (nextLockout.lockedUntilUtc) {
    throw new Error(
      `PIN_LOCKED: ${PIN_MAX_FAILED_ATTEMPTS} consecutive failed Sign-Off PIN attempts. Signing locked for 15 minutes.`
    );
  }

  const remaining = PIN_MAX_FAILED_ATTEMPTS - nextLockout.failedAttempts;
  throw new Error(
    `INVALID_PIN: Incorrect Sign-Off PIN (${remaining} attempt(s) remaining before 15-minute lockout).`
  );
}

/**
 * Enrolls a new **Sign-Off PIN** or rotates an existing one.
 * Updating an existing PIN requires verifying `currentPin` first (subject to lockout),
 * followed by complexity validation and clearing any residual lockout key.
 */
export async function enrollOrUpdateUserPin(
  accountId: string,
  params: { readonly currentPin?: string; readonly newPin: string },
  nowMs: number = Date.now()
): Promise<UserPinStatus> {
  const existing = await kvs.getSecret<StoredPinCredential>(pinCredKvsKey(accountId));
  if (existing?.hashHex && existing?.saltHex) {
    if (!params.currentPin) {
      throw new Error('INVALID_PIN: Current Sign-Off PIN is required to update an existing PIN.');
    }
    await verifyAndConsumePinAttempt(accountId, params.currentPin, nowMs);
  }

  const complexity = validatePinComplexity(params.newPin);
  if (!complexity.valid) {
    throw new Error(`INVALID_PIN_COMPLEXITY: ${complexity.reason}`);
  }

  // Hash with a fresh random salt and store in encrypted KVS secret storage.
  const nowIso = new Date(nowMs).toISOString();
  const nextCred = await hashSignOffPin(
    params.newPin.trim(),
    nowIso,
    existing?.enrolledAtUtc
  );
  await kvs.setSecret(pinCredKvsKey(accountId), nextCred);
  await kvs.delete(pinLockoutKvsKey(accountId));

  return {
    enrolled: true,
    enrolledAtUtc: nextCred.enrolledAtUtc,
    updatedAtUtc: nextCred.updatedAtUtc,
    lockout: {
      locked: false,
      failedAttempts: 0,
      lockedUntilUtc: null,
      remainingSeconds: 0,
    },
  };
}

/**
 * Enrolls a first-time user's **Sign-Off PIN** inline during a sign-off or
 * **Quarantine** unlock submission. Rejects if a PIN is already enrolled so
 * returning signers cannot overwrite their Sign-Off PIN without `currentPin`.
 */
export async function enrollInlineAndVerifyPin(
  accountId: string,
  newPin: string,
  nowMs: number = Date.now()
): Promise<UserPinStatus> {
  const existing = await kvs.getSecret<StoredPinCredential>(pinCredKvsKey(accountId));
  if (existing?.hashHex && existing?.saltHex) {
    throw new Error(
      'PIN_ALREADY_ENROLLED: Sign-Off PIN is already enrolled. Enter your existing Sign-Off PIN to sign.'
    );
  }

  return enrollOrUpdateUserPin(accountId, { newPin }, nowMs);
}

/**
 * Admin recovery reset: deletes stored PIN credential and lockout state without
 * ever reading or returning the prior PIN hash or value.
 */
export async function adminResetUserPin(targetAccountId: string): Promise<{
  readonly targetAccountId: string;
  readonly reset: true;
}> {
  const trimmed = targetAccountId.trim();
  if (!trimmed) {
    throw new Error('INVALID_PAYLOAD: targetAccountId is required.');
  }
  await Promise.all([
    kvs.deleteSecret(pinCredKvsKey(trimmed)),
    kvs.delete(pinLockoutKvsKey(trimmed)),
  ]);
  return {
    targetAccountId: trimmed,
    reset: true,
  };
}

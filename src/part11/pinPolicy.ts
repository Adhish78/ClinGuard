/**
 * Pure 21 CFR §11.200 Sign-Off PIN complexity validation, salted `scrypt`
 * credential hashing (`N=16384, r=8, p=1`), and 5-attempt / 15-minute lockout state.
 *
 * Architecture & Callers:
 * - Pure cryptographic and state-transition logic with zero storage side effects.
 * - `pinStore.ts`: orchestrates `@forge/kvs` secret storage (`pin:cred:*`) and
 *   lockout tracking (`pin:lockout:*`) using these pure policy functions.
 */
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

// Wrap Node's callback-based crypto.scrypt so PIN hashing/verification runs cleanly with async/await.
const scryptAsync = promisify(scryptCallback) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem?: number }
) => Promise<Buffer>;

// -----------------------------------------------------------------------------
// Policy Constants & Credential Types
// -----------------------------------------------------------------------------

/** Minimum permitted Sign-Off PIN length (6 digits). */
export const PIN_MIN_LENGTH = 6;

/** Maximum permitted Sign-Off PIN length (12 digits). */
export const PIN_MAX_LENGTH = 12;

/** Consecutive invalid PIN attempts allowed before triggering a 15-minute lockout. */
export const PIN_MAX_FAILED_ATTEMPTS = 5;

/** Lockout window duration in milliseconds (15 minutes). */
export const PIN_LOCKOUT_DURATION_MS = 15 * 60 * 1000;

/** Fixed `scrypt` cost parameters stored alongside each credential for forward compatibility. */
export const PIN_SCRYPT_PARAMS = {
  N: 16384,
  r: 8,
  p: 1,
  keyLen: 64,
  saltBytes: 16,
} as const;

/** Salted `scrypt` Sign-Off PIN secret stored in `@forge/kvs` (`kvs.setSecret`). */
export interface StoredPinCredential {
  readonly version: 1;
  readonly scryptParams: typeof PIN_SCRYPT_PARAMS;
  readonly saltHex: string;
  readonly hashHex: string;
  readonly enrolledAtUtc: string;
  readonly updatedAtUtc: string;
}

/** Raw lockout counter and expiration timestamp persisted in `pin:lockout:<accountId>`. */
export interface PinLockoutState {
  readonly failedAttempts: number;
  readonly lockedUntilUtc: string | null;
}

/** Normalized lockout status evaluated relative to `nowMs`. */
export interface PinLockoutEvaluation {
  readonly locked: boolean;
  readonly failedAttempts: number;
  readonly lockedUntilUtc: string | null;
  readonly remainingSeconds: number;
}

/** Result returned by `validatePinComplexity`. */
export interface PinComplexityResult {
  readonly valid: boolean;
  readonly reason: string | null;
}

// -----------------------------------------------------------------------------
// Complexity Validation
// -----------------------------------------------------------------------------

/**
 * Detects strictly ascending or descending modulo-10 numeric sequences
 * (e.g., `123456`, `890123`, `654321`) to reject trivial Sign-Off PINs.
 */
function isSequentialDigits(pin: string): boolean {
  let asc = true;
  let desc = true;
  for (let i = 1; i < pin.length; i += 1) {
    const prev = pin.charCodeAt(i - 1) - 48;
    const curr = pin.charCodeAt(i) - 48;
    if ((prev + 1) % 10 !== curr) {
      asc = false;
    }
    if ((prev + 9) % 10 !== curr) {
      desc = false;
    }
  }
  return asc || desc;
}

/**
 * Enforces ClinGuard's Sign-Off PIN rules: 6–12 numeric digits, no all-identical
 * digits (`111111`), and no trivial ascending/descending digit sequences.
 */
export function validatePinComplexity(rawPin: unknown): PinComplexityResult {
  if (typeof rawPin !== 'string') {
    return { valid: false, reason: 'Sign-Off PIN must be a numeric string.' };
  }
  const pin = rawPin.trim();
  if (!/^\d+$/.test(pin)) {
    return { valid: false, reason: 'Sign-Off PIN must contain only numeric digits (0-9).' };
  }
  if (pin.length < PIN_MIN_LENGTH || pin.length > PIN_MAX_LENGTH) {
    return {
      valid: false,
      reason: `Sign-Off PIN must be between ${PIN_MIN_LENGTH} and ${PIN_MAX_LENGTH} digits.`,
    };
  }
  if (/^(\d)\1+$/.test(pin)) {
    return {
      valid: false,
      reason: 'Sign-Off PIN cannot consist of repeated identical digits.',
    };
  }
  if (isSequentialDigits(pin)) {
    return {
      valid: false,
      reason: 'Sign-Off PIN cannot be a trivial sequential pattern (e.g. 123456 or 654321).',
    };
  }
  return { valid: true, reason: null };
}

// -----------------------------------------------------------------------------
// Salted `scrypt` Hashing & Constant-Time Verification
// -----------------------------------------------------------------------------

/** Derives a `keyLen`-byte `scrypt` digest using a generous 32 MiB `maxmem` ceiling for `N=16384`. */
async function deriveScryptKey(
  pin: string,
  salt: Buffer,
  params: { N: number; r: number; p: number; keyLen: number }
): Promise<Buffer> {
  return scryptAsync(pin, salt, params.keyLen, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: 32 * 1024 * 1024,
  });
}

/**
 * Generates a fresh 16-byte random salt and derives a `StoredPinCredential`,
 * preserving `existingEnrolledAtUtc` when updating an enrolled user's PIN.
 */
export async function hashSignOffPin(
  pin: string,
  nowIso: string = new Date().toISOString(),
  existingEnrolledAtUtc?: string
): Promise<StoredPinCredential> {
  const salt = randomBytes(PIN_SCRYPT_PARAMS.saltBytes);
  const derived = await deriveScryptKey(pin, salt, PIN_SCRYPT_PARAMS);
  return {
    version: 1,
    scryptParams: { ...PIN_SCRYPT_PARAMS },
    saltHex: salt.toString('hex'),
    hashHex: derived.toString('hex'),
    enrolledAtUtc: existingEnrolledAtUtc ?? nowIso,
    updatedAtUtc: nowIso,
  };
}

/**
 * Verifies a candidate PIN against a stored `scrypt` credential using `timingSafeEqual`
 * to prevent side-channel length/byte timing leaks.
 */
export async function verifySignOffPin(
  candidatePin: string,
  stored: StoredPinCredential
): Promise<boolean> {
  if (typeof candidatePin !== 'string' || !candidatePin || !stored?.saltHex || !stored?.hashHex) {
    return false;
  }
  const salt = Buffer.from(stored.saltHex, 'hex');
  const expectedHash = Buffer.from(stored.hashHex, 'hex');
  if (salt.length === 0 || expectedHash.length === 0) {
    return false;
  }
  const params = stored.scryptParams ?? PIN_SCRYPT_PARAMS;
  const derived = await deriveScryptKey(candidatePin, salt, params);

  // Guard timingSafeEqual against mismatched buffer lengths on malformed records.
  if (derived.length !== expectedHash.length) {
    return false;
  }
  return timingSafeEqual(derived, expectedHash);
}

// -----------------------------------------------------------------------------
// Lockout State Transitions
// -----------------------------------------------------------------------------

/**
 * Evaluates whether a stored `PinLockoutState` is actively locked at `nowMs`.
 * Once `lockedUntilUtc` expires, the failure counter resets cleanly to `0`.
 */
export function evaluatePinLockout(
  state: PinLockoutState | null | undefined,
  nowMs: number = Date.now()
): PinLockoutEvaluation {
  if (!state) {
    return {
      locked: false,
      failedAttempts: 0,
      lockedUntilUtc: null,
      remainingSeconds: 0,
    };
  }

  const lockedUntilMs = state.lockedUntilUtc ? Date.parse(state.lockedUntilUtc) : Number.NaN;
  if (Number.isFinite(lockedUntilMs)) {
    if (nowMs < lockedUntilMs) {
      return {
        locked: true,
        failedAttempts: state.failedAttempts,
        lockedUntilUtc: state.lockedUntilUtc,
        remainingSeconds: Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000)),
      };
    }

    // Prior lockout window has elapsed; grant a fresh attempt budget.
    return {
      locked: false,
      failedAttempts: 0,
      lockedUntilUtc: null,
      remainingSeconds: 0,
    };
  }

  return {
    locked: false,
    failedAttempts: Math.max(0, state.failedAttempts ?? 0),
    lockedUntilUtc: null,
    remainingSeconds: 0,
  };
}

/**
 * Advances the failure counter after an invalid PIN check and arms a 15-minute
 * lockout once `PIN_MAX_FAILED_ATTEMPTS` consecutive failures are reached.
 */
export function recordPinAttemptFailure(
  currentState: PinLockoutState | null | undefined,
  nowMs: number = Date.now()
): PinLockoutState {
  const evaluated = evaluatePinLockout(currentState, nowMs);
  if (evaluated.locked) {
    return {
      failedAttempts: evaluated.failedAttempts,
      lockedUntilUtc: evaluated.lockedUntilUtc,
    };
  }
  const nextFailures = evaluated.failedAttempts + 1;
  if (nextFailures >= PIN_MAX_FAILED_ATTEMPTS) {
    return {
      failedAttempts: nextFailures,
      lockedUntilUtc: new Date(nowMs + PIN_LOCKOUT_DURATION_MS).toISOString(),
    };
  }
  return {
    failedAttempts: nextFailures,
    lockedUntilUtc: null,
  };
}

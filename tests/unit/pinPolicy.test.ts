import { describe, expect, it } from 'vitest';
import {
  evaluatePinLockout,
  hashSignOffPin,
  PIN_LOCKOUT_DURATION_MS,
  PIN_MAX_FAILED_ATTEMPTS,
  PIN_SCRYPT_PARAMS,
  recordPinAttemptFailure,
  validatePinComplexity,
  verifySignOffPin,
} from '../../src/part11/pinPolicy';

/**
 * Unit tests for `src/part11/pinPolicy.ts`.
 *
 * Covers 21 CFR §11.200 Sign-Off PIN policy: complexity validation (6–12 digits,
 * rejecting repeats/sequences), per-user salted `scrypt` hashing + constant-time
 * verification, and 5-strike / 15-minute lockout transitions.
 */
describe('Sign-Off PIN complexity, scrypt hashing, and lockout policy', () => {
  // Enforce 6-12 numeric digits while blocking repeated digits (`000000`) and monotonic runs (`123456`, `987654`).
  it('accepts 6-12 numeric non-trivial PINs and rejects invalid lengths, non-digits, repeated digits, and sequences', () => {
    expect(validatePinComplexity('482910')).toEqual({ valid: true, reason: null });
    expect(validatePinComplexity('839201746512')).toEqual({ valid: true, reason: null });

    expect(validatePinComplexity('12345').valid).toBe(false);
    expect(validatePinComplexity('4829104829104').valid).toBe(false);
    expect(validatePinComplexity('48a910').valid).toBe(false);
    expect(validatePinComplexity('000000').valid).toBe(false);
    expect(validatePinComplexity('77777777').valid).toBe(false);
    expect(validatePinComplexity('123456').valid).toBe(false);
    expect(validatePinComplexity('01234567').valid).toBe(false);
    expect(validatePinComplexity('654321').valid).toBe(false);
    expect(validatePinComplexity('987654').valid).toBe(false);
  });

  // Verify random 16-byte per-credential salts produce distinct 64-byte scrypt hashes and verify cleanly.
  it('hashes PINs with scrypt (N=16384, r=8, p=1, 16-byte salt, 64-byte key) and verifies via timingSafeEqual', async () => {
    const credA = await hashSignOffPin('482910');
    const credB = await hashSignOffPin('482910');

    expect(credA.scryptParams).toEqual(PIN_SCRYPT_PARAMS);
    expect(PIN_SCRYPT_PARAMS).toEqual({ N: 16384, r: 8, p: 1, keyLen: 64, saltBytes: 16 });
    expect(Buffer.from(credA.saltHex, 'hex')).toHaveLength(16);
    expect(Buffer.from(credA.hashHex, 'hex')).toHaveLength(64);
    expect(credA.saltHex).not.toBe(credB.saltHex);
    expect(credA.hashHex).not.toBe(credB.hashHex);

    await expect(verifySignOffPin('482910', credA)).resolves.toBe(true);
    await expect(verifySignOffPin('482911', credA)).resolves.toBe(false);
    await expect(verifySignOffPin('', credA)).resolves.toBe(false);
  });

  // Verify 4 consecutive failures remain unlocked, 5th triggers a 15-minute lock, and expiry resets the counter.
  it('locks signing for 15 minutes after 5 consecutive failed attempts and resets after expiry', () => {
    const t0 = Date.parse('2026-12-07T10:00:00.000Z');
    let state = { failedAttempts: 0, lockedUntilUtc: null as string | null };

    // Attempts 1..4 increment `failedAttempts` without setting `lockedUntilUtc`.
    for (let i = 1; i < PIN_MAX_FAILED_ATTEMPTS; i += 1) {
      state = recordPinAttemptFailure(state, t0 + i * 1000);
      expect(state.failedAttempts).toBe(i);
      expect(state.lockedUntilUtc).toBeNull();
      expect(evaluatePinLockout(state, t0 + i * 1000).locked).toBe(false);
    }

    // 5th consecutive failure arms the 15-minute lockout window.
    const tLock = t0 + 5000;
    state = recordPinAttemptFailure(state, tLock);
    expect(state.failedAttempts).toBe(5);
    expect(state.lockedUntilUtc).toBe(new Date(tLock + PIN_LOCKOUT_DURATION_MS).toISOString());

    // 1 minute into lockout: still locked with 14 minutes remaining; 1ms past expiry: unlocked and cleared.
    const duringLock = evaluatePinLockout(state, tLock + 60_000);
    expect(duringLock.locked).toBe(true);
    expect(duringLock.remainingSeconds).toBe(14 * 60);

    const afterExpiry = evaluatePinLockout(state, tLock + PIN_LOCKOUT_DURATION_MS + 1);
    expect(afterExpiry.locked).toBe(false);
    expect(afterExpiry.failedAttempts).toBe(0);
  });
});

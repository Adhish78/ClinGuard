/**
 * Pure runtime-agnostic string and category-key normalizers.
 *
 * Kept free of `node:*` imports so both backend escalation policy (`escalationPolicy.ts`)
 * and UI Kit frontend surfaces (`admin-page.jsx`) share one canonical implementation.
 */

/** Trims a value if it is a non-empty string, otherwise returns `null`. */
export function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Normalizes category/severity tokens into `UPPER_SNAKE_CASE` for deterministic map lookups. */
export function normalizeCategoryKey(value: unknown): string | null {
  const trimmed = normalizeNonEmptyString(value);
  return trimmed ? trimmed.toUpperCase().replace(/[\s-]+/g, '_') : null;
}

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Unit tests for `src/db/sqlClient.ts`.
 *
 * Verifies TiDB/`@forge/sql` primitive normalizers (`BIGINT`, UTC `DATETIME(3)`,
 * `TINYINT(1)` booleans), single-statement/`SHA2()` policy guards, and
 * `ER_DUP_ENTRY` conflict mapping across both mock and real `ForgeSQLAPIError` shapes.
 */

// Hoist `@forge/sql` mock spies so `vi.mock(...)` shares references with test assertions.
const { mockExecute, mockBindParams, mockPrepare } = vi.hoisted(() => {
  const execute = vi.fn();
  const bindParams = vi.fn(() => ({ execute }));
  const prepare = vi.fn(() => ({ bindParams }));
  return { mockExecute: execute, mockBindParams: bindParams, mockPrepare: prepare };
});

vi.mock('@forge/sql', () => ({
  sql: { prepare: mockPrepare },
  errorCodes: {
    UNKNOWN_ERROR: 'UNKNOWN_ERROR',
    SQL_EXECUTION_ERROR: 'SQL_EXECUTION_ERROR',
    INVALID_SQL_QUERY: 'INVALID_SQL_QUERY',
    QUERY_TIMED_OUT: 'QUERY_TIMED_OUT',
    APP_NOT_ENABLED: 'APP_NOT_ENABLED',
  },
}));

import {
  SqlConflictError,
  SqlQueryPolicyError,
  clampSqlLimit,
  executeQuery,
  executeUpdate,
  parseSqlBigInt,
  parseSqlBool,
  parseSqlUtcDateTime,
  toSqlBigInt,
  toSqlBool,
  toSqlUtcDateTime,
  tryInsertIdempotent,
} from '../../src/db/sqlClient';

describe('sqlClient primitive normalizers', () => {
  // TiDB returns BIGINT values as decimal strings in JSON responses; round-trip safely via `bigint`.
  describe('BIGINT conversion', () => {
    it('serializes bigint and safe integers to decimal strings', () => {
      expect(toSqlBigInt(0)).toBe('0');
      expect(toSqlBigInt(42)).toBe('42');
      expect(toSqlBigInt(9007199254740993n)).toBe('9007199254740993');
    });

    it('rejects non-integer or non-finite numbers when converting to BIGINT', () => {
      expect(() => toSqlBigInt(1.5)).toThrow();
      expect(() => toSqlBigInt(Number.NaN)).toThrow();
      expect(() => toSqlBigInt(Number.POSITIVE_INFINITY)).toThrow();
    });

    it('parses TiDB JSON-serialized BIGINT strings, numbers, and bigints', () => {
      expect(parseSqlBigInt('9007199254740993')).toBe(9007199254740993n);
      expect(parseSqlBigInt(7)).toBe(7n);
      expect(parseSqlBigInt(12n)).toBe(12n);
    });

    it('throws on null, undefined, or non-integer BIGINT values', () => {
      expect(() => parseSqlBigInt(null)).toThrow();
      expect(() => parseSqlBigInt(undefined)).toThrow();
      expect(() => parseSqlBigInt('')).toThrow();
      expect(() => parseSqlBigInt('abc')).toThrow();
      expect(() => parseSqlBigInt('12.34')).toThrow();
    });
  });

  // Normalize JS Dates and offset ISO timestamps to TiDB `DATETIME(3)` UTC strings and back.
  describe('UTC DATETIME(3) normalization', () => {
    it('formats Date and ISO strings to UTC YYYY-MM-DD HH:MM:SS.SSS', () => {
      expect(toSqlUtcDateTime(new Date('2026-12-06T23:40:01.045Z'))).toBe('2026-12-06 23:40:01.045');
      expect(toSqlUtcDateTime('2026-12-06T18:30:00.5+05:30')).toBe('2026-12-06 13:00:00.500');
      expect(toSqlUtcDateTime('2026-12-06 04:05:06')).toBe('2026-12-06 04:05:06.000');
    });

    it('rejects invalid dates when formatting UTC DATETIME(3)', () => {
      expect(() => toSqlUtcDateTime('not-a-date')).toThrow();
      expect(() => toSqlUtcDateTime(new Date(Number.NaN))).toThrow();
    });

    it('normalizes MySQL DATETIME(3) and ISO strings to strict ISO-8601 UTC Z', () => {
      expect(parseSqlUtcDateTime('2026-12-06 23:40:01.045')).toBe('2026-12-06T23:40:01.045Z');
      expect(parseSqlUtcDateTime('2026-12-06 23:40:01')).toBe('2026-12-06T23:40:01.000Z');
      expect(parseSqlUtcDateTime('2026-12-06T23:40:01Z')).toBe('2026-12-06T23:40:01.000Z');
      expect(parseSqlUtcDateTime(new Date('2026-12-06T23:40:01.123Z'))).toBe('2026-12-06T23:40:01.123Z');
    });

    it('rejects invalid or empty datetime strings', () => {
      expect(() => parseSqlUtcDateTime('')).toThrow();
      expect(() => parseSqlUtcDateTime('invalid')).toThrow();
    });
  });

  // TiDB stores booleans as TINYINT(1) (`0` / `1`), which may hydrate as number, boolean, or string.
  describe('BOOLEAN / TINYINT(1) normalization', () => {
    it('serializes booleans to 0 or 1', () => {
      expect(toSqlBool(true)).toBe(1);
      expect(toSqlBool(false)).toBe(0);
    });

    it('parses numbers, booleans, and numeric strings into booleans', () => {
      expect(parseSqlBool(1)).toBe(true);
      expect(parseSqlBool(0)).toBe(false);
      expect(parseSqlBool(true)).toBe(true);
      expect(parseSqlBool(false)).toBe(false);
      expect(parseSqlBool('1')).toBe(true);
      expect(parseSqlBool('0')).toBe(false);
      expect(parseSqlBool(null)).toBe(false);
      expect(parseSqlBool(undefined)).toBe(false);
    });
  });

  // Verify prepared-statement binding, SQL policy enforcement, and `ER_DUP_ENTRY` handling.
  describe('prepared queries and ER_DUP_ENTRY mapping', () => {
    beforeEach(() => {
      mockPrepare.mockClear();
      mockBindParams.mockClear();
      mockExecute.mockReset();
    });

    it('executes positional ? prepared SELECT queries and returns rows', async () => {
      mockExecute.mockResolvedValueOnce({ rows: [{ id: 'row-1', seq_no: '3' }] });
      const rows = await executeQuery<{ id: string; seq_no: string }>(
        'SELECT id, seq_no FROM part11_ledger WHERE issue_key = ?',
        ['CLIN-12']
      );

      expect(mockPrepare).toHaveBeenCalledWith('SELECT id, seq_no FROM part11_ledger WHERE issue_key = ?');
      expect(mockBindParams).toHaveBeenCalledWith('CLIN-12');
      expect(rows).toEqual([{ id: 'row-1', seq_no: '3' }]);
    });

    // Multi-statement queries and TiDB-unsupported `SHA2()` must fail before hitting `@forge/sql`.
    it('rejects multi-statement queries and SHA2() calls before hitting @forge/sql', async () => {
      await expect(executeQuery('SELECT 1; SELECT 2')).rejects.toThrow(SqlQueryPolicyError);
      await expect(executeUpdate("SELECT SHA2('abc', 256)")).rejects.toThrow(SqlQueryPolicyError);
      expect(mockPrepare).not.toHaveBeenCalled();
    });

    it('maps SQL_EXECUTION_ERROR ER_DUP_ENTRY to SqlConflictError and handles idempotent inserts', async () => {
      // Simulate direct `error.debug` shape first, then test `tryInsertIdempotent` swallow semantics.
      const dupError = Object.assign(new Error('Duplicate entry'), {
        code: 'SQL_EXECUTION_ERROR',
        debug: { code: 'ER_DUP_ENTRY', errno: 1062 },
      });
      mockExecute.mockRejectedValueOnce(dupError);

      await expect(
        executeUpdate('INSERT INTO deviation_events (id) VALUES (?)', ['id-1'])
      ).rejects.toThrow(SqlConflictError);

      mockExecute.mockRejectedValueOnce(dupError);
      const idempotent = await tryInsertIdempotent(
        'INSERT INTO deviation_events (id) VALUES (?)',
        ['id-1']
      );
      expect(idempotent).toEqual({ inserted: false, affectedRows: 0 });

      // Also verify real ForgeSQLAPIError shape where debug lives under error.context.debug
      const forgeApiDupError = Object.assign(new Error('SQL execution error'), {
        code: 'SQL_EXECUTION_ERROR',
        context: { debug: { code: 'ER_DUP_ENTRY', errno: 1062, sqlMessage: 'Duplicate entry' } },
      });
      mockExecute.mockRejectedValueOnce(forgeApiDupError);
      await expect(
        executeUpdate('INSERT INTO deviation_events (id) VALUES (?)', ['id-1'])
      ).rejects.toThrow(SqlConflictError);
    });

    it('rethrows non-conflict SQL errors unchanged', async () => {
      const timeoutError = Object.assign(new Error('Query timed out'), {
        code: 'QUERY_TIMED_OUT',
      });
      mockExecute.mockRejectedValueOnce(timeoutError);

      await expect(executeUpdate('DELETE FROM digest_feed')).rejects.toBe(timeoutError);
    });

    it('clamps pagination limits to safe integers for literal SQL LIMIT clauses', () => {
      expect(clampSqlLimit(undefined, 50, 200)).toBe(50);
      expect(clampSqlLimit(Number.NaN, 50, 200)).toBe(50);
      expect(clampSqlLimit(-5, 50, 200)).toBe(1);
      expect(clampSqlLimit(12.9, 50, 200)).toBe(12);
      expect(clampSqlLimit(999, 50, 200)).toBe(200);
    });
  });
});

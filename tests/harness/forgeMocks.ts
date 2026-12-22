import type { AsyncEvent } from '@forge/events';
import { vi } from 'vitest';

/**
 * Pure-TypeScript Forge SDK mock harness (`tests/harness/forgeMocks.ts`).
 *
 * Lives strictly outside `src/` so test doubles are never bundled into Forge
 * deployments. Provides stateful, in-memory implementations of `@forge/sql`
 * (TiDB DDL/DML subset), `@forge/kvs`, `@forge/events`, `@forge/api`,
 * `@forge/realtime`, and `@forge/teamwork-graph` so integration tests can
 * exercise resolvers, triggers, queue consumers, Rovo actions, and connectors
 * end-to-end without live Atlassian Cloud infrastructure.
 */

// =============================================================================
// 1. Mock State & Record Contracts
// =============================================================================

/** In-memory table storage and extracted UNIQUE key groups for a DDL table. */
export interface MockTableDef {
  name: string;
  ddl: string;
  uniqueGroups: string[][];
  rows: Record<string, unknown>[];
}

/** Captured `@forge/events` queue item including delay, concurrency, and attempt count. */
export interface QueuedEventRecord {
  queueKey: string;
  jobId: string;
  eventId: string;
  body: Record<string, unknown>;
  delayInSeconds?: number;
  concurrency?: { key: string; limit: number };
  attempts: number;
}

/** Recorded `@forge/realtime` publish call (`publish` vs `publishGlobal`). */
export interface RealtimePublishRecord {
  kind: 'context' | 'global';
  channel: string;
  payload: unknown;
  options?: unknown;
}

/** Recorded `@forge/api` call used to assert `asApp()` vs `asUser()` and endpoint invariants. */
export interface ApiCallRecord {
  actor: 'app' | 'user';
  product: 'jira' | 'confluence' | 'teamwork-graph';
  path: string;
  method: string;
  body?: unknown;
}

/** Recorded Teamwork Graph connector orchestration call (`scheduleOrUpdateTask` / `updateTaskStatus`). */
export interface GraphTaskRecord {
  kind: 'scheduleOrUpdateTask' | 'updateTaskStatus';
  connectionId: string;
  taskId: string;
  request: Record<string, unknown>;
}

/** Minimal in-memory representation of a Jira issue (`id`, `key`, `fields`). */
export interface MockJiraIssue {
  readonly id: string;
  readonly key: string;
  readonly fields: Record<string, unknown>;
}

/** Minimal in-memory representation of a Jira issue-to-issue link. */
export interface MockJiraIssueLink {
  readonly id?: string;
  readonly type: string;
  readonly inwardIssue: string;
  readonly outwardIssue: string;
}

/** Minimal in-memory representation of a Jira Remote Issue Link (e.g., Confluence SOP link). */
export interface MockJiraRemoteLink {
  readonly issueKey: string;
  readonly globalId?: string;
  readonly object: Record<string, unknown>;
}

/** Minimal in-memory representation of a Confluence Cloud v2 space. */
export interface MockConfluenceSpace {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly type: 'global' | 'personal' | string;
  readonly status: 'current' | 'archived' | string;
  readonly _links?: { readonly webui?: string };
}

/** Minimal in-memory representation of a Confluence Cloud v2 page. */
export interface MockConfluencePage {
  id: string;
  spaceId: string;
  title: string;
  status: string;
  body?: {
    representation: string;
    value: string;
  };
  _links?: { webui?: string };
}

/** Minimal in-memory representation of a Confluence Cloud v2 page content property. */
export interface MockConfluencePageProperty {
  id: string;
  key: string;
  value: unknown;
  version: { number: number; message?: string };
}

/**
 * Shared mutable state backing all mocked Forge modules for a single test run.
 * Tests typically create one instance per suite and reset it in `beforeEach`.
 */
export interface ForgeMockState {
  tables: Map<string, MockTableDef>;
  sqlNowOverride: Date | null;
  migrations: Array<{ name: string; statement: string }>;
  migrationsInitialized: boolean;
  appliedMigrations: Map<string, Date>;
  migrationFailuresRemaining: number;
  kvs: Map<string, unknown>;
  kvsSecrets: Map<string, unknown>;
  queues: Map<string, QueuedEventRecord[]>;
  activeConcurrencyLocks: Map<string, number>;
  maxConcurrentSeenByKey: Map<string, number>;
  realtimePublishes: RealtimePublishRecord[];
  signedRealtimeTokens: Array<{ channel: string; claims: unknown; permissions: unknown }>;
  graphObjects: Map<string, Record<string, unknown>>;
  graphObjectProperties: Map<string, Record<string, string>>;
  graphSetObjectsCalls: Array<{
    connectionId: string;
    objectIds: string[];
    properties?: Record<string, string>;
  }>;
  graphDeleteCalls: Array<{
    connectionId: string;
    objectType: string;
    properties: Record<string, string>;
  }>;
  sqlStatements: string[];
  graphRejectedObjectIds: Set<string>;
  graphSetObjectsError: string | null;
  graphScheduleTaskError: string | null;
  graphTasks: Map<string, GraphTaskRecord>;
  graphTaskStatusUpdates: Array<Record<string, unknown>>;
  apiCalls: ApiCallRecord[];
  userPermissions: Record<string, boolean>;
  apiHandlers: Array<{
    match: (req: ApiCallRecord) => boolean;
    handle: (req: ApiCallRecord) => {
      status: number;
      body: unknown;
      headers?: Record<string, string>;
    };
  }>;
  jiraFields: Array<{ id: string; name: string; key?: string }>;
  jiraProjects: Array<{ id: string; key: string; name: string }>;
  jiraProjectIssueTypes: Map<
    string,
    Array<{ id: string; name: string; subtask?: boolean }>
  >;
  jiraIssues: Map<string, MockJiraIssue>;
  jiraIssueProperties: Map<string, Map<string, unknown>>;
  jiraIssueLinks: MockJiraIssueLink[];
  jiraRemoteLinks: MockJiraRemoteLink[];
  jiraComments: Map<
    string,
    Array<{ id: string; body: unknown; created: string; author?: { accountId?: string } }>
  >;
  jiraSecurityLevels: Array<{ id: string; name: string; description?: string }>;
  jiraIssueCounter: number;
  jiraCommentCounter: number;
  jiraIssueLinkCounter: number;
  confluenceSpaces: MockConfluenceSpace[];
  confluencePages: MockConfluencePage[];
  confluencePageProperties: Map<string, MockConfluencePageProperty[]>;
  confluencePageCounter: number;
  confluencePropertyCounter: number;
  grantedScopes: Set<string> | null;
}

// =============================================================================
// 2. Default Fixture Seeders & State Lifecycle
// =============================================================================

/** Seeds standard Default and ClinGuard PHI Quarantine Jira issue security levels. */
function defaultJiraSecurityLevels(): Array<{ id: string; name: string; description?: string }> {
  return [
    { id: '10000', name: 'Default', description: 'Standard project visibility' },
    {
      id: '10099',
      name: 'QA Quarantine — PHI Flagged',
      description: 'Restricted visibility for PHI-flagged issues',
    },
  ];
}

/** Seeds permissive Jira project permissions (`BROWSE_PROJECTS`, `EDIT_ISSUES`, `ADMINISTER_PROJECTS`). */
function defaultPermissions(): Record<string, boolean> {
  return {
    BROWSE_PROJECTS: true,
    EDIT_ISSUES: true,
    ADMINISTER_PROJECTS: true,
  };
}

/** Seeds ClinGuard's default accessible Jira project (`CLIN`). */
function defaultJiraProjects(): Array<{ id: string; key: string; name: string }> {
  return [{ id: '10000', key: 'CLIN', name: 'ClinGuard Clinical' }];
}

/** Default Jira issue types returned for projects without explicit `jiraProjectIssueTypes` overrides. */
function defaultJiraIssueTypes(): Array<{ id: string; name: string; subtask?: boolean }> {
  return [
    { id: '10001', name: 'Major CAPA', subtask: false },
    { id: '10002', name: 'EHR Build Change', subtask: false },
    { id: '10003', name: 'Protocol Deviation', subtask: false },
    { id: '10004', name: 'Task', subtask: false },
    { id: '10005', name: 'Bug', subtask: false },
    { id: '10006', name: 'Sub-task', subtask: true },
  ];
}

/** Seeds ClinGuard's five custom clinical metadata Jira fields (`Trial ID` through `Subject Pseudonym Token`). */
function defaultJiraFields(): Array<{ id: string; name: string; key?: string }> {
  return [
    { id: 'customfield_10100', name: 'Trial ID', key: 'customfield_10100' },
    { id: 'customfield_10101', name: 'Site Code', key: 'customfield_10101' },
    { id: 'customfield_10102', name: 'Deviation Severity', key: 'customfield_10102' },
    { id: 'customfield_10103', name: 'Deviation Category', key: 'customfield_10103' },
    { id: 'customfield_10104', name: 'Subject Pseudonym Token', key: 'customfield_10104' },
  ];
}

/** Allocates a fresh `ForgeMockState` populated with default Jira fields, permissions, and security levels. */
export function createForgeMockState(): ForgeMockState {
  return {
    tables: new Map(),
    sqlNowOverride: null,
    migrations: [],
    migrationsInitialized: false,
    appliedMigrations: new Map(),
    migrationFailuresRemaining: 0,
    kvs: new Map(),
    kvsSecrets: new Map(),
    queues: new Map(),
    activeConcurrencyLocks: new Map(),
    maxConcurrentSeenByKey: new Map(),
    realtimePublishes: [],
    signedRealtimeTokens: [],
    graphObjects: new Map(),
    graphObjectProperties: new Map(),
    graphSetObjectsCalls: [],
    graphDeleteCalls: [],
    sqlStatements: [],
    graphRejectedObjectIds: new Set(),
    graphSetObjectsError: null,
    graphScheduleTaskError: null,
    graphTasks: new Map(),
    graphTaskStatusUpdates: [],
    apiCalls: [],
    userPermissions: defaultPermissions(),
    apiHandlers: [],
    jiraFields: defaultJiraFields(),
    jiraProjects: defaultJiraProjects(),
    jiraProjectIssueTypes: new Map(),
    jiraIssues: new Map(),
    jiraIssueProperties: new Map(),
    jiraIssueLinks: [],
    jiraRemoteLinks: [],
    jiraComments: new Map(),
    jiraSecurityLevels: defaultJiraSecurityLevels(),
    jiraIssueCounter: 100,
    jiraCommentCounter: 500,
    jiraIssueLinkCounter: 900,
    confluenceSpaces: [],
    confluencePages: [],
    confluencePageProperties: new Map(),
    confluencePageCounter: 1000,
    confluencePropertyCounter: 1,
    grantedScopes: null,
  };
}

/** Resets an existing `ForgeMockState` in-place so `vi.doMock` module closures stay bound to the same object. */
export function resetForgeMockState(state: ForgeMockState): void {
  state.tables.clear();
  state.sqlNowOverride = null;
  state.migrations = [];
  state.migrationsInitialized = false;
  state.appliedMigrations.clear();
  state.migrationFailuresRemaining = 0;
  state.kvs.clear();
  state.kvsSecrets.clear();
  state.queues.clear();
  state.activeConcurrencyLocks.clear();
  state.maxConcurrentSeenByKey.clear();
  state.realtimePublishes = [];
  state.signedRealtimeTokens = [];
  state.graphObjects.clear();
  state.graphObjectProperties.clear();
  state.graphSetObjectsCalls = [];
  state.graphDeleteCalls = [];
  state.sqlStatements = [];
  state.graphRejectedObjectIds.clear();
  state.graphSetObjectsError = null;
  state.graphScheduleTaskError = null;
  state.graphTasks.clear();
  state.graphTaskStatusUpdates = [];
  state.apiCalls = [];
  state.userPermissions = defaultPermissions();
  state.apiHandlers = [];
  state.jiraFields = defaultJiraFields();
  state.jiraProjects = defaultJiraProjects();
  state.jiraProjectIssueTypes.clear();
  state.jiraIssues.clear();
  state.jiraIssueProperties.clear();
  state.jiraIssueLinks = [];
  state.jiraRemoteLinks = [];
  state.jiraComments.clear();
  state.jiraSecurityLevels = defaultJiraSecurityLevels();
  state.jiraIssueCounter = 100;
  state.jiraCommentCounter = 500;
  state.jiraIssueLinkCounter = 900;
  state.confluenceSpaces = [];
  state.confluencePages = [];
  state.confluencePageProperties.clear();
  state.confluencePageCounter = 1000;
  state.confluencePropertyCounter = 1;
  state.grantedScopes = null;
}

// =============================================================================
// 3. In-Memory `@forge/sql` / TiDB Subset Engine
// =============================================================================

/**
 * Parses a `CREATE TABLE` DDL statement to extract the table name and all
 * inline or composite `UNIQUE` column groups enforced on `INSERT`.
 */
function parseCreateTableDdl(statement: string): { tableName: string; uniqueGroups: string[][] } {
  const tableMatch = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([a-zA-Z0-9_]+)`?\s*\(([\s\S]*)\)/i.exec(
    statement
  );
  if (!tableMatch) {
    throw new Error(`Unsupported DDL statement in mock: ${statement}`);
  }
  const tableName = tableMatch[1];
  const body = tableMatch[2];
  const uniqueGroups: string[][] = [];

  // Scan each line of the DDL body for column-level `UNIQUE` and table-level `UNIQUE (...)`.
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim().replace(/,$/, '');
    const inlineColUnique = /^`?([a-zA-Z0-9_]+)`?\s+.*\bUNIQUE\b/i.exec(line);
    if (inlineColUnique && !/^UNIQUE\b/i.test(line)) {
      uniqueGroups.push([inlineColUnique[1]]);
    }
    const compositeUnique = /^UNIQUE(?:\s+KEY)?(?:\s+[a-zA-Z0-9_]+)?\s*\(([^)]+)\)/i.exec(line);
    if (compositeUnique) {
      uniqueGroups.push(
        compositeUnique[1]
          .split(',')
          .map((c) => c.trim().replace(/`/g, ''))
          .filter(Boolean)
      );
    }
  }

  return { tableName, uniqueGroups };
}

/**
 * Builds an Error matching the real `@forge/sql` `ForgeSQLAPIError` shape where
 * MySQL/TiDB driver metadata lives under `error.context.debug`.
 */
function makeSqlExecutionError(code: string, errno: number, sqlMessage: string): Error {
  return Object.assign(new Error(sqlMessage), {
    code: 'SQL_EXECUTION_ERROR',
    context: {
      debug: { code, errno, sqlMessage },
    },
  });
}

/** Registers an empty mock table from DDL if it does not already exist in `state.tables`. */
function ensureMockTableFromDdl(state: ForgeMockState, statement: string): void {
  const { tableName, uniqueGroups } = parseCreateTableDdl(statement);
  if (!state.tables.has(tableName)) {
    state.tables.set(tableName, {
      name: tableName,
      ddl: statement,
      uniqueGroups,
      rows: [],
    });
  }
}

/** Returns the named mock table or throws `ER_NO_SUCH_TABLE` (1146) matching TiDB behavior. */
function ensureTable(state: ForgeMockState, tableName: string): MockTableDef {
  const table = state.tables.get(tableName);
  if (!table) {
    throw makeSqlExecutionError('ER_NO_SUCH_TABLE', 1146, `Table '${tableName}' doesn't exist`);
  }
  return table;
}

/** Parses numeric columns and TiDB stringified BIGINT values; returns `null` for non-integer strings. */
function parseMockNumeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

/** Parses `Date`, ISO-8601, or MySQL `YYYY-MM-DD HH:MM:SS` UTC strings to epoch milliseconds. */
function parseMockSqlTimestamp(value: unknown): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value !== 'string') {
    return Number.NaN;
  }
  const trimmed = value.trim();
  if (/^-?\d+$/.test(trimmed)) {
    return Number.NaN;
  }

  // Normalize space-separated MySQL DATETIME literals as explicit UTC before `Date.parse`.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  return Date.parse(normalized);
}

/**
 * Compiles a flat `AND`-joined SQL `WHERE` clause and positional `?` parameters
 * into a row predicate. Supports `IS NULL`, `IS NOT NULL`, `DATE_SUB(UTC_TIMESTAMP(), ...)`,
 * `IN (...)`, and binary comparisons (`=`, `!=`, `>=`, `<=`, `>`, `<`).
 */
function buildWherePredicate(
  state: ForgeMockState,
  whereClause: string,
  params: unknown[],
  startIdx: number
): { predicate: (row: Record<string, unknown>) => boolean; nextParamIdx: number } {
  let paramIdx = startIdx;
  const conditions = whereClause.split(/\s+AND\s+/i).map((c) => c.trim());
  const predicates: Array<(row: Record<string, unknown>) => boolean> = conditions.map((cond) => {
    const isNullMatch = /^`?([a-zA-Z0-9_]+)`?\s+IS\s+NULL$/i.exec(cond);
    if (isNullMatch) {
      const col = isNullMatch[1];
      return (row) => row[col] === null || row[col] === undefined;
    }

    const isNotNullMatch = /^`?([a-zA-Z0-9_]+)`?\s+IS\s+NOT\s+NULL$/i.exec(cond);
    if (isNotNullMatch) {
      const col = isNotNullMatch[1];
      return (row) => row[col] !== null && row[col] !== undefined;
    }

    // Trailing-window comparisons honor `state.sqlNowOverride` for deterministic threshold/SLA tests.
    const dateSubMatch =
      /^`?([a-zA-Z0-9_]+)`?\s*>=\s*DATE_SUB\(UTC_TIMESTAMP\(\),\s*INTERVAL\s+(\d+|\?)\s+DAY\)$/i.exec(
        cond
      );
    if (dateSubMatch) {
      const col = dateSubMatch[1];
      const days =
        dateSubMatch[2] === '?'
          ? Number(params[paramIdx++])
          : Number.parseInt(dateSubMatch[2], 10);
      const nowMs = (state.sqlNowOverride ?? new Date()).getTime();
      const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;
      return (row) => {
        const ts = parseMockSqlTimestamp(row[col]);
        return Number.isFinite(ts) && ts >= cutoffMs;
      };
    }

    const inMatch = /^`?([a-zA-Z0-9_]+)`?\s+IN\s*\(([^)]+)\)$/i.exec(cond);
    if (inMatch) {
      const col = inMatch[1];
      const placeholders = inMatch[2].split(',').map((t) => t.trim());
      const values = placeholders.map((p) => (p === '?' ? params[paramIdx++] : p));
      return (row) => values.includes(row[col]);
    }

    const cmpMatch = /^`?([a-zA-Z0-9_]+)`?\s*(=|!=|>=|<=|>|<)\s*\?$/i.exec(cond);
    if (cmpMatch) {
      const col = cmpMatch[1];
      const op = cmpMatch[2];
      const val = params[paramIdx++];
      return (row) => {
        const rv = row[col];

        // 1. Compare numerically first when both sides are integers/stringified BIGINTs.
        const rNumeric = parseMockNumeric(rv);
        const vNumeric = parseMockNumeric(val);
        if (rNumeric !== null && vNumeric !== null) {
          if (op === '=') return rNumeric === vNumeric;
          if (op === '!=') return rNumeric !== vNumeric;
          if (op === '>=') return rNumeric >= vNumeric;
          if (op === '<=') return rNumeric <= vNumeric;
          if (op === '>') return rNumeric > vNumeric;
          return rNumeric < vNumeric;
        }
        if (op === '=') return rv === val;
        if (op === '!=') return rv !== val;

        // 2. Fall back to timestamp comparison for range operators on DATETIME columns.
        const rNum = typeof rv === 'number' ? rv : parseMockSqlTimestamp(rv);
        const vNum = typeof val === 'number' ? val : parseMockSqlTimestamp(val);
        if (Number.isFinite(rNum) && Number.isFinite(vNum)) {
          if (op === '>=') return rNum >= vNum;
          if (op === '<=') return rNum <= vNum;
          if (op === '>') return rNum > vNum;
          return rNum < vNum;
        }

        // 3. Final fallback to lexicographic string ordering.
        const rs = String(rv ?? '');
        const vs = String(val ?? '');
        if (op === '>=') return rs >= vs;
        if (op === '<=') return rs <= vs;
        if (op === '>') return rs > vs;
        return rs < vs;
      };
    }

    throw new Error(`Unsupported WHERE condition in mock harness: ${cond}`);
  });

  return {
    predicate: (row) => predicates.every((pred) => pred(row)),
    nextParamIdx: paramIdx,
  };
}

/**
 * Executes a single prepared/raw SQL statement against `state.tables` and logs
 * every query in `state.sqlStatements` for test assertions.
 */
function executeInMemorySql(state: ForgeMockState, rawQuery: string, params: unknown[]): { rows: unknown } {
  const query = rawQuery.trim().replace(/;\s*$/, '');
  state.sqlStatements.push(query);

  // `SHOW TABLES` is used by migration verification checks.
  if (/^SHOW\s+TABLES$/i.test(query)) {
    const rows = Array.from(state.tables.keys()).map((name) => ({ Tables_in_db: name }));
    return { rows };
  }

  // `SELECT COUNT(*) AS <alias>` returns a stringified count matching TiDB wire format.
  const countMatch =
    /^SELECT\s+COUNT\(\*\)\s+AS\s+([a-zA-Z0-9_]+)\s+FROM\s+`?([a-zA-Z0-9_]+)`?(?:\s+WHERE\s+(.+?))?$/i.exec(
      query
    );
  if (countMatch) {
    const alias = countMatch[1];
    const table = ensureTable(state, countMatch[2]);
    let rows = table.rows;
    if (countMatch[3]) {
      const { predicate } = buildWherePredicate(state, countMatch[3], params, 0);
      rows = rows.filter(predicate);
    }
    return { rows: [{ [alias]: String(rows.length) }] };
  }

  const selectAllMatch = /^SELECT\s+\*\s+FROM\s+`?([a-zA-Z0-9_]+)`?$/i.exec(query);
  if (selectAllMatch) {
    const table = ensureTable(state, selectAllMatch[1]);
    return { rows: table.rows.map((r) => ({ ...r })) };
  }

  // Rich `SELECT <cols> FROM <table> [WHERE ...] [ORDER BY ...] [LIMIT ...]` pipeline.
  const selectRichMatch =
    /^SELECT\s+(.+?)\s+FROM\s+`?([a-zA-Z0-9_]+)`?(?:\s+WHERE\s+(.+?))?(?:\s+ORDER\s+BY\s+([a-zA-Z0-9_]+)(?:\s+(ASC|DESC))?)?(?:\s+LIMIT\s+(\?|\d+))?$/i.exec(
      query
    );
  if (selectRichMatch && !/^COUNT\(\*\)/i.test(selectRichMatch[1].trim())) {
    const rawCols = selectRichMatch[1].trim();
    const table = ensureTable(state, selectRichMatch[2]);
    const whereClause = selectRichMatch[3];
    const orderCol = selectRichMatch[4];
    const orderDir = (selectRichMatch[5] ?? 'ASC').toUpperCase();
    const limitToken = selectRichMatch[6];

    let paramIdx = 0;
    let rows = table.rows.map((r) => ({ ...r }));

    if (whereClause) {
      const built = buildWherePredicate(state, whereClause, params, paramIdx);
      paramIdx = built.nextParamIdx;
      rows = rows.filter(built.predicate);
    }

    if (orderCol) {
      rows.sort((a, b) => {
        const an = parseMockNumeric(a[orderCol]);
        const bn = parseMockNumeric(b[orderCol]);
        if (an !== null && bn !== null) {
          const cmp = an < bn ? -1 : an > bn ? 1 : 0;
          return orderDir === 'DESC' ? -cmp : cmp;
        }
        const av = String(a[orderCol] ?? '');
        const bv = String(b[orderCol] ?? '');
        const cmp = av < bv ? -1 : av > bv ? 1 : 0;
        return orderDir === 'DESC' ? -cmp : cmp;
      });
    }

    if (limitToken) {
      const limitVal =
        limitToken === '?' ? Number(params[paramIdx++]) : Number.parseInt(limitToken, 10);
      if (Number.isFinite(limitVal) && limitVal >= 0) {
        rows = rows.slice(0, limitVal);
      }
    }

    if (rawCols !== '*') {
      const cols = rawCols.split(',').map((c) => c.trim().replace(/`/g, ''));
      rows = rows.map((row) => {
        const projected: Record<string, unknown> = {};
        for (const col of cols) {
          projected[col] = row[col] ?? null;
        }
        return projected;
      });
    }

    return { rows };
  }

  // `UPDATE <table> SET col = ?|NULL, ... [WHERE ...]` mutates matching rows in place.
  const updateMatch = /^UPDATE\s+`?([a-zA-Z0-9_]+)`?\s+SET\s+(.+?)(?:\s+WHERE\s+(.+?))?$/i.exec(
    query
  );
  if (updateMatch) {
    const table = ensureTable(state, updateMatch[1]);
    const assignments = updateMatch[2].split(',').map((a) => a.trim());
    let paramIdx = 0;
    const updates: Array<{ col: string; value: unknown }> = assignments.map((item) => {
      const m = /^`?([a-zA-Z0-9_]+)`?\s*=\s*(\?|NULL)$/i.exec(item);
      if (!m) {
        throw new Error(`Unsupported SET clause in mock harness: ${item}`);
      }
      return {
        col: m[1],
        value: m[2] === '?' ? (params[paramIdx++] ?? null) : null,
      };
    });

    const whereClause = updateMatch[3];
    const predicate = whereClause
      ? buildWherePredicate(state, whereClause, params, paramIdx).predicate
      : () => true;

    let affectedRows = 0;
    for (const row of table.rows) {
      if (predicate(row)) {
        for (const u of updates) {
          row[u.col] = u.value;
        }
        affectedRows += 1;
      }
    }

    return {
      rows: {
        affectedRows,
        fieldCount: 0,
        info: '',
        insertId: 0,
        serverStatus: 2,
        warningStatus: 0,
      },
    };
  }

  // `DELETE FROM <table>` clears all rows (used by sandbox reset helpers).
  const deleteAllMatch = /^DELETE\s+FROM\s+`?([a-zA-Z0-9_]+)`?$/i.exec(query);
  if (deleteAllMatch) {
    const table = ensureTable(state, deleteAllMatch[1]);
    const affectedRows = table.rows.length;
    table.rows = [];
    return {
      rows: {
        affectedRows,
        fieldCount: 0,
        info: '',
        insertId: 0,
        serverStatus: 2,
        warningStatus: 0,
      },
    };
  }

  // `INSERT INTO <table> (...) VALUES (...)` enforces all extracted `UNIQUE` groups before appending.
  const insertMatch = /^INSERT\s+INTO\s+`?([a-zA-Z0-9_]+)`?\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)$/i.exec(
    query
  );
  if (insertMatch) {
    const table = ensureTable(state, insertMatch[1]);
    const columns = insertMatch[2].split(',').map((c) => c.trim().replace(/`/g, ''));
    const row: Record<string, unknown> = {};
    columns.forEach((col, index) => {
      row[col] = params[index] ?? null;
    });

    for (const uniqueCols of table.uniqueGroups) {
      const hasConflict = table.rows.some((existing) =>
        uniqueCols.every((col) => existing[col] !== undefined && existing[col] === row[col])
      );
      if (hasConflict) {
        throw makeSqlExecutionError(
          'ER_DUP_ENTRY',
          1062,
          `Duplicate entry for key '${uniqueCols.join('_')}'`
        );
      }
    }

    table.rows.push(row);
    return {
      rows: {
        affectedRows: 1,
        fieldCount: 0,
        info: '',
        insertId: 0,
        serverStatus: 2,
        warningStatus: 0,
      },
    };
  }

  throw new Error(`Unsupported SQL query in mock harness: ${query}`);
}

// =============================================================================
// 4. Forge SDK Module Factory (`@forge/*`)
// =============================================================================

/**
 * Instantiates mock exports for `@forge/sql`, `@forge/kvs`, `@forge/events`,
 * `@forge/api`, `@forge/realtime`, and `@forge/teamwork-graph` bound to `state`.
 */
export function createForgeModulesMock(state: ForgeMockState) {
  let jobCounter = 0;

  // --- 4a. `@forge/sql` & Migration Runner ---
  const migrationRunner = {
    initialize: async () => {
      state.migrationsInitialized = true;
    },
    enqueue: (name: string, statement: string) => {
      if (!state.migrations.some((m) => m.name === name)) {
        state.migrations.push({ name, statement });
      }
      return migrationRunner;
    },
    getEnqueued: () => [...state.migrations],
    list: async () => {
      if (!state.migrationsInitialized) {
        throw makeSqlExecutionError('ER_NO_SUCH_TABLE', 1146, "Table '__migrations' doesn't exist");
      }
      return Array.from(state.appliedMigrations.entries()).map(([name, migratedAt], index) => ({
        id: index + 1,
        name,
        migratedAt,
      }));
    },
    run: async (): Promise<string[]> => {
      if (state.migrationFailuresRemaining > 0) {
        state.migrationFailuresRemaining -= 1;
        throw makeSqlExecutionError('ER_RATE_LIMIT', 429, 'DDL rate limit exceeded (simulated)');
      }
      state.migrationsInitialized = true;
      const newlyApplied: string[] = [];
      for (const migration of state.migrations) {
        if (state.appliedMigrations.has(migration.name)) {
          continue;
        }
        ensureMockTableFromDdl(state, migration.statement);
        state.appliedMigrations.set(migration.name, new Date());
        newlyApplied.push(migration.name);
      }
      return newlyApplied;
    },
  };

  const sqlMock = {
    prepare: (query: string) => {
      let boundParams: unknown[] = [];
      const stmt = {
        get params() {
          return boundParams;
        },
        bindParams: (...args: unknown[]) => {
          boundParams = args;
          return stmt;
        },
        execute: async () => executeInMemorySql(state, query, boundParams),
      };
      return stmt;
    },
    executeRaw: async (query: string) => executeInMemorySql(state, query, []),
    _provision: async () => undefined,
    executeDDL: async (query: string) => {
      ensureMockTableFromDdl(state, query);
      return { rows: [] };
    },
  };

  const forgeSqlModule = {
    sql: sqlMock,
    default: sqlMock,
    migrationRunner,
    errorCodes: {
      UNKNOWN_ERROR: 'UNKNOWN_ERROR',
      SQL_EXECUTION_ERROR: 'SQL_EXECUTION_ERROR',
      INVALID_SQL_QUERY: 'INVALID_SQL_QUERY',
      QUERY_TIMED_OUT: 'QUERY_TIMED_OUT',
      APP_NOT_ENABLED: 'APP_NOT_ENABLED',
    },
  };

  // --- 4b. `@forge/kvs` (App Storage & Secrets) ---
  const kvsClient = {
    get: async <T>(key: string): Promise<T | undefined> => state.kvs.get(key) as T | undefined,
    set: async <T>(key: string, value: T): Promise<void> => {
      state.kvs.set(key, structuredClone(value));
    },
    delete: async (key: string): Promise<void> => {
      state.kvs.delete(key);
    },
    getSecret: async <T>(key: string): Promise<T | undefined> =>
      state.kvsSecrets.get(key) as T | undefined,
    setSecret: async <T>(key: string, value: T): Promise<void> => {
      state.kvsSecrets.set(key, structuredClone(value));
    },
    deleteSecret: async (key: string): Promise<void> => {
      state.kvsSecrets.delete(key);
    },
    batchSet: async <T>(items: Array<{ key: string; value: T }>) => {
      for (const item of items) {
        state.kvs.set(item.key, structuredClone(item.value));
      }
      return { successfulKeys: items.map((i) => i.key), failedKeys: [] };
    },
    batchDelete: async (items: Array<{ key: string }>) => {
      for (const item of items) {
        state.kvs.delete(item.key);
      }
      return { successfulKeys: items.map((i) => i.key), failedKeys: [] };
    },
    batchGet: async <T>(items: Array<{ key: string }>) => ({
      results: items
        .filter((item) => state.kvs.has(item.key))
        .map((item) => ({ key: item.key, value: state.kvs.get(item.key) as T })),
    }),
  };

  const forgeKvsModule = {
    kvs: kvsClient,
    default: kvsClient,
  };

  // --- 4c. `@forge/events` (Async Queues & Retries) ---
  class MockInvocationError extends Error {
    readonly retryAfter?: number;
    readonly retryReason?: string;
    readonly retryData?: Record<string, unknown>;

    constructor(options: {
      retryAfter?: number;
      retryReason?: string;
      retryData?: Record<string, unknown>;
    } = {}) {
      super(options.retryReason ?? 'FUNCTION_RETRY_REQUEST');
      this.name = 'InvocationError';
      this.retryAfter = options.retryAfter;
      this.retryReason = options.retryReason;
      this.retryData = options.retryData;
    }
  }

  class MockQueue<T extends Record<string, unknown> = Record<string, unknown>> {
    readonly key: string;

    constructor(options: { key: string }) {
      this.key = options.key;
    }

    async push(
      events:
        | { body: T; delayInSeconds?: number; concurrency?: { key: string; limit: number } }
        | Array<{ body: T; delayInSeconds?: number; concurrency?: { key: string; limit: number } }>
    ) {
      const list = Array.isArray(events) ? events : [events];
      jobCounter += 1;
      const jobId = `job-${jobCounter}`;
      const existing = state.queues.get(this.key) ?? [];

      list.forEach((evt, idx) => {
        if (!evt || typeof evt !== 'object') {
          throw new Error('Event must be an object.');
        }
        if (!evt.body || typeof evt.body !== 'object' || Array.isArray(evt.body)) {
          throw new Error('Event body must be an object.');
        }
        existing.push({
          queueKey: this.key,
          jobId,
          eventId: `${jobId}-evt-${idx + 1}`,
          body: structuredClone(evt.body),
          delayInSeconds: evt.delayInSeconds,
          concurrency: evt.concurrency,
          attempts: 0,
        });
      });

      state.queues.set(this.key, existing);
      return { jobId };
    }

    getJob() {
      return {
        getStats: async () => ({ success: 0, inProgress: 0, failed: 0 }),
        cancel: async () => undefined,
      };
    }
  }

  const forgeEventsModule = {
    Queue: MockQueue,
    InvocationError: MockInvocationError,
    InvocationErrorCode: {
      FUNCTION_RETRY_REQUEST: 'FUNCTION_RETRY_REQUEST',
    },
  };

  // --- 4d. `@forge/api` (Jira, Confluence & Teamwork Graph REST/GraphQL) ---

  /** Constructs a Fetch-compatible `Response` wrapper for Jira/Confluence/TWG mock replies. */
  function makeResponse(
    status: number,
    body: unknown,
    rawHeaders?: Record<string, string>
  ) {
    const textBody = typeof body === 'string' ? body : JSON.stringify(body);
    const normalizedHeaders = new Map<string, string>();
    if (rawHeaders) {
      for (const [key, value] of Object.entries(rawHeaders)) {
        normalizedHeaders.set(key.toLowerCase(), value);
      }
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status >= 200 && status < 300 ? 'OK' : 'ERROR',
      headers: {
        append: () => undefined,
        delete: () => undefined,
        get: (name: string) => normalizedHeaders.get(name.toLowerCase()) ?? null,
        has: (name: string) => normalizedHeaders.has(name.toLowerCase()),
        set: () => undefined,
        forEach: () => undefined,
      },
      json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
      text: async () => textBody,
      arrayBuffer: async () => new TextEncoder().encode(textBody).buffer,
    };
  }

  /**
   * Routes `api.asApp()` and `api.asUser()` requests, recording every invocation
   * in `state.apiCalls`, checking custom `state.apiHandlers` first, and falling
   * back to built-in Jira REST v3 handlers.
   */
  async function dispatchApi(
    actor: 'app' | 'user',
    product: 'jira' | 'confluence' | 'teamwork-graph',
    urlOrRoute: unknown,
    init?: { method?: string; body?: unknown }
  ) {
    const path = typeof urlOrRoute === 'string' ? urlOrRoute : String(urlOrRoute);
    const method = init?.method ?? 'GET';
    const record: ApiCallRecord = { actor, product, path, method, body: init?.body };
    state.apiCalls.push(record);

    // Custom test handlers override default Jira simulation (e.g., TWG GraphQL or error injection).
    for (const handler of state.apiHandlers) {
      if (handler.match(record)) {
        const res = handler.handle(record);
        return makeResponse(res.status, res.body, res.headers);
      }
    }

    // Permissions check used by user-invoked resolvers and Rovo actions (explicit authz contract).
    if (path.includes('/rest/api/3/mypermissions')) {
      const permissions = Object.fromEntries(
        Object.entries(state.userPermissions).map(([k, havePermission]) => [
          k,
          { havePermission },
        ])
      );
      return makeResponse(200, { permissions });
    }

    if (product === 'jira') {
      const cleanPath = path.split('?')[0];
      const parsedBody =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : ((init?.body as Record<string, unknown> | undefined) ?? undefined);

      // Field metadata & server base URL endpoints.
      if (cleanPath === '/rest/api/3/field' && method === 'GET') {
        return makeResponse(200, state.jiraFields);
      }

      // Paginated Jira project search (`GET /rest/api/3/project/search`).
      if (cleanPath === '/rest/api/3/project/search' && method === 'GET') {
        const queryStr = path.includes('?') ? path.split('?')[1] : '';
        const params = new URLSearchParams(queryStr);
        const requestedKeys = params
          .getAll('keys')
          .flatMap((k) => k.split(','))
          .map((k) => k.trim())
          .filter(Boolean);
        const queryFilter = params.get('query')?.trim().toLowerCase() ?? '';
        const startAt = Number.parseInt(params.get('startAt') ?? '0', 10) || 0;
        const maxResults = Math.min(
          100,
          Math.max(1, Number.parseInt(params.get('maxResults') ?? '50', 10) || 50)
        );

        let filtered = state.jiraProjects;
        if (requestedKeys.length > 0) {
          const keySet = new Set(requestedKeys.map((k) => k.toUpperCase()));
          filtered = filtered.filter((p) => keySet.has(p.key.toUpperCase()));
        }
        if (queryFilter) {
          filtered = filtered.filter(
            (p) =>
              p.key.toLowerCase().includes(queryFilter) ||
              p.name.toLowerCase().includes(queryFilter)
          );
        }

        const values = filtered.slice(startAt, startAt + maxResults);
        return makeResponse(200, {
          startAt,
          maxResults,
          total: filtered.length,
          isLast: startAt + values.length >= filtered.length,
          values: structuredClone(values),
        });
      }

      // Project createmeta issue types (`GET /rest/api/3/issue/createmeta/:projectKey/issuetypes`).
      const createmetaTypesMatch = /^\/rest\/api\/3\/issue\/createmeta\/([^/]+)\/issuetypes$/.exec(
        cleanPath
      );
      if (createmetaTypesMatch && method === 'GET') {
        const projectKey = decodeURIComponent(createmetaTypesMatch[1]).toUpperCase();
        const project = state.jiraProjects.find((p) => p.key.toUpperCase() === projectKey);
        if (!project && state.jiraProjectIssueTypes.size > 0 && !state.jiraProjectIssueTypes.has(projectKey)) {
          return makeResponse(404, { errorMessages: [`No project could be found with key '${projectKey}'.`] });
        }
        const types =
          state.jiraProjectIssueTypes.get(projectKey) ??
          state.jiraProjectIssueTypes.get(decodeURIComponent(createmetaTypesMatch[1])) ??
          defaultJiraIssueTypes();
        return makeResponse(200, {
          startAt: 0,
          maxResults: 50,
          total: types.length,
          isLast: true,
          values: structuredClone(types),
        });
      }

      // Project metadata (`GET /rest/api/3/project/:projectKey`, including `issueTypes`).
      const projectDetailMatch = /^\/rest\/api\/3\/project\/([^/]+)$/.exec(cleanPath);
      if (projectDetailMatch && method === 'GET') {
        const projectKey = decodeURIComponent(projectDetailMatch[1]).toUpperCase();
        const project = state.jiraProjects.find((p) => p.key.toUpperCase() === projectKey);
        if (!project) {
          return makeResponse(404, { errorMessages: [`No project could be found with key '${projectKey}'.`] });
        }
        const types =
          state.jiraProjectIssueTypes.get(project.key) ??
          state.jiraProjectIssueTypes.get(projectKey) ??
          defaultJiraIssueTypes();
        return makeResponse(200, {
          ...structuredClone(project),
          issueTypes: structuredClone(types),
        });
      }

      if (cleanPath === '/rest/api/3/serverInfo' && method === 'GET') {
        return makeResponse(200, { baseUrl: 'https://mock-site.atlassian.net' });
      }

      if (cleanPath === '/rest/api/3/myself' && method === 'GET') {
        return makeResponse(200, {
          accountId: 'mock-user',
          displayName: 'ClinGuard Signer',
          groups: { items: [] },
        });
      }

      if (cleanPath === '/rest/api/3/user/groups' && method === 'GET') {
        return makeResponse(200, []);
      }

      if (cleanPath === '/rest/api/3/user/permission/search' && method === 'GET') {
        const permMatch = /permissions=([^&]+)/.exec(path);
        const acctMatch = /accountId=([^&]+)/.exec(path);
        const requestedPerm = permMatch ? decodeURIComponent(permMatch[1]) : '';
        const acctId = acctMatch ? decodeURIComponent(acctMatch[1]) : 'mock-user';
        const allowed = requestedPerm
          .split(',')
          .some((p) => state.userPermissions[p.trim()] === true);
        return makeResponse(200, allowed ? [{ accountId: acctId }] : []);
      }

      // Issue creation (`POST /rest/api/3/issue`) with optional inline entity properties.
      if (cleanPath === '/rest/api/3/issue' && method === 'POST') {
        state.jiraIssueCounter += 1;
        const rawFields = (parsedBody?.fields as Record<string, unknown>) ?? {};
        const projectKey =
          (rawFields.project as { key?: string } | undefined)?.key ?? 'CLIN';
        const key = `${projectKey}-${state.jiraIssueCounter}`;
        const id = String(10000 + state.jiraIssueCounter);
        const issue: MockJiraIssue = {
          id,
          key,
          fields: {
            status: { name: 'Open', statusCategory: { key: 'new', name: 'To Do' } },
            ...structuredClone(rawFields),
          },
        };
        state.jiraIssues.set(key, issue);
        const propEntries = (parsedBody?.properties as Array<{ key: string; value: unknown }>) ?? [];
        if (propEntries.length > 0) {
          const propMap = state.jiraIssueProperties.get(key) ?? new Map<string, unknown>();
          for (const entry of propEntries) {
            propMap.set(entry.key, structuredClone(entry.value));
          }
          state.jiraIssueProperties.set(key, propMap);
        }
        return makeResponse(201, { id, key, self: `https://mock-site.atlassian.net/rest/api/3/issue/${key}` });
      }

      // Issue entity properties (`GET`/`PUT`/`DELETE /rest/api/3/issue/:key/properties/:prop`).
      const propMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/properties\/([^/]+)$/.exec(cleanPath);
      if (propMatch) {
        const issueKey = decodeURIComponent(propMatch[1]);
        const propKey = decodeURIComponent(propMatch[2]);
        if (!state.jiraIssues.has(issueKey)) {
          return makeResponse(404, { errorMessages: ['Issue not found'] });
        }
        if (method === 'PUT') {
          const propMap = state.jiraIssueProperties.get(issueKey) ?? new Map<string, unknown>();
          propMap.set(propKey, structuredClone(parsedBody));
          state.jiraIssueProperties.set(issueKey, propMap);
          return makeResponse(200, {});
        }
        if (method === 'GET') {
          const propMap = state.jiraIssueProperties.get(issueKey);
          if (!propMap || !propMap.has(propKey)) {
            return makeResponse(404, { errorMessages: ['Property not found'] });
          }
          return makeResponse(200, { key: propKey, value: propMap.get(propKey) });
        }
        if (method === 'DELETE') {
          const propMap = state.jiraIssueProperties.get(issueKey);
          if (!propMap || !propMap.has(propKey)) {
            return makeResponse(404, { errorMessages: ['Property not found'] });
          }
          propMap.delete(propKey);
          return makeResponse(204, {});
        }
      }

      // Remote links (`POST`/`GET /rest/api/3/issue/:key/remotelink`) linking Confluence Controlled SOPs.
      const remoteLinkMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/remotelink$/.exec(cleanPath);
      if (remoteLinkMatch) {
        const issueKey = decodeURIComponent(remoteLinkMatch[1]);
        if (method === 'POST') {
          const globalId = typeof parsedBody?.globalId === 'string' ? parsedBody.globalId : undefined;
          const existingIdx = globalId
            ? state.jiraRemoteLinks.findIndex(
                (l) => l.issueKey === issueKey && l.globalId === globalId
              )
            : -1;
          const record: MockJiraRemoteLink = {
            issueKey,
            globalId,
            object: (parsedBody?.object as Record<string, unknown>) ?? {},
          };
          if (existingIdx >= 0) {
            state.jiraRemoteLinks[existingIdx] = record;
          } else {
            state.jiraRemoteLinks.push(record);
          }
          return makeResponse(201, { id: state.jiraRemoteLinks.length });
        }
        if (method === 'GET') {
          return makeResponse(
            200,
            state.jiraRemoteLinks.filter((l) => l.issueKey === issueKey)
          );
        }
      }

      // Workflow transitions (`21` -> In Progress, `31` -> Done) used by Part 11 CAPA Closed.
      const transitionsMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/.exec(cleanPath);
      if (transitionsMatch) {
        const issueKey = decodeURIComponent(transitionsMatch[1]);
        const issue = state.jiraIssues.get(issueKey);
        if (!issue) {
          return makeResponse(404, { errorMessages: ['Issue not found'] });
        }
        if (method === 'GET') {
          return makeResponse(200, {
            transitions: [
              {
                id: '21',
                name: 'In Progress',
                to: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
              },
              {
                id: '31',
                name: 'Done',
                to: { name: 'Done', statusCategory: { key: 'done', name: 'Done' } },
              },
            ],
          });
        }
        if (method === 'POST') {
          const transitionId = (parsedBody?.transition as { id?: string } | undefined)?.id;
          const nextStatus =
            transitionId === '21'
              ? { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } }
              : { name: 'Done', statusCategory: { key: 'done', name: 'Done' } };
          state.jiraIssues.set(issueKey, {
            ...issue,
            fields: { ...issue.fields, status: nextStatus },
          });
          return makeResponse(204, {});
        }
      }

      // Project-scoped security levels (requires only `read:jira-work`, avoiding `issuesecurityschemes`).
      const projectSecurityMatch = /^\/rest\/api\/3\/project\/([^/]+)\/securitylevel$/.exec(cleanPath);
      if (projectSecurityMatch && method === 'GET') {
        return makeResponse(200, { levels: state.jiraSecurityLevels });
      }

      if (cleanPath === '/rest/api/3/issuesecurityschemes' && method === 'GET') {
        return makeResponse(200, {
          issueSecuritySchemes: [
            {
              id: '10001',
              name: 'ClinGuard Security',
              levels: state.jiraSecurityLevels,
            },
          ],
        });
      }

      // Issue comments (`GET`/`POST` with pagination for Safe-Harbor scanning and clearance notes).
      const commentByIdMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/comment\/([^/]+)$/.exec(cleanPath);
      if (commentByIdMatch && method === 'GET') {
        const issueKey = decodeURIComponent(commentByIdMatch[1]);
        const commentId = decodeURIComponent(commentByIdMatch[2]);
        const list = state.jiraComments.get(issueKey) ?? [];
        const found = list.find((c) => c.id === commentId);
        if (!found) {
          return makeResponse(404, { errorMessages: ['Comment not found'] });
        }
        return makeResponse(200, structuredClone(found));
      }

      const commentsMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(cleanPath);
      if (commentsMatch) {
        const issueKey = decodeURIComponent(commentsMatch[1]);
        if (!state.jiraIssues.has(issueKey)) {
          return makeResponse(404, { errorMessages: ['Issue not found'] });
        }
        if (method === 'GET') {
          const startAtMatch = /startAt=(\d+)/.exec(path);
          const maxResultsMatch = /maxResults=(\d+)/.exec(path);
          const startAt = startAtMatch ? Number.parseInt(startAtMatch[1], 10) : 0;
          const maxResults = maxResultsMatch ? Number.parseInt(maxResultsMatch[1], 10) : 50;
          const all = state.jiraComments.get(issueKey) ?? [];
          const slice = all.slice(startAt, startAt + maxResults);
          return makeResponse(200, {
            startAt,
            maxResults,
            total: all.length,
            comments: structuredClone(slice),
          });
        }
        if (method === 'POST') {
          state.jiraCommentCounter += 1;
          const id = String(state.jiraCommentCounter);
          const entry = {
            id,
            body: structuredClone(parsedBody?.body),
            created: (state.sqlNowOverride ?? new Date()).toISOString(),
            author: { accountId: actor === 'app' ? 'clinguard-app' : 'mock-user' },
          };
          const list = state.jiraComments.get(issueKey) ?? [];
          list.push(entry);
          state.jiraComments.set(issueKey, list);
          return makeResponse(201, structuredClone(entry));
        }
      }

      // Single-issue CRUD (`GET` merges dynamic issueLinks, `PUT` patches fields, `DELETE` cascades).
      const issueMatch = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(cleanPath);
      if (issueMatch) {
        const issueKey = decodeURIComponent(issueMatch[1]);
        const issue = state.jiraIssues.get(issueKey);
        if (!issue) {
          return makeResponse(404, { errorMessages: ['Issue not found'] });
        }
        if (method === 'GET') {
          const cloned = structuredClone(issue);
          const dynamicLinks = state.jiraIssueLinks
            .map((l, idx) => ({ link: l, idx }))
            .filter(({ link }) => link.outwardIssue === issueKey || link.inwardIssue === issueKey)
            .map(({ link, idx }) => ({
              id: link.id ?? `link-${idx}`,
              type: { name: link.type },
              outwardIssue: { key: link.outwardIssue },
              inwardIssue: { key: link.inwardIssue },
            }));
          if (dynamicLinks.length > 0 && !Array.isArray(cloned.fields.issuelinks)) {
            cloned.fields.issuelinks = dynamicLinks;
          }
          return makeResponse(200, cloned);
        }
        if (method === 'PUT') {
          const updatedFields = (parsedBody?.fields as Record<string, unknown>) ?? {};
          state.jiraIssues.set(issueKey, {
            ...issue,
            fields: { ...issue.fields, ...structuredClone(updatedFields) },
          });
          return makeResponse(204, {});
        }
        if (method === 'DELETE') {
          state.jiraIssues.delete(issueKey);
          state.jiraIssueProperties.delete(issueKey);
          state.jiraComments.delete(issueKey);
          state.jiraRemoteLinks = state.jiraRemoteLinks.filter((l) => l.issueKey !== issueKey);
          state.jiraIssueLinks = state.jiraIssueLinks.filter(
            (l) => l.inwardIssue !== issueKey && l.outwardIssue !== issueKey
          );
          return makeResponse(204, {});
        }
      }

      const issueLinkDeleteMatch = /^\/rest\/api\/3\/issueLink\/([^/]+)$/.exec(cleanPath);
      if (issueLinkDeleteMatch && method === 'DELETE') {
        const linkId = decodeURIComponent(issueLinkDeleteMatch[1]);
        const idx = state.jiraIssueLinks.findIndex(
          (l, i) => (l.id ?? `link-${i}`) === linkId
        );
        if (idx < 0) {
          return makeResponse(404, { errorMessages: ['Issue link not found'] });
        }
        state.jiraIssueLinks.splice(idx, 1);
        return makeResponse(204, {});
      }

      if (cleanPath === '/rest/api/3/issueLink' && method === 'POST') {
        const linkType = (parsedBody?.type as { name?: string } | undefined)?.name ?? 'Relates';
        const inwardIssue = (parsedBody?.inwardIssue as { key?: string } | undefined)?.key ?? '';
        const outwardIssue = (parsedBody?.outwardIssue as { key?: string } | undefined)?.key ?? '';
        const alreadyExists = state.jiraIssueLinks.some(
          (l) =>
            l.type === linkType &&
            l.inwardIssue === inwardIssue &&
            l.outwardIssue === outwardIssue
        );
        if (!alreadyExists) {
          state.jiraIssueLinkCounter += 1;
          state.jiraIssueLinks.push({
            id: String(state.jiraIssueLinkCounter),
            type: linkType,
            inwardIssue,
            outwardIssue,
          });
        }
        return makeResponse(201, {});
      }

      // Minimal JQL search supporting `project`, `issue.property[...]`, `issuetype`, `labels`, parenthesized `OR`, and `statusCategory != Done`.
      if (cleanPath === '/rest/api/3/search/jql') {
        const jqlParam = path.includes('jql=')
          ? decodeURIComponent((/jql=([^&]+)/.exec(path)?.[1] ?? '').replace(/\+/g, ' '))
          : '';
        const jql = typeof parsedBody?.jql === 'string' ? parsedBody.jql : jqlParam;

        // Simulate Jira Cloud 400 rejection when JQL references an issue type absent from configured projects.
        if (state.jiraProjectIssueTypes.size > 0) {
          const allKnownIssueTypes = new Set(
            Array.from(state.jiraProjectIssueTypes.values())
              .flat()
              .map((t) => t.name.toLowerCase())
          );
          const referencedTypes = Array.from(jql.matchAll(/issuetype\s*=\s*"([^"]+)"/gi)).map(
            (m) => m[1]
          );
          const missingType = referencedTypes.find((t) => !allKnownIssueTypes.has(t.toLowerCase()));
          if (missingType) {
            return makeResponse(400, {
              errorMessages: [`The value '${missingType}' does not exist for the field 'issuetype'.`],
            });
          }
        }

        const evalAtom = (issue: MockJiraIssue, atom: string): boolean => {
          const propQueryMatch = /^issue\.property\[([^\]]+)\]\s*=\s*"([^"]+)"$/.exec(atom);
          if (propQueryMatch) {
            const propKey = propQueryMatch[1];
            const expectedVal = propQueryMatch[2];
            const actualProp = state.jiraIssueProperties.get(issue.key)?.get(propKey);
            const actualStr =
              typeof actualProp === 'string'
                ? actualProp
                : (actualProp as { key?: string } | undefined)?.key;
            return actualStr === expectedVal;
          }
          const projectMatch = /^project\s*=\s*"([^"]+)"$/i.exec(atom);
          if (projectMatch) {
            const projKey = (issue.fields.project as { key?: string } | undefined)?.key;
            return !projKey || projKey.toUpperCase() === projectMatch[1].toUpperCase();
          }
          const issueTypeMatch = /^issuetype\s*=\s*"([^"]+)"$/i.exec(atom);
          if (issueTypeMatch) {
            const typeName = (issue.fields.issuetype as { name?: string } | undefined)?.name;
            return typeName?.toLowerCase() === issueTypeMatch[1].toLowerCase();
          }
          const labelMatch = /^labels\s*=\s*"([^"]+)"$/i.exec(atom);
          if (labelMatch) {
            const labels = Array.isArray(issue.fields.labels)
              ? (issue.fields.labels as string[])
              : [];
            return labels.includes(labelMatch[1]);
          }
          if (/^statusCategory\s*!=\s*Done$/i.test(atom)) {
            const cat = (issue.fields.status as { statusCategory?: { key?: string; name?: string } })
              ?.statusCategory;
            return !(cat?.key === 'done' || cat?.name === 'Done');
          }
          return true;
        };

        const strippedOrder = jql.replace(/\s+ORDER\s+BY\s+.*$/i, '').trim();
        const splitTopLevel = (expr: string, keyword: 'AND' | 'OR'): string[] => {
          const parts: string[] = [];
          let depth = 0;
          let inQuotes = false;
          let start = 0;
          const upper = expr.toUpperCase();
          for (let i = 0; i < expr.length; i += 1) {
            const ch = expr[i];
            if (ch === '"' && expr[i - 1] !== '\\') {
              inQuotes = !inQuotes;
            } else if (!inQuotes) {
              if (ch === '(') depth += 1;
              else if (ch === ')') depth = Math.max(0, depth - 1);
              else if (depth === 0) {
                const token = ` ${keyword} `;
                if (upper.startsWith(token, i)) {
                  parts.push(expr.slice(start, i).trim());
                  start = i + token.length;
                  i += token.length - 1;
                }
              }
            }
          }
          parts.push(expr.slice(start).trim());
          return parts.filter(Boolean);
        };

        const evalClause = (issue: MockJiraIssue, clause: string): boolean => {
          const trimmed = clause.trim();
          if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
            return evalClause(issue, trimmed.slice(1, -1));
          }
          const orParts = splitTopLevel(trimmed, 'OR');
          if (orParts.length > 1) {
            return orParts.some((part) => evalClause(issue, part));
          }
          const andParts = splitTopLevel(trimmed, 'AND');
          if (andParts.length > 1) {
            return andParts.every((part) => evalClause(issue, part));
          }
          return evalAtom(issue, trimmed);
        };

        const matches = Array.from(state.jiraIssues.values()).filter((issue) =>
          strippedOrder ? evalClause(issue, strippedOrder) : true
        );
        return makeResponse(200, { issues: matches.map((i) => structuredClone(i)) });
      }
    }

    if (product === 'confluence') {
      const cleanPath = path.split('?')[0];
      const queryParams = new URLSearchParams(path.includes('?') ? path.split('?')[1] : '');
      const parsedBody =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : ((init?.body as Record<string, unknown> | undefined) ?? undefined);
      if (cleanPath === '/wiki/api/v2/spaces' && method === 'GET') {
        const typeFilter = queryParams.get('type')?.trim().toLowerCase();
        const statusFilter = queryParams.get('status')?.trim().toLowerCase();
        const limit = Math.min(
          250,
          Math.max(1, Number.parseInt(queryParams.get('limit') ?? '25', 10) || 25)
        );
        const filtered = state.confluenceSpaces
          .filter((space) => (!typeFilter ? true : space.type.toLowerCase() === typeFilter))
          .filter((space) => (!statusFilter ? true : space.status.toLowerCase() === statusFilter))
          .slice(0, limit);
        return makeResponse(200, {
          results: structuredClone(filtered),
          _links: {},
        });
      }

      if (cleanPath === '/wiki/api/v2/pages' && method === 'GET') {
        const spaceIdFilter = queryParams.get('space-id')?.trim();
        const titleFilter = queryParams.get('title');
        const statusFilter = queryParams.get('status')?.trim().toLowerCase();
        const filtered = state.confluencePages
          .filter((page) => (!spaceIdFilter ? true : page.spaceId === spaceIdFilter))
          .filter((page) => (titleFilter === null ? true : page.title === titleFilter))
          .filter((page) => (!statusFilter ? true : page.status.toLowerCase() === statusFilter));
        return makeResponse(200, {
          results: structuredClone(filtered),
          _links: {},
        });
      }

      if (cleanPath === '/wiki/api/v2/pages' && method === 'POST') {
        const body = (parsedBody ?? {}) as {
          spaceId?: string;
          status?: string;
          title?: string;
          body?: { representation?: string; value?: string };
        };
        if (!body.spaceId || !body.title) {
          return makeResponse(400, { message: 'spaceId and title are required' });
        }
        state.confluencePageCounter += 1;
        const id = String(state.confluencePageCounter);
        const space = state.confluenceSpaces.find((s) => s.id === String(body.spaceId));
        const spaceKey = space?.key ?? String(body.spaceId);
        const page: MockConfluencePage = {
          id,
          spaceId: String(body.spaceId),
          title: body.title,
          status: body.status ?? 'current',
          body: body.body
            ? {
                representation: body.body.representation ?? 'storage',
                value: body.body.value ?? '',
              }
            : undefined,
          _links: { webui: `/spaces/${encodeURIComponent(spaceKey)}/pages/${id}` },
        };
        state.confluencePages.push(page);
        return makeResponse(200, structuredClone(page));
      }

      const pagePropItemMatch = /^\/wiki\/api\/v2\/pages\/([^/]+)\/properties\/([^/]+)$/.exec(cleanPath);
      if (pagePropItemMatch && method === 'PUT') {
        const pageId = decodeURIComponent(pagePropItemMatch[1]);
        const propId = decodeURIComponent(pagePropItemMatch[2]);
        const list = state.confluencePageProperties.get(pageId) ?? [];
        const existingIdx = list.findIndex((p) => p.id === propId);
        if (existingIdx < 0) {
          return makeResponse(404, { message: 'Property not found' });
        }
        const existing = list[existingIdx];
        const body = (parsedBody ?? {}) as {
          key?: string;
          value?: unknown;
          version?: { number?: number; message?: string };
        };
        const expectedVersion = existing.version.number + 1;
        if (body.version?.number !== expectedVersion) {
          return makeResponse(409, {
            message: `Version conflict: expected ${expectedVersion}, received ${body.version?.number}`,
          });
        }
        const updated: MockConfluencePageProperty = {
          id: existing.id,
          key: body.key ?? existing.key,
          value: structuredClone(body.value),
          version: {
            number: expectedVersion,
            ...(body.version?.message ? { message: body.version.message } : {}),
          },
        };
        list[existingIdx] = updated;
        state.confluencePageProperties.set(pageId, list);
        return makeResponse(200, structuredClone(updated));
      }

      const pagePropsMatch = /^\/wiki\/api\/v2\/pages\/([^/]+)\/properties$/.exec(cleanPath);
      if (pagePropsMatch) {
        const pageId = decodeURIComponent(pagePropsMatch[1]);
        const pageExists = state.confluencePages.some((p) => p.id === pageId);
        if (!pageExists) {
          return makeResponse(404, { message: 'Page not found' });
        }
        if (method === 'GET') {
          const keyFilter = queryParams.get('key');
          const list = state.confluencePageProperties.get(pageId) ?? [];
          const filtered = keyFilter ? list.filter((p) => p.key === keyFilter) : list;
          return makeResponse(200, { results: structuredClone(filtered) });
        }
        if (method === 'POST') {
          const body = (parsedBody ?? {}) as { key?: string; value?: unknown };
          if (!body.key) {
            return makeResponse(400, { message: 'Property key is required' });
          }
          const list = state.confluencePageProperties.get(pageId) ?? [];
          if (list.some((p) => p.key === body.key)) {
            return makeResponse(400, { message: `Property ${body.key} already exists` });
          }
          state.confluencePropertyCounter += 1;
          const created: MockConfluencePageProperty = {
            id: String(state.confluencePropertyCounter),
            key: body.key,
            value: structuredClone(body.value),
            version: { number: 1 },
          };
          list.push(created);
          state.confluencePageProperties.set(pageId, list);
          return makeResponse(200, structuredClone(created));
        }
      }

      const pageDetailMatch = /^\/wiki\/api\/v2\/pages\/([^/]+)$/.exec(cleanPath);
      if (pageDetailMatch && method === 'GET') {
        const pageId = decodeURIComponent(pageDetailMatch[1]);
        const page = state.confluencePages.find((p) => p.id === pageId);
        if (!page) {
          return makeResponse(404, { message: 'Page not found' });
        }
        return makeResponse(200, structuredClone(page));
      }
    }

    return makeResponse(200, {});
  }

  const forgeApiModule = {
    route: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((acc, str, i) => acc + str + (i < values.length ? encodeURIComponent(String(values[i])) : ''), ''),
    asApp: () => ({
      requestJira: (url: unknown, init?: { method?: string; body?: unknown }) =>
        dispatchApi('app', 'jira', url, init),
      requestConfluence: (url: unknown, init?: { method?: string; body?: unknown }) =>
        dispatchApi('app', 'confluence', url, init),
    }),
    asUser: () => ({
      requestJira: (url: unknown, init?: { method?: string; body?: unknown }) =>
        dispatchApi('user', 'jira', url, init),
      requestConfluence: (url: unknown, init?: { method?: string; body?: unknown }) =>
        dispatchApi('user', 'confluence', url, init),
      requestTeamworkGraph: (query: string, variables?: unknown) =>
        dispatchApi('user', 'teamwork-graph', query, { method: 'POST', body: variables }),
    }),
    permissions: {
      hasScope: (scope: string) =>
        state.grantedScopes === null ? true : state.grantedScopes.has(scope),
    },
    default: {
      asApp: () => forgeApiModule.asApp(),
      asUser: () => forgeApiModule.asUser(),
    },
  };

  // --- 4e. `@forge/realtime` (Global Channels & Token Signing) ---
  const forgeRealtimeModule = {
    publish: async (channel: string, payload: unknown, options?: unknown) => {
      state.realtimePublishes.push({ kind: 'context', channel, payload, options });
      return {
        eventId: `rt-evt-${state.realtimePublishes.length}`,
        eventTimestamp: String(Date.now()),
      };
    },
    publishGlobal: async (channel: string, payload: unknown, options?: unknown) => {
      state.realtimePublishes.push({ kind: 'global', channel, payload, options });
      return {
        eventId: `rt-evt-${state.realtimePublishes.length}`,
        eventTimestamp: String(Date.now()),
      };
    },
    signRealtimeToken: async (channel: string, claims: unknown, permissions: unknown) => {
      state.signedRealtimeTokens.push({ channel, claims, permissions });
      return {
        token: `mock-rt-token:${channel}`,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      };
    },
    Jira: { Issue: 'jira:issue', Project: 'jira:project' },
    Confluence: { Page: 'confluence:page' },
    Bitbucket: { Repository: 'bitbucket:repository' },
  };

  // --- 4f. `@forge/teamwork-graph` (v5.4.1 Connector Graph & Tasks) ---
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const forgeTeamworkGraphModule = {
    types: {
      CONNECTION_VALIDATION_REASON_CODES: {
        INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
        INSUFFICIENT_PERMISSIONS: 'INSUFFICIENT_PERMISSIONS',
        INVALID_CONFIGURATION: 'INVALID_CONFIGURATION',
      },
      FORGE_TASK_TYPES: {
        USER_INGESTION_FULL: 'user_ingestion_full',
        USER_INGESTION_INCREMENTAL: 'user_ingestion_incremental',
        GROUP_INGESTION_FULL: 'group_ingestion_full',
        GROUP_INGESTION_INCREMENTAL: 'group_ingestion_incremental',
        ENTITY_INGESTION_FULL: 'entity_ingestion_full',
        ENTITY_INGESTION_INCREMENTAL: 'entity_ingestion_incremental',
        RELATIONSHIP_INGESTION_FULL: 'relationship_ingestion_full',
        RELATIONSHIP_INGESTION_INCREMENTAL: 'relationship_ingestion_incremental',
      },
    },
    graph: {
      setObjects: async (req: {
        connectionId: string;
        objects: Array<Record<string, unknown>>;
        properties?: Record<string, string>;
      }) => {
        if (!req.connectionId) {
          throw new Error('connectionId is required');
        }
        state.graphSetObjectsCalls.push({
          connectionId: req.connectionId,
          objectIds: req.objects.map((o) => String(o.id ?? '')),
          properties: req.properties ? structuredClone(req.properties) : undefined,
        });
        if (state.graphSetObjectsError) {
          return {
            success: false,
            error: state.graphSetObjectsError,
            results: { accepted: [], rejected: [] },
          };
        }
        const accepted: Array<{ entityType: string; entityId: Record<string, string> }> = [];
        const rejected: Array<{
          key: { entityType: string; entityId: Record<string, string> };
          errors: Array<{ key: string; message: string }>;
        }> = [];
        for (const obj of req.objects) {
          const id = String(obj.id ?? obj.externalId ?? state.graphObjects.size);
          const entityType =
            'atlassian:document' in obj ? 'atlassian:document' : 'atlassian:work-item';
          if (state.graphRejectedObjectIds.has(id)) {
            rejected.push({
              key: { entityType, entityId: { id } },
              errors: [{ key: id, message: 'Simulated rejection in Teamwork Graph mock' }],
            });
            continue;
          }
          state.graphObjects.set(id, structuredClone(obj));
          if (req.properties) {
            state.graphObjectProperties.set(id, structuredClone(req.properties));
          }
          accepted.push({ entityType, entityId: { id } });
        }
        return { success: true, results: { accepted, rejected } };
      },
      deleteObjectsByProperties: async (req: {
        connectionId: string;
        objectType: string;
        properties: Record<string, string>;
      }) => {
        state.graphDeleteCalls.push({
          connectionId: req.connectionId,
          objectType: req.objectType,
          properties: structuredClone(req.properties ?? {}),
        });
        const entries = Object.entries(req.properties ?? {});
        for (const [id, props] of Array.from(state.graphObjectProperties.entries())) {
          const obj = state.graphObjects.get(id);
          const matchesType = obj && req.objectType in obj;
          const matchesProps = entries.every(([k, v]) => props[k] === v);
          if (matchesType && matchesProps) {
            state.graphObjects.delete(id);
            state.graphObjectProperties.delete(id);
          }
        }
        return { success: true };
      },
      // Enforces `@forge/teamwork-graph` v5.4.1 UUID v4 `taskId` and plural `timeUnit` SDK contracts.
      scheduleOrUpdateTask: async (req: {
        connectionId: string;
        scheduleInterval: { value: number; timeUnit: string };
        task: { taskId: string; taskType: string };
      }) => {
        const taskId = String(req.task?.taskId ?? '');
        if (!uuidRe.test(taskId)) {
          throw new Error(`task.taskId must be a valid UUID format. Received: ${taskId}`);
        }
        if (!['minutes', 'hours', 'days'].includes(req.scheduleInterval?.timeUnit)) {
          throw new Error(`Invalid timeUnit: ${req.scheduleInterval?.timeUnit}`);
        }
        state.graphTasks.set(taskId, {
          kind: 'scheduleOrUpdateTask',
          connectionId: req.connectionId,
          taskId,
          request: structuredClone(req) as Record<string, unknown>,
        });
        if (state.graphScheduleTaskError) {
          return {
            status: 'ERROR',
            message: state.graphScheduleTaskError,
            taskId,
            error: state.graphScheduleTaskError,
          };
        }
        return { status: 'ACCEPTED', message: 'Scheduled', taskId };
      },
      updateTaskStatus: async (req: {
        scanId: string;
        taskExecutionId: string;
        connectionId: string;
        status: 'success' | 'failure';
        failureReason?: string;
        task: { taskId: string };
      }) => {
        const taskId = String(req.task?.taskId ?? '');
        if (!uuidRe.test(taskId)) {
          throw new Error(`task.taskId must be a valid UUID format. Received: ${taskId}`);
        }
        state.graphTaskStatusUpdates.push(structuredClone(req) as Record<string, unknown>);
        state.graphTasks.set(taskId, {
          kind: 'updateTaskStatus',
          connectionId: req.connectionId,
          taskId,
          request: structuredClone(req) as Record<string, unknown>,
        });
        return { status: 'ACCEPTED', message: 'Status updated' };
      },
    },
  };

  return {
    forgeSqlModule,
    forgeKvsModule,
    forgeEventsModule,
    forgeApiModule,
    forgeRealtimeModule,
    forgeTeamworkGraphModule,
  };
}

// =============================================================================
// 5. Queue Drainer & Vitest Registration
// =============================================================================

/**
 * Synchronously drains an in-memory `@forge/events` queue in tests, tracking
 * active concurrency locks per `concurrency.key` (to verify ADR-0001 single-writer
 * serialization) and re-enqueueing events that return or throw `InvocationError`.
 */
export async function drainQueue<TBody extends Record<string, unknown> = any>(
  state: ForgeMockState,
  queueKey: string,
  consumer: (event: AsyncEvent<TBody>, context: Record<string, unknown>) => Promise<unknown>,
  context: Record<string, unknown> = { installContext: 'ari:cloud:jira::site/mock-site' },
  maxIterations = 25
): Promise<{ processed: number; retried: number }> {
  let processed = 0;
  let retried = 0;

  for (let i = 0; i < maxIterations; i += 1) {
    const queue = state.queues.get(queueKey);
    if (!queue || queue.length === 0) {
      break;
    }

    const next = queue.shift()!;
    next.attempts += 1;

    // Record peak concurrent execution per concurrency key for lock-serialization assertions.
    const concurrencyKey = next.concurrency?.key;
    if (concurrencyKey) {
      const current = (state.activeConcurrencyLocks.get(concurrencyKey) ?? 0) + 1;
      state.activeConcurrencyLocks.set(concurrencyKey, current);
      const prevMax = state.maxConcurrentSeenByKey.get(concurrencyKey) ?? 0;
      if (current > prevMax) {
        state.maxConcurrentSeenByKey.set(concurrencyKey, current);
      }
    }

    try {
      const result = await consumer(
        {
          body: next.body as TBody,
          jobId: next.jobId,
          eventId: next.eventId,
          queueName: next.queueKey,
          delayInSeconds: next.delayInSeconds,
          concurrency: next.concurrency,
          retryContext:
            next.attempts > 1
              ? { retryCount: next.attempts - 1, retryReason: 'FUNCTION_RETRY_REQUEST', retryData: {} }
              : undefined,
        },
        context
      );

      if (result && typeof result === 'object' && (result as { name?: string }).name === 'InvocationError') {
        retried += 1;
        queue.push(next);
      } else {
        processed += 1;
      }
    } catch (error) {
      retried += 1;
      queue.push(next);
      if (next.attempts >= 5) {
        throw error;
      }
    } finally {
      if (concurrencyKey) {
        const current = state.activeConcurrencyLocks.get(concurrencyKey) ?? 1;
        state.activeConcurrencyLocks.set(concurrencyKey, Math.max(0, current - 1));
      }
    }
  }

  return { processed, retried };
}

/**
 * Registers `vi.doMock(...)` stubs for all six `@forge/*` runtime packages
 * backed by `state`. Call before dynamically importing backend modules under test.
 */
export function installVitestForgeMocks(state: ForgeMockState) {
  const modules = createForgeModulesMock(state);
  vi.doMock('@forge/sql', () => modules.forgeSqlModule);
  vi.doMock('@forge/kvs', () => modules.forgeKvsModule);
  vi.doMock('@forge/events', () => modules.forgeEventsModule);
  vi.doMock('@forge/api', () => modules.forgeApiModule);
  vi.doMock('@forge/realtime', () => modules.forgeRealtimeModule);
  vi.doMock('@forge/teamwork-graph', () => modules.forgeTeamworkGraphModule);
  return modules;
}

/**
 * 21 CFR Part 11 role allowlist resolution (`CRC / Analyst`, `QA Reviewer`,
 * `PI / Change Lead`), Jira default permission fallbacks, and Demo SoD Override
 * configuration persisted in `@forge/kvs`.
 *
 * Architecture & Callers:
 * - Provides both interactive user-context resolution (`resolveUserComplianceRoles`
 *   via `api.asUser()`) and async background re-validation (`resolveUserComplianceRolesAsApp`
 *   via `api.asApp()`, used inside `@forge/events` where no user session exists).
 * - `issuePanelResolver.ts`: resolves active signer roles, Demo SoD Override state,
 *   and Jira profile `displayName` prior to PIN verification and queue submission.
 * - `adminPageResolver.ts`: reads/writes per-role allowlists and Demo SoD Override.
 * - `part11LedgerConsumer.ts`: re-validates signer roles as `asApp()` inside the
 *   serialized `part11-ledger-queue` consumer before inserting into `part11_ledger`.
 */
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import type { SignerRole } from '../part11/ledgerCrypto';
import {
  getCurrentUserGroups,
  getUserJiraPermissions,
  hasConfiguredAllowlist,
  matchesAllowlistEntry,
  QA_REVIEWER_ALLOWLIST_KVS_KEY,
  type QaReviewerAllowlist,
  type UserJiraPermissions,
} from './qaReviewerAuth';

// -----------------------------------------------------------------------------
// Constants & Configuration Types
// -----------------------------------------------------------------------------

/** `@forge/kvs` key for `CRC / Analyst` allowlist entries. */
export const CRC_ANALYST_ALLOWLIST_KVS_KEY = 'acl:crc-analysts';

/** `@forge/kvs` key for `PI / Change Lead` allowlist entries. */
export const PI_CHANGE_LEAD_ALLOWLIST_KVS_KEY = 'acl:pi-change-leads';

/** `@forge/kvs` key storing the sandbox Demo SoD Override boolean flag. */
export const DEMO_SOD_OVERRIDE_KVS_KEY = 'config:demo-sod-override';

/** Shared allowlist shape (`accountIds`, `groupNames`, `groupIds`) across all Part 11 roles. */
export type RoleAllowlistEntry = QaReviewerAllowlist;

/** Complete three-tier ClinGuard role allowlist configuration. */
export interface RoleAllowlistsConfig {
  readonly crcAnalysts: RoleAllowlistEntry;
  readonly qaReviewers: RoleAllowlistEntry;
  readonly piChangeLeads: RoleAllowlistEntry;
}

// -----------------------------------------------------------------------------
// Input Sanitization & KVS Persistence
// -----------------------------------------------------------------------------

/**
 * Coerces an untrusted value into a trimmed, deduplicated string array,
 * preserving first-seen order and dropping non-string or blank entries.
 */
function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const seen = new Set<string>();
  const out: string[] = [];

  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }

  return out;
}

/**
 * Normalizes a raw allowlist object from KVS or admin UI input into a safe
 * `{ accountIds, groupNames, groupIds }` record with guaranteed arrays.
 */
export function sanitizeRoleAllowlist(raw: unknown): RoleAllowlistEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { accountIds: [], groupNames: [], groupIds: [] };
  }

  const obj = raw as Record<string, unknown>;
  return {
    accountIds: normalizeStringArray(obj.accountIds),
    groupNames: normalizeStringArray(obj.groupNames),
    groupIds: normalizeStringArray(obj.groupIds),
  };
}

/**
 * Loads and sanitizes all three compliance role allowlists from `@forge/kvs` in parallel.
 */
export async function getRoleAllowlists(): Promise<RoleAllowlistsConfig> {
  const [crcRaw, qaRaw, piRaw] = await Promise.all([
    kvs.get<RoleAllowlistEntry>(CRC_ANALYST_ALLOWLIST_KVS_KEY),
    kvs.get<RoleAllowlistEntry>(QA_REVIEWER_ALLOWLIST_KVS_KEY),
    kvs.get<RoleAllowlistEntry>(PI_CHANGE_LEAD_ALLOWLIST_KVS_KEY),
  ]);

  return {
    crcAnalysts: sanitizeRoleAllowlist(crcRaw),
    qaReviewers: sanitizeRoleAllowlist(qaRaw),
    piChangeLeads: sanitizeRoleAllowlist(piRaw),
  };
}

/**
 * Applies a partial allowlist update from the Admin Page, merging onto existing
 * KVS entries so saving one role does not overwrite the others.
 */
export async function saveRoleAllowlists(
  input: Partial<RoleAllowlistsConfig>
): Promise<RoleAllowlistsConfig> {
  const current = await getRoleAllowlists();

  // Sanitize only the supplied slices; retain current sanitized config for omitted roles.
  const next: RoleAllowlistsConfig = {
    crcAnalysts:
      input.crcAnalysts !== undefined
        ? sanitizeRoleAllowlist(input.crcAnalysts)
        : current.crcAnalysts,
    qaReviewers:
      input.qaReviewers !== undefined
        ? sanitizeRoleAllowlist(input.qaReviewers)
        : current.qaReviewers,
    piChangeLeads:
      input.piChangeLeads !== undefined
        ? sanitizeRoleAllowlist(input.piChangeLeads)
        : current.piChangeLeads,
  };

  await Promise.all([
    kvs.set(CRC_ANALYST_ALLOWLIST_KVS_KEY, next.crcAnalysts),
    kvs.set(QA_REVIEWER_ALLOWLIST_KVS_KEY, next.qaReviewers),
    kvs.set(PI_CHANGE_LEAD_ALLOWLIST_KVS_KEY, next.piChangeLeads),
  ]);

  return next;
}

/**
 * Reads the Single-User Demo Mode (Demo SoD Override) setting (`true` by default
 * when unset in KVS; returns `false` only after switching to Strict Two-Person Approval).
 * Self-approval under Single-User Demo Mode records `sod_override = 1` in `part11_ledger`.
 */
export async function getDemoSodOverride(): Promise<boolean> {
  const value = await kvs.get<boolean>(DEMO_SOD_OVERRIDE_KVS_KEY);
  return value !== false;
}

/** Persists the normalized boolean `Demo SoD Override` toggle in `@forge/kvs`. */
export async function setDemoSodOverride(enabled: boolean): Promise<boolean> {
  const normalized = enabled === true;
  await kvs.set(DEMO_SOD_OVERRIDE_KVS_KEY, normalized);
  return normalized;
}

// -----------------------------------------------------------------------------
// Role Evaluation Engine (Interactive User Context vs. Async App Context)
// -----------------------------------------------------------------------------

interface JiraGroupItem {
  name?: string;
  groupId?: string;
}

/**
 * Queries a specific user's Jira groups using `api.asApp()` for background
 * `@forge/events` validation where an interactive user token is unavailable.
 */
async function fetchUserGroupsAsApp(accountId: string): Promise<JiraGroupItem[]> {
  try {
    const response = await api
      .asApp()
      .requestJira(route`/rest/api/3/user/groups?accountId=${accountId}`);

    if (!response.ok) {
      return [];
    }

    const body = (await response.json()) as JiraGroupItem[];
    return Array.isArray(body) ? body : [];
  } catch {
    return [];
  }
}

/**
 * Pure role-evaluation matrix mapping allowlists + Jira permissions + group
 * memberships to granted `SignerRole` values.
 *
 * Invariant: when an allowlist has any configured entry, only explicit allowlist
 * matches grant that role; Jira permission fallbacks apply only when unconfigured.
 */
function evaluateRolesAgainstAllowlists(params: {
  accountId: string;
  allowlists: RoleAllowlistsConfig;
  permissions: Pick<UserJiraPermissions, 'editIssues' | 'administerProjects'>;
  userGroups: readonly JiraGroupItem[];
}): SignerRole[] {
  const roles: SignerRole[] = [];

  // Tier 1: CRC / Analyst — configured allowlist, or EDIT_ISSUES fallback.
  if (hasConfiguredAllowlist(params.allowlists.crcAnalysts)) {
    if (matchesAllowlistEntry(params.accountId, params.allowlists.crcAnalysts, params.userGroups)) {
      roles.push('CRC / Analyst');
    }
  } else if (params.permissions.editIssues) {
    roles.push('CRC / Analyst');
  }

  // Tier 2: QA Reviewer — configured allowlist, or ADMINISTER_PROJECTS fallback.
  if (hasConfiguredAllowlist(params.allowlists.qaReviewers)) {
    if (matchesAllowlistEntry(params.accountId, params.allowlists.qaReviewers, params.userGroups)) {
      roles.push('QA Reviewer');
    }
  } else if (params.permissions.administerProjects) {
    roles.push('QA Reviewer');
  }

  // Tier 3: PI / Change Lead — configured allowlist, or ADMINISTER_PROJECTS fallback.
  if (hasConfiguredAllowlist(params.allowlists.piChangeLeads)) {
    if (matchesAllowlistEntry(params.accountId, params.allowlists.piChangeLeads, params.userGroups)) {
      roles.push('PI / Change Lead');
    }
  } else if (params.permissions.administerProjects) {
    roles.push('PI / Change Lead');
  }

  return roles;
}

/**
 * Returns `true` only if at least one role has a group-based allowlist rule that
 * cannot be satisfied by a direct `accountId` match, avoiding unnecessary REST calls.
 */
function needsGroupLookup(
  accountId: string,
  allowlists: RoleAllowlistsConfig
): boolean {
  return [allowlists.crcAnalysts, allowlists.qaReviewers, allowlists.piChangeLeads].some(
    (entry) =>
      hasConfiguredAllowlist(entry) &&
      !entry.accountIds?.includes(accountId) &&
      ((entry.groupNames?.length ?? 0) > 0 || (entry.groupIds?.length ?? 0) > 0)
  );
}

/**
 * Resolves the active user's ClinGuard compliance roles in interactive user context (`api.asUser()`).
 */
export async function resolveUserComplianceRoles(
  accountId: string | undefined,
  permissions?: UserJiraPermissions
): Promise<SignerRole[]> {
  if (!accountId) {
    return [];
  }

  // Fetch KVS allowlists and Jira user permissions concurrently (unless caller pre-fetched permissions).
  const [allowlists, resolvedPermissions] = await Promise.all([
    getRoleAllowlists(),
    permissions ? Promise.resolve(permissions) : getUserJiraPermissions(),
  ]);

  // Only hit `/myself?expand=groups` when at least one role requires group-membership evaluation.
  const userGroups = needsGroupLookup(accountId, allowlists)
    ? await getCurrentUserGroups()
    : [];

  return evaluateRolesAgainstAllowlists({
    accountId,
    allowlists,
    permissions: resolvedPermissions,
    userGroups,
  });
}

/**
 * Checks a specific user's permission on `issueKey` via `api.asApp()` using Jira's
 * `/user/permission/search` endpoint (used during async queue re-validation).
 */
async function checkAppUserPermission(
  accountId: string,
  issueKey: string,
  permission: 'EDIT_ISSUES' | 'ADMINISTER_PROJECTS'
): Promise<boolean> {
  try {
    const res = await api
      .asApp()
      .requestJira(
        route`/rest/api/3/user/permission/search?permissions=${permission}&accountId=${accountId}&issueKey=${issueKey}`
      );

    if (!res.ok) {
      return false;
    }

    const users = (await res.json()) as Array<{ accountId?: string }>;
    return Array.isArray(users) && users.some((u) => u.accountId === accountId);
  } catch {
    return false;
  }
}

/**
 * Re-validates a signer's ClinGuard compliance roles from `@forge/events` app context (`api.asApp()`).
 */
export async function resolveUserComplianceRolesAsApp(
  accountId: string,
  issueKey: string
): Promise<SignerRole[]> {
  if (!accountId) {
    return [];
  }

  // Determine which Jira permission fallbacks and group lookups are actually needed.
  const allowlists = await getRoleAllowlists();
  const needEditFallback = !hasConfiguredAllowlist(allowlists.crcAnalysts);
  const needAdminFallback =
    !hasConfiguredAllowlist(allowlists.qaReviewers) ||
    !hasConfiguredAllowlist(allowlists.piChangeLeads);

  // Execute only the required Jira REST lookups in parallel; fail closed on errors.
  const [editIssues, administerProjects, userGroups] = await Promise.all([
    needEditFallback
      ? checkAppUserPermission(accountId, issueKey, 'EDIT_ISSUES')
      : Promise.resolve(false),
    needAdminFallback
      ? checkAppUserPermission(accountId, issueKey, 'ADMINISTER_PROJECTS')
      : Promise.resolve(false),
    needsGroupLookup(accountId, allowlists)
      ? fetchUserGroupsAsApp(accountId)
      : Promise.resolve([]),
  ]);

  return evaluateRolesAgainstAllowlists({
    accountId,
    allowlists,
    permissions: { editIssues, administerProjects },
    userGroups,
  });
}

/**
 * Fetches the active user's Jira `displayName` for immutable 21 CFR Part 11
 * ledger attribution, falling back to `accountId` if unavailable.
 */
export async function getCurrentUserDisplayName(accountId: string): Promise<string> {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/myself`);
    if (res.ok) {
      const data = (await res.json()) as { displayName?: unknown };
      if (typeof data.displayName === 'string' && data.displayName.trim()) {
        return data.displayName.trim();
      }
    }
  } catch {
    // Fall back to accountId when profile displayName is unavailable
  }
  return accountId;
}

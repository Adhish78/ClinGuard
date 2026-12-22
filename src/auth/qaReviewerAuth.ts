/**
 * Centralized Jira user-context permission checks and `@forge/kvs` QA Reviewer
 * allowlist evaluation (defaulting to `ADMINISTER_PROJECTS` when unconfigured).
 *
 * Architecture & Callers:
 * - Lives in the `src/auth/` authorization boundary; enforces `api.asUser()` checks
 *   before interactive UI resolvers or realtime token issuers grant access.
 * - `part11RoleAuth.ts`: reuses `QA_REVIEWER_ALLOWLIST_KVS_KEY`, allowlist types,
 *   and group/permission helpers for multi-role 21 CFR Part 11 sign-off evaluation.
 * - `realtimeBgResolver.ts`: uses `getUserJiraPermissions` and `isAuthorizedQaReviewer`
 *   to decide whether to mint a `clinguard:digests:qa-quarantine` channel token.
 * - `issuePanelResolver.ts`, `portalPanelResolver.ts`, `adminPageResolver.ts`: call
 *   `getUserJiraPermissions` to enforce `BROWSE_PROJECTS` / `ADMINISTER_PROJECTS`.
 */
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';

// -----------------------------------------------------------------------------
// Constants & Types
// -----------------------------------------------------------------------------

/** `@forge/kvs` key storing the QA Reviewer account/group allowlist JSON. */
export const QA_REVIEWER_ALLOWLIST_KVS_KEY = 'acl:qa-reviewers';

/**
 * Role allowlist structure persisted in `@forge/kvs`.
 * Any non-empty field disables the default Jira permission fallback for that role.
 */
export interface QaReviewerAllowlist {
  readonly accountIds?: string[];
  readonly groupNames?: string[];
  readonly groupIds?: string[];
}

/** Normalized subset of Jira project/issue permissions needed by ClinGuard gates. */
export interface UserJiraPermissions {
  readonly browseProjects: boolean;
  readonly administerProjects: boolean;
  readonly editIssues: boolean;
}

/** Result of `/rest/api/3/mypermissions`, including HTTP status for diagnostics. */
export interface UserJiraPermissionsResult {
  readonly permissions: UserJiraPermissions;
  readonly ok: boolean;
  readonly httpStatus: number | null;
}

// -----------------------------------------------------------------------------
// User-Context Jira Permission & Group Lookups
// -----------------------------------------------------------------------------

/**
 * Queries Jira `/rest/api/3/mypermissions` as the active user (`api.asUser()`).
 * Fails closed (all flags `false`) when the Jira REST call returns a non-OK status,
 * logging the HTTP status code without leaking sensitive headers or user content.
 */
export async function getUserJiraPermissionsWithStatus(): Promise<UserJiraPermissionsResult> {
  const response = await api
    .asUser()
    .requestJira(
      route`/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS,ADMINISTER_PROJECTS,EDIT_ISSUES`
    );

  // Fail closed on HTTP errors so downstream resolvers deny access cleanly.
  if (!response.ok) {
    console.warn('ClinGuard Jira permission lookup failed closed.', {
      httpStatus: response.status,
    });
    return {
      permissions: {
        browseProjects: false,
        administerProjects: false,
        editIssues: false,
      },
      ok: false,
      httpStatus: response.status,
    };
  }

  const data = (await response.json()) as {
    permissions?: Record<string, { havePermission?: boolean }>;
  };

  // Require explicit boolean `true` so missing keys never accidentally authorize.
  return {
    permissions: {
      browseProjects: data.permissions?.BROWSE_PROJECTS?.havePermission === true,
      administerProjects: data.permissions?.ADMINISTER_PROJECTS?.havePermission === true,
      editIssues: data.permissions?.EDIT_ISSUES?.havePermission === true,
    },
    ok: true,
    httpStatus: response.status,
  };
}

/**
 * Queries Jira `/rest/api/3/mypermissions` as the active user (`api.asUser()`).
 * Fails closed (all flags `false`) when the Jira REST call returns a non-OK status.
 */
export async function getUserJiraPermissions(): Promise<UserJiraPermissions> {
  const result = await getUserJiraPermissionsWithStatus();
  return result.permissions;
}

/**
 * Returns `true` when at least one `accountId`, `groupName`, or `groupId` is configured.
 * Once configured, Jira permission fallbacks (e.g., `ADMINISTER_PROJECTS`) are bypassed.
 */
export function hasConfiguredAllowlist(allowlist: QaReviewerAllowlist | undefined): boolean {
  if (!allowlist) {
    return false;
  }

  return (
    (allowlist.accountIds?.length ?? 0) > 0 ||
    (allowlist.groupNames?.length ?? 0) > 0 ||
    (allowlist.groupIds?.length ?? 0) > 0
  );
}

/**
 * Fetches the active user's Jira group memberships via `api.asUser()`.
 * Swallows REST/network errors into `[]` so group-check outages fail closed.
 */
export async function getCurrentUserGroups(): Promise<Array<{ name?: string; groupId?: string }>> {
  try {
    const response = await api.asUser().requestJira(route`/rest/api/3/myself?expand=groups`);

    if (!response.ok) {
      return [];
    }

    const body = (await response.json()) as {
      groups?: { items?: Array<{ name?: string; groupId?: string }> };
    };
    return body.groups?.items ?? [];
  } catch {
    return [];
  }
}

/**
 * Evaluates whether `accountId` or any of `userGroups` matches a configured allowlist.
 * Short-circuits on direct `accountIds` before building group lookup sets.
 */
export function matchesAllowlistEntry(
  accountId: string,
  allowlist: QaReviewerAllowlist | undefined,
  userGroups: ReadonlyArray<{ name?: string; groupId?: string }>
): boolean {
  if (!allowlist) {
    return false;
  }

  if (allowlist.accountIds?.includes(accountId)) {
    return true;
  }

  const allowedGroupNames = new Set(allowlist.groupNames ?? []);
  const allowedGroupIds = new Set(allowlist.groupIds ?? []);

  // Avoid scanning userGroups when only accountIds were configured.
  if (allowedGroupNames.size === 0 && allowedGroupIds.size === 0) {
    return false;
  }

  return userGroups.some(
    (g) => (g.name && allowedGroupNames.has(g.name)) || (g.groupId && allowedGroupIds.has(g.groupId))
  );
}

// -----------------------------------------------------------------------------
// QA Reviewer Gate
// -----------------------------------------------------------------------------

/**
 * Checks whether the active `accountId` is authorized as a QA Reviewer via the
 * `@forge/kvs` allowlist, or falls back to Jira `ADMINISTER_PROJECTS` when unconfigured.
 */
export async function isAuthorizedQaReviewer(
  accountId: string | undefined,
  permissions?: UserJiraPermissions
): Promise<boolean> {
  if (!accountId) {
    return false;
  }

  // Load the KVS QA Reviewer allowlist; an empty/absent allowlist falls back to project admin.
  const allowlist = await kvs.get<QaReviewerAllowlist>(QA_REVIEWER_ALLOWLIST_KVS_KEY);
  if (!hasConfiguredAllowlist(allowlist)) {
    // Reuse caller-supplied permissions when available to avoid a duplicate /mypermissions call.
    const resolvedPermissions = permissions ?? (await getUserJiraPermissions());
    return resolvedPermissions.administerProjects;
  }

  // Fast-path direct account match before querying Jira /myself?expand=groups.
  if (allowlist?.accountIds?.includes(accountId)) {
    return true;
  }

  const userGroups = await getCurrentUserGroups();
  return matchesAllowlistEntry(accountId, allowlist, userGroups);
}

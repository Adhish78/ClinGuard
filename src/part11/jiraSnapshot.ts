/**
 * Reads live Jira issue metadata (`api.asUser()` or `api.asApp()`) and projects it into
 * the canonical non-free-text `IssueCanonicalSnapshot` hashed by `part11_ledger`.
 *
 * Architecture & Callers:
 * - Zero-PHI bridge between Jira REST APIs and cryptographic Part 11 hashing:
 *   free-text `summary` and `description` are hashed with `sha256Hex` inside
 *   `LiveJiraIssueSnapshotContext` so raw issue prose is never persisted in `part11_ledger.snapshot_json`.
 * - `issuePanelResolver.ts` & `part11LedgerConsumer.ts`: load live context (`user` vs. `app`
 *   actor) and construct pre/post-signature canonical snapshots.
 * - `chainVerifier.ts`: compares the live Jira snapshot digest against the latest ledger
 *   `new_value_digest` to detect post-sign-off Jira drift (`POST_SIGN_MODIFICATION_DETECTED`).
 * - `generateNtfDraftAction.ts` & `verifyPart11ChainAction.ts`: reuse `parseControlledSopFromRemoteLinks`
 *   and `readLiveJiraIssueContext` in user-context Rovo actions.
 */
import api, { route } from '@forge/api';
import type { ControlledSopRef } from '../escalation/escalationPolicy';
import {
  EHR_GATE_PROPERTY,
  ISSUE_ROLE_PROPERTY,
  type EhrGatePropertyState,
} from '../escalation/jiraEscalationClient';
import {
  sha256Hex,
  type IssueCanonicalSnapshot,
  type IssueSnapshotSopRef,
} from './ledgerCrypto';
import {
  normalizeIssueRole,
  resolveGovernedIssueType,
  type ClinGuardIssueRole,
} from './signingPolicy';

// -----------------------------------------------------------------------------
// Live Jira Context Type & ADF / Remote-Link Parsers
// -----------------------------------------------------------------------------

/** Normalized Jira issue state, flags, hashes, and linked SOP/EHR anchors. */
export interface LiveJiraIssueSnapshotContext {
  readonly issueId: string;
  readonly issueKey: string;
  readonly issueType: string;
  readonly nativeIssueType: string;
  readonly issueRole: ClinGuardIssueRole | null;
  readonly status: string;
  readonly summarySha256: string;
  readonly descriptionSha256: string;
  readonly labels: readonly string[];
  readonly reporterAccountId: string | null;
  readonly attachmentCount: number;
  readonly quarantined: boolean;
  readonly tstFailed: boolean;
  readonly promotionBlocked: boolean;
  readonly changeId: string | null;
  readonly sopRef: IssueSnapshotSopRef | null;
  readonly linkedBlockedEhrKeys: readonly string[];
}

/** Recursively extracts plain newline-joined text from ADF JSON for deterministic SHA-256 hashing. */
function extractPlainTextFromAdf(node: unknown): string {
  if (typeof node === 'string') {
    return node;
  }
  if (!node || typeof node !== 'object') {
    return '';
  }
  if (Array.isArray(node)) {
    return node.map(extractPlainTextFromAdf).filter(Boolean).join('\n');
  }
  const obj = node as Record<string, unknown>;
  if (obj.type === 'text' && typeof obj.text === 'string') {
    return obj.text;
  }
  if (Array.isArray(obj.content)) {
    return obj.content.map(extractPlainTextFromAdf).filter(Boolean).join('\n');
  }
  return '';
}

/**
 * Extracts a Confluence **Controlled SOP** reference from Jira Remote Issue Links,
 * preferring structured `clinguard:sop:<CODE>:<VERSION>` `globalId` tags and falling
 * back to `<SOP-CODE> v<VERSION> — <Title>` link titles.
 */
export function parseControlledSopFromRemoteLinks(links: unknown): ControlledSopRef | null {
  if (!Array.isArray(links)) {
    return null;
  }
  for (const item of links) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as { globalId?: unknown; object?: { title?: unknown; url?: unknown } };
    const title = typeof rec.object?.title === 'string' ? rec.object.title.trim() : '';
    const url = typeof rec.object?.url === 'string' ? rec.object.url.trim() : '';

    // Primary match: ClinGuard-stamped Remote Link globalId (`clinguard:sop:SOP-GCP-01:v3.2`).
    if (typeof rec.globalId === 'string' && rec.globalId.startsWith('clinguard:sop:')) {
      const parts = rec.globalId.split(':');
      if (parts.length >= 4 && parts[2] && parts[3]) {
        const sopCode = parts[2];
        const sopVersion = parts.slice(3).join(':');
        const cleanTitle = title.includes('—')
          ? title.split('—').slice(1).join('—').trim()
          : title || `Controlled SOP ${sopCode}`;
        return {
          sopCode,
          sopVersion,
          title: cleanTitle,
          pageId: sopCode.toLowerCase(),
          relativeUrl: url || `/wiki/spaces/CLIN/pages/${sopCode.toLowerCase()}`,
        };
      }
    }

    // Fallback match: manually linked Confluence page whose title follows `SOP-XXX vX.Y` convention.
    const m = /^(SOP-[A-Z0-9-]+)\s+(v[\d.]+)(?:\s*[—-]\s*(.+))?$/i.exec(title);
    if (m) {
      const sopCode = m[1];
      const sopVersion = m[2];
      return {
        sopCode,
        sopVersion,
        title: m[3]?.trim() || `Controlled SOP ${sopCode}`,
        pageId: sopCode.toLowerCase(),
        relativeUrl: url || `/wiki/spaces/CLIN/pages/${sopCode.toLowerCase()}`,
      };
    }
  }
  return null;
}

/** Projects a parsed `ControlledSopRef` down to the `{ sopCode, sopVersion }` snapshot tuple. */
function parseSopFromRemoteLinks(links: unknown): IssueSnapshotSopRef | null {
  const sop = parseControlledSopFromRemoteLinks(links);
  return sop ? { sopCode: sop.sopCode, sopVersion: sop.sopVersion } : null;
}

/** Reads a single Jira issue entity property, returning `undefined` on 404 or transient errors. */
async function readIssueProperty(
  client: ReturnType<typeof api.asUser> | ReturnType<typeof api.asApp>,
  issueKey: string,
  propKey: string
): Promise<unknown> {
  try {
    const res = await client.requestJira(
      route`/rest/api/3/issue/${issueKey}/properties/${propKey}`
    );
    if (!res.ok) {
      return undefined;
    }
    const data = (await res.json()) as { value?: unknown };
    return data.value;
  } catch {
    return undefined;
  }
}

// -----------------------------------------------------------------------------
// Live Issue Loader & Canonical Snapshot Builder
// -----------------------------------------------------------------------------

/**
 * Loads live Jira issue fields, ClinGuard issue properties (`clinguard.quarantined`,
 * `clinguard.ehrGate`, `clinguard.anchorChangeKey`), issue links, and remote SOP links.
 *
 * Throws `ISSUE_NOT_ACCESSIBLE` if Jira rejects the issue read (preserving user-context ACLs).
 */
export async function readLiveJiraIssueContext(
  issueKey: string,
  actor: 'user' | 'app'
): Promise<LiveJiraIssueSnapshotContext> {
  const client = actor === 'user' ? api.asUser() : api.asApp();
  const issueRes = await client.requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=issuetype,status,summary,description,labels,reporter,attachment,issuelinks`
  );
  if (!issueRes.ok) {
    throw new Error(`ISSUE_NOT_ACCESSIBLE: Unable to read Jira issue ${issueKey} (${issueRes.status}).`);
  }

  const issue = (await issueRes.json()) as {
    id?: string;
    key?: string;
    fields?: {
      issuetype?: { name?: string };
      status?: { name?: string };
      summary?: unknown;
      description?: unknown;
      labels?: unknown;
      reporter?: { accountId?: string } | null;
      attachment?: unknown[];
      issuelinks?: Array<{
        type?: { name?: string };
        outwardIssue?: { key?: string };
        inwardIssue?: { key?: string };
      }>;
    };
  };

  const resolvedKey = issue.key ?? issueKey;
  const resolvedId = String(issue.id ?? resolvedKey);
  const fields = issue.fields ?? {};
  const nativeIssueType = fields.issuetype?.name?.trim() || 'Unknown';
  const status = fields.status?.name?.trim() || 'Open';
  const summaryText = typeof fields.summary === 'string' ? fields.summary : '';
  const descriptionText = extractPlainTextFromAdf(fields.description);
  const labels = Array.isArray(fields.labels)
    ? fields.labels.filter((l): l is string => typeof l === 'string')
    : [];
  const labelSet = new Set(labels.map((l) => l.trim().toLowerCase()));
  const reporterAccountId =
    typeof fields.reporter?.accountId === 'string' && fields.reporter.accountId.trim()
      ? fields.reporter.accountId.trim()
      : null;
  const attachmentCount = Array.isArray(fields.attachment) ? fields.attachment.length : 0;

  // Fetch ClinGuard properties (`clinguard.issueRole`, quarantine, EHR gate, anchor) and remote SOP links concurrently.
  const [issueRoleProp, quarantineProp, ehrGateRaw, anchorChangeProp, remoteLinksRes] =
    await Promise.all([
      readIssueProperty(client, resolvedKey, ISSUE_ROLE_PROPERTY),
      readIssueProperty(client, resolvedKey, 'clinguard.quarantined'),
      readIssueProperty(client, resolvedKey, EHR_GATE_PROPERTY),
      readIssueProperty(client, resolvedKey, 'clinguard.anchorChangeKey'),
      client.requestJira(route`/rest/api/3/issue/${resolvedKey}/remotelink`).catch(() => null),
    ]);

  const issueRole = normalizeIssueRole(issueRoleProp);
  const governedIssueType = resolveGovernedIssueType({
    issueRole: issueRoleProp,
    labels,
    issueType: nativeIssueType,
  });
  // Record canonical governed role name in ledger snapshots & downstream compliance policies.
  const issueType = governedIssueType ?? nativeIssueType;

  // Treat either the Jira label or the boolean/object property as authoritative Quarantine state.
  const quarantined =
    labelSet.has('clinguard-quarantined') ||
    quarantineProp === true ||
    (quarantineProp as { quarantined?: boolean } | undefined)?.quarantined === true;

  const ehrGate =
    ehrGateRaw && typeof ehrGateRaw === 'object'
      ? (ehrGateRaw as Partial<EhrGatePropertyState>)
      : null;

  const tstFailed = labelSet.has('tst-failed') || ehrGate?.tstFailed === true;
  const promotionBlocked =
    labelSet.has('promotion-blocked') ||
    ehrGate?.promotionBlocked === true ||
    Boolean(ehrGate?.activeSupCapaKey);

  let sopRef: IssueSnapshotSopRef | null = null;
  if (remoteLinksRes && remoteLinksRes.ok) {
    try {
      sopRef = parseSopFromRemoteLinks(await remoteLinksRes.json());
    } catch {
      sopRef = null;
    }
  }

  // Collect blocked EHR Build Change keys linked to a Major CAPA (used when closing SUP CAPAs).
  const linkedBlockedKeys = new Set<string>();
  if (typeof anchorChangeProp === 'string' && anchorChangeProp.trim()) {
    linkedBlockedKeys.add(anchorChangeProp.trim());
  }
  for (const link of fields.issuelinks ?? []) {
    if (link.type?.name?.toLowerCase() === 'blocks') {
      if (link.inwardIssue?.key && link.inwardIssue.key !== resolvedKey) {
        linkedBlockedKeys.add(link.inwardIssue.key);
      }
    }
  }

  return {
    issueId: resolvedId,
    issueKey: resolvedKey,
    issueType,
    nativeIssueType,
    issueRole,
    status,
    summarySha256: sha256Hex(summaryText),
    descriptionSha256: sha256Hex(descriptionText),
    labels,
    reporterAccountId,
    attachmentCount,
    quarantined,
    tstFailed,
    promotionBlocked,
    changeId: typeof ehrGate?.changeId === 'string' ? ehrGate.changeId : null,
    sopRef,
    linkedBlockedEhrKeys: Array.from(linkedBlockedKeys),
  };
}

/**
 * Projects a `LiveJiraIssueSnapshotContext` into an `IssueCanonicalSnapshot` for
 * `old_value_digest` (current state) or `new_value_digest` (expected post-sign-off state
 * via `overrides` and incremented `priorSignatureCount`).
 */
export function buildCanonicalSnapshotFromContext(
  ctx: LiveJiraIssueSnapshotContext,
  priorSignatureCount: number,
  overrides?: {
    readonly status?: string;
    readonly quarantined?: boolean;
    readonly tstFailed?: boolean;
    readonly promotionBlocked?: boolean;
  }
): IssueCanonicalSnapshot {
  return {
    issueKey: ctx.issueKey,
    issueType: ctx.issueType,
    status: overrides?.status ?? ctx.status,
    summarySha256: ctx.summarySha256,
    descriptionSha256: ctx.descriptionSha256,
    sopRef: ctx.sopRef,
    quarantined: overrides?.quarantined ?? ctx.quarantined,
    validationStatus: {
      tstFailed: overrides?.tstFailed ?? ctx.tstFailed,
      promotionBlocked: overrides?.promotionBlocked ?? ctx.promotionBlocked,
    },
    priorSignatureCount,
  };
}

/**
 * What the audit log records and shows (`audit_events`): its actions, who makes them, its filters and its entries,
 * and the sentence each event reads as, for the server, the demo and the page alike. The handlers that write and read
 * it are in `#shared/handlers/audit-events`.
 */

import { formatBytes } from '#shared/utils/format-bytes';
import { MAX_SERIAL_ID } from '#shared/route-id';
import { INSTANCE_ROLE_LABELS, isProjectRole, PROJECT_ROLE_LABELS, type InstanceRole } from '#shared/permissions';
import { CREDENTIAL_SERVICE_LABELS, type CredentialService } from '#shared/credentials';

export const AUDIT_ACTIONS = [
  'auth.sign-in',
  'auth.sign-in-failed',
  'auth.sign-out',
  'auth.setup',
  'auth.password-changed',
  'auth.password-reset-requested',
  'auth.password-set',
  'auth.email-verified',
  'auth.provider-linked',
  'auth.provider-unlinked',
  'auth.two-factor-enabled',
  'auth.two-factor-disabled',
  'auth.two-factor-reset',
  'auth.recovery-codes-generated',
  'user.created',
  'user.invited',
  'user.updated',
  'user.deleted',
  'group.created',
  'group.updated',
  'group.deleted',
  'group.members-changed',
  'access.changed',
  'api-key.created',
  'api-key.revoked',
  'mcp-client.authorized',
  'mcp-client.revoked',
  'operator.limits-set',
  'operator.notice-set',
  'operator.notice-cleared',
  'operator.admin-invited',
  'settings.changed',
  'project.created',
  'project.updated',
  'project.deleted',
  'project.environment-created',
  'project.environment-updated',
  'project.environment-deleted',
  'credential.created',
  'credential.updated',
  'credential.deleted',
  'credential.token-saved',
  'credential.tokens-removed',
  'connection.created',
  'connection.updated',
  'connection.deleted',
  'connection.webhook-token-set',
  'connection.webhook-token-cleared',
  'channel.created',
  'channel.deleted',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** The kinds of event the log's filter offers: the part of an action before its dot. */
export const AUDIT_CATEGORIES = [
  'auth',
  'user',
  'group',
  'access',
  'api-key',
  'mcp-client',
  'settings',
  'project',
  'credential',
  'connection',
  'channel',
  'operator',
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export const AUDIT_SUBJECT_TYPES = [
  'user',
  'group',
  'project',
  'credential',
  'connection',
  'channel',
  'instance',
] as const;
export type AuditSubjectType = (typeof AUDIT_SUBJECT_TYPES)[number];

/**
 * Who made an event: a signed-in `user` (through one of their API keys when `apiKeyId` is set), the `operator` (its
 * token), `anonymous` (nobody signed in: a failed sign-in, setup, an instance without sign-in) or Piwi itself
 * (`system`: an MCP client's grant revoked as its token is replayed or expired).
 */
export interface AuditActor {
  kind: 'user' | 'operator' | 'anonymous' | 'system';
  userId?: number | null;
  apiKeyId?: number | null;
  /** The username at the time, kept after the account is deleted. */
  name?: string | null;
  /** The client's address, for an event a request made. */
  ip?: string | null;
}

/** Piwi itself, for an event no request made. */
export const SYSTEM_ACTOR: AuditActor = { kind: 'system' };

export interface AuditEventInput {
  action: AuditAction;
  subject?: { type: AuditSubjectType; id?: number | null; name?: string | null };
  /** The project the event is about (a change of its access or its settings), shown in its history. */
  projectId?: number | null;
  /** Small values that say what changed: names, roles, counts. Never a secret, a token or a password. */
  details?: Record<string, unknown>;
}

/** Days the log is kept when `PIWI_RETENTION_AUDIT_DAYS` is unset. */
export const DEFAULT_AUDIT_RETENTION_DAYS = 180;

export const AUDIT_PAGE_SIZE = 50;
/** The most events one request reads: an export reads the log in pages of this size. */
export const AUDIT_MAX_PAGE_SIZE = 1000;

/** The filters of the log. */
export interface AuditEventsFilter {
  category?: AuditCategory;
  action?: AuditAction;
  /** The person who acted. */
  actorUserId?: number;
  /** What the events are about (a user, a group, a credential…); `subjectId` is read with `subjectType` only. */
  subjectType?: AuditSubjectType;
  subjectId?: number;
  projectId?: number;
  /** ISO instants, both included. */
  from?: string;
  to?: string;
  /** The id of the last event of the page before. */
  before?: number;
  limit?: number;
}

/** Reads the log's filters from a query string, dropping what it does not know. */
export function parseAuditEventsFilter(query: Record<string, unknown>): AuditEventsFilter {
  const positive = (v: unknown) => {
    const n = typeof v === 'string' && /^\d{1,10}$/.test(v) ? Number(v) : NaN;
    return Number.isSafeInteger(n) && n > 0 && n <= MAX_SERIAL_ID ? n : undefined;
  };
  const instant = (v: unknown) =>
    typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined;
  const oneOf = <T extends string>(values: readonly T[], v: unknown) =>
    (values as readonly unknown[]).includes(v) ? (v as T) : undefined;
  const limit = positive(query.limit);
  const subjectType = oneOf(AUDIT_SUBJECT_TYPES, query.subjectType);
  return {
    category: oneOf(AUDIT_CATEGORIES, query.category),
    action: oneOf(AUDIT_ACTIONS, query.action),
    actorUserId: positive(query.actorUserId),
    subjectType,
    subjectId: subjectType ? positive(query.subjectId) : undefined,
    projectId: positive(query.projectId),
    from: instant(query.from),
    to: instant(query.to),
    before: positive(query.before),
    limit: limit === undefined ? undefined : Math.min(limit, AUDIT_MAX_PAGE_SIZE),
  };
}

/** One event as the log shows it. */
export interface AuditEventEntry {
  id: number;
  action: string;
  actorKind: string;
  actorUserId: number | null;
  actorName: string | null;
  /** The name of the API key the actor used, while the key exists. */
  apiKeyName: string | null;
  subjectType: string | null;
  subjectId: number | null;
  subjectName: string | null;
  projectId: number | null;
  /** The project's name now, or as the event kept it once the project is deleted. */
  projectName: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
  createdAt: string;
}

/** What the log's filter calls each category. */
export const AUDIT_CATEGORY_LABELS: Record<AuditCategory, string> = {
  auth: 'Sign-ins and passwords',
  user: 'Users',
  group: 'Groups',
  access: 'Project access',
  'api-key': 'API keys',
  'mcp-client': 'MCP clients',
  settings: 'Settings',
  project: 'Projects',
  credential: 'Credentials',
  connection: 'Connections',
  channel: 'Notification channels',
  operator: 'Operator',
};

/** The settings pages a `settings.changed` event names, by the `area` it keeps. */
export const AUDIT_SETTINGS_AREAS = {
  ai: 'AI',
  'ai-limits': 'AI context limits',
  'source-control': 'source control',
  'auto-heal': 'auto-heal',
  'pr-feedback': 'pull request feedback',
  'timeout-hygiene': 'timeout hygiene',
  'wasted-waits': 'wasted waits',
  'ci-cost': 'CI cost',
  localization: 'localization',
  'default-dashboard': 'default dashboard',
  capabilities: 'capabilities',
  'two-factor': 'two-factor sign-in',
} as const;
export type AuditSettingsArea = keyof typeof AUDIT_SETTINGS_AREAS;

/**
 * The keys whose values differ between two states of one thing, as JSON compares them: what an `*.updated` or
 * `settings.changed` event names. Only `keys` are compared when given.
 */
export function changedFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: readonly string[] = [...new Set([...Object.keys(before), ...Object.keys(after)])],
): string[] {
  return keys.filter((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null));
}

/** The audit event of a tracker connection: about the connection, naming its provider and host, never its token. */
export function connectionAuditEvent(
  action:
    | 'connection.created'
    | 'connection.updated'
    | 'connection.deleted'
    | 'connection.webhook-token-set'
    | 'connection.webhook-token-cleared',
  connection: { id: number; name: string; provider: string; baseUrl?: string | null },
  details: Record<string, unknown> = {},
): AuditEventInput {
  return {
    action,
    subject: { type: 'connection', id: connection.id, name: connection.name },
    details: { provider: connection.provider, host: urlHost(connection.baseUrl), ...details },
  };
}

/**
 * The audit event of a notification channel created or deleted: about the channel, naming its type and whether it
 * is everyone's (no owner), never its token, secret or webhook address.
 */
export function channelAuditEvent(
  action: 'channel.created' | 'channel.deleted',
  channel: { id: number; name: string; type: string; userId: number | null },
  details: Record<string, unknown> = {},
): AuditEventInput {
  return {
    action,
    subject: { type: 'channel', id: channel.id, name: channel.name },
    details: { type: channel.type, ...(channel.userId === null ? { everyone: true } : {}), ...details },
  };
}

/** The fields of a connection a `connection.updated` event compares: never its token, which its credential holds. */
const AUDITED_CONNECTION_FIELDS = ['name', 'baseUrl', 'config', 'credentialId'] as const;

/** The audit event of a connection changed: the fields that differ between `before` and `after`. Null when none does. */
export function connectionUpdatedEvent(
  before: { id: number; name: string; provider: string; baseUrl?: string | null },
  after: { id: number; name: string; provider: string; baseUrl?: string | null },
): AuditEventInput | null {
  const changed = changedFields(
    before as unknown as Record<string, unknown>,
    after as unknown as Record<string, unknown>,
    AUDITED_CONNECTION_FIELDS,
  );
  return changed.length > 0 ? connectionAuditEvent('connection.updated', after, { changed }) : null;
}

/**
 * The audit event of an instance settings page saved: the fields whose values differ between the settings before
 * and after (a single value compares as itself), by name only. Null when nothing differs.
 */
export function settingsChangedEvent(area: AuditSettingsArea, before: unknown, after: unknown): AuditEventInput | null {
  const asRecord = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { value };
  const changed = changedFields(asRecord(before), asRecord(after));
  if (changed.length === 0) return null;
  return {
    action: 'settings.changed',
    subject: { type: 'instance' },
    details: { area, changed: changed.filter((key) => key !== 'value') },
  };
}

/** Fields whose key does not read as their name once split into words. */
const FIELD_NAMES: Record<string, string> = { ciRerun: 'CI actions', openApiUrl: 'OpenAPI URL', tagIds: 'tags' };
const WORDS: Record<string, string> = {
  ai: 'AI',
  api: 'API',
  ci: 'CI',
  id: 'ID',
  mcp: 'MCP',
  pr: 'PR',
  prs: 'PRs',
  scm: 'SCM',
  url: 'URL',
  urls: 'URLs',
};

/**
 * A field's key as words: `defaultBranch` reads `default branch`, `maxOpenPrs` `max open PRs`, `green-samples` `green
 * samples`. A trailing id or unit is dropped: `defaultEnvironmentId` reads `default environment`.
 */
export function fieldWords(key: string): string {
  if (FIELD_NAMES[key]) return FIELD_NAMES[key];
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_]/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length > 1 && ['id', 'ids', 'ms'].includes(words.at(-1)!)) words.pop();
  return words.map((word) => WORDS[word] ?? word).join(' ');
}

/** The host of a URL, which an event keeps in place of the URL: a path or a query may hold a token. */
export function urlHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

const SIGN_IN_METHODS: Record<string, string> = { password: 'a password', github: 'GitHub', google: 'Google' };
const TRACKERS: Record<string, string> = { jira: 'Jira', 'zephyr-scale': 'Zephyr Scale' };
const CHANNEL_TYPES: Record<string, string> = {
  slack: 'Slack',
  teams: 'Microsoft Teams',
  webhook: 'webhook',
  email: 'email',
  browser: 'browser',
};
/** A detail as text, or `fallback` when the event keeps none. */
const text = (value: unknown, fallback: string) =>
  value === null || value === undefined || value === '' ? fallback : String(value);
const signInMethod = (method: unknown) => SIGN_IN_METHODS[String(method)] ?? String(method ?? 'a provider');
const provider = (id: unknown) => (id === 'password' ? 'a password' : signInMethod(id));

/** Why a sign-in failed, as the log says it; any other code is shown as it is. */
const SIGN_IN_FAILURES: Record<string, string> = {
  'wrong-password': 'wrong password',
  'no-password': 'the account has no password, it signs in through a provider',
  'account-exists': 'the email address belongs to an account linked to another sign-in method',
  'email-unverified': 'the email address belongs to an account that has not verified it',
  'org-not-allowed': 'not a member of an allowed organization',
  'domain-not-allowed': 'the email domain is not allowed',
  'read-only': 'the instance is read-only',
  'wrong-code': 'wrong two-factor code',
  'oauth-failed': 'the provider’s answer could not be used',
};
const failure = (reason: unknown) => SIGN_IN_FAILURES[String(reason)] ?? text(reason, 'no reason given');

const MCP_REVOCATIONS: Record<string, string> = {
  'code-replayed': 'its authorization code was presented twice',
  'token-replayed': 'a refresh token it had already exchanged was presented again',
  expired: 'its refresh token expired',
};

function roleLabel(role: unknown): string {
  if (role === null || role === undefined) return 'no role';
  if (isProjectRole(String(role))) return PROJECT_ROLE_LABELS[role as keyof typeof PROJECT_ROLE_LABELS];
  return INSTANCE_ROLE_LABELS[role as InstanceRole] ?? String(role);
}

/** ` “CI” (pd_ab12…)` for the API key an event names. */
const apiKey = (d: Record<string, unknown>) =>
  `${d.key ? ` “${String(d.key)}”` : ''}${d.prefix ? ` (${String(d.prefix)}…)` : ''}`;
/** The environment an event names: `the environment staging`. */
const environment = (d: Record<string, unknown>) =>
  d.environment ? `the environment ${String(d.environment)}` : 'an environment';
/** ` and an authenticator code` for a sign-in that passed its second step, and how. */
function secondFactor(d: Record<string, unknown>): string {
  if (d.secondFactor === 'trusted-browser') return ', on a browser trusted for two-factor';
  const trusts = d.trustedBrowser ? ', and trusted this browser for 30 days' : '';
  if (d.secondFactor === 'code') return ` and an authenticator code${trusts}`;
  if (d.secondFactor === 'recovery-code') {
    const left = Number(d.recoveryCodesLeft ?? 0);
    return ` and a recovery code (${left} left)${trusts}`;
  }
  return '';
}
const list = (values: unknown) => (Array.isArray(values) ? values.map(String).join(', ') : '');
/** `: name, default branch` for the fields an event names as changed; nothing when it names none. */
const fields = (changed: unknown) =>
  Array.isArray(changed) && changed.length > 0 ? `: ${changed.map((key) => fieldWords(String(key))).join(', ')}` : '';

/** What the operator's limits were set to, one phrase per limit. */
function limitsPhrase(details: Record<string, unknown>): string {
  const bytes = (v: unknown) => (v === null ? 'cleared' : formatBytes(Number(v)));
  const parts: string[] = [];
  if ('storageQuotaBytes' in details) parts.push(`storage quota ${bytes(details.storageQuotaBytes)}`);
  if ('importMaxBytes' in details) parts.push(`largest import ${bytes(details.importMaxBytes)}`);
  if ('submitMaxBytes' in details) parts.push(`largest run ${bytes(details.submitMaxBytes)}`);
  if ('retentionDays' in details) {
    const days = details.retentionDays;
    parts.push(
      days === null ? 'run retention cleared' : days === 0 ? 'every run kept' : `runs kept ${Number(days)} days`,
    );
  }
  if ('readOnly' in details) {
    parts.push(details.readOnly === null ? 'read-only cleared' : details.readOnly ? 'read-only on' : 'read-only off');
  }
  return parts.join(', ') || 'nothing';
}

/** Who made an event, as the log names them. */
export function auditActorLabel(event: Pick<AuditEventEntry, 'actorKind' | 'actorName' | 'apiKeyName'>): string {
  if (event.actorKind === 'operator') return 'The operator';
  if (event.actorKind === 'system') return 'Piwi';
  if (event.actorKind === 'anonymous') return 'Someone not signed in';
  const name = event.actorName ?? 'A deleted user';
  return event.apiKeyName ? `${name} (API key “${event.apiKeyName}”)` : name;
}

/** What an event did, as one sentence without its actor. */
export function describeAuditEvent(event: AuditEventEntry): string {
  const d = event.details ?? {};
  const subject = event.subjectName ?? (event.subjectId ? `#${event.subjectId}` : 'someone');
  const where = d.allProjects ? 'all projects' : (event.projectName ?? 'a deleted project');
  switch (event.action as AuditAction) {
    case 'auth.sign-in':
      return `Signed in with ${signInMethod(d.method)}${secondFactor(d)}`;
    case 'auth.sign-in-failed': {
      if (d.reason === 'wrong-code') {
        return `Failed to sign in as ${subject} with ${signInMethod(d.method)}: ${failure(d.reason)}`;
      }
      if (d.method !== 'password') {
        const as = d.login ? ` as ${String(d.login)}` : '';
        return `Failed to sign in with ${signInMethod(d.method)}${as}: ${failure(d.reason)}`;
      }
      return event.subjectName
        ? `Failed to sign in as ${subject}: ${failure(d.reason)}`
        : 'Failed to sign in: no account has that username or email address';
    }
    case 'auth.sign-out':
      return 'Signed out';
    case 'auth.setup':
      return `Created the first administrator, ${subject}`;
    case 'auth.password-changed':
      return 'Changed their password';
    case 'auth.password-reset-requested':
      return `Asked for a password reset link for ${subject}`;
    case 'auth.password-set':
      return `Set the password of ${subject} from ${d.link === 'invite' ? 'an invitation' : 'a reset'} link`;
    case 'auth.email-verified':
      return `Verified the email address of ${subject}`;
    case 'auth.provider-linked':
      return `Linked ${provider(d.provider)} to ${subject}${d.by === 'email' ? ' by its verified email address' : ''}`;
    case 'auth.provider-unlinked':
      return `Unlinked ${provider(d.provider)} from ${subject}`;
    case 'auth.two-factor-enabled':
      return `Turned two-factor sign-in on for ${subject}`;
    case 'auth.two-factor-disabled':
      return `Turned two-factor sign-in off for ${subject}`;
    case 'auth.two-factor-reset':
      return `Reset the two-factor sign-in of ${subject}`;
    case 'auth.recovery-codes-generated':
      return `Made new recovery codes for ${subject}`;
    case 'user.created':
      return d.provider
        ? `Created ${subject} as ${roleLabel(d.role)} at a first sign-in with ${provider(d.provider)}`
        : `Created ${subject} as ${roleLabel(d.role)}`;
    case 'user.invited':
      return `Sent ${subject} an invitation`;
    case 'user.updated': {
      const parts: string[] = [];
      if (d.name) parts.push('name');
      if (d.email) parts.push('email address');
      if (d.roleTo) parts.push(`role from ${roleLabel(d.roleFrom)} to ${roleLabel(d.roleTo)}`);
      return `Changed ${subject}: ${parts.join(', ')}`;
    }
    case 'user.deleted':
      return `Deleted ${subject}`;
    case 'group.created':
      return `Created the group ${subject}`;
    case 'group.updated':
      if (!d.to) return `Changed the description of the group ${subject}`;
      return `Renamed the group ${text(d.from, subject)} to ${String(d.to)}${d.description ? ' and changed its description' : ''}`;
    case 'group.deleted': {
      const members = Number(d.members ?? 0);
      return `Deleted the group ${subject}, which had ${members} member${members === 1 ? '' : 's'}`;
    }
    case 'group.members-changed': {
      const parts: string[] = [];
      if (list(d.added)) parts.push(`added ${list(d.added)}`);
      if (list(d.removed)) parts.push(`removed ${list(d.removed)}`);
      return `Changed the members of the group ${subject}: ${parts.join(', ')}`;
    }
    case 'access.changed': {
      const who = event.subjectType === 'group' ? `the group ${subject}` : subject;
      if (d.from === null) return `Gave ${who} ${roleLabel(d.to)} on ${where}`;
      if (d.to === null) return `Removed the ${roleLabel(d.from)} role of ${who} on ${where}`;
      return `Changed ${who} from ${roleLabel(d.from)} to ${roleLabel(d.to)} on ${where}`;
    }
    case 'api-key.created':
      return `Created the API key${apiKey(d)} of ${subject}`;
    case 'api-key.revoked':
      return `Revoked the API key${apiKey(d)} of ${subject}`;
    case 'mcp-client.authorized':
      return `Allowed ${text(d.client, 'an MCP client')} to use the MCP server as ${subject}${d.replaced ? ', replacing its earlier connection' : ''}`;
    case 'mcp-client.revoked':
      if (d.reason === 'client') return `${text(d.client, 'An MCP client')} ended its own connection for ${subject}`;
      if (d.reason === 'user')
        return `Disconnected ${text(d.client, 'an MCP client')} from the MCP server for ${subject}`;
      return `Ended the MCP connection of ${text(d.client, 'an MCP client')} for ${subject}: ${MCP_REVOCATIONS[String(d.reason)] ?? text(d.reason, 'no reason given')}`;
    case 'operator.limits-set':
      return `Set the instance’s limits: ${limitsPhrase(d)}`;
    case 'operator.notice-set':
      return d.text ? `Showed a notice: “${String(d.text)}”` : 'Showed a notice';
    case 'operator.notice-cleared':
      return 'Removed the notice';
    case 'operator.admin-invited':
      return `Invited ${subject} as an administrator`;
    case 'settings.changed': {
      const area = AUDIT_SETTINGS_AREAS[d.area as AuditSettingsArea] ?? text(d.area, 'instance');
      return `Changed the ${area} settings${fields(d.changed)}`;
    }
    case 'project.created':
      return `Created the project ${subject}`;
    case 'project.updated':
      return `Changed the settings of the project ${subject}${fields(d.changed)}`;
    case 'project.deleted':
      return `Deleted the project ${subject}`;
    case 'project.environment-created':
      return `Created ${environment(d)} of ${subject}`;
    case 'project.environment-updated':
      return `Changed ${environment(d)} of ${subject}${fields(d.changed)}`;
    case 'project.environment-deleted':
      return `Deleted ${environment(d)} of ${subject}`;
    case 'credential.created': {
      const service = CREDENTIAL_SERVICE_LABELS[d.service as CredentialService] ?? d.service;
      const what = [service, d.host ? `for ${String(d.host)}` : null].filter(Boolean).join(', ');
      return `Created the credential “${subject}”${what ? ` (${what})` : ''}`;
    }
    case 'credential.updated':
      return `Changed the credential “${subject}”${fields(d.changed)}${d.tokensRemoved ? '; everyone’s own tokens were removed' : ''}`;
    case 'credential.deleted':
      return `Deleted the credential “${subject}”`;
    case 'credential.token-saved':
      return `Saved ${text(d.owner, 'someone')}’s own token for the credential “${subject}”`;
    case 'credential.tokens-removed':
      return d.owner
        ? `Removed ${text(d.owner, 'someone')}’s own token for the credential “${subject}”`
        : `Removed everyone’s own tokens for the credential “${subject}”`;
    case 'connection.created':
      return `Connected ${TRACKERS[String(d.provider)] ?? String(d.provider ?? 'a tracker')} as “${subject}”${d.host ? `, at ${String(d.host)}` : ''}`;
    case 'connection.updated':
      return `Changed the connection “${subject}”${fields(d.changed)}`;
    case 'connection.deleted':
      return `Removed the connection “${subject}”${d.credentialDeleted ? ' and its credential' : ''}`;
    case 'connection.webhook-token-set':
      return `Set a new webhook token for the connection “${subject}”`;
    case 'connection.webhook-token-cleared':
      return `Removed the webhook token of the connection “${subject}”`;
    case 'channel.created': {
      const kind = d.type ? `${CHANNEL_TYPES[String(d.type)] ?? String(d.type)} ` : '';
      return `Created the ${kind}channel “${subject}”${d.everyone ? ' for everyone' : ''}`;
    }
    case 'channel.deleted':
      return `Deleted the channel “${subject}”${d.credentialDeleted ? ' and its credential' : ''}`;
    default:
      return event.action;
  }
}

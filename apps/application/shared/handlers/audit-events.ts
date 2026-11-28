/**
 * The audit log (`audit_events`): who signed in, failed to sign in or signed out, who changed a password, who changed
 * who may do what, who changed a setting, a credential, a connection or a channel, and what the operator did. The code
 * that makes a change records it once the change is made, with the actor of the request; the demo records the same
 * events through the same shared handlers and builders. Administrators read the whole log, and a project's admins
 * their project's history.
 */

import { and, desc, eq, gte, inArray, isNull, like, lt, lte, or, type SQL } from 'drizzle-orm';
import { apiKeys, auditEvents, projects, roleBindings } from '../../server/database/schema';
import type { DrizzleDB } from './db';
import {
  AUDIT_MAX_PAGE_SIZE,
  AUDIT_PAGE_SIZE,
  type AuditActor,
  type AuditEventEntry,
  type AuditEventInput,
  type AuditEventsFilter,
} from '#shared/audit-events';

/** A positive id, or null: an instance without sign-in acts as a user of id 0, which no row holds. */
const rowId = (id: number | null | undefined) => (typeof id === 'number' && id > 0 ? id : null);

/** The user a change is credited to where a table keeps one (`created_by`, `added_by`): a signed-in user, or null. */
export function actorUserId(actor: AuditActor): number | null {
  return actor.kind === 'user' ? rowId(actor.userId) : null;
}

/**
 * Records events made by one actor, in order: given as they are, or by a function that reads what they name. A
 * failure to read or to write them is logged and never fails the change they record, which is already made.
 */
export async function recordAuditEvents(
  db: DrizzleDB,
  actor: AuditActor,
  events: readonly AuditEventInput[] | (() => Promise<readonly AuditEventInput[]>),
): Promise<void> {
  let list: readonly AuditEventInput[];
  try {
    list = typeof events === 'function' ? await events() : events;
  } catch (error) {
    console.error(`[Audit] Could not describe an event: ${error instanceof Error ? error.message : error}`);
    return;
  }
  const rows = list.map((event) => ({
    action: event.action,
    actorKind: actor.kind,
    actorUserId: rowId(actor.userId),
    actorApiKeyId: rowId(actor.apiKeyId),
    actorName: actor.name ?? null,
    subjectType: event.subject?.type ?? null,
    subjectId: rowId(event.subject?.id),
    subjectName: event.subject?.name ?? null,
    projectId: rowId(event.projectId),
    details: event.details && Object.keys(event.details).length > 0 ? event.details : null,
    ip: actor.ip ?? null,
  }));
  for (let start = 0; start < rows.length; start += 200) {
    try {
      await db.insert(auditEvents).values(rows.slice(start, start + 200));
    } catch (error) {
      const actions = [...new Set(rows.slice(start, start + 200).map((row) => row.action))].join(', ');
      console.error(`[Audit] Could not record ${actions}: ${error instanceof Error ? error.message : error}`);
    }
  }
}

/** Records one event, as `recordAuditEvents` does. */
export async function recordAuditEvent(
  db: DrizzleDB,
  actor: AuditActor,
  event: AuditEventInput | (() => Promise<AuditEventInput>),
): Promise<void> {
  await recordAuditEvents(db, actor, typeof event === 'function' ? async () => [await event()] : [event]);
}

/** A page of the events `conditions` keep, newest first, and the cursor of the next page. */
async function readPage(
  db: DrizzleDB,
  conditions: SQL[],
  filter: Pick<AuditEventsFilter, 'from' | 'to' | 'before' | 'limit'>,
): Promise<{ items: AuditEventEntry[]; nextCursor: number | null }> {
  const where = [...conditions];
  if (filter.from) where.push(gte(auditEvents.createdAt, new Date(filter.from)));
  if (filter.to) where.push(lte(auditEvents.createdAt, new Date(filter.to)));
  if (filter.before) where.push(lt(auditEvents.id, filter.before));
  const limit = Math.min(filter.limit ?? AUDIT_PAGE_SIZE, AUDIT_MAX_PAGE_SIZE);
  const rows = await db
    .select({
      id: auditEvents.id,
      action: auditEvents.action,
      actorKind: auditEvents.actorKind,
      actorUserId: auditEvents.actorUserId,
      actorName: auditEvents.actorName,
      apiKeyName: apiKeys.name,
      subjectType: auditEvents.subjectType,
      subjectId: auditEvents.subjectId,
      subjectName: auditEvents.subjectName,
      projectId: auditEvents.projectId,
      projectName: projects.name,
      projectLabel: projects.label,
      details: auditEvents.details,
      ip: auditEvents.ip,
      createdAt: auditEvents.createdAt,
    })
    .from(auditEvents)
    .leftJoin(apiKeys, eq(apiKeys.id, auditEvents.actorApiKeyId))
    .leftJoin(projects, eq(projects.id, auditEvents.projectId))
    .where(where.length > 0 ? and(...where) : undefined)
    .orderBy(desc(auditEvents.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: page.map(({ projectLabel, ...row }) => {
      const details = (row.details ?? null) as Record<string, unknown> | null;
      const keptProject = typeof details?.project === 'string' ? details.project : null;
      return {
        ...row,
        details,
        projectName: projectLabel || row.projectName || keptProject,
        createdAt: new Date(row.createdAt).toISOString(),
      };
    }),
    nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}

/** A page of the log, newest first, and the cursor of the next page. */
export async function listAuditEvents(
  db: DrizzleDB,
  filter: AuditEventsFilter,
): Promise<{ items: AuditEventEntry[]; nextCursor: number | null }> {
  const conditions: SQL[] = [];
  if (filter.action) conditions.push(eq(auditEvents.action, filter.action));
  else if (filter.category) conditions.push(like(auditEvents.action, `${filter.category}.%`));
  if (filter.actorUserId) conditions.push(eq(auditEvents.actorUserId, filter.actorUserId));
  if (filter.subjectType) conditions.push(eq(auditEvents.subjectType, filter.subjectType));
  if (filter.subjectType && filter.subjectId) conditions.push(eq(auditEvents.subjectId, filter.subjectId));
  if (filter.projectId) conditions.push(eq(auditEvents.projectId, filter.projectId));
  return readPage(db, conditions, filter);
}

/**
 * A page of one project's history, for its admins: the events about that project, the roles given or removed on all
 * projects, and the members added to or removed from a group holding a role there, by period, without the client's
 * address or the API key, which only administrators read.
 */
export async function listProjectAuditEvents(
  db: DrizzleDB,
  projectId: number,
  filter: AuditEventsFilter,
): Promise<{ items: AuditEventEntry[]; nextCursor: number | null }> {
  const boundGroups = db
    .select({ id: roleBindings.groupId })
    .from(roleBindings)
    .where(or(eq(roleBindings.projectId, projectId), isNull(roleBindings.projectId)));
  const scope = or(
    eq(auditEvents.projectId, projectId),
    and(eq(auditEvents.action, 'access.changed'), isNull(auditEvents.projectId)),
    and(
      eq(auditEvents.action, 'group.members-changed'),
      eq(auditEvents.subjectType, 'group'),
      inArray(auditEvents.subjectId, boundGroups),
    ),
  )!;
  const page = await readPage(db, [scope], filter);
  return { ...page, items: page.items.map((item) => ({ ...item, ip: null, apiKeyName: null })) };
}

/** Deletes the events older than `days` days, a few thousand at a time, and answers how many went. */
export async function pruneAuditEvents(db: DrizzleDB, days: number, now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  let removed = 0;
  for (;;) {
    const ids = await db
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(lt(auditEvents.createdAt, before))
      .limit(5000);
    if (ids.length === 0) return removed;
    await db.delete(auditEvents).where(
      inArray(
        auditEvents.id,
        ids.map((r) => r.id),
      ),
    );
    removed += ids.length;
  }
}

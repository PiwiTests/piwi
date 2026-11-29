import {
  credentialUserTokens,
  users,
  apiKeys,
  oauthClients,
  oauthGrants,
  scenarioGaps,
  testRuns,
  roleBindings,
  groupMembers,
  shareLinks,
  runTargets,
} from '../../server/database/schema';
import type { ConnectedApp } from '../../types/api';
import { eq, and, desc, isNotNull, isNull, ne, sql } from 'drizzle-orm';

import { deleteAssistantConversationsOf } from './assistant';
import { deleteAssistantNudgeDismissalsOf } from './assistant-nudges';
import { deleteProjectStarsOf } from './project-stars';
import type { AuditActor, AuditEventInput } from '#shared/audit-events';
import { recordAuditEvent } from './audit-events';
import type { DrizzleDB } from './db';
import { isOptInCapabilityOn } from './capabilities';
import { getUserAccess } from './role-bindings';
import { can } from '#shared/permissions';

export async function listUsers(db: DrizzleDB) {
  const allUsers = await db
    .select({
      id: users.id,
      username: users.username,
      role: users.role,
      name: users.name,
      email: users.email,
      emailVerified: users.emailVerified,
      oauthProvider: users.oauthProvider,
      avatarKey: users.avatarKey,
      createdAt: users.createdAt,
      updatedAt: users.updatedAt,
    })
    .from(users);
  return { users: allUsers };
}

/**
 * The account, other than `exceptUserId`, whose email is `email` ignoring
 * letter case. `idx_users_email` (on `lower(email)`) keeps one account per
 * address, so at most one matches.
 */
export async function findUserByEmail(db: DrizzleDB, email: string, exceptUserId?: number) {
  const [owner] = await db
    .select()
    .from(users)
    .where(
      and(
        sql`lower(${users.email}) = lower(${email})`,
        exceptUserId === undefined ? undefined : ne(users.id, exceptUserId),
      ),
    )
    .limit(1);
  return owner;
}

export async function createUserRecord(
  db: DrizzleDB,
  data: { username: string; password: string; role: string; name?: string; email?: string | null },
) {
  const existing = await db.select().from(users).where(eq(users.username, data.username));
  if (existing.length > 0) throw new Error('Username already exists');
  if (data.email && (await findUserByEmail(db, data.email))) throw new Error('Email already in use');
  const [created] = await db
    .insert(users)
    .values({
      username: data.username,
      password: data.password,
      role: data.role,
      name: data.name ?? null,
      email: data.email ?? null,
      avatarUrl: null,
      oauthProvider: null,
      oauthProviderId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .returning();
  return created ?? null;
}

export async function deleteUserRecord(db: DrizzleDB, id: number) {
  const userResults = await db.select().from(users).where(eq(users.id, id));
  if (!userResults[0]) throw new Error('User not found');
  await db.delete(apiKeys).where(eq(apiKeys.userId, id));
  // A kept run outlives the user who kept it. The SQLite `kept_by` column has no
  // ON DELETE action, so the reference is cleared before the user row goes.
  await db.update(testRuns).set({ keptBy: null }).where(eq(testRuns.keptBy, id));
  // A requested run is seen by its requester alone: with the requester gone, nobody sees it (`requester_id` null).
  await db.update(testRuns).set({ requesterId: null }).where(eq(testRuns.requesterId, id));
  // A reported run outlives its reporter, listed as nobody's own (`reporter_id` has no ON DELETE action on SQLite).
  await db.update(testRuns).set({ reporterId: null }).where(eq(testRuns.reporterId, id));
  // `scenario_gaps.triaged_by` was added by ALTER TABLE, which cannot carry the
  // schema's ON DELETE SET NULL on SQLite — clear it by hand or the delete
  // fails the FK check.
  await db.update(scenarioGaps).set({ triagedBy: null }).where(eq(scenarioGaps.triagedBy, id));
  // Deleted explicitly rather than through the foreign keys' cascade, which the demo's database does not enforce.
  await db.delete(roleBindings).where(eq(roleBindings.userId, id));
  await db.delete(groupMembers).where(eq(groupMembers.userId, id));
  await db.delete(credentialUserTokens).where(eq(credentialUserTokens.userId, id));
  // A user's assistant conversations, dismissed nudges and starred projects are theirs alone, so they go with them.
  await deleteAssistantConversationsOf(db, id);
  await deleteAssistantNudgeDismissalsOf(db, id);
  await deleteProjectStarsOf(db, id);
  // A share link works only while its minter exists, and the delete clears `created_by`: their links are revoked.
  await db
    .update(shareLinks)
    .set({ revokedAt: new Date() })
    .where(and(eq(shareLinks.createdBy, id), isNull(shareLinks.revokedAt)));
  await db.delete(users).where(eq(users.id, id));
  return { success: true };
}

export async function listUserApiKeys(db: DrizzleDB, userId: number) {
  const keys = await db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      keyPrefix: apiKeys.keyPrefix,
      createdAt: apiKeys.createdAt,
      lastUsedAt: apiKeys.lastUsedAt,
      expiresAt: apiKeys.expiresAt,
      clientKind: apiKeys.clientKind,
      oauthGrantId: oauthGrants.id,
    })
    .from(apiKeys)
    .leftJoin(oauthGrants, eq(oauthGrants.apiKeyId, apiKeys.id))
    .where(eq(apiKeys.userId, userId));
  // A key that belongs to an OAuth grant is an MCP client's connection: its own value was never shown.
  return { apiKeys: keys.map(({ oauthGrantId, ...key }) => ({ ...key, oauth: oauthGrantId != null })) };
}

/**
 * The apps a user connected through the device flow (Piwi Picker, an editor, the desktop app, Piwi Runner): each is
 * a key it holds. One that runs tests adds its device, when it was last seen, whether its key may compare a test with
 * the team's CI, and `isOnline` says whether it is online now. Revoking the key disconnects the app.
 */
export async function listConnectedApps(
  db: DrizzleDB,
  userId: number,
  isOnline: (targetId: number, lastSeenAt: Date | null) => boolean,
) {
  const rows = await db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      kind: apiKeys.clientKind,
      permissions: apiKeys.permissions,
      createdAt: apiKeys.createdAt,
      lastUsedAt: apiKeys.lastUsedAt,
      targetId: runTargets.id,
      platform: runTargets.platform,
      version: runTargets.version,
      lastSeenAt: runTargets.lastSeenAt,
      projectIds: runTargets.projectIds,
    })
    .from(apiKeys)
    .leftJoin(runTargets, eq(runTargets.apiKeyId, apiKeys.id))
    .where(and(eq(apiKeys.userId, userId), isNotNull(apiKeys.clientKind)))
    .orderBy(desc(apiKeys.createdAt));
  // A target's projects are the ones it may still receive on: `run:receive` there, and the capability on.
  const receivable = new Map<number, boolean>();
  if (rows.some((row) => Array.isArray(row.projectIds) && row.projectIds.length > 0)) {
    const [owner] = await db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, userId));
    const access = owner ? await getUserAccess(db, owner) : null;
    const ids = new Set(rows.flatMap((row) => (Array.isArray(row.projectIds) ? (row.projectIds as number[]) : [])));
    for (const id of ids) {
      receivable.set(
        id,
        !!access && can(access, 'run:receive', id) && (await isOptInCapabilityOn(db, id, 'machine-runs')),
      );
    }
  }
  return rows.map(({ targetId, platform, version, lastSeenAt, projectIds, permissions, ...app }) => ({
    ...app,
    kind: app.kind as ConnectedApp['kind'],
    target:
      targetId === null
        ? null
        : {
            id: targetId,
            platform,
            version,
            projectIds: Array.isArray(projectIds) ? (projectIds as number[]).filter((id) => receivable.get(id)) : [],
            lastSeenAt,
            online: isOnline(targetId, lastSeenAt),
            compares: Array.isArray(permissions) && (permissions as unknown[]).includes('project:read'),
          },
  }));
}

/** The audit event of an API key created or revoked: about its owner, naming the key by its name and prefix. */
async function apiKeyAuditEvent(
  db: DrizzleDB,
  action: 'api-key.created' | 'api-key.revoked',
  ownerId: number,
  key: { id: number; name: string; prefix: string; expiresAt?: Date | null },
): Promise<AuditEventInput> {
  const [owner] = await db.select({ username: users.username }).from(users).where(eq(users.id, ownerId));
  return {
    action,
    subject: { type: 'user', id: ownerId, name: owner?.username ?? null },
    details: {
      keyId: key.id,
      key: key.name,
      prefix: key.prefix,
      ...(action === 'api-key.created' ? { expiresAt: key.expiresAt?.toISOString() ?? null } : {}),
    },
  };
}

export async function createUserApiKeyRecord(
  db: DrizzleDB,
  userId: number,
  data: { name: string; hash: string; prefix: string; expiresAt?: Date | null },
  actor: AuditActor,
) {
  const [row] = await db
    .insert(apiKeys)
    .values({
      userId,
      name: data.name,
      keyHash: data.hash,
      keyPrefix: data.prefix,
      expiresAt: data.expiresAt ?? null,
    })
    .returning({ id: apiKeys.id });
  if (row) {
    await recordAuditEvent(db, actor, () => apiKeyAuditEvent(db, 'api-key.created', userId, { id: row.id, ...data }));
  }
  return { success: true };
}

export async function updateUserRecord(
  db: DrizzleDB,
  id: number,
  data: { name?: string | null; email?: string | null; role?: string },
) {
  const userResults = await db.select().from(users).where(eq(users.id, id));
  if (!userResults[0]) throw new Error('User not found');
  const emailChanged = data.email !== undefined && data.email !== userResults[0].email;
  if (emailChanged && data.email && (await findUserByEmail(db, data.email, id))) {
    throw new Error('Email already in use');
  }
  // A new address has not been proven yet: drop the verified flag so it is not
  // carried over from the old one (the personal email channel and OAuth
  // linking read it).
  await db
    .update(users)
    .set({ ...data, ...(emailChanged ? { emailVerified: false } : {}), updatedAt: new Date() })
    .where(eq(users.id, id));
  const updated = await db.select().from(users).where(eq(users.id, id));
  return updated[0] ?? null;
}

export async function deleteUserApiKeyRecord(db: DrizzleDB, userId: number, keyId: number, actor: AuditActor) {
  const keyResults = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.userId, userId)));
  const key = keyResults[0];
  if (!key) throw new Error('API key not found');
  // The key of an MCP client's grant: revoking it disconnects the client.
  const [grant] = await db
    .select({ client: oauthClients.clientName })
    .from(oauthGrants)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
    .where(eq(oauthGrants.apiKeyId, keyId));
  await db.delete(apiKeys).where(eq(apiKeys.id, keyId));
  await recordAuditEvent(db, actor, async () => {
    if (!grant) {
      return apiKeyAuditEvent(db, 'api-key.revoked', userId, { id: key.id, name: key.name, prefix: key.keyPrefix });
    }
    const [owner] = await db.select({ username: users.username }).from(users).where(eq(users.id, userId));
    return {
      action: 'mcp-client.revoked',
      subject: { type: 'user', id: userId, name: owner?.username ?? null },
      details: { client: grant.client, reason: 'user' },
    };
  });
  return { success: true };
}

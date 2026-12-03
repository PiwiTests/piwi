import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { notificationChannels, subscriptions } from '~~/server/database/schema';
import { sanitizeChannelConfig } from '~~/server/utils/channels';
import { formatSubscription } from '~~/server/utils/subscriptions';
import {
  CHANNEL_TYPES,
  channelConfigProblem,
  slackDelivery,
  type ChannelType,
} from '#shared/notifications/channel-setup';
import {
  deleteCredentialIfUnused,
  freeCredentialName,
  insertCredential,
  recordCredentialSaved,
  slackChannelCredentialProblem,
} from '#shared/handlers/credentials';
import { SLACK_API_ENDPOINT } from '#shared/credentials';
import { loadReportChannels, type ReportChannel } from '#shared/handlers/reports';
import type { DrizzleDB } from '#shared/handlers/db';
import type { AuditActor } from '#shared/audit-events';
import { actorUserId } from '#shared/handlers/audit-events';
import { DEMO_CHANNEL } from './demo-channel';
import { demoHttpError } from './http-error';

/**
 * The demo's notification channels: the visitor's account email, plus the
 * channels added in the demo, stored in the in-browser database like every
 * other demo write. The account email is the table's first row, created on
 * first use as the server creates a user's own. Every channel is global, as on a server without
 * authentication. Nothing is ever sent, so no secret is stored: a channel
 * keeps only the config fields the server would return. A Slack channel
 * posting through the Web API names a Slack credential, as the server's
 * channels of the instance do: the saved one picked, or one made for its
 * token, which holds no secret here.
 */

export interface DemoChannel {
  id: number;
  name: string;
  type: string;
  userId: number | null;
  verified: boolean;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

function toDemoChannel(row: typeof notificationChannels.$inferSelect): DemoChannel {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    userId: row.userId,
    verified: row.verified,
    config: sanitizeChannelConfig((row.config ?? {}) as Record<string, unknown>),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

/** Store the account email as the channel with `DEMO_CHANNEL.id`, unless it is stored already. */
async function ensureDemoAccountChannel(db: DrizzleDB): Promise<void> {
  // A read writes nothing once the row exists: a write schedules the database's save.
  const [stored] = await db
    .select({ id: notificationChannels.id })
    .from(notificationChannels)
    .where(eq(notificationChannels.id, DEMO_CHANNEL.id));
  if (stored) return;
  await db
    .insert(notificationChannels)
    .values({
      id: DEMO_CHANNEL.id,
      name: DEMO_CHANNEL.name,
      type: DEMO_CHANNEL.type,
      config: {},
      userId: DEMO_CHANNEL.userId,
      verified: DEMO_CHANNEL.verified,
    })
    .onConflictDoNothing();
}

export async function listDemoChannels(db: DrizzleDB): Promise<DemoChannel[]> {
  await ensureDemoAccountChannel(db);
  const rows = await db.select().from(notificationChannels).orderBy(notificationChannels.id);
  return rows.map((row) =>
    row.id === DEMO_CHANNEL.id ? { ...toDemoChannel(row), config: DEMO_CHANNEL.config } : toDemoChannel(row),
  );
}

/** Validate a new channel as the server's route does, and store it. */
export async function createDemoChannel(
  db: DrizzleDB,
  body: unknown,
  actor: AuditActor,
): Promise<{ success: true; channel: DemoChannel }> {
  const b = (body ?? {}) as { name?: unknown; type?: unknown; config?: unknown };
  const name = typeof b.name === 'string' ? b.name : '';
  const config = b.config && typeof b.config === 'object' && !Array.isArray(b.config) ? b.config : null;
  if (!name || !(CHANNEL_TYPES as readonly unknown[]).includes(b.type) || !config) {
    throw demoHttpError(400, 'Invalid request body');
  }
  const type = b.type as ChannelType;
  const problem = channelConfigProblem(type, config as Record<string, unknown>);
  if (problem) throw demoHttpError(400, problem);
  let stored = sanitizeChannelConfig(config as Record<string, unknown>);
  if (type === 'slack' && slackDelivery(config as Record<string, unknown>) === 'api') {
    const picked = (config as Record<string, unknown>).credentialId;
    let credentialId: number;
    if (typeof picked === 'number') {
      const refused = await slackChannelCredentialProblem(db, picked);
      if (refused) throw demoHttpError(400, refused);
      credentialId = picked;
    } else {
      credentialId = await insertCredential(
        db,
        {
          name: await freeCredentialName(db, name),
          description: null,
          service: 'slack',
          user: null,
          destination: SLACK_API_ENDPOINT,
          scope: { allProjects: true },
          allowedInputs: null,
          customRequests: false,
          disabled: false,
        },
        null,
        actorUserId(actor),
      );
      await recordCredentialSaved(db, actor, credentialId, null, false);
    }
    stored = { credentialId, channelId: String(stored.channelId ?? '').trim() };
  }

  const [last] = await db
    .select({ id: notificationChannels.id })
    .from(notificationChannels)
    .orderBy(desc(notificationChannels.id))
    .limit(1);
  const [row] = await db
    .insert(notificationChannels)
    .values({
      id: Math.max(last?.id ?? 0, DEMO_CHANNEL.id) + 1,
      name,
      type,
      config: stored,
      userId: null,
      verified: false,
    })
    .returning();
  return { success: true, channel: toDemoChannel(row!) };
}

/**
 * Delete a channel added in the demo, and the credential it sent with when asked and nothing else names it; the
 * account email stays, as the server keeps a personal email channel.
 */
export async function deleteDemoChannel(
  db: DrizzleDB,
  id: number,
  actor: AuditActor,
  deleteCredential = false,
): Promise<{
  success: true;
  credentialDeleted: boolean;
  deleted: { id: number; name: string; type: string; userId: number | null };
}> {
  if (id === DEMO_CHANNEL.id) {
    throw demoHttpError(
      400,
      'Cannot delete your personal email channel. Remove your email in Account settings to disconnect it.',
    );
  }
  const deleted = await db.delete(notificationChannels).where(eq(notificationChannels.id, id)).returning({
    id: notificationChannels.id,
    name: notificationChannels.name,
    type: notificationChannels.type,
    userId: notificationChannels.userId,
    config: notificationChannels.config,
  });
  if (!deleted.length) throw demoHttpError(404, 'Channel not found');
  const credentialId = (deleted[0]!.config as { credentialId?: unknown } | null)?.credentialId;
  const credentialDeleted =
    deleteCredential && typeof credentialId === 'number'
      ? await deleteCredentialIfUnused(db, credentialId, actor)
      : false;
  const { config: _config, ...channel } = deleted[0]!;
  return { success: true, credentialDeleted, deleted: channel };
}

/** Every channel a report schedule can name, as the server's `loadReportChannels` lists them. */
export async function demoReportChannels(db: DrizzleDB): Promise<ReportChannel[]> {
  await ensureDemoAccountChannel(db);
  return (await loadReportChannels(db)).map((channel) =>
    channel.id === DEMO_CHANNEL.id ? { ...channel, address: DEMO_CHANNEL.config.address } : channel,
  );
}

/**
 * The demo's subscriptions a user reads, stored in the in-browser database like its channels, each with its channel as
 * the server lists it: the global ones and the user's own; with `projectId`, only that project's.
 */
export async function listDemoSubscriptions(db: DrizzleDB, projectId: number | null, userId: number | null) {
  const channels = new Map((await listDemoChannels(db)).map((channel) => [channel.id, channel]));
  const rows = await db
    .select()
    .from(subscriptions)
    .where(
      and(
        userId == null
          ? isNull(subscriptions.userId)
          : or(isNull(subscriptions.userId), eq(subscriptions.userId, userId)),
        projectId == null ? undefined : eq(subscriptions.projectId, projectId),
      ),
    )
    .orderBy(subscriptions.id);
  return rows.flatMap((row) => {
    const channel = channels.get(row.channelId);
    return channel ? [formatSubscription(row, channel)] : [];
  });
}

/** One of the demo's subscriptions, with its channel; null when it does not exist. */
export async function getDemoSubscription(db: DrizzleDB, id: number) {
  const [row] = await db.select().from(subscriptions).where(eq(subscriptions.id, id));
  if (!row) return null;
  const channel = (await listDemoChannels(db)).find((c) => c.id === row.channelId);
  return channel ? formatSubscription(row, channel) : null;
}

import { eq } from 'drizzle-orm';
import { getDatabase } from '../../database';
import { optionalIntQuery } from '../../utils/query-params';
import { subscriptions, notificationChannels } from '../../database/schema';
import { requireAuth } from '../../utils/auth';
import { getProjectScope } from '../../utils/project-access';
import { formatSubscription, visibleSubscriptionsWhere } from '../../utils/subscriptions';

defineRouteMeta({
  openAPI: {
    tags: ['Notifications'],
    summary: 'List subscriptions',
    description:
      "Returns the current user's subscriptions plus the global (admin-managed) ones of the projects they can read and of every project.",
    'x-required-permission': 'signed-in',
    parameters: [{ name: 'projectId', in: 'query', schema: { type: 'integer' } }],
  },
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const db = await getDatabase();

  const projectId = optionalIntQuery(event, 'projectId', { min: 1 }) ?? null;

  const rows = await db
    .select({ sub: subscriptions, channel: notificationChannels })
    .from(subscriptions)
    .innerJoin(notificationChannels, eq(subscriptions.channelId, notificationChannels.id))
    .where(visibleSubscriptionsWhere(user.id, await getProjectScope(db, user), projectId));

  return {
    items: rows.map(({ sub, channel }) => formatSubscription(sub, channel)),
  };
});

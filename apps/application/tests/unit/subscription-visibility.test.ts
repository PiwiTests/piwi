import { beforeAll, describe, expect, test } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import { visibleSubscriptionsWhere } from '../../server/utils/subscriptions';
import { migrateToLatest } from './temp-db';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set.
delete process.env.PIWI_DATABASE_URL;

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;
/** The subscriptions' ids by what each is. */
const ids: Record<string, number> = {};
const of = { me: 0, web: 0, api: 0 };

beforeAll(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  const [web, api] = await db
    .insert(schema.projects)
    .values([{ name: 'web' }, { name: 'api' }])
    .returning();
  const [me, other] = await db
    .insert(schema.users)
    .values([
      { username: 'me', password: '', role: 'member' },
      { username: 'other', password: '', role: 'member' },
    ])
    .returning();
  const [channel] = await db
    .insert(schema.notificationChannels)
    .values({ name: 'ops', type: 'slack', config: { webhookUrl: 'https://hooks.example.com/x' }, userId: null })
    .returning();
  const add = async (key: string, userId: number | null, projectId: number | null) => {
    const [row] = await db
      .insert(schema.subscriptions)
      .values({ userId, projectId, channelId: channel!.id, events: ['run.failed'] })
      .returning();
    ids[key] = row!.id;
  };
  await add('globalWeb', null, web!.id);
  await add('globalApi', null, api!.id);
  await add('globalEvery', null, null);
  await add('mineApi', me!.id, api!.id);
  await add('othersWeb', other!.id, web!.id);
  Object.assign(of, { me: me!.id, web: web!.id, api: api!.id });
});

async function listed(userId: number | null, scope: 'all' | Set<number>, projectId: number | null = null) {
  const rows = await db
    .select({ id: schema.subscriptions.id })
    .from(schema.subscriptions)
    .where(visibleSubscriptionsWhere(userId, scope, projectId));
  const names = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
  return rows.map((row) => names.get(row.id)).sort();
}

describe('the subscriptions a user lists', () => {
  test('are their own, and the global ones of the projects they read and of every project', async () => {
    expect(await listed(of.me, new Set([of.web]))).toEqual(['globalEvery', 'globalWeb', 'mineApi']);
  });

  test('take every global one with access to every project, never another user’s', async () => {
    expect(await listed(of.me, 'all')).toEqual(['globalApi', 'globalEvery', 'globalWeb', 'mineApi']);
  });

  test('with no project readable, are the global ones of every project and their own', async () => {
    expect(await listed(of.me, new Set())).toEqual(['globalEvery', 'mineApi']);
    expect(await listed(null, new Set())).toEqual(['globalEvery']);
  });

  test('narrowed to a project, are that project’s alone', async () => {
    expect(await listed(of.me, 'all', of.api)).toEqual(['globalApi', 'mineApi']);
    expect(await listed(of.me, new Set([of.web]), of.api)).toEqual(['mineApi']);
  });
});

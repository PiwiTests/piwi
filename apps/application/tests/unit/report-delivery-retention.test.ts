import { beforeAll, expect, test } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import { migrateToLatest } from './temp-db';

delete process.env.PIWI_DATABASE_URL;
const { pruneNotificationDeliveries, pruneReportSnapshots } = await import('../../server/utils/retention');

let db: ReturnType<typeof drizzle<typeof schema>>;
const DAY = 86_400_000;

beforeAll(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.notificationChannels).values({ id: 1, name: 'Team mail', type: 'email' });
});

test("a report's delivery rows outlive the notification horizon and go with its snapshot", async () => {
  const at = (days: number) => new Date(Date.now() - days * DAY);
  await db.insert(schema.notificationDeliveries).values([
    { channelId: 1, event: 'run.failed', status: 'sent', createdAt: at(40) },
    { channelId: 1, event: 'report.ready', status: 'sent', payload: { snapshotId: 1 }, createdAt: at(40) },
    { channelId: 1, event: 'report.ready', status: 'sent', payload: { snapshotId: 2 }, createdAt: at(400) },
  ]);
  expect(await pruneNotificationDeliveries(db as any, 30)).toBe(1);
  const left = await db.select().from(schema.notificationDeliveries);
  expect(left.map((d) => d.event)).toEqual(['report.ready', 'report.ready']);

  await pruneReportSnapshots(db as any, 365);
  const kept = await db.select().from(schema.notificationDeliveries);
  expect(kept.map((d) => (d.payload as { snapshotId: number }).snapshotId)).toEqual([1]);
});

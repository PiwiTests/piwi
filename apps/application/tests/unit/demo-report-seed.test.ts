import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { notificationChannels, notificationDeliveries, projects } from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';

/**
 * The demo's report seed: a weekly schedule whose last report was sent to the account email and the QA team, and
 * three snapshots, one of which a reader of E2E Checkout alone may open.
 */

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the modules under test load.
delete process.env.PIWI_DATABASE_URL;

const { seedDemoReports } = await import('~~/app/demo/report-seed');
const { listReportSnapshots } = await import('#shared/handlers/reports');

let db: TempDb;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await openTempDb());
  await db.insert(projects).values([
    { id: 1, name: 'checkout' },
    { id: 2, name: 'api' },
  ]);
  await db.insert(notificationChannels).values({
    id: 3,
    name: 'QA team',
    type: 'email',
    config: { address: 'qa-team@example.com' },
    userId: null,
    verified: true,
  });
  await seedDemoReports(db as never);
});

afterAll(() => close());

describe('seedDemoReports', () => {
  test('sends the weekly report to the account email and the QA team', async () => {
    const deliveries = await db.select().from(notificationDeliveries);
    expect(deliveries.map((d) => [d.channelId, d.status]).sort()).toEqual([
      [1, 'sent'],
      [3, 'sent'],
    ]);
  });

  test('lets a reader of E2E Checkout alone open its own snapshot, and every snapshot to a reader of all', async () => {
    expect(await listReportSnapshots(db as never, 'all')).toHaveLength(3);
    const own = await listReportSnapshots(db as never, new Set([1]));
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ scopeText: { projects: 'checkout' } });
  });

  test('runs once', async () => {
    await seedDemoReports(db as never);
    expect(await listReportSnapshots(db as never, 'all')).toHaveLength(3);
  });
});

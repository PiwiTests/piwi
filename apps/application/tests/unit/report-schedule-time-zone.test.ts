import { beforeAll, expect, test, vi } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';

delete process.env.PIWI_DATABASE_URL;

const config = vi.hoisted(() => ({ public: { dateTimeZone: 'UTC' as string } }));
vi.stubGlobal('useRuntimeConfig', () => config);

const { syncReportScheduleTimeZone } = await import('../../server/utils/reports/context');

let db: TempDb;

beforeAll(async () => {
  ({ db } = await openTempDb());
});

test('a time zone changed in the environment moves the next firings onto it at the next sweep', async () => {
  const createdAt = new Date('2026-06-01T00:00:00Z');
  await db.insert(schema.reportSchedules).values({
    id: 1,
    name: 'Weekly',
    builtinDashboard: 'executive',
    cadence: 'weekly',
    anchor: 1,
    at: '08:00',
    nextRunAt: new Date('2026-06-08T08:00:00Z'),
    createdAt,
  });
  const next = async () =>
    (await db.select({ at: schema.reportSchedules.nextRunAt }).from(schema.reportSchedules))[0]!.at!.toISOString();

  // The first sweep records the zone and leaves the schedules as they are.
  expect(await syncReportScheduleTimeZone(db as any)).toBe('UTC');
  expect(await next()).toBe('2026-06-08T08:00:00.000Z');

  config.public.dateTimeZone = 'Europe/Paris';
  expect(await syncReportScheduleTimeZone(db as any)).toBe('Europe/Paris');
  // 08:00 in Paris: 06:00 or 07:00 UTC, by the season.
  expect(await next()).toMatch(/T0[67]:00:00\.000Z$/);

  // Unchanged, nothing moves.
  await db.update(schema.reportSchedules).set({ nextRunAt: new Date('2027-01-04T07:00:00Z') });
  await syncReportScheduleTimeZone(db as any);
  expect(await next()).toBe('2027-01-04T07:00:00.000Z');
});

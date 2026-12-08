import { eq } from 'drizzle-orm';
import { describe, test, expect, beforeAll, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import { migrateToLatest } from './temp-db';

delete process.env.PIWI_DATABASE_URL;

const detect = vi.hoisted(() => ({ calls: [] as number[] }));
vi.mock('../../shared/handlers/projects', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/handlers/projects')>();
  return {
    ...actual,
    getProjectTimeoutOpportunities: (db: unknown, projectId: number, ...rest: unknown[]) => {
      detect.calls.push(projectId);
      return (actual.getProjectTimeoutOpportunities as (...args: unknown[]) => unknown)(db, projectId, ...rest);
    },
  };
});

const { parseAnalyticsScope } = await import('../../shared/analytics/scope');
const { getAnalyticsTimeoutHygiene } = await import('../../shared/handlers/analytics/timeout-hygiene');

let db: ReturnType<typeof drizzle<typeof schema>>;
const SCOPE = parseAnalyticsScope({ days: '30' });

async function seedRun(projectId: number, status = 'passed'): Promise<void> {
  await db.insert(schema.testRuns).values({ projectId, status, startTime: new Date(), totalTests: 1, passedTests: 1 });
}

beforeAll(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.projects).values([
    { id: 1, name: 'checkout' },
    { id: 2, name: 'search' },
    { id: 3, name: 'never-ran' },
  ]);
  await seedRun(1);
  await seedRun(2);
});

describe('timeout hygiene across projects', () => {
  test('computes a project again only once it has finished another run', async () => {
    await getAnalyticsTimeoutHygiene(db as any, SCOPE);
    expect(detect.calls.sort()).toEqual([1, 2]);

    detect.calls.length = 0;
    await getAnalyticsTimeoutHygiene(db as any, SCOPE);
    expect(detect.calls).toEqual([]);

    // A run still going changes nothing; a finished one does, for its project alone.
    await seedRun(1, 'running');
    await getAnalyticsTimeoutHygiene(db as any, SCOPE);
    expect(detect.calls).toEqual([]);
    await seedRun(1, 'failed');
    await getAnalyticsTimeoutHygiene(db as any, SCOPE);
    expect(detect.calls).toEqual([1]);

    // The run still going finishes after the newer one: the project is computed again.
    detect.calls.length = 0;
    await db.update(schema.testRuns).set({ status: 'passed' }).where(eq(schema.testRuns.status, 'running'));
    await getAnalyticsTimeoutHygiene(db as any, SCOPE);
    expect(detect.calls).toEqual([1]);
  });
});

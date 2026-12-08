import { describe, test, expect, beforeAll } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import { migrateToLatest } from './temp-db';
import { withStoredVerdicts } from './stored-verdicts';

delete process.env.PIWI_DATABASE_URL;
const { parseAnalyticsScope } = await import('../../shared/analytics/scope');
const { getAnalyticsStats } = await import('../../shared/handlers/analytics/stats');
const { getAnalyticsFlakyLeaderboard } = await import('../../shared/handlers/analytics/flaky-leaderboard');
const { getAnalyticsFlakyDebt } = await import('../../shared/handlers/analytics/flaky-debt');
const { getAnalyticsOwnership } = await import('../../shared/handlers/analytics/ownership');
const { backfillDailyRollups } = await import('../../shared/handlers/analytics/rollups');

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE = parseAnalyticsScope({ days: '30' });

let db: ReturnType<typeof drizzle<typeof schema>>;

async function seedRun(daysAgo: number, metadata?: Record<string, unknown>): Promise<number> {
  const [run] = await db
    .insert(schema.testRuns)
    .values({
      projectId: 1,
      status: 'passed',
      startTime: new Date(Date.now() - daysAgo * DAY_MS),
      duration: 60_000,
      totalTests: 3,
      passedTests: 3,
      isFullRun: 1,
      metadata,
    })
    .returning({ id: schema.testRuns.id });
  return run!.id;
}

/** A retry pass: a failed attempt, then a passing one. */
function retryPass(testRunId: number, testCaseId: number) {
  return [
    { testRunId, testCaseId, status: 'failed', duration: 10_000 },
    { testRunId, testCaseId, status: 'passed', duration: 5_000, retries: 1 },
  ];
}

beforeAll(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.projects).values({ id: 1, name: 'checkout' });
  await db.insert(schema.testCases).values([
    { id: 1, projectId: 1, filePath: 'pay.spec.ts', title: 'pays', owner: 'payments' },
    { id: 2, projectId: 1, filePath: 'pay.spec.ts', title: 'refunds', owner: 'payments' },
    { id: 3, projectId: 1, filePath: 'pay.spec.ts', title: 'cancels', owner: 'payments' },
  ]);

  const first = await seedRun(6);
  const incident = await seedRun(4, { incident: { reason: 'staging down' } });
  const second = await seedRun(2);
  await db.insert(schema.testRunsCases).values(
    withStoredVerdicts([
      // Flaky: passed on a retry in a counted run.
      ...retryPass(first, 1),
      { testRunId: second, testCaseId: 1, status: 'passed', duration: 5_000 },
      // Passed on a retry only in an incident run: not flaky.
      ...retryPass(incident, 2),
      { testRunId: second, testCaseId: 2, status: 'passed', duration: 5_000 },
      // Flipped between runs, never passed on a retry: not flaky.
      { testRunId: first, testCaseId: 3, status: 'failed', duration: 5_000 },
      { testRunId: second, testCaseId: 3, status: 'passed', duration: 5_000 },
    ]),
  );
  await backfillDailyRollups(db);
});

describe('one flaky rule across analytics', () => {
  test('the metric, the leaderboard, the debt chart and ownership count the same tests', async () => {
    const [stats, leaderboard, debt, ownership] = await Promise.all([
      getAnalyticsStats(db, SCOPE, 'all', { metrics: ['flaky-tests'] }),
      getAnalyticsFlakyLeaderboard(db, SCOPE),
      getAnalyticsFlakyDebt(db, SCOPE),
      getAnalyticsOwnership(db, SCOPE),
    ]);
    expect(stats.tiles[0]!.value).toBe(1);
    expect(leaderboard.map((row) => row.testCaseId)).toEqual([1]);
    expect(debt.flakyTests).toBe(1);
    expect(ownership.rows.find((row) => row.owner === 'payments')?.flakyTests).toBe(1);
  });

  test('the leaderboard reads its flake rate from the runs the test passed or failed in', async () => {
    const [row] = await getAnalyticsFlakyLeaderboard(db, SCOPE);
    expect(row).toMatchObject({ retryPassRuns: 1, totalRuns: 2, flakeRate: 50 });
    expect(row!.wastedCiMinutes).toBeCloseTo(10_000 / 60_000, 1);
  });
});

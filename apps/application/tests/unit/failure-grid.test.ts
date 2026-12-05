import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';

delete process.env.PIWI_DATABASE_URL;
const { getProjectFailureGrid } = await import('../../shared/handlers/failure-grid');

const DAY_MS = 24 * 60 * 60 * 1000;
let db: TempDb;
let close: () => Promise<void>;

// Four runs, oldest first. "login" fails in runs 1 and 3, "cart" passes on a retry in run 2 and fails in run 3,
// "search" fails only in run 3 (the run that broke for every test) and is not in run 4, "about" always passes. Run 5 is still running
// and run 6 is a Flake Lab run: neither is a column.
beforeAll(async () => {
  ({ db, close } = await openTempDb());
  await db.insert(schema.projects).values([{ id: 1, name: 'grid' }]);
  await db.insert(schema.testCases).values(
    ['login', 'cart', 'search', 'about'].map((title, i) => ({
      id: i + 1,
      projectId: 1,
      filePath: `${title}.spec.ts`,
      title,
    })),
  );
  const run = (id: number, status = 'failed', origin = 'ci') => ({
    id,
    projectId: 1,
    status,
    origin,
    startTime: new Date(Date.now() - (10 - id) * DAY_MS),
    totalTests: 4,
    isFullRun: 1,
  });
  await db
    .insert(schema.testRuns)
    .values([run(1), run(2, 'passed'), run(3), run(4, 'passed'), run(5, 'running'), run(6, 'failed', 'flake-lab')]);
  const row = (
    testRunId: number,
    testCaseId: number,
    status: string,
    extra: Partial<typeof schema.testRunsCases.$inferInsert> = {},
  ) => ({ testRunId, testCaseId, status, browserName: 'chromium', duration: 100, ...extra });
  await db.insert(schema.testRunsCases).values([
    row(1, 1, 'failed'),
    row(1, 2, 'passed'),
    row(1, 3, 'passed'),
    row(1, 4, 'passed'),
    row(2, 1, 'passed'),
    row(2, 2, 'failed', { retries: 0, finalAttempt: false }),
    row(2, 2, 'passed', { retries: 1, passedAfterFailure: true }),
    row(2, 3, 'passed'),
    row(2, 4, 'passed'),
    row(3, 1, 'failed'),
    row(3, 2, 'timedout'),
    row(3, 3, 'failed'),
    row(3, 4, 'passed'),
    // A second browser project: the cell shows the worst of the two.
    row(3, 2, 'passed', { browserName: 'firefox' }),
    row(4, 1, 'passed'),
    row(4, 2, 'passed'),
    row(5, 3, 'failed'),
    row(6, 4, 'failed'),
  ]);
});

afterAll(() => close());

describe('the failure grid', () => {
  test('lists the finished runs oldest first and the failing tests, the most failed first', async () => {
    const grid = await getProjectFailureGrid(db as any, 1);
    expect(grid.runs.map((r) => [r.id, r.failedTests])).toEqual([
      [1, 1],
      [2, 0],
      [3, 3],
      [4, 0],
    ]);
    expect(grid.tests.map((t) => [t.title, t.failedRuns, t.flakyRuns, t.outcomes])).toEqual([
      ['login', 2, 0, ['failed', 'passed', 'failed', 'passed']],
      ['cart', 1, 1, ['passed', 'flaky', 'failed', 'passed']],
      ['search', 1, 0, ['passed', 'passed', 'failed', null]],
    ]);
  });

  test('keeps the latest runs and the tests asked for', async () => {
    const grid = await getProjectFailureGrid(db as any, 1, { runs: 2, tests: 1 });
    expect(grid.runs.map((r) => r.id)).toEqual([3, 4]);
    expect(grid.tests.map((t) => [t.title, t.outcomes])).toEqual([['login', ['failed', 'passed']]]);
  });

  test('a run that did not report a test leaves its square empty', async () => {
    const grid = await getProjectFailureGrid(db as any, 1, { runs: 2 });
    expect(grid.tests.find((t) => t.title === 'search')!.outcomes).toEqual(['failed', null]);
    const tail = await getProjectFailureGrid(db as any, 1, { runs: 1 });
    expect(tail).toEqual({ runs: [expect.objectContaining({ id: 4, failedTests: 0 })], tests: [] });
  });

  test('refuses a project that does not exist', async () => {
    await expect(getProjectFailureGrid(db as any, 99)).rejects.toThrow('Project not found');
  });
});

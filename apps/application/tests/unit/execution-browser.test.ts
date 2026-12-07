import { beforeAll, describe, expect, test } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient, type InValue } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import { migrateToLatest } from './temp-db';

const { listKeptRuns } = await import('../../shared/handlers/projects');
const { getAnalyticsScopeSummary } = await import('../../shared/handlers/analytics/scope-summary');
const { runUsualDurations } = await import('../../shared/handlers/stuck-tests');
const { parseAnalyticsScope } = await import('../../shared/analytics/scope');

const client = createClient({ url: ':memory:' });
const queries: Array<{ sql: string; params: unknown[] }> = [];
const db = drizzle(client, { schema, logger: { logQuery: (sql, params) => queries.push({ sql, params }) } });

const BROWSER_KEY = `CASE WHEN "browser_name" IS NULL THEN '' ELSE "browser_name" END`;
/** The opcodes that read a row of a table through its cursor. */
const ROW_READS = new Set(['Column', 'SeekRowid', 'NotExists', 'NotFound', 'Rowid']);
const now = Date.now();
let tableRootPage = 0;

beforeAll(async () => {
  await migrateToLatest(db);
  await db.insert(schema.projects).values({ id: 1, name: 'checkout' });
  await db.insert(schema.testCases).values([
    { id: 1, projectId: 1, filePath: 'tests/checkout.spec.ts', suitePath: 'Checkout', title: 'pays by card' },
    { id: 2, projectId: 1, filePath: 'tests/checkout.spec.ts', suitePath: 'Checkout', title: 'pays later' },
  ]);
  for (const id of [1, 2, 3]) {
    await db.insert(schema.testRuns).values({
      id,
      projectId: 1,
      status: 'passed',
      isFullRun: 1,
      startTime: new Date(now - (4 - id) * 3_600_000),
      keptAt: new Date(now),
    });
  }
  // Runs 1 and 2 ran on chromium and firefox, and one test with no Playwright project; run 3 on none.
  for (const testRunId of [1, 2]) {
    await db.insert(schema.testRunsCases).values([
      { testRunId, testCaseId: 1, status: 'passed', duration: 1000 * testRunId, browserName: 'chromium' },
      { testRunId, testCaseId: 1, status: 'passed', duration: 1500 * testRunId, browserName: 'firefox' },
      { testRunId, testCaseId: 2, status: 'passed', duration: 2000 * testRunId, browserName: null },
    ]);
  }
  await db.insert(schema.testRunsCases).values({ testRunId: 3, testCaseId: 2, status: 'failed', duration: 9000 });
  const [table] = (await client.execute(`SELECT rootpage FROM sqlite_master WHERE name = 'test_runs_cases'`)).rows;
  tableRootPage = Number(table!.rootpage);
});

/**
 * The plan of each query `body` runs that reads an execution's Playwright project, and whether it reads a row of the
 * table: a seek or a column on a cursor of the table. A cursor SQLite opens on the table beside the index and reaches
 * only through a deferred seek is never moved when every column comes from the index.
 */
async function executionBrowserReads(body: () => Promise<unknown>) {
  queries.length = 0;
  await body();
  const reads = queries.filter((query) => query.sql.includes(BROWSER_KEY));
  expect(reads.length).toBeGreaterThan(0);
  return Promise.all(
    reads.map(async ({ sql, params }) => {
      const args = params as InValue[];
      const plan = await client.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args });
      const code = await client.execute({ sql: `EXPLAIN ${sql}`, args });
      const tableCursors = new Set(
        code.rows.filter((row) => row.opcode === 'OpenRead' && Number(row.p2) === tableRootPage).map((row) => row.p1),
      );
      return {
        plan: plan.rows.map((row) => String(row.detail)).join('\n'),
        readsTable: code.rows.some((row) => ROW_READS.has(String(row.opcode)) && tableCursors.has(row.p1)),
      };
    }),
  );
}

describe("an execution's Playwright project", () => {
  test('is read for the run list from the unique index alone, with no project left out', async () => {
    let runs: Awaited<ReturnType<typeof listKeptRuns>>['items'] = [];
    const reads = await executionBrowserReads(async () => {
      runs = (await listKeptRuns(db as never, 1)).items;
    });
    expect(Object.fromEntries(runs.map((run: any) => [run.id, [...run.browsers].sort()]))).toEqual({
      1: ['chromium', 'firefox'],
      2: ['chromium', 'firefox'],
      3: [],
    });
    for (const read of reads) {
      expect(read.plan).toContain('idx_test_runs_cases_run_browser');
      expect(read.readsTable).toBe(false);
    }
  });

  test("is read for the analytics scope's browsers from the unique index alone", async () => {
    let browsers: string[] = [];
    const reads = await executionBrowserReads(async () => {
      browsers = (await getAnalyticsScopeSummary(db as never, parseAnalyticsScope({ projects: '1' }))).browsers;
    });
    expect(browsers).toEqual(['chromium', 'firefox']);
    for (const read of reads) {
      expect(read.plan).toContain('idx_test_runs_cases_run_browser');
      expect(read.readsTable).toBe(false);
    }
  });

  test('keys the usual durations, read from the unique index and the passes it finds', async () => {
    let tests: Awaited<ReturnType<typeof runUsualDurations>>['tests'] = [];
    const reads = await executionBrowserReads(async () => {
      tests = (await runUsualDurations(db as never, 3)).tests;
    });
    expect(tests.map((test) => [test.title, test.browser, test.usualMs])).toEqual(
      expect.arrayContaining([
        ['pays by card', 'chromium', 2000],
        ['pays by card', 'firefox', 3000],
        ['pays later', null, 4000],
      ]),
    );
    expect(tests).toHaveLength(3);
    expect(reads.map((read) => read.plan).join('\n')).toContain(
      'SEARCH test_runs_cases USING INDEX idx_test_runs_cases_run_browser (test_run_id=?)',
    );
  });
});

import { beforeAll, describe, expect, test } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import { migrateToLatest } from './temp-db';
import { withStoredVerdicts } from './stored-verdicts';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the modules under test load.
delete process.env.PIWI_DATABASE_URL;
const { testHistory } = await import('../../server/utils/desktop-tests');

/**
 * What Run on change orders its tests by: the tests of a spec that the project's results name failed last or flaky,
 * read from the stored executions.
 */

let db: ReturnType<typeof drizzle<typeof schema>>;
const NOW = Date.now();

/** Each test's executions, oldest first: its status and its retries. */
const TESTS = [
  {
    id: 1,
    suitePath: 'Cart',
    title: 'adds',
    runs: [
      ['passed', 0],
      ['failed', 0],
    ],
  },
  {
    id: 2,
    suitePath: '',
    title: 'pays',
    runs: [
      ['passed', 1],
      ['passed', 0],
    ],
  },
  {
    id: 3,
    suitePath: '',
    title: 'empties',
    runs: [
      ['failed', 0],
      ['passed', 0],
    ],
  },
  {
    id: 4,
    suitePath: '',
    title: 'refunds',
    runs: [
      ['passed', 1],
      ['failed', 0],
    ],
  },
] as const;

beforeAll(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.projects).values({ id: 1, name: 'shop' });
  await db.insert(schema.testCases).values(
    TESTS.map((t) => ({
      id: t.id,
      projectId: 1,
      filePath: 'e2e/tests/cart.spec.ts',
      suitePath: t.suitePath,
      title: t.title,
    })),
  );
  await db.insert(schema.testRuns).values([
    { id: 1, projectId: 1, status: 'failed', startTime: new Date(NOW - 2_000) },
    { id: 2, projectId: 1, status: 'failed', startTime: new Date(NOW - 1_000) },
  ]);
  await db.insert(schema.testRunsCases).values(
    withStoredVerdicts(
      TESTS.flatMap((t) =>
        t.runs.map(([status, retries], i) => ({
          testRunId: i + 1,
          testCaseId: t.id,
          status,
          retries,
          duration: 1_000,
          createdAt: new Date(NOW - 2_000 + i * 1_000 + t.id),
        })),
      ),
    ),
  );
});

describe('the results Run on change orders its tests by', () => {
  test('names the tests that failed last and those flaky, under the spec the linked folder names', async () => {
    const history = await testHistory(db as never, 1, ['tests/cart.spec.ts', 'tests/login.spec.ts']);
    expect(history).toEqual(
      expect.arrayContaining([
        { file: 'tests/cart.spec.ts', titles: ['Cart', 'adds'], status: 'failed' },
        { file: 'tests/cart.spec.ts', titles: ['pays'], status: 'flaky' },
        // Flaky lately, failed last: the first turn.
        { file: 'tests/cart.spec.ts', titles: ['refunds'], status: 'failed' },
      ]),
    );
    expect(history).toHaveLength(3);
  });

  test('reads a spec stored under several folders by its own path alone', async () => {
    await db.insert(schema.testCases).values({ id: 9, projectId: 1, filePath: 'tests/cart.spec.ts', title: 'adds' });
    await db
      .insert(schema.testRunsCases)
      .values(
        withStoredVerdicts([
          { testRunId: 2, testCaseId: 9, status: 'passed', retries: 0, duration: 1_000, createdAt: new Date(NOW) },
        ]),
      );
    expect(await testHistory(db as never, 1, ['tests/cart.spec.ts'])).toEqual([]);
    expect(await testHistory(db as never, 1, ['e2e/tests/cart.spec.ts'])).toHaveLength(3);
  });
});

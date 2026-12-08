import { beforeEach, describe, expect, test } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import { migrateToLatest } from './temp-db';
import { sharedLineResults } from '#shared/handlers/shared-lines';
import { clusterRerunCases } from '#shared/handlers/cluster-rerun-cases';
import { joinSuitePath } from '#shared/utils/suites';
import type { DrizzleDB } from '#shared/handlers/db';

/**
 * Whether a result shares its line with another test of its run: the copies a loop declares in several describe
 * blocks have one file and line, so a command naming one by its line selects every copy.
 */

let db: ReturnType<typeof drizzle<typeof schema>>;

const FILE = 'tests/presets.spec.ts';

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.projects).values([
    { id: 1, name: 'shared-lines-project' },
    { id: 2, name: 'shared-lines-other' },
  ]);
  await db.insert(schema.testRuns).values([
    { id: 1, projectId: 1, status: 'failed', startTime: new Date(1000) },
    { id: 2, projectId: 1, status: 'failed', startTime: new Date(2000) },
  ]);
  await db.insert(schema.testCases).values([
    { id: 1, projectId: 1, filePath: FILE, suitePath: joinSuitePath(['Report (A)']), title: 'sorts the table' },
    { id: 2, projectId: 1, filePath: FILE, suitePath: joinSuitePath(['Report (B)']), title: 'sorts the table' },
    { id: 3, projectId: 1, filePath: 'tests/other.spec.ts', title: 'pays' },
  ]);
  await db.insert(schema.testCases).values({ id: 4, projectId: 2, filePath: FILE, title: 'elsewhere' });
  await db.insert(schema.failureClusters).values({
    id: 1,
    projectId: 1,
    fingerprint: 'fp',
    signature: 'Table not sorted',
    firstSeenRunId: 1,
    lastSeenRunId: 2,
  });
});

async function execution(id: number, testRunId: number, testCaseId: number, line: number, browserName = 'chromium') {
  await db.insert(schema.testRunsCases).values({
    id,
    testRunId,
    testCaseId,
    line,
    browserName,
    status: 'failed',
    failureClusterId: testCaseId === 3 ? null : 1,
  });
}

const result = (testRunId: number, testCaseId: number, line: number | null, projectName = 'chromium') => ({
  testRunId,
  testCaseId,
  projectId: 1,
  filePath: FILE,
  line,
  projectName,
});

describe('a result whose line another test of its run shares', () => {
  test('is found in its run, file and Playwright project alone', async () => {
    await execution(1, 1, 1, 12);
    await execution(2, 1, 2, 12);
    await execution(3, 2, 1, 12);
    await execution(4, 2, 2, 12, 'firefox');
    await execution(5, 2, 3, 12);
    // Run 2 declares the other copy in another project, and another spec's test on the same line.
    const results = [
      result(1, 1, 12),
      result(1, 2, 12),
      result(2, 1, 12),
      result(2, 2, 12, 'firefox'),
      result(1, 1, null),
    ];
    const shared = await sharedLineResults(db as unknown as DrizzleDB, results);
    expect([...shared]).toEqual([results[0], results[1]]);
  });

  test('is never one whose line holds its own repetitions and retries alone', async () => {
    await execution(1, 1, 1, 12);
    await db
      .insert(schema.testRunsCases)
      .values({ id: 2, testRunId: 1, testCaseId: 1, line: 12, browserName: 'chromium', status: 'passed', retries: 1 });
    expect((await sharedLineResults(db as unknown as DrizzleDB, [result(1, 1, 12)])).size).toBe(0);
  });
});

describe('a failure cluster’s re-run', () => {
  test('names each test with its describe titles, and marks the line its latest failure shares', async () => {
    await execution(1, 1, 1, 12);
    await execution(2, 1, 2, 30);
    await execution(3, 2, 2, 12);
    await execution(4, 2, 3, 12);
    expect(await clusterRerunCases(db as unknown as DrizzleDB, 1)).toEqual([
      {
        filePath: FILE,
        title: 'sorts the table',
        line: 12,
        projectName: 'chromium',
        suitePath: ['Report (B)'],
      },
      {
        filePath: FILE,
        title: 'sorts the table',
        line: 12,
        projectName: 'chromium',
        suitePath: ['Report (A)'],
      },
    ]);
    // Both copies fail in run 2 at the same line.
    await execution(5, 2, 1, 12);
    expect(await clusterRerunCases(db as unknown as DrizzleDB, 1)).toEqual([
      expect.objectContaining({ suitePath: ['Report (A)'], sharedLine: true }),
      expect.objectContaining({ suitePath: ['Report (B)'], sharedLine: true }),
    ]);
  });
});

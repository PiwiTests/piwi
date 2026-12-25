import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * What the failure verdicts read of a test's history, on PostgreSQL: whether a
 * cluster is flaky, how long it has been quiet, whether a history can name a
 * flake's suspect, and which failures an earlier run already had. Runs against
 * `PIWI_POSTGRES_TEST_URL`, in a database of its own.
 */

const postgresUrl = process.env.PIWI_POSTGRES_TEST_URL;
const databaseName = `piwi_failure_verdicts_${process.pid}`;
// The schema barrel picks the PostgreSQL schema at import time.
if (postgresUrl) {
  const url = new URL(postgresUrl);
  url.pathname = `/${databaseName}`;
  process.env.PIWI_DATABASE_URL = url.toString();
}
const migrationsFolder = fileURLToPath(new URL('../../server/database/migrations-pg', import.meta.url));

describe.skipIf(!postgresUrl)('failure verdicts on PostgreSQL', async () => {
  const { default: postgres } = await import('postgres');
  const { drizzle } = await import('drizzle-orm/postgres-js');
  const { migrate } = await import('drizzle-orm/postgres-js/migrator');
  const { and, eq, gte, isNotNull } = await import('drizzle-orm');
  const schema = await import('../../server/database/schema.pg');
  const { isFlakyCluster, quietRunsInARow } = await import('../../server/utils/cluster-flakiness');
  const { mayHaveFlakeSuspects } = await import('../../shared/handlers/flake-profile');
  const { computeRegressionSignals } = await import('../../server/utils/compute-regression-signals');

  const admin = postgres(postgresUrl!, { onnotice: () => {}, max: 1 });
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  const start = Date.now() - 20 * 3_600_000;
  const at = (hour: number) => new Date(start + hour * 3_600_000);

  /** One run on `main` an hour after the one before it, with one result per test. */
  const addRun = async (
    id: number,
    results: Record<number, string>,
    opts: { clusterId?: number; retryPass?: boolean } = {},
  ) => {
    const passed = Object.values(results).every((status) => status === 'passed');
    await db.insert(schema.testRuns).values({
      id,
      projectId: 1,
      status: passed ? 'passed' : 'failed',
      branch: 'main',
      commit: `c${id}`,
      startTime: at(id),
    });
    await db.insert(schema.testRunsCases).values(
      Object.entries(results).map(([testCaseId, status]) => ({
        testRunId: id,
        testCaseId: Number(testCaseId),
        status,
        createdAt: at(id),
        failureClusterId: status === 'passed' && !opts.retryPass ? null : (opts.clusterId ?? null),
        passedAfterFailure: opts.retryPass === true,
        retries: opts.retryPass ? 1 : 0,
      })),
    );
  };
  const addCluster = (id: number, runId: number, fix: Partial<typeof schema.failureClusters.$inferInsert> = {}) =>
    db.insert(schema.failureClusters).values({
      id,
      projectId: 1,
      fingerprint: `fp-${id}`,
      signature: 'Error',
      errorType: 'unknown',
      firstSeenRunId: runId,
      lastSeenRunId: runId,
      ...fix,
    });

  beforeAll(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.unsafe(`CREATE DATABASE ${databaseName}`);
    client = postgres(process.env.PIWI_DATABASE_URL!, { onnotice: () => {}, max: 4 });
    db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder });
    await db.insert(schema.projects).values({ id: 1, name: 'verdicts', defaultBranch: 'main' });
    await db.insert(schema.testCases).values([
      { id: 1, projectId: 1, filePath: 'stock.spec.ts', title: 'flaky' },
      { id: 2, projectId: 1, filePath: 'pay.spec.ts', title: 'broken' },
    ]);
    await db.insert(schema.testRuns).values({ id: 100, projectId: 1, status: 'failed', startTime: at(-1) });
    await addCluster(1, 1);
    await addCluster(2, 2);
    await addRun(1, { 1: 'passed' }, { clusterId: 1, retryPass: true });
    await addRun(2, { 1: 'passed', 2: 'passed' });
    for (const id of [3, 4, 5]) await addRun(id, { 1: 'passed', 2: 'failed' }, { clusterId: 2 });
  }, 60_000);

  afterAll(async () => {
    await client?.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.end();
  });

  test('a cluster whose test passed on a retry is flaky, one that only fails is not', async () => {
    expect(await isFlakyCluster(db as never, 1)).toBe(true);
    expect(await isFlakyCluster(db as never, 2)).toBe(false);
  });

  test('the quiet runs in a row count from the last failure, without the failing commit, up to the limit', async () => {
    const anyProject = { projects: new Set<string>(), anyProject: true };
    const input = {
      projectId: 1,
      failedIn: new Map([[1, anyProject]]),
      branch: 'main',
      lastFailedAt: at(1),
      failedCommit: 'c1',
      limit: 5,
    };
    const quiet = async (over: Partial<typeof input> = {}) =>
      (await quietRunsInARow(db as never, { ...input, ...over })).map((run) => run.id);
    expect(await quiet()).toEqual([5, 4, 3, 2]);
    expect(await quiet({ failedCommit: 'c3' })).toEqual([5, 4, 2]);
    expect(await quiet({ limit: 2 })).toEqual([5, 4]);
    // Test 2 fails in the newest run.
    expect(
      await quiet({
        failedIn: new Map([
          [1, anyProject],
          [2, anyProject],
        ]),
      }),
    ).toEqual([]);
    expect(await quiet({ branch: 'feature' })).toEqual([]);
  });

  test('a test that passed, then only failed, names no flake suspect', async () => {
    expect(await mayHaveFlakeSuspects(db as never, 2)).toBe(false);
    await db
      .update(schema.testRunsCases)
      .set({ status: 'failed' })
      .where(and(eq(schema.testRunsCases.testRunId, 2), eq(schema.testRunsCases.testCaseId, 2)));
    await db
      .update(schema.testRunsCases)
      .set({ status: 'passed' })
      .where(and(eq(schema.testRunsCases.testRunId, 5), eq(schema.testRunsCases.testCaseId, 2)));
    expect(await mayHaveFlakeSuspects(db as never, 2)).toBe(true);
  });

  test('a lasting failure is a new regression in its first run only', async () => {
    await addRun(6, { 1: 'passed', 2: 'passed' });
    await addRun(7, { 1: 'passed', 2: 'failed' });
    await addRun(8, { 1: 'passed', 2: 'failed' });
    for (const id of [7, 8]) await computeRegressionSignals(db as never, id);
    const flagged = await db
      .select({ runId: schema.testRunsCases.testRunId })
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.isNewRegression, 1));
    expect(flagged).toEqual([{ runId: 7 }]);
  });

  test('the migration keeps the commit of an identified fix alone', async () => {
    const regressed = { fixVerification: 'regressed', fixLandedRunId: 2, fixCommit: 'abc' };
    for (const id of [10, 11, 12, 13]) await addCluster(id, 1, regressed);
    await db.insert(schema.handbackOutcomes).values({
      projectId: 1,
      kind: 'diagnosis',
      subjectType: 'cluster',
      subjectId: 11,
      outcome: 'verified',
      channel: 'run',
      dedupeKey: 'verified-11',
    });
    const heal = { projectId: 1, repositoryUrl: 'https://github.com/acme/shop', branch: 'b' };
    await db.insert(schema.healActions).values([
      { projectId: 1, dedupeKey: 'h12', status: 'merged', payload: { ...heal, edits: [{ clusterId: 12 }] } },
      { projectId: 1, dedupeKey: 'h13', status: 'opened', payload: { ...heal, edits: [{ clusterId: 13 }] } },
    ]);
    const file = readdirSync(migrationsFolder).find((name) => name.endsWith('_unidentified_fix_commits.sql'))!;
    await client.unsafe(readFileSync(`${migrationsFolder}/${file}`, 'utf8'));
    const rows = await db
      .select({ id: schema.failureClusters.id, fixCommit: schema.failureClusters.fixCommit })
      .from(schema.failureClusters)
      .where(eq(schema.failureClusters.fixVerification, 'regressed'))
      .orderBy(schema.failureClusters.id);
    expect(rows).toEqual([
      { id: 10, fixCommit: null },
      { id: 11, fixCommit: 'abc' },
      { id: 12, fixCommit: 'abc' },
      { id: 13, fixCommit: null },
    ]);
  });

  test('the migration reads what identified the fixes recorded so far', async () => {
    await addCluster(20, 1);
    await addCluster(21, 1, { fixVerification: 'diagnosis-verified', fixLandedRunId: 2 });
    for (const id of [22, 23, 24, 25]) {
      await addCluster(id, 1, { fixVerification: 'stopped-failing', fixLandedRunId: 2, fixCommit: 'abc' });
    }
    // Verified in the run the fix landed in, and in another run.
    const attempt = { projectId: 1, kind: 'fix-attempt', subjectType: 'cluster', outcome: 'verified', channel: 'mcp' };
    await db.insert(schema.handbackOutcomes).values([
      { ...attempt, subjectId: 23, runId: 2, dedupeKey: 'attempt-23' },
      { ...attempt, subjectId: 24, runId: 3, dedupeKey: 'attempt-24' },
    ]);
    const payload = {
      projectId: 1,
      repositoryUrl: 'https://github.com/acme/shop',
      branch: 'b',
      edits: [{ clusterId: 25 }],
    };
    await db.insert(schema.healActions).values({ projectId: 1, dedupeKey: 'h25', status: 'merged', payload });
    const file = readdirSync(migrationsFolder).find((name) => name.endsWith('_fix_identified_backfill.sql'))!;
    await client.unsafe(readFileSync(`${migrationsFolder}/${file}`, 'utf8'));
    const rows = await db
      .select({ id: schema.failureClusters.id, fixIdentified: schema.failureClusters.fixIdentified })
      .from(schema.failureClusters)
      .where(gte(schema.failureClusters.id, 10))
      .orderBy(schema.failureClusters.id);
    expect(Object.fromEntries(rows.map((row) => [row.id, row.fixIdentified]))).toEqual({
      ...{ 10: false, 11: true, 12: true, 13: false },
      ...{ 20: null, 21: true, 22: false, 23: true, 24: false, 25: true },
    });

    // The run of cluster 24's attempt is deleted since: the attempt still identified the fix. No other commit stays.
    await db
      .update(schema.handbackOutcomes)
      .set({ runId: null })
      .where(eq(schema.handbackOutcomes.dedupeKey, 'attempt-24'));
    const commits = readdirSync(migrationsFolder).find((name) => name.endsWith('_commits_of_identified_fixes.sql'))!;
    await client.unsafe(readFileSync(`${migrationsFolder}/${commits}`, 'utf8'));
    const kept = await db
      .select({ id: schema.failureClusters.id })
      .from(schema.failureClusters)
      .where(and(gte(schema.failureClusters.id, 20), isNotNull(schema.failureClusters.fixCommit)))
      .orderBy(schema.failureClusters.id);
    expect(kept.map((row) => row.id)).toEqual([23, 24, 25]);
  });
});

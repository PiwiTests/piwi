import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { and, desc, eq } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';

vi.mock('../../server/storage', () => ({
  getStorage: () => ({
    async readFile() {
      throw new Error('no file');
    },
  }),
}));
vi.mock('../../server/utils/scm', () => ({
  detectScmProvider: () => null,
  hasScmCredential: async () => false,
  createScmProvider: async () => null,
}));

delete process.env.PIWI_DATABASE_URL;
const { getProjectFailureClusters } = await import('../../shared/handlers/projects');
const { getOpenFailureClusters } = await import('../../shared/handlers/failure-clusters');
const { mergeFailureClusters, splitFailureCluster } = await import('../../shared/handlers/failure-cluster-ops');
const { addQuarantine } = await import('../../shared/handlers/quarantine');
const { startedBeforeRun } = await import('../../shared/handlers/run-order');
const { loadNewlyLooksFixedTests } = await import('../../server/utils/notifications/run-notifications');
const { runUsualDurations, USUAL_DURATION_RUNS } = await import('../../shared/handlers/stuck-tests');
const { buildDiagnosisContext } = await import('../../server/utils/ai-context');

const scope = { environments: [], allEnvironments: false, branches: [], allBranches: true, fullRunsOnly: false };

// Run 1 ran an hour ago; run 2, imported after it, ran a year ago and so has the higher id.
const NOW = Math.floor(Date.now() / 1000) * 1000;
const RECENT = new Date(NOW - 3_600_000);
const PAST = new Date(NOW - 365 * 86_400_000);

let db: TempDb;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await openTempDb());
  await db.insert(schema.projects).values({ id: 1, name: 'shop' });
  await db.insert(schema.testRuns).values([
    { id: 1, projectId: 1, status: 'failed', branch: 'main', startTime: RECENT, metadata: {} },
    { id: 2, projectId: 1, status: 'failed', branch: 'main', startTime: PAST, metadata: {} },
  ]);
  await db.insert(schema.testCases).values([
    { id: 1, projectId: 1, filePath: 'tests/cart.spec.ts', title: 'totals' },
    { id: 2, projectId: 1, filePath: 'tests/cart.spec.ts', title: 'coupon' },
  ]);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await close();
});

async function insertCluster(id: number, firstSeenRunId: number, lastSeenRunId: number) {
  await db.insert(schema.failureClusters).values({
    id,
    projectId: 1,
    fingerprint: `fp-${id}`,
    signature: `cluster ${id}`,
    firstSeenRunId,
    lastSeenRunId,
    occurrences: 1,
  });
}

describe('an imported past run is never the newest', () => {
  test("a scoped cluster list names the run that started last as the cluster's last seen", async () => {
    await insertCluster(1, 2, 1);
    await db.insert(schema.testRunsCases).values([
      { testRunId: 1, testCaseId: 1, status: 'failed', failureClusterId: 1 },
      { testRunId: 2, testCaseId: 1, status: 'failed', failureClusterId: 1 },
    ]);
    const [cluster] = await getProjectFailureClusters(db as never, 1, undefined, scope);
    expect(cluster).toMatchObject({ id: 1, lastSeenRunId: 1, occurrences: 2 });
    expect(new Date(cluster.lastSeenAt).getTime()).toBe(RECENT.getTime());
  });

  test('the cluster lists put the cluster seen most recently first', async () => {
    await insertCluster(1, 1, 1);
    await insertCluster(2, 2, 2);
    await db.insert(schema.testRunsCases).values([
      { testRunId: 1, testCaseId: 1, status: 'failed', failureClusterId: 1 },
      { testRunId: 2, testCaseId: 2, status: 'failed', failureClusterId: 2 },
    ]);
    const unscoped = await getProjectFailureClusters(db as never, 1);
    expect(unscoped.map((c: { id: number }) => c.id)).toEqual([1, 2]);
    const scoped = await getProjectFailureClusters(db as never, 1, undefined, scope);
    expect(scoped.map((c: { id: number }) => c.id)).toEqual([1, 2]);
  });

  test('a merge keeps the earliest and the latest runs by start time', async () => {
    await insertCluster(1, 2, 2);
    await insertCluster(2, 1, 1);
    await mergeFailureClusters(db as never, 1, 2);
    const [merged] = await db
      .select({
        firstSeenRunId: schema.failureClusters.firstSeenRunId,
        lastSeenRunId: schema.failureClusters.lastSeenRunId,
      })
      .from(schema.failureClusters)
      .where(eq(schema.failureClusters.id, 1));
    expect(merged).toEqual({ firstSeenRunId: 2, lastSeenRunId: 1 });
  });

  test('a quarantine records the run that started last', async () => {
    await addQuarantine(db as never, 1, 1);
    const [entry] = await db
      .select({ runId: schema.quarantinedTests.quarantinedAtRunId })
      .from(schema.quarantinedTests)
      .where(eq(schema.quarantinedTests.testCaseId, 1));
    expect(entry?.runId).toBe(1);
  });

  test('the runs before a run are the runs that started before it', async () => {
    await db
      .insert(schema.testRuns)
      .values({ id: 3, projectId: 1, status: 'passed', branch: 'main', startTime: new Date(NOW), metadata: {} });
    const before = async (runId: number) =>
      (
        await db
          .select({ id: schema.testRuns.id })
          .from(schema.testRuns)
          .where(and(eq(schema.testRuns.projectId, 1), startedBeforeRun(runId)))
          .orderBy(desc(schema.testRuns.startTime), desc(schema.testRuns.id))
      ).map((r) => r.id);
    expect(await before(3)).toEqual([1, 2]);
    expect(await before(1)).toEqual([2]);
    expect(await before(2)).toEqual([]);
  });

  test('a cluster whose last run is gone comes after those whose run is kept', async () => {
    await insertCluster(1, 2, 2);
    await insertCluster(2, 99, 99);
    await insertCluster(3, 1, 1);
    const ids = (clusters: Array<{ id: number }>) => clusters.map((c) => c.id);
    expect(ids(await getProjectFailureClusters(db as never, 1))).toEqual([3, 1, 2]);
    expect(ids(await getOpenFailureClusters(db as never, new Set([1])))).toEqual([3, 1, 2]);
  });

  test('a split keeps the earliest and the latest runs by start time, and the latest failure as its sample', async () => {
    await insertCluster(1, 2, 1);
    await db.insert(schema.testRunsCases).values([
      { testRunId: 1, testCaseId: 1, status: 'failed', failureClusterId: 1, error: 'Error: the latest failure' },
      { testRunId: 2, testCaseId: 1, status: 'failed', failureClusterId: 1, error: 'Error: an imported failure' },
      { testRunId: 1, testCaseId: 2, status: 'failed', failureClusterId: 1, error: 'Error: the latest failure' },
    ]);
    // Every run is a lab arm, so the bounds stay as the split set them.
    await db.update(schema.testRuns).set({ origin: 'probe' });
    const split = await splitFailureCluster(db as never, 1, [1]);
    const [created] = await db
      .select({
        firstSeenRunId: schema.failureClusters.firstSeenRunId,
        lastSeenRunId: schema.failureClusters.lastSeenRunId,
        sampleError: schema.failureClusters.sampleError,
      })
      .from(schema.failureClusters)
      .where(eq(schema.failureClusters.id, split!.clusterId!));
    expect(created).toEqual({ firstSeenRunId: 2, lastSeenRunId: 1, sampleError: 'Error: the latest failure' });
  });

  test('a run notifies of the bugs that newly look fixed since the run that started before it', async () => {
    // Test 1 is a `test.fail()` that passed in run 1, failed in the imported run 2 and passed in run 3: a stored
    // `failed` is its unexpected pass, a stored `passed` its expected failure.
    await db.update(schema.testRuns).set({ origin: 'ci', isFullRun: 1 });
    await db
      .insert(schema.testRuns)
      .values({ id: 3, projectId: 1, status: 'passed', branch: 'main', startTime: new Date(NOW), origin: 'ci' });
    const outcome = (testRunId: number, status: string) => ({
      testRunId,
      testCaseId: 1,
      status,
      expectedStatus: 'failed',
    });
    await db.insert(schema.testRunsCases).values([outcome(1, 'failed'), outcome(2, 'passed'), outcome(3, 'failed')]);
    expect(await loadNewlyLooksFixedTests(db as never, { id: 3, projectId: 1 }, 'main')).toEqual([]);
    await db.update(schema.testRunsCases).set({ status: 'passed' }).where(eq(schema.testRunsCases.testRunId, 1));
    expect(await loadNewlyLooksFixedTests(db as never, { id: 3, projectId: 1 }, 'main')).toHaveLength(1);
  });

  test("a run's usual durations read the project's runs that started last", async () => {
    // Recent runs pass test 1 in 1 s; a run imported after them, which ran long before, passed it in 9 s.
    const recent = Array.from({ length: USUAL_DURATION_RUNS }, (_, i) => 10 + i);
    await db.insert(schema.testRuns).values(
      recent.map((id, i) => ({
        id,
        projectId: 1,
        status: 'passed',
        isFullRun: 1,
        origin: 'ci',
        startTime: new Date(RECENT.getTime() - i * 60_000),
      })),
    );
    await db
      .insert(schema.testRuns)
      .values({ id: 500, projectId: 1, status: 'passed', isFullRun: 1, origin: 'ci', startTime: PAST });
    const pass = (testRunId: number, duration: number) => ({
      testRunId,
      testCaseId: 1,
      status: 'passed',
      duration,
      browserName: 'chromium',
    });
    await db.insert(schema.testRunsCases).values(recent.map((id) => pass(id, 1000)));
    await db.insert(schema.testRunsCases).values(pass(500, 9000));
    const { tests } = await runUsualDurations(db as never, 1);
    expect(tests.map((t: { usualMs: number }) => t.usualMs)).toEqual([1000]);
  });

  test("the AI context's representative is the cluster's latest failure, not the one imported last", async () => {
    // The context limits read a stored setting through Nitro's auto-imported helper: none is stored.
    vi.stubGlobal('getAppSetting', async () => null);
    await insertCluster(1, 2, 1);
    await db.insert(schema.testRunsCases).values([
      {
        testRunId: 1,
        testCaseId: 1,
        status: 'failed',
        failureClusterId: 1,
        error: 'Error: the latest failure',
        createdAt: RECENT,
      },
      {
        testRunId: 2,
        testCaseId: 1,
        status: 'failed',
        failureClusterId: 1,
        error: 'Error: an imported failure',
        createdAt: PAST,
      },
    ]);
    const context = await buildDiagnosisContext(db as never, { kind: 'cluster', clusterId: 1 });
    expect(context.text).toContain('the latest failure');
    expect(context.text).not.toContain('an imported failure');
  });
});

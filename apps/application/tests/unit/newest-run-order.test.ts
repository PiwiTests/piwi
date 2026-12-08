import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { and, desc, eq } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';

delete process.env.PIWI_DATABASE_URL;
const { getProjectFailureClusters } = await import('../../shared/handlers/projects');
const { mergeFailureClusters } = await import('../../shared/handlers/failure-cluster-ops');
const { addQuarantine } = await import('../../shared/handlers/quarantine');
const { startedBeforeRun } = await import('../../shared/handlers/run-order');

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
});

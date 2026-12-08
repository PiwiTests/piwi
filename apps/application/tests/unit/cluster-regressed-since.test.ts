import { describe, test, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import { PROJECT } from '../../shared/test-project-names';
import type { SituationPart } from '../../shared/situation';
import { migrateToLatest } from './temp-db';

/**
 * A regressed cluster's state line names the run its failure came back in: the first run, by start time, after the
 * run its fix landed in that failed it again where fix verification counts a regression.
 */

delete process.env.PIWI_DATABASE_URL;
const { getFailureCluster } = await import('../../shared/handlers/failure-clusters');

let db: ReturnType<typeof drizzle<typeof schema>>;

const startOf = (hour: number) => new Date(Date.UTC(2026, 9, 1) + hour * 3_600_000);

/** Run `id`, started `hour` hours into the day; a failed run fails the cluster's test into it. */
async function insertRun(id: number, hour: number, status: 'passed' | 'failed', opts: { branch?: string } = {}) {
  await db.insert(schema.testRuns).values({
    id,
    projectId: 1,
    status,
    startTime: startOf(hour),
    branch: opts.branch ?? 'main',
    isFullRun: 1,
    origin: 'ci',
    metadata: { piwiOrigin: { kind: 'ci' } },
  });
  await db
    .insert(schema.testRunsCases)
    .values({ testRunId: id, testCaseId: 1, status, ...(status === 'failed' ? { failureClusterId: 1 } : {}) });
}

/** The cluster's state line, once its last failure is run `lastSeenRunId`. */
async function stateWhenLastSeenIn(lastSeenRunId: number) {
  await db.update(schema.failureClusters).set({ lastSeenRunId }).where(eq(schema.failureClusters.id, 1));
  const { clusterState } = (await getFailureCluster(db, 1))!;
  expect(clusterState.kind).toBe('regressed');
  return clusterState;
}

const namedRun = (state: { parts: SituationPart[] }) => state.parts.find((part) => part.kind === 'run')?.id;

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.projects).values({ id: 1, name: PROJECT.CLUSTER_PAGE_LAYOUT, defaultBranch: 'main' });
  await db.insert(schema.testCases).values({ id: 1, projectId: 1, filePath: 'tests/checkout.spec.ts', title: 'pays' });
  // First failed in run 1; the fix landed in run 2 and did not hold.
  await db.insert(schema.failureClusters).values({
    id: 1,
    projectId: 1,
    fingerprint: 'fp-pay',
    signature: 'Error: the card was declined',
    firstSeenRunId: 1,
    lastSeenRunId: 1,
    occurrences: 3,
    fixLandedRunId: 2,
    fixLandedAt: startOf(2),
    fixCommit: '3f9c2e1a7b',
    fixVerification: 'regressed',
  });
  await insertRun(1, 1, 'failed');
  await insertRun(2, 2, 'passed');
});

describe("a regressed cluster's state line", () => {
  test('names the first run that failed after the fix, not the last', async () => {
    await insertRun(3, 3, 'failed');
    await insertRun(4, 4, 'failed');
    const state = await stateWhenLastSeenIn(4);
    expect(state.sentence).toBe('Fixed by 3f9c2e1, back since run #3 — the fix did not hold.');
  });

  test('orders the runs by start time, not by id', async () => {
    await insertRun(3, 4, 'failed');
    await insertRun(5, 3, 'failed');
    expect(namedRun(await stateWhenLastSeenIn(3))).toBe(5);
  });

  test('names it from the moment the fix landed once the run it landed in is gone', async () => {
    await insertRun(3, 3, 'failed');
    await insertRun(4, 4, 'failed');
    await db.delete(schema.testRunsCases).where(eq(schema.testRunsCases.testRunId, 2));
    await db.delete(schema.testRuns).where(eq(schema.testRuns.id, 2));
    expect(namedRun(await stateWhenLastSeenIn(4))).toBe(3);
  });

  test('passes over a failure on another branch than the fix and the default one', async () => {
    await insertRun(3, 3, 'failed', { branch: 'feature/cart' });
    await insertRun(4, 4, 'failed');
    await insertRun(5, 5, 'failed');
    expect(namedRun(await stateWhenLastSeenIn(5))).toBe(4);
  });
});

/**
 * Whether a failure cluster comes and goes on the same code, and how long it
 * has been quiet: what fix verification asks before it takes a passing run for
 * a fix.
 */
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { failureClusters, testRuns, testRunsCases } from '../database/schema';
import { eligibleRunSql } from '#shared/run-eligibility';
import { flakyResultSql } from '#shared/handlers/test-case-aggregates';
import type { RunPoint } from '#shared/cluster-state';
import { flakyFinalAttempts } from '#shared/utils/test-counts';
import { affectedTestVerdict, answersFailure, readRunOutcomes, type FailedProjects } from './affected-test-verdict';
import type { RunMetadata } from './run-json-types';
import type { DbClient } from '../database';

/** Runs whose results are read at once, newest first. */
const RUNS_BATCH = 10;
/** Runs read at most to count the quiet ones. */
const RUNS_LIMIT = 50;

/**
 * Whether the cluster's failure is known to be flaky: every affected test
 * passed at the commit it failed at (`flakeEvidenceRunId`), its failure came
 * back after tests that passed with no fix identified, or one of its tests
 * passed on a retry in a run and a Playwright project that failed the cluster.
 */
export async function isFlakyCluster(db: DbClient, clusterId: number): Promise<boolean> {
  const [cluster] = await db
    .select({
      flakeEvidenceRunId: failureClusters.flakeEvidenceRunId,
      fixVerification: failureClusters.fixVerification,
      fixIdentified: failureClusters.fixIdentified,
    })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  if (!cluster) return false;
  if (cluster.flakeEvidenceRunId != null) return true;
  if (cluster.fixVerification === 'regressed' && !cluster.fixIdentified) return true;
  const inCluster = eq(testRunsCases.failureClusterId, clusterId);
  const [retryPass] = await db
    .select({ id: testRunsCases.id })
    .from(testRunsCases)
    .innerJoin(testRuns, eq(testRunsCases.testRunId, testRuns.id))
    .where(
      and(
        flakyResultSql(),
        inArray(
          testRunsCases.testCaseId,
          db.select({ id: testRunsCases.testCaseId }).from(testRunsCases).where(inCluster),
        ),
        inArray(
          testRunsCases.testRunId,
          db.select({ id: testRunsCases.testRunId }).from(testRunsCases).where(inCluster),
        ),
        // The unary plus keeps the cluster's index out of it: the run's rows are fewer than a large cluster's.
        sql`EXISTS (
          SELECT 1 FROM test_runs_cases failed
          WHERE failed.test_run_id = ${testRunsCases.testRunId}
            AND failed.test_case_id = ${testRunsCases.testCaseId}
            AND COALESCE(failed.browser_name, '') = COALESCE(${testRunsCases.browserName}, '')
            AND +failed.failure_cluster_id = ${clusterId}
        )`,
        eligibleRunSql('flakiness'),
      ),
    )
    .limit(1);
  return retryPass != null;
}

/**
 * The runs of `branch` in a row, newest first and up to `limit`, that passed
 * every affected test at the first attempt since the cluster last failed, each
 * test in the Playwright projects it failed in. One of these tests failing
 * there, in this cluster or another, or passing only on a retry, ends the row. A run that
 * left one of them out, or ran at the failing commit, which could not carry a
 * fix, neither counts nor ends it.
 */
export async function quietRunsInARow(
  db: DbClient,
  input: {
    projectId: number;
    failedIn: ReadonlyMap<number, FailedProjects>;
    branch: string | null;
    lastFailedAt: Date | null;
    failedCommit: string | null;
    limit: number;
  },
): Promise<RunPoint[]> {
  const testCaseIds = [...input.failedIn.keys()];
  const quiet: RunPoint[] = [];
  for (let offset = 0; offset < RUNS_LIMIT; offset += RUNS_BATCH) {
    const runs = await db
      .select({
        id: testRuns.id,
        startTime: testRuns.startTime,
        commit: testRuns.commit,
        metadata: testRuns.metadata,
      })
      .from(testRuns)
      .where(
        and(
          eq(testRuns.projectId, input.projectId),
          input.branch ? eq(testRuns.branch, input.branch) : isNull(testRuns.branch),
          input.lastFailedAt ? gt(testRuns.startTime, input.lastFailedAt) : undefined,
          eligibleRunSql('fix-verification'),
        ),
      )
      .orderBy(desc(testRuns.startTime), desc(testRuns.id))
      .limit(RUNS_BATCH)
      .offset(offset);
    if (runs.length === 0) break;
    const rows = await db
      .select({
        testRunId: testRunsCases.testRunId,
        testCaseId: testRunsCases.testCaseId,
        browserName: testRunsCases.browserName,
        repeatEachIndex: testRunsCases.repeatEachIndex,
        status: testRunsCases.status,
        retries: testRunsCases.retries,
        passedAfterFailure: testRunsCases.passedAfterFailure,
      })
      .from(testRunsCases)
      .where(
        and(
          inArray(
            testRunsCases.testRunId,
            runs.map((run) => run.id),
          ),
          inArray(testRunsCases.testCaseId, testCaseIds),
        ),
      );
    for (const run of runs) {
      const ofRun = rows.filter((row) => row.testRunId === run.id);
      const outcomes = readRunOutcomes(ofRun, run.metadata as RunMetadata | null);
      const flaked = [...flakyFinalAttempts(ofRun)].some((row) =>
        answersFailure(outcomes, input.failedIn.get(row.testCaseId)!, row.browserName),
      );
      const verdicts = [...input.failedIn].map(([testCaseId, failedIn]) => ({
        ran: outcomes.ranCaseIds.has(testCaseId),
        verdict: affectedTestVerdict(outcomes, testCaseId, failedIn),
      }));
      if (flaked || verdicts.some(({ ran, verdict }) => ran && verdict === 'unproven')) return quiet;
      const passed = !verdicts.some(({ verdict }) => verdict === 'unproven');
      if (!passed || !verdicts.some(({ verdict }) => verdict === 'holds')) continue;
      if (input.failedCommit && run.commit === input.failedCommit) continue;
      quiet.push({ id: run.id, startTime: run.startTime });
      if (quiet.length === input.limit) return quiet;
    }
    if (runs.length < RUNS_BATCH) break;
  }
  return quiet;
}

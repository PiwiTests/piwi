/**
 * Whether a failure cluster comes and goes on the same code, and how long it
 * has been quiet: what fix verification asks before it takes a passing run for
 * a fix.
 */
import { and, eq, gt, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { failureClusters, testRuns, testRunsCases } from '../database/schema';
import { eligibleRunSql } from '#shared/run-eligibility';
import { FAILED_STATUS_KEYS } from '#shared/utils/test-counts';
import { flakyResultSql } from '#shared/handlers/test-case-aggregates';
import type { DbClient } from '../database';

/**
 * Whether the cluster's failure is known to be flaky: every affected test
 * passed at the commit it failed at (`flakeEvidenceRunId`), or one of them
 * passed on a retry in a run that failed the cluster.
 */
export async function isFlakyCluster(db: DbClient, clusterId: number): Promise<boolean> {
  const [cluster] = await db
    .select({ flakeEvidenceRunId: failureClusters.flakeEvidenceRunId })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  if (cluster?.flakeEvidenceRunId != null) return true;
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
        eligibleRunSql('flakiness'),
      ),
    )
    .limit(1);
  return retryPass != null;
}

/**
 * How many runs of `branch` passed every one of the tests, with no failed
 * attempt, since the cluster last failed, up to `limit`. A run at the failing
 * commit is left out: it could not carry a fix.
 */
export async function quietRunsSince(
  db: DbClient,
  input: {
    projectId: number;
    testCaseIds: number[];
    branch: string | null;
    lastFailedAt: Date | null;
    failedCommit: string | null;
    limit: number;
  },
): Promise<number> {
  const conditions: Array<SQL | undefined> = [
    eq(testRuns.projectId, input.projectId),
    inArray(testRunsCases.testCaseId, input.testCaseIds),
    input.branch ? eq(testRuns.branch, input.branch) : isNull(testRuns.branch),
    input.lastFailedAt ? gt(testRuns.startTime, input.lastFailedAt) : undefined,
    input.failedCommit ? or(isNull(testRuns.commit), ne(testRuns.commit, input.failedCommit)) : undefined,
    eligibleRunSql('fix-verification'),
  ];
  const failed = sql.join(
    FAILED_STATUS_KEYS.map((status) => sql`${status}`),
    sql`, `,
  );
  const rows = await db
    .select({ runId: testRunsCases.testRunId })
    .from(testRunsCases)
    .innerJoin(testRuns, eq(testRunsCases.testRunId, testRuns.id))
    .where(and(...conditions))
    .groupBy(testRunsCases.testRunId)
    .having(
      and(
        sql`COUNT(DISTINCT CASE WHEN ${testRunsCases.status} = 'passed' THEN ${testRunsCases.testCaseId} END) = ${new Set(input.testCaseIds).size}`,
        sql`SUM(CASE WHEN ${testRunsCases.status} IN (${failed}) OR ${flakyResultSql()} THEN 1 ELSE 0 END) = 0`,
      ),
    )
    .limit(input.limit);
  return rows.length;
}

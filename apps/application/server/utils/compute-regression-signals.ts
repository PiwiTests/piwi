import { and, desc, eq, gt, inArray, isNull, lt, ne, sql, type SQL } from 'drizzle-orm';
import { projects, testRuns, testRunsCases, type TestRunsCase } from '../database/schema';
import type { DbClient as DB } from '../database';
import { resolveRunBranch } from './run-branch';
import { resolveDefaultBranch } from './scm/default-branch';
import { FALLBACK_DEFAULT_BRANCH } from './scm/git-url';
import { selectBaselineRun } from './branch-baseline';
import { resolveFallbackBranch } from '#shared/handlers/baseline-scope';
import { eligibleRunSql, incidentRunSql, LOCAL_RUN_ORIGINS, runOriginIn } from '#shared/run-eligibility';
import {
  finalAttempts,
  flakyFinalAttempts,
  isFailedStatus,
  isPassedOrFailedStatus,
  testKey,
  testOutcomes,
} from '#shared/utils/test-counts';

/** Execution ids one flag UPDATE sets at most. */
const UPDATE_BATCH = 500;
/** Earlier runs whose results are read at once, newest first: the run before settles most tests. */
const EARLIER_RUNS_BATCH = 5;
/** Earlier runs read at most for one run's failures. */
const EARLIER_RUNS_LIMIT = 50;

type Execution = Pick<TestRunsCase, 'id' | 'testCaseId' | 'browserName'>;

/**
 * Each test's outcome in the newest of `runIds` that ran it, by `testKey`, for
 * the tests of `executions`. `runIds` are newest first; a run that skipped a
 * test says nothing about it.
 */
async function previousOutcomes(db: DB, runIds: number[], executions: Execution[]): Promise<Map<string, string>> {
  const previous = new Map<string, string>();
  let unsettled = executions;
  for (let i = 0; i < runIds.length && unsettled.length > 0; i += EARLIER_RUNS_BATCH) {
    const batch = runIds.slice(i, i + EARLIER_RUNS_BATCH);
    const rows = [];
    for (let j = 0; j < unsettled.length; j += UPDATE_BATCH) {
      rows.push(
        ...(await db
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
              inArray(testRunsCases.testRunId, batch),
              inArray(
                testRunsCases.testCaseId,
                unsettled.slice(j, j + UPDATE_BATCH).map((execution) => execution.testCaseId),
              ),
            ),
          )),
      );
    }
    for (const runId of batch) {
      for (const outcome of testOutcomes(rows.filter((row) => row.testRunId === runId))) {
        const key = testKey(outcome);
        if (isPassedOrFailedStatus(outcome.status) && !previous.has(key)) previous.set(key, outcome.status);
      }
    }
    unsettled = unsettled.filter((execution) => !previous.has(testKey(execution)));
  }
  return previous;
}

/**
 * The failures among `failing` that are not new: the test's previous result on
 * the run's own branch and environment failed already, or its previous result
 * since the baseline did, on the baseline's branch too. The own history is read
 * past the baseline, which may come from another branch or environment: a green
 * run of `main`, or of production, says nothing about a failure a feature
 * branch, or staging, still has. The earlier runs read are the ones whose
 * failures count as occurrences, an environment incident left out, and a
 * developer's own runs only for a developer's own run.
 */
async function alreadyFailing(
  db: DB,
  run: { id: number; projectId: number; startTime: Date; environment: string | null; origin: string | null },
  branch: string | null,
  baseline: { startTime: Date; branch: string | null },
  failing: Execution[],
): Promise<Set<number>> {
  const known = new Set<number>();
  if (failing.length === 0) return known;
  const ownRun = (LOCAL_RUN_ORIGINS as readonly string[]).includes(run.origin ?? '');
  const earlierRuns = async (...scope: Array<SQL | undefined>): Promise<number[]> => {
    const rows = await db
      .select({ id: testRuns.id })
      .from(testRuns)
      .where(
        and(
          eq(testRuns.projectId, run.projectId),
          ne(testRuns.id, run.id),
          lt(testRuns.startTime, run.startTime),
          run.environment ? eq(testRuns.environment, run.environment) : undefined,
          eligibleRunSql('cluster-occurrences'),
          sql`NOT ${incidentRunSql(testRuns.metadata)}`,
          ownRun ? undefined : sql`NOT ${runOriginIn(testRuns.origin, LOCAL_RUN_ORIGINS)}`,
          ...scope,
        ),
      )
      .orderBy(desc(testRuns.startTime), desc(testRuns.id))
      .limit(EARLIER_RUNS_LIMIT);
    return rows.map((row) => row.id);
  };
  const markKnown = (previous: Awaited<ReturnType<typeof previousOutcomes>>): void => {
    for (const execution of failing) {
      if (isFailedStatus(previous.get(testKey(execution)) ?? '')) known.add(execution.id);
    }
  };

  const ownBranch = branch ? eq(testRuns.branch, branch) : isNull(testRuns.branch);
  markKnown(await previousOutcomes(db, await earlierRuns(ownBranch), failing));
  const branches = [branch, baseline.branch].filter((name): name is string => name != null);
  const unsettled = failing.filter((execution) => !known.has(execution.id));
  if (unsettled.length > 0) {
    const runIds = await earlierRuns(
      gt(testRuns.startTime, baseline.startTime),
      branch ? inArray(testRuns.branch, branches) : undefined,
    );
    markKnown(await previousOutcomes(db, runIds, unsettled));
  }
  return known;
}

/**
 * Compute the isNewRegression and isNewFlaky signals of a finished run, on the
 * final attempt of each repetition of its tests, by comparing against the
 * passing baseline the run-level ladder picks: the same environment first, and
 * within it the same branch, else the branch it forked from, else any branch.
 * The baseline is a complete run the `run-baseline` use reads (the whole suite,
 * no lab run, bisect step, reproduction or environment incident), and each test
 * is compared with its own outcome there in the same Playwright project. A
 * failure is a new regression in the first run it shows in: one the test's
 * previous result already had is not flagged again.
 */
export async function computeRegressionSignals(db: DB, runId: number): Promise<void> {
  const runResults: any[] = await db
    .select({
      id: testRuns.id,
      projectId: testRuns.projectId,
      startTime: testRuns.startTime,
      branch: testRuns.branch,
      environment: testRuns.environment,
      origin: testRuns.origin,
      metadata: testRuns.metadata,
    })
    .from(testRuns)
    .where(eq(testRuns.id, runId));

  const run = runResults[0];
  if (!run) return;

  const [project] = await db
    .select({ id: projects.id, defaultBranch: projects.defaultBranch })
    .from(projects)
    .where(eq(projects.id, run.projectId));
  const branch = run.branch ?? resolveRunBranch(run.metadata);
  const defaultBranch = project ? await resolveDefaultBranch(db, project, run.metadata) : FALLBACK_DEFAULT_BRANCH;

  const baseline = await selectBaselineRun(db, {
    projectId: run.projectId,
    before: run.startTime,
    branch,
    environment: run.environment ?? null,
    fallbackBranch: resolveFallbackBranch(run.metadata, defaultBranch).branch,
    use: 'run-baseline',
  });
  if (!baseline) return;
  const baselineRun = baseline.run;

  // The baseline's outcome of each test per Playwright project: failed there when one of its repetitions failed
  const baselineRows = await db
    .select({
      testCaseId: testRunsCases.testCaseId,
      browserName: testRunsCases.browserName,
      repeatEachIndex: testRunsCases.repeatEachIndex,
      status: testRunsCases.status,
      retries: testRunsCases.retries,
      passedAfterFailure: testRunsCases.passedAfterFailure,
    })
    .from(testRunsCases)
    .where(eq(testRunsCases.testRunId, baselineRun.id));
  const baselineFlaky = flakyFinalAttempts(baselineRows);

  const baselineByTest = new Map<string, { status: string; flaky: boolean }>();
  for (const bc of testOutcomes(baselineRows)) {
    baselineByTest.set(testKey(bc), { status: bc.status, flaky: baselineFlaky.has(bc) });
  }

  // Fetch current run's cases
  const currentCases = await db
    .select({
      id: testRunsCases.id,
      testCaseId: testRunsCases.testCaseId,
      browserName: testRunsCases.browserName,
      repeatEachIndex: testRunsCases.repeatEachIndex,
      status: testRunsCases.status,
      retries: testRunsCases.retries,
      passedAfterFailure: testRunsCases.passedAfterFailure,
    })
    .from(testRunsCases)
    .where(eq(testRunsCases.testRunId, runId));
  const currentFlaky = flakyFinalAttempts(currentCases);

  const regressions: Execution[] = [];
  const newFlakyIds: number[] = [];

  // Each repetition's final attempt: an earlier attempt of a retried test is not a result of its own.
  for (const cc of finalAttempts(currentCases)) {
    const baseline = baselineByTest.get(testKey(cc));
    if (!baseline) continue;

    // isNewRegression: failed in current, passed in baseline, not failing already since
    if (isFailedStatus(cc.status) && baseline.status === 'passed') regressions.push(cc);

    // isNewFlaky: passed after a failed attempt in current, passed without one in baseline
    if (currentFlaky.has(cc) && baseline.status === 'passed' && !baseline.flaky) newFlakyIds.push(cc.id);
  }

  const known = await alreadyFailing(db, run, branch, baselineRun, regressions);
  const newRegressionIds = regressions.map((cc) => cc.id).filter((id) => !known.has(id));

  // One UPDATE per flag and batch of ids, within the database's bound-parameter limit.
  for (let i = 0; i < newRegressionIds.length; i += UPDATE_BATCH) {
    await db
      .update(testRunsCases)
      .set({ isNewRegression: 1 })
      .where(inArray(testRunsCases.id, newRegressionIds.slice(i, i + UPDATE_BATCH)));
  }
  for (let i = 0; i < newFlakyIds.length; i += UPDATE_BATCH) {
    await db
      .update(testRunsCases)
      .set({ isNewFlaky: 1 })
      .where(inArray(testRunsCases.id, newFlakyIds.slice(i, i + UPDATE_BATCH)));
  }
}

/**
 * A project's failing tests by its recent runs: one row per test that failed or was flaky in them, one column per
 * run, oldest first. A failure scattered across rows and runs reads as flakiness; a whole column of failures, as a run
 * that broke for everyone (an environment, a deploy).
 */
import { and, desc, eq, inArray, or, type SQL } from 'drizzle-orm';
import { projects, testCases, testRuns, testRunsCases } from '../../server/database/schema';
import type { ProjectRunScope } from '../project-run-scope';
import type { HistoryOutcome } from '../notification-events';
import { FAILED_STATUS_KEYS, historyOutcome, testOutcomes } from '../utils/test-counts';
import { TERMINAL_RUN_STATUSES } from './analytics/common';
import { projectRunScopeConditions } from './project-run-scope';
import { notLabRun } from './probes';
import type { DrizzleDB } from './db';

/** The runs a grid reads by default, and at most. */
export const FAILURE_GRID_RUNS = 30;
export const FAILURE_GRID_MAX_RUNS = 100;
/** The tests a grid shows by default, and at most. */
export const FAILURE_GRID_TESTS = 30;
export const FAILURE_GRID_MAX_TESTS = 100;

export interface FailureGridRun {
  id: number;
  startTime: string;
  status: string;
  branch: string | null;
  /** How many of the grid's tests failed in the run. */
  failedTests: number;
}

export interface FailureGridTest {
  testCaseId: number;
  title: string;
  filePath: string;
  /** In how many of the runs the test failed, and in how many it passed only on a retry. */
  failedRuns: number;
  flakyRuns: number;
  /**
   * The test's outcome in each run of the grid, in the same order: its worst across browser projects and
   * `--repeat-each` repetitions (failed, then flaky). Null when the run did not report it.
   */
  outcomes: HistoryOutcome[];
}

export interface FailureGrid {
  runs: FailureGridRun[];
  tests: FailureGridTest[];
}

const OUTCOME_RANK: Record<NonNullable<HistoryOutcome>, number> = {
  failed: 6,
  flaky: 5,
  interrupted: 4,
  passed: 3,
  skipped: 2,
  didnotrun: 1,
};

function worse(a: HistoryOutcome, b: HistoryOutcome): HistoryOutcome {
  if (a === null) return b;
  if (b === null) return a;
  return OUTCOME_RANK[b] > OUTCOME_RANK[a] ? b : a;
}

/**
 * The grid of a project's last `runs` finished runs in its run scope (or every run but lab runs without one), with the
 * `tests` that failed in the most of them, then those flaky in the most. Throws `Project not found`.
 */
export async function getProjectFailureGrid(
  db: DrizzleDB,
  projectId: number,
  {
    runs: runLimit = FAILURE_GRID_RUNS,
    tests: testLimit = FAILURE_GRID_TESTS,
    scope = null,
  }: { runs?: number; tests?: number; scope?: ProjectRunScope | null } = {},
): Promise<FailureGrid> {
  const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId));
  if (!project) throw new Error('Project not found');

  const conditions: SQL[] = [
    eq(testRuns.projectId, projectId),
    notLabRun(testRuns.origin),
    inArray(testRuns.status, TERMINAL_RUN_STATUSES),
  ];
  if (scope) conditions.push(...(await projectRunScopeConditions(db, projectId, scope)));
  const recent: { id: number; startTime: Date | string | number; status: string; branch: string | null }[] = await db
    .select({ id: testRuns.id, startTime: testRuns.startTime, status: testRuns.status, branch: testRuns.branch })
    .from(testRuns)
    .where(and(...conditions))
    .orderBy(desc(testRuns.startTime), desc(testRuns.id))
    .limit(Math.min(Math.max(runLimit, 1), FAILURE_GRID_MAX_RUNS));
  const runs = recent.reverse();
  if (runs.length === 0) return { runs: [], tests: [] };
  const runIds = runs.map((r) => r.id);

  // The tests with a failed or flaky attempt in the runs; their outcomes are read from every attempt they had.
  const candidates: { testCaseId: number }[] = await db
    .selectDistinct({ testCaseId: testRunsCases.testCaseId })
    .from(testRunsCases)
    .where(
      and(
        inArray(testRunsCases.testRunId, runIds),
        or(inArray(testRunsCases.status, [...FAILED_STATUS_KEYS]), eq(testRunsCases.passedAfterFailure, true)),
      ),
    );
  if (candidates.length === 0) return { runs: runs.map((r) => gridRun(r, 0)), tests: [] };
  const candidateIds = candidates.map((c) => Number(c.testCaseId));

  const rows = await db
    .select({
      testRunId: testRunsCases.testRunId,
      testCaseId: testRunsCases.testCaseId,
      browserName: testRunsCases.browserName,
      repeatEachIndex: testRunsCases.repeatEachIndex,
      retries: testRunsCases.retries,
      status: testRunsCases.status,
      passedAfterFailure: testRunsCases.passedAfterFailure,
    })
    .from(testRunsCases)
    .where(and(inArray(testRunsCases.testRunId, runIds), inArray(testRunsCases.testCaseId, candidateIds)));
  const rowsByRun = new Map<number, typeof rows>();
  for (const row of rows) {
    const list = rowsByRun.get(row.testRunId);
    if (list) list.push(row);
    else rowsByRun.set(row.testRunId, [row]);
  }
  const outcomes = new Map<number, HistoryOutcome[]>(candidateIds.map((id) => [id, runs.map(() => null)]));
  runs.forEach((run, column) => {
    for (const row of testOutcomes(rowsByRun.get(run.id) ?? [])) {
      const cells = outcomes.get(Number(row.testCaseId))!;
      cells[column] = worse(cells[column]!, historyOutcome({ ...row, passedAfterFailure: !!row.passedAfterFailure }));
    }
  });

  const ranked = candidateIds
    .map((testCaseId) => {
      const cells = outcomes.get(testCaseId)!;
      return {
        testCaseId,
        outcomes: cells,
        failedRuns: cells.filter((c) => c === 'failed').length,
        flakyRuns: cells.filter((c) => c === 'flaky').length,
      };
    })
    .filter((t) => t.failedRuns + t.flakyRuns > 0)
    .sort((a, b) => b.failedRuns - a.failedRuns || b.flakyRuns - a.flakyRuns || a.testCaseId - b.testCaseId)
    .slice(0, Math.min(Math.max(testLimit, 1), FAILURE_GRID_MAX_TESTS));

  const names: { id: number; title: string; displayTitle: string | null; filePath: string }[] = ranked.length
    ? await db
        .select({
          id: testCases.id,
          title: testCases.title,
          displayTitle: testCases.displayTitle,
          filePath: testCases.filePath,
        })
        .from(testCases)
        .where(
          inArray(
            testCases.id,
            ranked.map((t) => t.testCaseId),
          ),
        )
    : [];
  const nameOf = new Map(names.map((n) => [Number(n.id), n]));
  const tests: FailureGridTest[] = ranked.map((t) => {
    const name = nameOf.get(t.testCaseId);
    return {
      testCaseId: t.testCaseId,
      title: name?.displayTitle || name?.title || `Test #${t.testCaseId}`,
      filePath: name?.filePath ?? '',
      failedRuns: t.failedRuns,
      flakyRuns: t.flakyRuns,
      outcomes: t.outcomes,
    };
  });
  return {
    runs: runs.map((run, column) => gridRun(run, tests.filter((t) => t.outcomes[column] === 'failed').length)),
    tests,
  };
}

function gridRun(
  run: { id: number; startTime: Date | string | number; status: string; branch: string | null },
  failedTests: number,
): FailureGridRun {
  const start = run.startTime instanceof Date ? run.startTime : new Date(run.startTime);
  return { id: run.id, startTime: start.toISOString(), status: run.status, branch: run.branch, failedTests };
}

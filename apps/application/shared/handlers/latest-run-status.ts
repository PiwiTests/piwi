import { sql, type AnyColumn, type SQL, type SQLWrapper } from 'drizzle-orm';
import { testCases, testRunsCases } from '../../server/database/schema';
import { finalAttemptSql } from './test-case-aggregates';

/**
 * A value of a test case's newest execution `eligible` keeps, correlated on `test_cases`. The subquery is a `sql` of
 * its own, so its columns keep their table where a single-table select names the columns of its fields without it.
 */
function newestOf<T>(value: SQLWrapper, eligible: SQL): SQL<T> {
  const newest = sql`SELECT ${value}
      FROM ${testRunsCases}
      WHERE ${testRunsCases.testCaseId} = ${testCases.id}
        AND ${eligible}
      ORDER BY ${testRunsCases.createdAt} DESC
      LIMIT 1`;
  return sql<T>`(${newest})`;
}

/**
 * Whether the last attempt of one of a test's `--repeat-each` repetitions or
 * Playwright projects failed in the run of the `test_runs_cases` row the
 * enclosing query reads. Per repetition and project, the attempt with the most
 * retries is the last one: it failed when no failed attempt has fewer retries
 * than the last.
 */
function failedRepetitionInRun(): SQL {
  const attempt = sql.raw('run_attempt');
  const of = (column: AnyColumn) => sql`${attempt}.${sql.identifier(column.name)}`;
  return sql`EXISTS (
      SELECT 1
      FROM ${testRunsCases} AS ${attempt}
      WHERE ${of(testRunsCases.testRunId)} = ${testRunsCases.testRunId}
        AND ${of(testRunsCases.testCaseId)} = ${testRunsCases.testCaseId}
      GROUP BY ${of(testRunsCases.repeatEachIndex)}, ${of(testRunsCases.browserName)}
      HAVING MAX(CASE WHEN ${of(testRunsCases.status)} IN ('failed', 'timedOut', 'timedout') THEN COALESCE(${of(testRunsCases.retries)}, 0) END)
        = MAX(COALESCE(${of(testRunsCases.retries)}, 0))
    )`;
}

/**
 * A test case's status in its latest run, as a SQL expression correlated on
 * `test_cases`: `failed` when the last attempt of one of its `--repeat-each`
 * repetitions or Playwright projects failed there, else the status of its
 * newest execution. The latest run is the run of that newest execution, looked
 * up once. `eligible` is the condition over `test_runs_cases` that keeps the
 * executions the read counts. A test with no such execution reads null.
 */
export function latestRunStatusSql(eligible: SQL): SQL<string | null> {
  const status = testRunsCases.status;
  return newestOf(sql`CASE WHEN ${failedRepetitionInRun()} THEN 'failed' ELSE ${status} END`, eligible);
}

/** `latestRunStatusSql` with a timeout (`timedOut`, `timedout`) read as `failed`, as the test lists show it. */
export function latestRunOutcomeSql(eligible: SQL): SQL<string | null> {
  const status = testRunsCases.status;
  return newestOf(
    sql`CASE WHEN ${failedRepetitionInRun()} OR ${status} IN ('timedOut', 'timedout') THEN 'failed' ELSE ${status} END`,
    eligible,
  );
}

/**
 * How long a test case took in its latest run, as `latestRunStatusSql` reads that run: the longest final attempt of its
 * `--repeat-each` repetitions and Playwright projects there, in ms. Null without an eligible execution or a duration.
 */
export function latestRunDurationSql(eligible: SQL): SQL<number | null> {
  return sql<number | null>`(
      SELECT MAX(${testRunsCases.duration})
      FROM ${testRunsCases}
      WHERE ${testRunsCases.testRunId} = ${newestOf(testRunsCases.testRunId, eligible)}
        AND ${testRunsCases.testCaseId} = ${testCases.id}
        AND ${finalAttemptSql()}
    )`;
}

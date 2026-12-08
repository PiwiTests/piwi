import { and, desc, eq, gt, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { testRuns } from '../../server/database/schema';

// Runs are ordered by start time, then by id for runs that started at the same moment: an import of past runs gives
// an old run a new, higher id, so the id alone does not say which run is newer.

/** The start time of run `runId`, as a SQL subquery. */
export function runStartSql(runId: SQL | AnyColumn | number): SQL {
  return sql`(select ${testRuns.startTime} from ${testRuns} where ${testRuns.id} = ${runId})`;
}

/**
 * The `orderBy` keys that put the run each row names newest first, by start time then id, and a run that no longer
 * exists last: PostgreSQL sorts a null first in a descending order and SQLite last, so the null is a key of its own.
 */
export function newestRunFirst(runId: AnyColumn): SQL[] {
  const start = runStartSql(runId);
  return [sql`case when ${start} is null then 1 else 0 end`, desc(start), desc(runId)];
}

/** A condition on `test_runs`: the run started before run `runId`, or at the same moment with a lower id. */
export function startedBeforeRun(runId: number): SQL {
  const start = runStartSql(runId);
  return sql`(${testRuns.startTime} < ${start} or (${testRuns.startTime} = ${start} and ${testRuns.id} < ${runId}))`;
}

/** A condition on `test_runs`: the run started after the moment `startTime`, or at it with an id above `id`. */
export function startedAfter(point: { id: number; startTime: Date }): SQL {
  return or(
    gt(testRuns.startTime, point.startTime),
    and(eq(testRuns.startTime, point.startTime), gt(testRuns.id, point.id)),
  )!;
}

/** Of runs `a` and `b`, the one that started later (the higher id when they started at the same moment), as SQL. */
export function laterRunSql(a: number, b: number): SQL {
  const [high, low] = a > b ? [a, b] : [b, a];
  return sql`case when ${runStartSql(low)} > ${runStartSql(high)} then cast(${low} as integer) else cast(${high} as integer) end`;
}

/** Of runs `a` and `b`, the one that started earlier (the lower id when they started at the same moment), as SQL. */
export function earlierRunSql(a: number, b: number): SQL {
  const [high, low] = a > b ? [a, b] : [b, a];
  return sql`case when ${runStartSql(high)} < ${runStartSql(low)} then cast(${high} as integer) else cast(${low} as integer) end`;
}

import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { testRuns } from '../database/schema';
import { apiError } from './api-error';
import type { DbClient } from '../database';
import { durationStats } from '#shared/utils/stats';
import { computeRunCountsFromRows } from './run-counts';
import { runEventBus } from './run-events';
import { runFinalizeSideEffects } from './run-finalize-side-effects';
import {
  hasShardEnded,
  readShardDurations,
  readShardSpans,
  recordShardEnd,
  shardedRunStatus,
  shardSpan,
  withShardDurations,
  addSplitCheckError,
  type ShardReport,
} from './shard-spans';
import { cancelInstanceRuns } from './cancel-instance-runs';
import { refuseRunsPastCeiling } from './storage-quota';
import { reportedNotKept, withIngestHealth, withoutReportedNotKept } from '#shared/ingest-health';
import { withInstanceRunLock } from './ingest-locks';
import { sanitizeMetadata } from './sanitize';
import { resolveRunBranch } from './run-branch';
import { runCommit, runOrigin } from '#shared/run-eligibility';
import { flakyFinalAttempts, sumFailedAndTimedOut } from '#shared/utils/test-counts';
import { resolveBrowserName } from '#shared/browser-name';
import type { TestCasePayload, TestRunSubmitPayload, WireRunError } from '#shared/types';
import { storableRunErrors } from './storable-values';
import { addRunTagsTruncated, withoutTagsTruncated } from '#shared/tags-truncated';
import { resolveRunEnvironment } from '#shared/handlers/environments';

/**
 * The initializing or running sharded run of a project instance, split into
 * `shardTotal` shards, which another shard of the same instance and shard
 * count joins rather than starting a run of its own.
 */
export async function findActiveShardedRun(db: DbClient, projectId: number, instanceId: string, shardTotal: number) {
  const [run] = await db
    .select()
    .from(testRuns)
    .where(
      and(
        eq(testRuns.projectId, projectId),
        eq(testRuns.instanceId, instanceId),
        or(eq(testRuns.status, 'running'), eq(testRuns.status, 'initializing')),
        eq(testRuns.shardTotal, shardTotal),
      ),
    )
    .orderBy(testRuns.id)
    .limit(1);
  return run;
}

/** One shard's tally in a batch submission (`/submit` or `/upload`) of a sharded run. */
export interface BatchShardTally {
  totalTests: number;
  passedTests: number;
  /** Failed and timed-out, folded. */
  failedTests: number;
  skippedTests: number;
  didNotRunTests: number;
  flakyTests: number;
  /** The shard's index, start, duration and metadata, which place it in the run's span. */
  shard: ShardReport;
  /** The shard's test durations. */
  durations: unknown[];
  /** The shard's suite-level hook/fixture steps, when it sent them. */
  setupSteps: BatchRunBody['setupSteps'];
  /** The shard's errors outside any test, as the run stores them (`storableRunErrors`). */
  runErrors: WireRunError[] | null;
  /** The size of the shard's results as it sent them, which the run counts toward the storage quota. */
  resultsBytes: number;
}

/** The run-level fields of a batch submission, as `/submit` and the `testRun` field of `/upload` carry them. */
type BatchRunBody = Omit<TestRunSubmitPayload, 'projectName' | 'testCases'>;

/** A batch's test cases, one per attempt, as the reporter sends them; every field may be missing. */
type BatchCase = Partial<
  Pick<
    TestCasePayload,
    'title' | 'location' | 'suitePath' | 'browser' | 'repeatEachIndex' | 'retries' | 'status' | 'attempts'
  >
> & { duration?: unknown };

/**
 * How many of a batch's test results are flaky (`flakyFinalAttempts`): its cases are the attempts of each test,
 * told apart by title, location, describe path and browser, and grouped by repetition, each with its attempt history.
 */
export function countFlakyBatchCases(testCases: ReadonlyArray<BatchCase>): number {
  const testIds = new Map<string, number>();
  const rows = testCases.map((tc) => {
    const test = [tc.title, tc.location, (tc.suitePath ?? []).join('\x1f')].join('\x00');
    let testCaseId = testIds.get(test);
    if (testCaseId === undefined) testIds.set(test, (testCaseId = testIds.size));
    return {
      testCaseId,
      browserName: resolveBrowserName(tc.browser),
      repeatEachIndex: tc.repeatEachIndex ?? 0,
      retries: Number(tc.retries ?? 0),
      status: String(tc.status ?? ''),
      attempts: tc.attempts ?? null,
    };
  });
  return flakyFinalAttempts(rows).size;
}

/** A batch shard's tally, from its run-level counters, its test cases and the size of its results. */
export function batchShardTally(
  body: BatchRunBody,
  testCases: ReadonlyArray<BatchCase>,
  resultsBytes: number,
): BatchShardTally {
  return {
    totalTests: body.totalTests ?? 0,
    passedTests: body.passedTests ?? 0,
    failedTests: sumFailedAndTimedOut(body.failedTests, body.timedOutTests),
    skippedTests: body.skippedTests ?? 0,
    didNotRunTests: body.didNotRunTests ?? 0,
    flakyTests: countFlakyBatchCases(testCases),
    shard: {
      shardIndex: body.shardIndex,
      startTime: body.startTime,
      duration: body.duration,
      metadata: body.metadata,
      status: body.status,
      split: body.split,
    },
    durations: testCases.map((tc) => tc.duration),
    setupSteps: body.setupSteps,
    runErrors: storableRunErrors(body.runErrors),
    resultsBytes,
  };
}

/**
 * The run a shard of a batch submission joins: the instance's active sharded
 * run, or a new one, running with no shard counted yet, for the first shard to
 * arrive, reported by `reporterId` (`runReporterId`). A new run cancels the instance's earlier non-sharded runs, and
 * is refused past the storage quota's ceiling (`refuseRunsPastCeiling`). The files its reporter says it did not send
 * join the run shard by shard, the first shard's too, as `addBatchShard` counts each in.
 */
export function batchShardRun(
  db: DbClient,
  projectId: number,
  instanceId: string,
  body: BatchRunBody,
  reporterId: number | null = null,
) {
  return withInstanceRunLock(projectId, instanceId, async () => {
    const active = await findActiveShardedRun(db, projectId, instanceId, body.shardTotal!);
    if (active) return active;

    await refuseRunsPastCeiling(db);
    await cancelInstanceRuns(db, projectId, instanceId, undefined, true);
    // Each shard's cut tags join the run as `addBatchShard` counts the shard in, the first shard's too.
    const metadata = withoutReportedNotKept(withoutTagsTruncated(sanitizeMetadata(body.metadata || null)));
    const [run] = await db
      .insert(testRuns)
      .values({
        projectId,
        status: 'running',
        startTime: new Date(body.startTime),
        duration: null,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        skippedTests: 0,
        didNotRunTests: 0,
        ...(await resolveRunEnvironment(db as never, projectId, body.environment)),
        branch: resolveRunBranch(body.metadata),
        label: body.label || null,
        metadata,
        origin: runOrigin(metadata),
        commit: runCommit(metadata),
        reporterId,
        instanceId,
        playwrightVersion: body.playwrightVersion || null,
        reporterVersion: body.reporterVersion || null,
        shardTotal: body.shardTotal,
        shardIndex: body.shardIndex ?? null,
        shardsFinished: 0,
        isFullRun: body.isFullRun !== false ? 1 : 0,
        filterDetails: body.filterDetails ?? null,
      })
      .returning();
    if (!run) throw apiError({ statusCode: 500, message: 'Failed to create test run' });
    runEventBus.publishGlobal({ type: 'run-started', runId: run.id, projectId });
    return run;
  });
}

/**
 * Count a shard of a batch submission into its run, once its executions are
 * stored: the counters add up, the shard's span, suite setup steps and errors
 * outside any test join the run's (`recordShardEnd`), as do the files its
 * reporter did not send, and the shard counts as finished. A shard whose end
 * the run already holds (its `/finish` answer was lost, and its reporter fell
 * back to the batch upload) counts once.
 */
export async function addBatchShard(db: DbClient, runId: number, tally: BatchShardTally): Promise<void> {
  const span = shardSpan(tally.shard, Date.now());
  await recordShardEnd(
    db,
    runId,
    span,
    (metadata) =>
      hasShardEnded(metadata, span.shardIndex)
        ? null
        : withShardDurations(
            addRunTagsTruncated(
              withIngestHealth(metadata, reportedNotKept(tally.shard.metadata)),
              tally.shard.metadata,
            ),
            tally.durations,
          ),
    {
      updatedAt: new Date(),
      totalTests: sql`${testRuns.totalTests} + ${tally.totalTests}`,
      passedTests: sql`${testRuns.passedTests} + ${tally.passedTests}`,
      failedTests: sql`${testRuns.failedTests} + ${tally.failedTests}`,
      skippedTests: sql`${testRuns.skippedTests} + ${tally.skippedTests}`,
      didNotRunTests: sql`${testRuns.didNotRunTests} + ${tally.didNotRunTests}`,
      flakyTests: sql`${testRuns.flakyTests} + ${tally.flakyTests}`,
      shardsFinished: sql`${testRuns.shardsFinished} + 1`,
      resultsBytes: sql`${testRuns.resultsBytes} + ${tally.resultsBytes}`,
    },
    tally.setupSteps ?? [],
    tally.runErrors ?? [],
  );
}

/**
 * Settle a sharded run once every shard reported: its counters from its stored
 * executions, its status from them and its shards' statuses
 * (`shardedRunStatus`), its duration statistics from every shard's durations,
 * then the finalize side effects. The write applies only to a run
 * still running with every shard finished, so of shards finishing at once
 * exactly one settles the run and runs the side effects.
 *
 * `event` is the lifecycle event announced on the global stream. Returns the
 * final status, or null when a shard is still missing or another request
 * settled the run.
 */
export async function finalizeShardedRun(
  db: DbClient,
  runId: number,
  event: 'run-finished' | 'run-submitted',
): Promise<string | null> {
  const [run] = await db.select().from(testRuns).where(eq(testRuns.id, runId));
  if (!run || run.shardTotal == null || (run.shardsFinished ?? 0) < run.shardTotal) return null;

  const counts = await computeRunCountsFromRows(db, runId);
  const status = shardedRunStatus(readShardSpans(run.metadata), counts.failedTests);
  const stats = durationStats(readShardDurations(run.metadata));
  // The planned total (summed across shards), or the distinct rows when a shard planned none.
  const totalTests = Math.max(run.totalTests ?? 0, counts.totalTests);
  await addSplitCheckError(db, runId);

  const [settled] = await db
    .update(testRuns)
    .set({
      status,
      streamToken: null,
      totalTests,
      passedTests: counts.passedTests,
      failedTests: counts.failedTests,
      skippedTests: counts.skippedTests,
      didNotRunTests: counts.didNotRunTests,
      flakyTests: counts.flakyTests,
      avgTestDuration: stats?.avg ?? null,
      p90TestDuration: stats?.p90 ?? null,
      p95TestDuration: stats?.p95 ?? null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(testRuns.id, runId),
        inArray(testRuns.status, ['running', 'interrupted']),
        sql`${testRuns.shardsFinished} >= ${testRuns.shardTotal}`,
      ),
    )
    .returning();
  if (!settled) return null;

  runEventBus.publish(runId, {
    type: 'run-finished',
    data: {
      status,
      duration: settled.duration,
      totalTests,
      passedTests: counts.passedTests,
      failedTests: counts.failedTests,
      skippedTests: counts.skippedTests,
      didNotRunTests: counts.didNotRunTests,
      flakyTests: counts.flakyTests,
    },
  });
  runEventBus.publishGlobal({ type: event, runId, projectId: settled.projectId, status });

  await runFinalizeSideEffects(db, runId, {
    projectId: settled.projectId,
    metadata: settled.metadata,
    isFullRun: settled.isFullRun,
    status,
  });

  runEventBus.cleanup(runId);
  return status;
}

/** Announce on a sharded run's stream how many of its shards reported, while others are still missing. */
export async function publishShardProgress(db: DbClient, runId: number): Promise<void> {
  const [run] = await db.select().from(testRuns).where(eq(testRuns.id, runId));
  if (!run) return;
  runEventBus.publish(runId, {
    type: 'run-progress',
    data: {
      totalTests: run.totalTests,
      passedTests: run.passedTests,
      failedTests: run.failedTests,
      skippedTests: run.skippedTests,
      didNotRunTests: run.didNotRunTests,
      shardsFinished: run.shardsFinished ?? 0,
      shardTotal: run.shardTotal,
    },
  });
}

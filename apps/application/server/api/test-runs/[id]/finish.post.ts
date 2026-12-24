import { eq, sql } from 'drizzle-orm';
import { getDatabase, type DbClient } from '../../../database';
import { testRuns } from '../../../database/schema';
import { runEventBus } from '../../../utils/run-events';
import { reportedNotKept, withIngestHealth } from '#shared/ingest-health';
import { resolveRunBranch } from '../../../utils/run-branch';
import type { MetadataObject } from '../../../utils/run-metadata';
import { finishedRunMetadata, settleStreamedRun, type SettleColumns } from '../../../utils/settle-streamed-run';
import { validateAndReviveRun } from '../../../utils/revive-run';
import { matchesShardToken, readShardTokensFromMeta, withoutShardToken } from '../../../utils/shard-tokens';
import { finalizeShardedRun, publishShardProgress } from '../../../utils/sharded-runs';
import { recordShardEnd, shardSpan, withShardDurations } from '../../../utils/shard-spans';
import { runFinalizeSideEffects } from '../../../utils/run-finalize-side-effects';
import { withPendingStatus } from '../../../utils/finalizing-runs';
import { sumFailedAndTimedOut } from '#shared/utils/test-counts';
import { computeRunCountsFromRows } from '../../../utils/run-counts';
import { applyReporterKeep } from '#shared/handlers/run-keep';
import { sanitizeResourceReport } from '#shared/resource-report';
import { saveResourceReportPart } from '#shared/handlers/resource-reports';
import { saveEnvironmentSnapshots } from '#shared/handlers/environment-snapshots';
import { storableRunErrors } from '../../../utils/storable-values';
import { runStepColumns } from '../../../utils/run-steps';
import { requireRouteId } from '../../../utils/project-access';
import { requireStreamingRun } from '../../../utils/stream-auth';
import { RUN_TOKEN_HEADER } from '@piwitests/core/wire';
import { publicRunUrl } from '#shared/run-url';
import { finishedRunDuration, runDurationProblem } from '../../../utils/run-duration';

defineRouteMeta({
  openAPI: {
    tags: ['Test Runs'],
    summary: 'Finish a streaming test run',
    description:
      'Finalize a streaming test run by setting its final status and calculating performance metrics. The answer names the run’s page (`runUrl`): under `PIWI_SITE_URL` when it is set, else as a path under the address the client reached. Supports pending uploads mode where reports are uploaded asynchronously after finishing. For sharded runs, the run finishes only after all shards report; test counters come from the streamed events, and the run lasts from the start of its first shard to the end of its last shard. A shard runs from its `startTime` for its `duration`, or until its `/finish` arrives when it sends no `duration`; with no `startTime`, or one that puts its end more than a day from its `/finish`, it ends when its `/finish` arrives. The flaky count is read from the attempts the run stored. A sharded run takes the most severe `status` its shards sent, as `playwright merge-reports` does (`failed`, then `timedout`, then `interrupted`), and is `failed` when a test failed. A run that does not exist answers 404, and one that is neither running nor interrupted 409, before the body is read.',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
      {
        name: 'X-Piwi-Run-Token',
        in: 'header',
        required: false,
        description:
          'The stream token of the body, checked before the body is read. A run of reporter 0.65.0 or later needs it: 401 without it, 403 for one that is not the run’s.',
        schema: { type: 'string' },
      },
    ],
    requestBody: {
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              streamToken: { type: 'string' },
              status: { type: 'string' },
              startTime: { type: 'string', format: 'date-time' },
              duration: {
                type: 'number',
                description:
                  'How long the run (or this shard) ran, in milliseconds, stored rounded and held within 0 and 2,147,483,647; a value that is not a finite number answers 400. Without it, a run that is not sharded lasts from its start to this request, at most 2,147,483,647 ms.',
              },
              durations: { type: 'array', items: { type: 'number' } },
              hasPendingUploads: { type: 'boolean' },
              flakyTests: { type: 'integer' },
              shardIndex: { type: 'integer' },
              shardTotal: { type: 'integer' },
              split: {
                type: 'object',
                description:
                  "How this shard was split: `balanced` (the split `splitHash` of the listing `listingHash`, `listed` tests, `kept` of them here, from the dashboard or from the timings file `timingsHash`, by `source`) or `playwright` (Playwright's own, and why), or `whole` (the whole suite, and why). When the last shard ends, shards that split the run differently, or balanced shards that kept more or fewer tests than they listed, add a run error.",
                properties: {
                  kind: { type: 'string', enum: ['balanced', 'playwright', 'whole'] },
                  source: { type: 'string', enum: ['dashboard', 'timings'] },
                  listingHash: { type: 'string' },
                  splitHash: { type: 'string' },
                  timingsHash: { type: 'string' },
                  listed: { type: 'integer' },
                  kept: { type: 'integer' },
                  predictedMs: { type: 'integer' },
                  reason: { type: 'string' },
                },
              },
              setupSteps: {
                type: 'array',
                description:
                  'The steps outside any test. One of the category `phase` is a phase of the run, named by `phase`: its global `setup`, its `tests` as a whole, its global `teardown` or the other `reporters`; one of the category `step` is a step named in a phase; any other is a hook of the worker `workerIndex`. The run stores how long its setup and its teardown took. A shard adds its own to the run’s, whose setup and teardown then last as long as the longest of its shards’.',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    category: { type: 'string' },
                    phase: { type: 'string', enum: ['setup', 'tests', 'teardown', 'reporters'] },
                    startedAt: { type: 'integer', description: 'In milliseconds since the epoch.' },
                    duration: { type: 'integer', description: 'In milliseconds.' },
                    status: { type: 'string' },
                    location: { type: 'string', nullable: true },
                    workerIndex: { type: 'integer', nullable: true },
                    shardIndex: { type: 'integer', nullable: true },
                  },
                },
              },
              runErrors: {
                type: 'array',
                description:
                  'The errors Playwright reported outside any test (a global setup that threw, a spec that did not load, a worker fixture whose teardown threw): the first 20 are kept, each message and stack cut to 4,000 characters, with what may be a secret hidden, and an error of a worker with its lane (`parallelIndex`, from 0), its `shardIndex` and its `playwrightProject`. A shard adds its own to the run’s.',
                items: {
                  type: 'object',
                  properties: {
                    message: { type: 'string' },
                    stack: { type: 'string', nullable: true },
                    location: {
                      type: 'object',
                      nullable: true,
                      properties: {
                        file: { type: 'string' },
                        line: { type: 'integer' },
                        column: { type: 'integer' },
                      },
                    },
                    parallelIndex: { type: 'integer' },
                    shardIndex: { type: 'integer' },
                    playwrightProject: { type: 'string' },
                  },
                  required: ['message'],
                },
              },
            },
            required: ['streamToken'],
          },
        },
      },
    },
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'test run ID');
  const db = await getDatabase();
  await requireStreamingRun(db, id, 'finish', getRequestHeader(event, RUN_TOKEN_HEADER));

  const body = await readBody(event);

  // Validate stream token
  if (!body.streamToken) {
    throw apiError({
      statusCode: 401,
      message: 'Missing stream token',
    });
  }

  const durationProblem = runDurationProblem(body.duration);
  if (durationProblem) throw apiError({ statusCode: 400, message: `Invalid ${durationProblem}` });

  // Verify the run exists and the stream token matches
  const testRunResults = await db.select().from(testRuns).where(eq(testRuns.id, id));
  const testRun = testRunResults[0];

  if (!testRun) {
    throw apiError({
      statusCode: 404,
      message: 'Test run not found',
    });
  }

  const isSharded = !!(testRun.shardTotal && testRun.shardTotal > 1);
  const shardTokens = isSharded ? readShardTokensFromMeta(testRun.metadata) : undefined;
  const isShardToken = shardTokens ? (token: string) => matchesShardToken(shardTokens, token) : undefined;
  await validateAndReviveRun(db, id, testRun, body.streamToken, isShardToken);

  if (isSharded) return finishShard(db, id, body);
  const duration = finishedRunDuration(body.duration, testRun.startTime);

  await applyReporterKeep(db, id, body.keep);

  // Determine final status
  const status = body.status ?? 'failed';

  // Compute performance metrics
  let avgTestDuration: number | null = null;
  let p90TestDuration: number | null = null;
  let p95TestDuration: number | null = null;

  if (body.durations && Array.isArray(body.durations)) {
    const stats = durationStats(body.durations);
    if (stats) {
      avgTestDuration = stats.avg;
      p90TestDuration = stats.p90;
      p95TestDuration = stats.p95;
    }
  }

  // Flaky results, from the attempts the run streamed: one passed after an earlier attempt failed.
  const { flakyTests } = await computeRunCountsFromRows(db, id);

  const hasPendingUploads = body.hasPendingUploads === true;

  const incomingResources = sanitizeResourceReport(body.resourceReport);
  if (incomingResources) await saveResourceReportPart(db, id, incomingResources);
  await saveEnvironmentSnapshots(db, id, body.environments);
  const runErrors = storableRunErrors(body.runErrors);

  // ── Non-sharded run (existing behaviour) ─────────────────────────────────

  // One /finish settles the run. A request the reporter sends again while this
  // one runs finds the run settled, changes nothing and answers its status.
  const settledAnswer = async () => {
    const [current] = await db.select({ status: testRuns.status }).from(testRuns).where(eq(testRuns.id, id));
    return { success: true, runId: id, runUrl: publicRunUrl(id), status: current?.status ?? status };
  };

  // Fold timed-out into failed for both the DB write and the live SSE events.
  // Preserve the "use body value when provided, else keep existing DB value"
  // semantics — the reporter sends both fields, but older clients may omit them.
  const hasBodyFailed = body.failedTests !== undefined || body.timedOutTests !== undefined;
  const failedTestsValue = hasBodyFailed
    ? sumFailedAndTimedOut(body.failedTests, body.timedOutTests)
    : testRun.failedTests;

  // The reporter's final metadata, when it sends one, replaces the stored one
  // and keeps the incident flag, the ingest health and the origin the server recorded.
  const reportedMetadata = (stored: MetadataObject) => finishedRunMetadata(body.metadata, stored);

  if (hasPendingUploads) {
    // The reported status waits in the metadata, where it survives a restart,
    // until the report upload or the stale-run sweep settles the run. The run
    // keeps its stream token until then, which a batch delivery its reporter
    // falls back to names it with (`cancelReplacedRun`).
    const updateData: SettleColumns = {
      status: 'finalizing',
      duration,
      // The stale-run sweep measures the wait for the report upload from here.
      updatedAt: new Date(),
      ...(body.totalTests !== undefined && { totalTests: body.totalTests }),
      ...(body.passedTests !== undefined && { passedTests: body.passedTests }),
      ...(hasBodyFailed && { failedTests: failedTestsValue }),
      ...(body.skippedTests !== undefined && { skippedTests: body.skippedTests }),
      ...(body.didNotRunTests !== undefined && { didNotRunTests: body.didNotRunTests }),
      flakyTests,
      ...(avgTestDuration !== null && { avgTestDuration }),
      ...(p90TestDuration !== null && { p90TestDuration }),
      ...(p95TestDuration !== null && { p95TestDuration }),
      ...(body.metadata && { branch: resolveRunBranch(body.metadata) }),
      ...(body.label !== undefined && { label: body.label }),
      ...(body.playwrightVersion && { playwrightVersion: body.playwrightVersion }),
      ...(body.reporterVersion && { reporterVersion: body.reporterVersion }),
      ...runStepColumns(body.setupSteps),
      ...(runErrors && { runErrors }),
      ...(body.isFullRun !== undefined && { isFullRun: body.isFullRun !== false ? 1 : 0 }),
      ...(body.filterDetails !== undefined && { filterDetails: body.filterDetails ?? null }),
    };

    const held = await settleStreamedRun(db, id, updateData, (stored) =>
      withPendingStatus(reportedMetadata(stored), status),
    );
    if (!held) return settledAnswer();

    runEventBus.clearRunState(id);

    runEventBus.publish(id, {
      type: 'run-finalizing',
      data: {
        status,
        duration,
        totalTests: body.totalTests ?? testRun.totalTests,
        passedTests: body.passedTests ?? testRun.passedTests,
        failedTests: failedTestsValue,
        skippedTests: body.skippedTests ?? testRun.skippedTests,
        didNotRunTests: body.didNotRunTests ?? testRun.didNotRunTests,
        flakyTests,
      },
    });

    runEventBus.publishGlobal({ type: 'run-finalizing', runId: id, projectId: testRun.projectId, status });
  } else {
    const updateData: SettleColumns = {
      status,
      duration,
      streamToken: null,
      ...(body.totalTests !== undefined && { totalTests: body.totalTests }),
      ...(body.passedTests !== undefined && { passedTests: body.passedTests }),
      ...(hasBodyFailed && { failedTests: failedTestsValue }),
      ...(body.skippedTests !== undefined && { skippedTests: body.skippedTests }),
      ...(body.didNotRunTests !== undefined && { didNotRunTests: body.didNotRunTests }),
      flakyTests,
      ...(avgTestDuration !== null && { avgTestDuration }),
      ...(p90TestDuration !== null && { p90TestDuration }),
      ...(p95TestDuration !== null && { p95TestDuration }),
      ...(body.metadata && { branch: resolveRunBranch(body.metadata) }),
      ...(body.label !== undefined && { label: body.label }),
      ...(body.playwrightVersion && { playwrightVersion: body.playwrightVersion }),
      ...(body.reporterVersion && { reporterVersion: body.reporterVersion }),
      ...runStepColumns(body.setupSteps),
      ...(runErrors && { runErrors }),
      ...(body.isFullRun !== undefined && { isFullRun: body.isFullRun !== false ? 1 : 0 }),
      ...(body.filterDetails !== undefined && { filterDetails: body.filterDetails ?? null }),
    };

    const settled = await settleStreamedRun(db, id, updateData, body.metadata ? reportedMetadata : null);
    if (!settled) return settledAnswer();

    runEventBus.publish(id, {
      type: 'run-finished',
      data: {
        status,
        duration,
        totalTests: body.totalTests ?? testRun.totalTests,
        passedTests: body.passedTests ?? testRun.passedTests,
        failedTests: failedTestsValue,
        skippedTests: body.skippedTests ?? testRun.skippedTests,
        didNotRunTests: body.didNotRunTests ?? testRun.didNotRunTests,
        flakyTests,
      },
    });

    runEventBus.publishGlobal({ type: 'run-finished', runId: id, projectId: testRun.projectId, status });

    await runFinalizeSideEffects(db, id, {
      projectId: testRun.projectId,
      metadata: settled.metadata,
      isFullRun: body.isFullRun === undefined ? testRun.isFullRun : body.isFullRun !== false ? 1 : 0,
      status,
    });

    runEventBus.cleanup(id);
  }

  return {
    success: true,
    runId: id,
    runUrl: publicRunUrl(id),
    status: hasPendingUploads ? 'finalizing' : status,
  };
});

/**
 * One shard of a sharded run reports its end. The shard's token leaves the
 * run's shard tokens in the same write that records its test durations, its
 * span, its suite setup steps, its errors outside any test and the files its
 * reporter did not send (`reportedNotKept`), and sets the
 * run's start and duration from its shards' spans (`recordShardEnd`), so a
 * replayed `/finish` finds the token gone and changes nothing. The run's test
 * counters are not touched: every case (synthesized didnotrun ones included)
 * arrives as a streamed event, which the events endpoint already counted. Only
 * flakyTests adds up here, since the events tally has no flaky notion. The run
 * settles once every shard finished.
 */
async function finishShard(db: DbClient, id: number, body: Record<string, any>) {
  const span = shardSpan(body, Date.now());
  const recorded = await recordShardEnd(
    db,
    id,
    span,
    (metadata) => {
      const remaining = withoutShardToken(metadata, body.streamToken);
      return (
        remaining &&
        withShardDurations(
          withIngestHealth(remaining, reportedNotKept(body.metadata)),
          Array.isArray(body.durations) ? body.durations : [],
        )
      );
    },
    {},
    Array.isArray(body.setupSteps) ? body.setupSteps : [],
    storableRunErrors(body.runErrors) ?? [],
  );
  runEventBus.removeShardToken(id, body.streamToken);

  if (!recorded) {
    const [current] = await db.select({ status: testRuns.status }).from(testRuns).where(eq(testRuns.id, id));
    return { success: true, runId: id, runUrl: publicRunUrl(id), status: current?.status ?? 'running' };
  }

  await applyReporterKeep(db, id, body.keep);
  // This shard's resource report, in its own row: shards finishing at once
  // each write theirs, and none overwrites another's.
  const incomingResources = sanitizeResourceReport(body.resourceReport);
  if (incomingResources) await saveResourceReportPart(db, id, incomingResources);
  await saveEnvironmentSnapshots(db, id, body.environments);

  await db
    .update(testRuns)
    .set({
      updatedAt: new Date(),
      flakyTests: sql`${testRuns.flakyTests} + ${body.flakyTests ?? 0}`,
      shardsFinished: sql`${testRuns.shardsFinished} + 1`,
      // The first shard to report a branch names the run's branch.
      branch: sql`COALESCE(${testRuns.branch}, ${resolveRunBranch(body.metadata)})`,
      ...(body.isFullRun !== undefined && { isFullRun: body.isFullRun !== false ? 1 : 0 }),
      ...(body.filterDetails !== undefined && { filterDetails: body.filterDetails ?? null }),
    })
    .where(eq(testRuns.id, id));

  const finalStatus = await finalizeShardedRun(db, id, 'run-finished');
  if (!finalStatus) await publishShardProgress(db, id);

  return { success: true, runId: id, runUrl: publicRunUrl(id), status: finalStatus ?? 'running' };
}

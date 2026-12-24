import { randomBytes } from 'node:crypto';
import { and, eq, isNotNull } from 'drizzle-orm';
import { testRuns } from '../database/schema';
import type { DbClient } from '../database';
import { apiError } from './api-error';
import { cancelInstanceRuns, cancelReplacedRun } from './cancel-instance-runs';
import { withPendingStatus } from './finalizing-runs';
import { persistRunCases } from './persist-run-cases';
import { mapWireCaseToRunCase } from './map-wire-case';
import { resolveRunBranch } from './run-branch';
import { storeOrDiscardRun } from './run-deliveries';
import { storableRunErrors } from './storable-values';
import { sanitizeMetadata } from './sanitize';
import { countFlakyBatchCases } from './sharded-runs';
import { storableRunDuration } from './run-duration';
import { runStepColumns } from './run-steps';
import { streamTokenDigest } from './shard-tokens';
import { refuseRunsPastCeiling } from './storage-quota';
import { runCommit, runOrigin } from '#shared/run-eligibility';
import { sumFailedAndTimedOut } from '#shared/utils/test-counts';
import { durationStats } from '#shared/utils/stats';
import { applyReporterKeep } from '#shared/handlers/run-keep';
import { sanitizeResourceReport } from '#shared/resource-report';
import { saveResourceReportPart } from '#shared/handlers/resource-reports';
import { saveEnvironmentSnapshots } from '#shared/handlers/environment-snapshots';
import type { TestRunSubmitPayload } from '#shared/types';
import { resolveRunEnvironment } from '#shared/handlers/environments';

/**
 * Create the run of a batch delivery that joins no sharded run (`/submit`, `/upload/results`): it replaces the
 * instance's run still in flight (`cancelInstanceRuns`), and its executions are stored, then its flaky count and
 * duration statistics. Once they are, it takes the place of the run its reporter streamed, which it names
 * (`cancelReplacedRun`). When the executions fail to store, the run is removed and the error goes on
 * (`storeOrDiscardRun`).
 *
 * `reporterId` is the person whose credentials delivered it (`runReporterId`). `awaitingFiles` holds the run `finalizing` until its files are in: the status the delivery sent waits in its
 * metadata (`withPendingStatus`), and the run keeps the digest of the stream token its files go with
 * (`/case-files`). An upload with `runId` settles it (`settleFinalizingRun`), or the stale-run sweep does.
 * `resultsBytes` is the size of the delivery's results, which the run counts toward the storage quota. Past the
 * quota's ceiling the run is refused before anything is written (`refuseRunsPastCeiling`).
 *
 * Returns the run as inserted.
 */
export async function createBatchRun(
  db: DbClient,
  projectId: number,
  body: TestRunSubmitPayload,
  {
    awaitingFiles,
    reporterId = null,
    resultsBytes = 0,
  }: { awaitingFiles?: { streamToken: string }; reporterId?: number | null; resultsBytes?: number } = {},
): Promise<typeof testRuns.$inferSelect> {
  const shardTotal = body.shardTotal;
  const instanceId = body.instanceId || null;
  const isSharded = !!(shardTotal && shardTotal > 1);
  const testCases = Array.isArray(body.testCases) ? body.testCases : [];

  await refuseRunsPastCeiling(db);
  await cancelInstanceRuns(db, projectId, instanceId, undefined, isSharded);

  const sanitized = sanitizeMetadata(body.metadata || null);
  const metadata = awaitingFiles ? withPendingStatus(sanitized, body.status) : sanitized;
  const testRunResult = await db
    .insert(testRuns)
    .values({
      projectId,
      status: awaitingFiles ? 'finalizing' : body.status,
      startTime: new Date(body.startTime),
      duration: body.duration == null ? null : storableRunDuration(body.duration),
      totalTests: body.totalTests || 0,
      passedTests: body.passedTests || 0,
      failedTests: sumFailedAndTimedOut(body.failedTests, body.timedOutTests),
      skippedTests: body.skippedTests || 0,
      didNotRunTests: body.didNotRunTests || 0,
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
      ...(awaitingFiles && { streamToken: streamTokenDigest(awaitingFiles.streamToken) }),
      shardTotal: isSharded ? shardTotal : null,
      shardIndex: isSharded ? (body.shardIndex ?? null) : null,
      shardsFinished: isSharded ? 0 : undefined,
      isFullRun: body.isFullRun !== false ? 1 : 0,
      filterDetails: body.filterDetails ?? null,
      ...runStepColumns(body.setupSteps),
      runErrors: storableRunErrors(body.runErrors),
      resultsBytes,
    })
    .returning();

  const testRun = testRunResult[0];

  if (!testRun) {
    throw apiError({
      statusCode: 500,
      message: 'Failed to create test run',
    });
  }
  const incomingResources = sanitizeResourceReport(body.resourceReport);
  if (incomingResources) await saveResourceReportPart(db, testRun.id, incomingResources);
  await saveEnvironmentSnapshots(db, testRun.id, body.environments);
  await applyReporterKeep(db, testRun.id, body.keep);

  // Insert test cases if provided and calculate flaky tests
  let flakyTestCount = 0;
  if (testCases.length > 0) {
    flakyTestCount = countFlakyBatchCases(testCases);

    await storeOrDiscardRun(db, testRun.id, () =>
      persistRunCases(db, projectId, testRun.id, testCases.map(mapWireCaseToRunCase)),
    );
  }

  // Update test run with flaky test count if any were found
  if (flakyTestCount > 0) {
    await db.update(testRuns).set({ flakyTests: flakyTestCount }).where(eq(testRuns.id, testRun.id));
  }

  // Compute and store performance summary (avgTestDuration, p90TestDuration, p95TestDuration)
  if (testCases.length > 0) {
    const stats = durationStats(testCases.map((tc) => tc.duration));
    if (stats) {
      await db
        .update(testRuns)
        .set({ avgTestDuration: stats.avg, p90TestDuration: stats.p90, p95TestDuration: stats.p95 })
        .where(eq(testRuns.id, testRun.id));
    }
  }

  if (!isSharded) await cancelReplacedRun(db, projectId, body.replacesRun);
  return testRun;
}

/**
 * A new stream token for a run a batch delivery holds `finalizing` until its files are in (`createBatchRun` with
 * `awaitingFiles`), which takes the place of the token it held. It counts as the run's activity, so the stale-run
 * sweep waits its full time for the files the new token brings. Null when the run holds none: it settled, or no
 * delivery held it.
 */
export async function renewHeldRunToken(db: DbClient, runId: number): Promise<string | null> {
  const streamToken = randomBytes(32).toString('hex');
  const renewed = await db
    .update(testRuns)
    .set({ streamToken: streamTokenDigest(streamToken), updatedAt: new Date() })
    .where(and(eq(testRuns.id, runId), eq(testRuns.status, 'finalizing'), isNotNull(testRuns.streamToken)))
    .returning({ id: testRuns.id });
  return renewed.length > 0 ? streamToken : null;
}

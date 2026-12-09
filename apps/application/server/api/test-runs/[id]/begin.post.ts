import { randomBytes } from 'node:crypto';
import { getDatabase, type DbClient } from '../../../database';
import { testRuns } from '../../../database/schema';
import { eq, sql } from 'drizzle-orm';
import { cancelInstanceRuns } from '../../../utils/cancel-instance-runs';
import { sanitizeMetadata } from '../../../utils/sanitize';
import { carryIngestHealth } from '#shared/ingest-health';
import { carryExternalIdDuplicates } from '#shared/external-id-duplicates';
import { carryTagsTruncated, withShardTagsTruncated } from '#shared/tags-truncated';
import { resolveRunBranch } from '../../../utils/run-branch';
import { carryRequestOrigin, runOrigin } from '#shared/run-eligibility';
import { runEventBus } from '../../../utils/run-events';
import { pinProjectRepository } from '../../../utils/scm/project-repository';
import { matchStartedRunToCiDispatch } from '../../../utils/ci-dispatches';
import { withInstanceRunLock } from '../../../utils/ingest-locks';
import { updateRunMetadata } from '../../../utils/run-metadata';
import {
  knownShardTokens,
  matchesShardToken,
  matchesStreamToken,
  readShardSetupTokens,
  shardTokenDigest,
  streamTokenDigest,
  withShardSetupTokens,
  withShardTokens,
} from '../../../utils/shard-tokens';
import { requireRouteId } from '../../../utils/project-access';
import { requireStreamingRun } from '../../../utils/stream-auth';
import { RUN_TOKEN_HEADER } from '@piwitests/core/wire';
import { publicRunUrl } from '#shared/run-url';
import { saveEnvironmentSnapshots } from '#shared/handlers/environment-snapshots';

defineRouteMeta({
  openAPI: {
    tags: ['Test Runs'],
    summary: 'Transition test run from initializing to running',
    description:
      'Begins a streaming test run by transitioning it from "initializing" to "running" status. Requires the setup token returned by the setup endpoint, which it accepts once. The answer names the run’s page (`runUrl`): under `PIWI_SITE_URL` when it is set, else as a path under the address the client reached. Supports sharded runs: every shard begins with its own setup token, and a shard beginning a run another shard already began joins it with a stream token of its own, adding what its `metadata` names that the run lacks, such as the branch and commit. A run that does not exist answers 404, and one that cannot begin (neither initializing nor running, nor an interrupted sharded run) 409, before the body is read.',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
      {
        name: 'X-Piwi-Run-Token',
        in: 'header',
        required: false,
        description:
          'The setup token of the body, checked before the body is read. A run set up by reporter 0.65.0 or later needs it: 401 without it, 403 for one that is not the run’s.',
        schema: { type: 'string' },
      },
    ],
    requestBody: {
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              setupToken: { type: 'string' },
              totalTests: { type: 'integer' },
              metadata: { type: 'object' },
              shardIndex: { type: 'integer' },
              shardTotal: { type: 'integer' },
            },
            required: ['setupToken'],
          },
        },
      },
    },
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'test run ID');
  const db = await getDatabase();
  await requireStreamingRun(db, id, 'begin', getRequestHeader(event, RUN_TOKEN_HEADER));

  const body = await readBody(event);

  // Validate setup token
  if (!body.setupToken) {
    throw apiError({
      statusCode: 401,
      message: 'Missing setup token',
    });
  }

  const [instance] = await db
    .select({ projectId: testRuns.projectId, instanceId: testRuns.instanceId })
    .from(testRuns)
    .where(eq(testRuns.id, id));
  if (!instance) {
    throw apiError({
      statusCode: 404,
      message: 'Test run not found',
    });
  }

  // Shards of one run begin one at a time: the first turns the run to running,
  // and each later one sees it running and joins it.
  return withInstanceRunLock(instance.projectId, instance.instanceId, () => beginRun(db, id, body));
});

async function beginRun(db: DbClient, id: number, body: Record<string, any>) {
  // Verify the run exists and the setup token matches
  const testRunResults = await db.select().from(testRuns).where(eq(testRuns.id, id));
  const testRun = testRunResults[0];

  if (!testRun) {
    throw apiError({
      statusCode: 404,
      message: 'Test run not found',
    });
  }

  const isSharded = !!(testRun.shardTotal && testRun.shardTotal > 1);

  // A sharded run also takes a shard that begins after the stale-run sweep marked
  // it interrupted: that shard's events revive it.
  const canBegin =
    testRun.status === 'initializing' ||
    testRun.status === 'running' ||
    (isSharded && testRun.status === 'interrupted');

  if (!canBegin) {
    throw apiError({
      statusCode: 409,
      message: 'Test run cannot be transitioned to running state',
    });
  }

  // A sharded run accepts the setup token of any of its shards, held in memory
  // or only in the run's metadata.
  const isValidShardSetupToken =
    isSharded &&
    matchesShardToken(knownShardTokens(runEventBus.getRunState(id)?.shardTokens, testRun.metadata), body.setupToken);

  if (!matchesStreamToken(testRun.streamToken, body.setupToken) && !isValidShardSetupToken) {
    throw apiError({
      statusCode: 403,
      message: 'Invalid setup token',
    });
  }

  // Generate a new stream token for the running phase
  const streamToken = randomBytes(32).toString('hex');

  if (testRun.status === 'initializing') {
    // First shard to begin: cancel other runs, transition to running
    await cancelInstanceRuns(db, testRun.projectId, testRun.instanceId, id, isSharded);

    // A shard's stream token is one of the run's shard tokens, so two shards that
    // begin at once both keep theirs. The set is cached before the write, so a
    // shard token registered while the write runs joins it.
    const shardTokens = isSharded ? swapShardToken(id, testRun.metadata, body.setupToken, streamToken) : undefined;
    runEventBus.cacheRunState(id, {
      streamToken: streamTokenDigest(streamToken),
      projectId: testRun.projectId,
      ...(shardTokens ? { shardTokens } : {}),
    });

    // What the body leaves out keeps the run's value as stored at the write.
    const branch = resolveRunBranch(body.metadata);
    const running = {
      status: 'running',
      streamToken: streamTokenDigest(streamToken),
      totalTests: body.totalTests || 0,
      ...(branch && { branch }),
      ...(body.playwrightVersion && { playwrightVersion: body.playwrightVersion }),
      ...(body.reporterVersion && { reporterVersion: body.reporterVersion }),
      isFullRun: body.isFullRun !== false ? 1 : 0,
      ...(body.filterDetails != null && { filterDetails: body.filterDetails }),
      // The stale-run sweep measures the run's quiet time from here.
      updatedAt: new Date(),
    };
    const reported = (stored: unknown) =>
      carryRequestOrigin(
        carryExternalIdDuplicates(carryIngestHealth(sanitizeMetadata(body.metadata || stored), stored), stored),
        stored,
      );

    let metadata: Record<string, unknown> | null;
    if (isSharded) {
      // Other requests of the run may write its metadata meanwhile.
      metadata = await updateRunMetadata(
        db,
        id,
        (stored) =>
          withBegunShard(
            id,
            withShardTagsTruncated(reported(stored), stored, body.metadata),
            stored,
            body.setupToken,
            streamToken,
          ),
        running,
      );
    } else if (sanitizeMetadata(body.metadata)) {
      // Other requests of the run may write its metadata meanwhile.
      metadata = await updateRunMetadata(db, id, (stored) => carryTagsTruncated(reported(stored), stored), running);
    } else {
      // A begin without metadata leaves the run's as it is.
      const [begun] = await db
        .update(testRuns)
        .set(running)
        .where(eq(testRuns.id, id))
        .returning({ stored: testRuns.metadata });
      metadata = (begun?.stored as Record<string, unknown> | null | undefined) ?? null;
    }

    // A private run pins nothing of the project's.
    if (runOrigin(metadata) !== 'request') {
      await pinProjectRepository(db, testRun.projectId, metadata);
      await matchStartedRunToCiDispatch(db, testRun.id);
    }
    runEventBus.publishGlobal({ type: 'run-started', runId: testRun.id, projectId: testRun.projectId });
  } else if (isSharded) {
    // Another shard began the run: this shard streams on a token of its own and
    // adds its slice of the planned suite to the run's total. What its metadata
    // tells that the run's does not yet (the commit, the branch) joins the run's.
    const shardTokens = swapShardToken(id, testRun.metadata, body.setupToken, streamToken);
    const cachedState = runEventBus.getRunState(id);
    if (cachedState) runEventBus.cacheRunState(id, { ...cachedState, shardTokens });

    const metadata = await updateRunMetadata(
      db,
      id,
      (stored) =>
        withBegunShard(
          id,
          withShardTagsTruncated({ ...sanitizeMetadata(body.metadata), ...stored }, stored, body.metadata),
          stored,
          body.setupToken,
          streamToken,
        ),
      {
        ...(body.totalTests ? { totalTests: sql`${testRuns.totalTests} + ${body.totalTests}` } : {}),
        // The first shard to report a branch names the run's branch.
        branch: sql`COALESCE(${testRuns.branch}, ${resolveRunBranch(body.metadata)})`,
        updatedAt: new Date(),
      },
    );
    if (metadata) {
      await pinProjectRepository(db, testRun.projectId, metadata);
      await matchStartedRunToCiDispatch(db, testRun.id);
    }
  } else {
    // Run is already running and the caller presented its stream token: hand
    // the same token back so the caller can continue streaming. This can happen
    // when multiple worker processes race to /begin on the same run (parallel
    // self-monitoring).
    return {
      success: true,
      runId: testRun.id,
      runUrl: publicRunUrl(testRun.id),
      projectId: testRun.projectId,
      streamToken: body.setupToken,
    };
  }

  await saveEnvironmentSnapshots(db, id, body.environments);

  return {
    success: true,
    runId: testRun.id,
    runUrl: publicRunUrl(testRun.id),
    projectId: testRun.projectId,
    streamToken,
  };
}

/**
 * A sharded run's shard tokens, from memory and its metadata, with the setup
 * token a shard spent on `/begin` swapped for the stream token it was handed.
 * The other shards' setup tokens stay.
 */
function swapShardToken(runId: number, metadata: unknown, setupToken: string, streamToken: string): Set<string> {
  const tokens = knownShardTokens(runEventBus.getRunState(runId)?.shardTokens, metadata);
  tokens.delete(shardTokenDigest(setupToken));
  tokens.add(shardTokenDigest(streamToken));
  return tokens;
}

/**
 * `metadata` with a sharded run's shard tokens once a shard began on `setupToken`, read from the `stored` metadata
 * (`swapShardToken`), and with the shards still in their global setup, that one left out.
 */
function withBegunShard(
  runId: number,
  metadata: unknown,
  stored: unknown,
  setupToken: string,
  streamToken: string,
): Record<string, unknown> {
  const spent = shardTokenDigest(setupToken);
  return withShardSetupTokens(
    withShardTokens(metadata, swapShardToken(runId, stored, setupToken, streamToken)),
    readShardSetupTokens(stored).filter((digest) => digest !== spent),
  );
}

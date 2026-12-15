import { and, desc, gt, inArray, ne, eq } from 'drizzle-orm';
import { getDatabase, type DbClient } from '../../database';
import { testRuns } from '../../database/schema';
import { requireAuth } from '../../utils/auth';
import { runReporterId } from '../../utils/run-viewer';
import { refuseRunsPastCeiling } from '../../utils/storage-quota';
import { runEventBus } from '../../utils/run-events';
import { createBatchRun } from '../../utils/batch-run';
import { updateRunMetadata } from '../../utils/run-metadata';
import { runFinalizeSideEffects } from '../../utils/run-finalize-side-effects';
import { getProjectScope } from '../../utils/project-access';
import { resolveIngestProject } from '../../utils/ingest-project';
import { apiError } from '../../utils/api-error';
import { storableRunErrors } from '../../utils/storable-values';
import { closePendingStatus } from '../../utils/scm/pending-status';
import { publicRunUrl } from '#shared/run-url';
import { runHeadCommit, runSuite } from '#shared/pr-feedback';
import type { TestRunSubmitPayload } from '#shared/types';

defineRouteMeta({
  openAPI: {
    tags: ['Test Runs'],
    summary: 'Declare a CI job that failed before its tests',
    description:
      'Record a run with no tests for a CI job that failed before its tests reported (a dependency install, a build, a deploy), so its pull request gets a failing commit status, check run and comment saying why: `piwi run declare` sends it. Nothing is recorded when a run of the project and suite that began, not cancelled, started in the last day under `instanceId` (the job’s, as the reporter computes it), or a sharded one under `shardedInstanceId` (its pipeline’s), on the same commit when both name one: the answer then names that run with `declared: false`. A run of the job registered by its global setup that never began is cancelled, the declared run taking its place. The run counts as a failed run everywhere a run does (notifications, history), never as a full run. Its reason is stored with secrets hidden. Past the storage quota’s ceiling a new run is refused with 409 and `errorCode` `STORAGE_QUOTA_EXCEEDED`.',
    'x-required-permission': 'run:submit',
    requestBody: {
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              projectName: { type: 'string' },
              status: { type: 'string', enum: ['failed', 'interrupted', 'timedout'] },
              reason: { type: 'string', description: 'Why the job failed, at most 2,000 characters.' },
              suite: {
                type: 'string',
                description: 'The suite the job runs, as the reporter’s `suite` option names it.',
              },
              environment: { type: 'string' },
              startTime: { type: 'string', format: 'date-time' },
              metadata: {
                type: 'object',
                description: 'The job’s `scm` and `ci` metadata, as the reporter collects it.',
              },
              instanceId: {
                type: 'string',
                description: 'The instance id a run of this job reports under, as the reporter computes it.',
              },
              shardedInstanceId: {
                type: 'string',
                description: 'The instance id a sharded run of the job’s pipeline reports under.',
              },
            },
            required: ['projectName', 'reason'],
          },
        },
      },
    },
  },
});

/** The longest reason a declared run keeps. */
const MAX_REASON = 2000;
/** How far back a run of the job is looked for. */
const RECENT_MS = 24 * 60 * 60_000;
/** The most recent runs of the job's instance ids read. */
const CANDIDATES = 20;

interface DeclareBody {
  projectName?: unknown;
  status?: unknown;
  reason?: unknown;
  suite?: unknown;
  environment?: unknown;
  startTime?: unknown;
  metadata?: unknown;
  instanceId?: unknown;
  shardedInstanceId?: unknown;
}

/** An instance id as the reporter sends it, or null. */
function instanceIdOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null;
}

/** The branch a run's metadata names, or null. */
function branchOf(metadata: unknown): string | null {
  const branch = (metadata as { scm?: { branch?: unknown } } | null)?.scm?.branch;
  return typeof branch === 'string' && branch.trim() ? branch.trim() : null;
}

/** Whether two values agree where both are known. */
function agree(a: string | null, b: string | null): boolean {
  return a === null || b === null || a === b;
}

function badRequest(message: string): never {
  throw apiError({ statusCode: 400, message });
}

export default eventHandler(async (event) => {
  // `run:submit` on at least one project, from the route meta; the project itself is checked below.
  const user = await requireAuth(event);
  const body = ((await readBody<DeclareBody>(event)) ?? {}) as DeclareBody;

  // The name as the reporter sends it, untrimmed, so the declared run goes to the project its runs go to.
  const projectName = typeof body.projectName === 'string' && body.projectName.trim() ? body.projectName : '';
  if (!projectName) badRequest('projectName is required');
  const reason = storableRunErrors([
    { message: typeof body.reason === 'string' ? body.reason.trim().slice(0, MAX_REASON) : '' },
  ])?.[0]?.message?.trim();
  if (!reason) badRequest('reason is required');
  const status = body.status ?? 'failed';
  if (status !== 'failed' && status !== 'interrupted' && status !== 'timedout') {
    badRequest('status must be failed, interrupted or timedout');
  }
  const startTime =
    typeof body.startTime === 'string' && Number.isFinite(Date.parse(body.startTime))
      ? new Date(body.startTime)
      : new Date();
  const metadata =
    body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
      ? { ...(body.metadata as Record<string, unknown>) }
      : {};
  if (typeof body.suite === 'string' && body.suite.trim()) metadata.suite = body.suite.trim();
  const jobId = instanceIdOf(body.instanceId);
  const shardedId = instanceIdOf(body.shardedInstanceId);
  const instanceIds = [...new Set([jobId, shardedId].filter((id): id is string => id !== null))];

  const db = await getDatabase();
  const scope = await getProjectScope(db, user as any, 'run:submit');
  const project = await resolveIngestProject(db, scope, projectName, null, {
    beforeCreate: () => refuseRunsPastCeiling(db),
  });

  if (instanceIds.length > 0) {
    const candidates = await db
      .select({
        id: testRuns.id,
        status: testRuns.status,
        instanceId: testRuns.instanceId,
        shardTotal: testRuns.shardTotal,
        metadata: testRuns.metadata,
      })
      .from(testRuns)
      .where(
        and(
          eq(testRuns.projectId, project.id),
          inArray(testRuns.instanceId, instanceIds),
          ne(testRuns.status, 'cancelled'),
          gt(testRuns.startTime, new Date(Date.now() - RECENT_MS)),
        ),
      )
      .orderBy(desc(testRuns.id))
      .limit(CANDIDATES);
    const suite = runSuite(metadata);
    const commit = runHeadCommit(metadata);
    const sharded = (run: (typeof candidates)[number]) => (run.shardTotal ?? 0) > 1;
    // A run that began, of the job, or a sharded run of its pipeline, for the same suite and commit.
    const reported = candidates.find(
      (run) =>
        run.status !== 'initializing' &&
        (run.instanceId === jobId || sharded(run)) &&
        runSuite(run.metadata) === suite &&
        agree(runHeadCommit(run.metadata), commit),
    );
    if (reported)
      return { declared: false, runId: reported.id, runUrl: publicRunUrl(reported.id), projectId: project.id };
    // The job's own run its global setup registered, which never began: the declared run takes its place.
    const neverBegan = candidates.filter(
      (run) =>
        run.status === 'initializing' &&
        run.instanceId === jobId &&
        !sharded(run) &&
        agree(branchOf(run.metadata), branchOf(metadata)),
    );
    for (const run of neverBegan) await cancelNeverBegun(db, run.id, project.id);
  }

  const payload: TestRunSubmitPayload = {
    projectName,
    status,
    startTime: startTime.toISOString(),
    duration: Math.max(0, Date.now() - startTime.getTime()),
    totalTests: 0,
    passedTests: 0,
    failedTests: 0,
    skippedTests: 0,
    isFullRun: false,
    environment: typeof body.environment === 'string' ? body.environment : undefined,
    metadata,
    runErrors: [{ message: reason }],
    testCases: [],
  };
  const testRun = await createBatchRun(db, project.id, payload, { reporterId: runReporterId(event, user) });
  // The reason is the server's own: `sanitizeMetadata` drops a `declared` the client sent.
  const stored =
    (await updateRunMetadata(db, testRun.id, (current) => ({ ...current, declared: { reason } }), {
      instanceId: jobId,
    })) ?? testRun.metadata;

  runEventBus.publishGlobal({ type: 'run-submitted', runId: testRun.id, projectId: project.id, status });
  await runFinalizeSideEffects(
    db,
    testRun.id,
    { projectId: project.id, metadata: stored, isFullRun: 0, status },
    { awaitRollup: true },
  );

  return { declared: true, runId: testRun.id, runUrl: publicRunUrl(testRun.id), projectId: project.id };
});

/** Cancel a run still `initializing` and announce it, as a cancelled run of the instance is. */
async function cancelNeverBegun(db: DbClient, runId: number, projectId: number) {
  const cancelled = await db
    .update(testRuns)
    .set({ status: 'cancelled', streamToken: null, updatedAt: new Date() })
    .where(and(eq(testRuns.id, runId), eq(testRuns.status, 'initializing')))
    .returning({ id: testRuns.id });
  if (cancelled.length === 0) return;
  runEventBus.cleanup(runId);
  runEventBus.publishGlobal({ type: 'run-cancelled', runId, projectId, status: 'cancelled' });
  closePendingStatus(runId, 'cancelled').catch((e) => console.error('[pr-feedback] closePendingStatus failed', e));
}

import { and, gt, inArray, ne, eq } from 'drizzle-orm';
import { getDatabase } from '../../database';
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
import { publicRunUrl } from '#shared/run-url';
import type { TestRunSubmitPayload } from '#shared/types';

defineRouteMeta({
  openAPI: {
    tags: ['Test Runs'],
    summary: 'Declare a CI job that failed before its tests',
    description:
      'Record a run with no tests for a CI job that failed before its tests reported (a dependency install, a build, a deploy), so its pull request gets a failing commit status, check run and comment saying why: `piwi run declare` sends it. Nothing is recorded when a run of the project, not cancelled, started in the last day under one of `instanceIds` (the job’s, as the reporter computes them): the answer then names that run with `declared: false`. The run counts as a failed run everywhere a run does (notifications, history), never as a full run. Past the storage quota’s ceiling a new run is refused with 409 and `errorCode` `STORAGE_QUOTA_EXCEEDED`.',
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
              instanceIds: {
                type: 'array',
                items: { type: 'string' },
                description: 'The instance ids a run of this job reports under (at most 5).',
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

interface DeclareBody {
  projectName?: unknown;
  status?: unknown;
  reason?: unknown;
  suite?: unknown;
  environment?: unknown;
  startTime?: unknown;
  metadata?: unknown;
  instanceIds?: unknown;
}

function badRequest(message: string): never {
  throw apiError({ statusCode: 400, message });
}

export default eventHandler(async (event) => {
  // `run:submit` on at least one project, from the route meta; the project itself is checked below.
  const user = await requireAuth(event);
  const body = ((await readBody<DeclareBody>(event)) ?? {}) as DeclareBody;

  const projectName = typeof body.projectName === 'string' ? body.projectName.trim() : '';
  if (!projectName) badRequest('projectName is required');
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, MAX_REASON) : '';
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
  const instanceIds = Array.isArray(body.instanceIds)
    ? body.instanceIds
        .filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128)
        .slice(0, 5)
    : [];

  const db = await getDatabase();
  const scope = await getProjectScope(db, user as any, 'run:submit');
  const project = await resolveIngestProject(db, scope, projectName, null, {
    beforeCreate: () => refuseRunsPastCeiling(db),
  });

  if (instanceIds.length > 0) {
    const [reported] = await db
      .select({ id: testRuns.id })
      .from(testRuns)
      .where(
        and(
          eq(testRuns.projectId, project.id),
          inArray(testRuns.instanceId, instanceIds),
          ne(testRuns.status, 'cancelled'),
          gt(testRuns.startTime, new Date(Date.now() - RECENT_MS)),
        ),
      )
      .limit(1);
    if (reported)
      return { declared: false, runId: reported.id, runUrl: publicRunUrl(reported.id), projectId: project.id };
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
      instanceId: instanceIds[0] ?? null,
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

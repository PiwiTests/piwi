import { getDatabase, getDialect } from '../../database';
import { requireAuth } from '../../utils/auth';
import { inlineStepsMoved } from '../../utils/execution-steps';
import { deleteRunsOlderThan, reclaimSpace, retentionMinRuns, sweepOrphans } from '../../utils/retention';

defineRouteMeta({
  openAPI: {
    tags: ['Admin'],
    summary: 'Cleanup old test data',
    description:
      'Deletes test runs older than a specified number of days, including associated files, traces, and reports. Kept runs and the newest PIWI_RETENTION_MIN_RUNS runs of each project are left in place and counted in the response. Optionally runs a full VACUUM (SQLite) to return freed space to the filesystem; with it, the request answers 409, deleting nothing, until the steps stored inline have moved to their own table at startup and the space that move freed has been given back. Requires `storage:manage` (administrators only).',
    'x-required-permission': 'storage:manage',
    requestBody: {
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              olderThanDays: { type: 'integer', description: 'Delete runs older than this many days' },
              vacuum: {
                type: 'boolean',
                description: 'Run a blocking full VACUUM after cleanup (SQLite only; ignored on PostgreSQL)',
              },
            },
            required: ['olderThanDays'],
          },
        },
      },
    },
  },
});

export default eventHandler(async (event) => {
  await requireAuth(event);

  const body = await readBody(event);

  const olderThanDays = parseInt(body?.olderThanDays ?? '0', 10);

  if (!olderThanDays || olderThanDays < 1) {
    throw apiError({
      statusCode: 400,
      message: 'olderThanDays must be a positive integer',
    });
  }

  const db = await getDatabase();
  if (body?.vacuum === true && getDialect() === 'sqlite' && !(await inlineStepsMoved(db as never))) {
    throw apiError({
      statusCode: 409,
      message:
        'The stored steps are still moving to their own table: run the VACUUM once the move has finished, with far less memory',
    });
  }

  const { deletedRuns, skippedKept, skippedNewest } = await deleteRunsOlderThan(db, olderThanDays, {
    keepNewestPerProject: retentionMinRuns(),
  });
  await sweepOrphans(db);
  const space = await reclaimSpace(db, { full: body?.vacuum === true });

  return {
    success: true,
    deletedRuns,
    keptRunsSkipped: skippedKept,
    newestRunsSkipped: skippedNewest,
    spaceReclaim: space.note,
  };
});

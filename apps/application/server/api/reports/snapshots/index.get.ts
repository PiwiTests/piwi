import { getDatabase } from '../../../database';
import { requireAuth } from '../../../utils/auth';
import { getProjectScope } from '../../../utils/project-access';
import { listReportSnapshotPage } from '#shared/handlers/reports';

defineRouteMeta({
  openAPI: {
    tags: ['Reports'],
    summary: 'List report snapshots',
    description:
      'The stored quality reports the caller can read (every project a snapshot covers must be one they can open), newest first: title, dashboard, scope in words, period, verdict, the schedule that produced it and how it was delivered. `scheduleId` narrows to one schedule. `nextBefore`, when not null, is the `before` that reads the next page.',
    parameters: [
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', default: 50, maximum: 100 } },
      { name: 'scheduleId', in: 'query', required: false, schema: { type: 'integer' } },
      {
        name: 'before',
        in: 'query',
        required: false,
        description: 'A snapshot id: list the snapshots older than it, newest first.',
        schema: { type: 'integer' },
      },
    ],
    'x-required-permission': 'project:read',
  },
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const db = await getDatabase();
  return listReportSnapshotPage(db as any, await getProjectScope(db, user as any), getQuery(event));
});

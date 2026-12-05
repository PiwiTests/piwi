import { getDatabase } from '../../../database';
import { requireAuth } from '../../../utils/auth';
import { getProjectScope, requireRouteId } from '../../../utils/project-access';
import {
  reportActor,
  reportRoute,
  reportScheduleTimeZone,
  requireSealableShareLink,
} from '../../../utils/reports/context';
import {
  loadReportChannels,
  parseScheduleBody,
  reportSchedulePatchSchema,
  updateReportSchedule,
} from '#shared/handlers/reports';

defineRouteMeta({
  openAPI: {
    tags: ['Reports'],
    summary: 'Update a report schedule',
    description:
      'Changes a report schedule: its name, dashboard, filters, cadence, time, comparison, language, channels, `active` state or `mutedUntil` (a muted schedule keeps its snapshots and sends nothing). A new cadence or time moves the next firing. Its owner or an administrator; a global schedule, an administrator. Turning `includeShareLink` on, or changing the scope, dashboard or `global` of a schedule that has it, needs `share:create` on every project the schedule covers (403 otherwise); turning it on needs `PIWI_SECRET_KEY` (409 otherwise).',
    'x-required-permission': 'report:write',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
  },
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const id = requireRouteId(event, 'id', 'schedule ID');
  const db = await getDatabase();
  const body = await readBody(event);
  requireSealableShareLink(body);
  const patch = await reportRoute(async () => parseScheduleBody(reportSchedulePatchSchema, body));
  return reportRoute(async () =>
    updateReportSchedule(db as any, id, patch, {
      actor: await reportActor(event, user as any),
      channels: await loadReportChannels(db as any),
      access: await getProjectScope(db, user as any, 'report:write'),
      shareAccess: await getProjectScope(db, user as any, 'share:create'),
      timeZone: await reportScheduleTimeZone(db),
    }),
  );
});

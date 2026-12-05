import { getDatabase } from '../../../database';
import { requireAuth } from '../../../utils/auth';
import { getProjectScope } from '../../../utils/project-access';
import {
  reportActor,
  reportRoute,
  reportScheduleTimeZone,
  requireSealableShareLink,
} from '../../../utils/reports/context';
import {
  createReportSchedule,
  loadReportChannels,
  parseScheduleBody,
  reportScheduleInputSchema,
} from '#shared/handlers/reports';

defineRouteMeta({
  openAPI: {
    tags: ['Reports'],
    summary: 'Create a report schedule',
    description:
      'Saves a recurring delivery of a quality report: a built-in dashboard (`team` needs an `owner` filter in `scope`), the scope filters as analytics query keys, a cadence (`daily`, `weekly`, `biweekly`, `monthly`) with its anchor (weekday 1-7 or day of month 1-28) and time (`HH:mm` in the instance time zone), a comparison and one or more notification channels. Each firing reports on the whole days since the previous one, stores a snapshot and queues one delivery per channel. A global schedule (`global: true`) needs an administrator and global channels; with authentication off every schedule is global. `includeShareLink` needs `share:create` on every project the schedule covers (its `projects`, or every project where the caller may write reports when it lists none), else 403, and `PIWI_SECRET_KEY`, else 409.',
    'x-required-permission': 'report:write',
  },
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const db = await getDatabase();
  const body = await readBody(event);
  requireSealableShareLink(body);
  const input = await reportRoute(async () => parseScheduleBody(reportScheduleInputSchema, body));
  const schedule = await reportRoute(async () =>
    createReportSchedule(db as any, input, {
      actor: await reportActor(event, user as any),
      channels: await loadReportChannels(db as any),
      access: await getProjectScope(db, user as any, 'report:write'),
      shareAccess: await getProjectScope(db, user as any, 'share:create'),
      timeZone: await reportScheduleTimeZone(db),
    }),
  );
  setResponseStatus(event, 201);
  return schedule;
});

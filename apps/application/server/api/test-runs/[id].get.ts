import { getTestRun } from '#shared/handlers/test-runs';
import { requireResolvedProjectAccess, requireRouteId, resolveRunProjectId } from '../../utils/project-access';
import { resolveWastedSettings } from '../../utils/wasted-settings';

defineRouteMeta({
  openAPI: {
    tags: ['Test Runs'],
    summary: 'Get test run details',
    description:
      'Returns full details for a specific test run, including project info, attached reports, test cases with results, and storage statistics. `continuedInId` is the run that continued this one, shared after it from the same editor window, while it is stored; null for none. With `stepEvents=false`, the test cases come without their `stepEvents`, which `GET /api/test-runs/{id}/step-events` lists.',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
      {
        name: 'stepEvents',
        in: 'query',
        required: false,
        description: '`false` leaves each test case’s `stepEvents` out of the answer. Default `true`.',
        schema: { type: 'boolean', default: true },
      },
    ],
    'x-required-permission': 'project:read',
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'test run ID');
  const { db } = await requireResolvedProjectAccess(event, id, resolveRunProjectId, 'Test run');

  // Only custom patterns force a per-case recompute; with the defaults the
  // stored wasted_time_ms is served as-is.
  const wasted = await resolveWastedSettings(db);
  const stepEvents = getQuery(event).stepEvents !== 'false';
  const result = await getTestRun(db, id, wasted.isDefault ? null : wasted.patterns, { stepEvents });
  if (!result) throw apiError({ statusCode: 404, message: 'Test run not found' });
  return result;
});

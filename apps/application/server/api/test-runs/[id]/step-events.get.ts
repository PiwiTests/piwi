import { getRunStepEvents } from '#shared/handlers/test-runs';
import { requireResolvedProjectAccess, requireRouteId, resolveRunProjectId } from '../../../utils/project-access';

defineRouteMeta({
  openAPI: {
    tags: ['Test Runs'],
    summary: 'The step events of a run’s test cases',
    description:
      'The `stepEvents` of each of the run’s test cases that recorded any (hooks, fixtures, waits, stops), by `executionId`: what `GET /api/test-runs/{id}?stepEvents=false` leaves out. The run page reads them when its Timeline opens. Read-only.',
    'x-required-permission': 'project:read',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'test run ID');
  const { db } = await requireResolvedProjectAccess(event, id, resolveRunProjectId, 'Test run');
  const result = await getRunStepEvents(db, id);
  if (!result) throw apiError({ statusCode: 404, message: 'Test run not found' });
  return result;
});

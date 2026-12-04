import { requireLiveWorkerTrace } from '../../../../../../../utils/live-trace-route';
import {
  requireResolvedProjectAccess,
  requireRouteId,
  resolveRunProjectId,
} from '../../../../../../../utils/project-access';
import { runningTraceAction } from '../../../../../../../utils/running-trace';

defineRouteMeta({
  openAPI: {
    tags: ['Test Runs'],
    summary: 'One action of a live run’s worker’s running test in detail',
    description:
      "One action of the test a worker of a live run runs now, as `GET /api/test-run-cases/{id}/trace-action` answers it for a stored trace: its arguments, call log, error, assertion and return value, without its stack or source. For a page's watch of the run (`GET …/live-view/watch`) with **Inspect** open, built from the lines of the test's trace the worker sends while Inspect is open, with the builders of a stored trace's routes, which hide the values of the trace's secret fields and what the test typed into one, as the worker hid the values the attempt knows before sending them. The page at each call is Inspect's (`GET …/live-view/watch/{watch}/snapshot`), so no action offers a screenshot or an accessibility tree. Nothing is stored: the instance keeps a worker's lines of its running test, 16 MB at most, in memory until the test ends. `watch` is the id the watch's stream opened with; `worker` and `shard` name the worker as the watch's messages do. 400 for a worker named wrongly; 404 for a watch this person does not hold in this run, or while no action of the test has come; 409 for a watch without Inspect open; 410, with a sentence that says why, when the worker said none comes, while the project masks elements, or for a run that is no longer live.",
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
      { name: 'watch', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'worker', in: 'query', required: true, schema: { type: 'integer', minimum: 0 } },
      { name: 'shard', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
      {
        name: 'action',
        in: 'query',
        required: true,
        schema: { type: 'string' },
        description: 'The action, as the model names it',
      },
    ],
    'x-required-permission': 'project:read',
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'test run ID');
  const { user } = await requireResolvedProjectAccess(event, id, resolveRunProjectId, 'Test run');
  const read = requireLiveWorkerTrace(event, id, user);
  const query = getQuery(event);
  const action = typeof query.action === 'string' ? query.action : '';
  if (!action) throw apiError({ statusCode: 400, message: 'Name the action by its id' });
  return runningTraceAction(read, action);
});

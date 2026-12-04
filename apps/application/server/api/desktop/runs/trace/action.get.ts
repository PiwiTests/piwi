// Desktop-only: one action of a lane's running test in detail, from its own
// growing trace on this machine. Responds 404 on the normal server build.
import { requireAuth } from '../../../../utils/auth';
import { apiError } from '../../../../utils/api-error';
import { readDesktopInspectLane } from '../../../../utils/desktop-inspect';
import { desktopLaneTrace, laneTraceAction } from '../../../../utils/desktop-lane-trace';
import { desktopRuns } from '../../../../utils/desktop-runs';
import { isTraceActionId } from '../../../../utils/trace-model';

defineRouteMeta({
  openAPI: {
    tags: ['System'],
    summary: 'One action of a lane of the desktop app’s run in detail (desktop app)',
    description:
      'Desktop build only — 404 on the server build. One action of the test a lane runs now, as `GET /api/test-run-cases/{id}/trace-action` answers it for a stored trace: its arguments, call log, error, return value and assertion; no source, which the trace so far holds none of. `id` names the action as the model does. `viewer` is the id the window’s stream (`GET /api/desktop/runs/events`) opened with, `ref` the run and `lane` its worker’s lane, for a window with **Inspect** open on that lane. Read from the running test’s own trace on this machine, as the trace its worker named to the hub alone, with the builders of a stored trace’s routes: the values the trace’s secret fields held, and what the test typed, are hidden. Nothing is stored. 400 for a stream, run or lane named wrongly; 409 for a window that has no Inspect open on that lane; 404 while the trace holds no action; 410, with a sentence that says why, when the lane runs no test that traces or its trace cannot be read; 413 for a trace over 96 MB so far; 503 while the hub does not listen.',
    parameters: [
      { name: 'viewer', in: 'query', required: true, schema: { type: 'string' } },
      { name: 'ref', in: 'query', required: true, schema: { type: 'string' } },
      { name: 'lane', in: 'query', required: true, schema: { type: 'integer', minimum: 0 } },
      { name: 'id', in: 'query', required: true, schema: { type: 'string' } },
    ],
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  if (!process.env.PIWI_DESKTOP_TOKEN) throw apiError({ statusCode: 404, message: 'Desktop build only' });
  await requireAuth(event);
  const runs = await desktopRuns();
  if (!runs) throw apiError({ statusCode: 503, message: 'The desktop runs’ hub is not listening' });
  const query = getQuery(event);
  const lane = readDesktopInspectLane(query);
  if (!lane) throw apiError({ statusCode: 400, message: 'Name the window’s stream, the run and its lane' });
  const id = typeof query.id === 'string' && isTraceActionId(query.id) ? query.id : null;
  if (!id) throw apiError({ statusCode: 400, message: 'Name the action' });
  const read = await desktopLaneTrace(runs, lane);
  if ('status' in read) throw apiError({ statusCode: read.status, message: read.message });
  return laneTraceAction(read, id);
});

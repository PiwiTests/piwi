// Desktop-only: the requests of a lane's running test, from its own growing
// trace on this machine. Responds 404 on the normal server build.
import { requireAuth } from '../../../../utils/auth';
import { apiError } from '../../../../utils/api-error';
import { readDesktopInspectLane } from '../../../../utils/desktop-inspect';
import { desktopLaneTrace, laneTraceNetwork } from '../../../../utils/desktop-lane-trace';
import { desktopRuns } from '../../../../utils/desktop-runs';

defineRouteMeta({
  openAPI: {
    tags: ['System'],
    summary: 'The requests of a lane of the desktop app’s run (desktop app)',
    description:
      'Desktop build only — 404 on the server build. The requests the test a lane runs now made so far, as `GET /api/test-run-cases/{id}/trace-network` answers it for a stored trace, without their bodies (no request offers one to preview). `viewer` is the id the window’s stream (`GET /api/desktop/runs/events`) opened with, `ref` the run and `lane` its worker’s lane, for a window with **Inspect** open on that lane. Read from the running test’s own trace on this machine, as the trace its worker named to the hub alone, with the builders of a stored trace’s routes, which mask credentials in addresses, headers and request bodies as a stored trace’s requests are masked. Nothing is stored. 400 for a stream, run or lane named wrongly; 409 for a window that has no Inspect open on that lane; 404 while the trace holds no action; 410, with a sentence that says why, when the lane runs no test that traces or its trace cannot be read; 413 for a trace over 96 MB so far; 503 while the hub does not listen.',
    parameters: [
      { name: 'viewer', in: 'query', required: true, schema: { type: 'string' } },
      { name: 'ref', in: 'query', required: true, schema: { type: 'string' } },
      { name: 'lane', in: 'query', required: true, schema: { type: 'integer', minimum: 0 } },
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
  const read = await desktopLaneTrace(runs, lane);
  if ('status' in read) throw apiError({ statusCode: read.status, message: read.message });
  return laneTraceNetwork(read);
});

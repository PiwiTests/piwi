// Desktop-only: sets the tests a project watches, each run again in the main
// window once a file its spec reaches through its imports changes. Responds 404
// on the normal server build.
import { requireAuth } from '../../../utils/auth';
import { apiError } from '../../../utils/api-error';
import { desktopTests } from '../../../utils/desktop-tests';
import { desktopTestsBodyOf } from '#shared/desktop-tests';

defineRouteMeta({
  openAPI: {
    tags: ['System'],
    summary: 'Set the tests a project watches (desktop app)',
    description:
      "Desktop build only — 404 on the server build. Body: `{ projectId, cases, busy? }`, the cases as `POST /api/desktop/tests/run` takes them, 500 at most, in place of those the project watched; none stops watching. While a project watches a test, the desktop app watches its linked folder (its `node_modules`, `.git` and Playwright’s outputs left out): once a file a watched test’s spec reaches through its imports changes, the main window runs the tests it reaches, after the run watch mode started before has ended, or, with `busy: 'stop'`, once it has stopped that run (`busy: 'queue'`, the default, waits; absent, the watch keeps what it was told before). Answers `{ projectId, cases, busy, error }`. 400 for another body or a spec that is no file of the folder, 404 for a project with no linked folder.",
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  if (!process.env.PIWI_DESKTOP_TOKEN) throw apiError({ statusCode: 404, message: 'Desktop build only' });
  await requireAuth(event);
  const body = desktopTestsBodyOf(await readBody(event).catch(() => null), { empty: true });
  if (!body) throw apiError({ statusCode: 400, message: 'The body names no tests to watch' });
  const tests = desktopTests();
  const missing = tests.missingSpec(body.projectId, body.cases);
  if (missing) throw apiError({ statusCode: 400, message: `No spec ${missing} in the linked folder` });
  const watch = tests.watch(body.projectId, body.cases, body.busy);
  if (!watch) throw apiError({ statusCode: 404, message: 'This project has no linked folder' });
  return watch;
});

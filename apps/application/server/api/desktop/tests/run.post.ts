// Desktop-only: runs some tests of a project's linked folder, asked from the
// Runs window's Tests panel, in the main window as a person's run. Responds 404
// on the normal server build.
import { requireAuth } from '../../../utils/auth';
import { apiError } from '../../../utils/api-error';
import { desktopTests } from '../../../utils/desktop-tests';
import { desktopTestsBodyOf } from '#shared/desktop-tests';

defineRouteMeta({
  openAPI: {
    tags: ['System'],
    summary: 'Run tests of a linked folder (desktop app)',
    description:
      'Desktop build only — 404 on the server build. Body: `{ projectId, cases }`, each case a test, a `describe` block or a spec of the folder linked to the project (`{ file, line, titles, project }`: the spec relative to the folder, the line from 1 or null for the whole spec, the `describe` titles and title of a test or null, and the project it runs in alone or null), 500 at most. The main window starts the run from its Local runs tray, holding its failures, and the answer names it: `{ ref }`, or `{ refused }`, why it did not start (no window open, no answer in time). 400 for another body or a spec that is no file of the folder, 404 for a project with no linked folder.',
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  if (!process.env.PIWI_DESKTOP_TOKEN) throw apiError({ statusCode: 404, message: 'Desktop build only' });
  await requireAuth(event);
  const body = desktopTestsBodyOf(await readBody(event).catch(() => null));
  if (!body) throw apiError({ statusCode: 400, message: 'The body names no tests to run' });
  const tests = desktopTests();
  if (!tests.folderOf(body.projectId))
    throw apiError({ statusCode: 404, message: 'This project has no linked folder' });
  const missing = tests.missingSpec(body.projectId, body.cases);
  if (missing) throw apiError({ statusCode: 400, message: `No spec ${missing} in the linked folder` });
  return tests.run(body.projectId, body.cases);
});

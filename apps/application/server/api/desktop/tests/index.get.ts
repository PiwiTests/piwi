// Desktop-only: the tests of a project's linked folder, as Playwright lists
// them, for the Runs window's Tests panel. Responds 404 on the normal server build.
import { requireAuth } from '../../../utils/auth';
import { apiError } from '../../../utils/api-error';
import { desktopTests } from '../../../utils/desktop-tests';

defineRouteMeta({
  openAPI: {
    tags: ['System'],
    summary: 'The tests of a linked folder (desktop app)',
    description:
      'Desktop build only — 404 on the server build. Query: `projectId`, a project whose folder the desktop app links, and `refresh=1` to list again. Answers `{ projectId, folder, tests, errors, error, listedAt }`: the folder’s absolute path as the desktop app’s runs name their folder, each test Playwright lists in the folder (`playwright test --list --reporter=json`, with the folder’s own Playwright), with its spec relative to the folder, its line, `describe` blocks, projects and tags; what Playwright could not load; why the listing failed. The last listing is kept until `refresh`. 400 without a project id, 404 for a project with no linked folder.',
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  if (!process.env.PIWI_DESKTOP_TOKEN) throw apiError({ statusCode: 404, message: 'Desktop build only' });
  await requireAuth(event);
  const query = getQuery(event);
  const projectId = Number(query.projectId);
  if (!Number.isInteger(projectId) || projectId < 1) throw apiError({ statusCode: 400, message: 'Name a project id' });
  const answer = await desktopTests().tests(projectId, { refresh: query.refresh === '1' });
  if (!answer) throw apiError({ statusCode: 404, message: 'This project has no linked folder' });
  return answer;
});

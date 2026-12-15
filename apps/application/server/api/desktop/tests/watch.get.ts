// Desktop-only: the tests a project watches, each run again once a file its
// spec imports changes. Responds 404 on the normal server build.
import { requireAuth } from '../../../utils/auth';
import { apiError } from '../../../utils/api-error';
import { desktopTests } from '../../../utils/desktop-tests';

defineRouteMeta({
  openAPI: {
    tags: ['System'],
    summary: 'The tests a project watches (desktop app)',
    description:
      'Desktop build only — 404 on the server build. Query: `projectId`. Answers `{ projectId, cases, error }`: the tests, `describe` blocks and specs the project watches (`PUT` sets them), and why watching stopped, or null. 400 without a project id.',
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  if (!process.env.PIWI_DESKTOP_TOKEN) throw apiError({ statusCode: 404, message: 'Desktop build only' });
  await requireAuth(event);
  const projectId = Number(getQuery(event).projectId);
  if (!Number.isInteger(projectId) || projectId < 1) throw apiError({ statusCode: 400, message: 'Name a project id' });
  return desktopTests().watched(projectId);
});

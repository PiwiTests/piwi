// Desktop-only: the tests that failed last or are flaky on the team instance, in the team project the folder of a
// project is linked to. Responds 404 on the normal server build.
import { requireAuth } from '../../../utils/auth';
import { apiError } from '../../../utils/api-error';
import { desktopTeamHistory } from '../../../utils/desktop-team-history';

defineRouteMeta({
  openAPI: {
    tags: ['System'],
    summary: "A project's tests that failed last or are flaky on the team instance (desktop app)",
    description:
      'Desktop build only — 404 on the server build. Query: `projectId`, and `refresh=1` to ask the instance again. Answers `{ status: "ok", instance, teamProjectId, history: { tests, files, truncated } }`, the tests of the team project the project’s folder is linked to whose last result failed or that are flaky, asked with the app’s key to that instance; or `{ status: "unavailable", problem, message }` when the app is connected to no instance, the folder is linked to no team project, or the instance refused or could not answer. The instance’s answer or refusal is kept two minutes. 400 without a project id.',
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  if (!process.env.PIWI_DESKTOP_TOKEN) throw apiError({ statusCode: 404, message: 'Desktop build only' });
  await requireAuth(event);
  const query = getQuery(event);
  const projectId = Number(query.projectId);
  if (!Number.isInteger(projectId) || projectId < 1) throw apiError({ statusCode: 400, message: 'Name a project id' });
  setResponseHeader(event, 'cache-control', 'no-store');
  return desktopTeamHistory(projectId, { refresh: query.refresh === '1' });
});

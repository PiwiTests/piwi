import { can } from '#shared/permissions';
import { isPassiveCapabilityDeclined } from '#shared/handlers/capabilities';
import { requireRouteId } from '../../../../utils/project-access';
import { requireRunTarget } from '../../../../utils/run-requests';
import { teamTestHistory } from '../../../../utils/test-turns';

defineRouteMeta({
  openAPI: {
    tags: ['Run requests'],
    summary: "A project's tests that failed last or are flaky, for a connected app",
    description:
      'The tests of this project whose last result failed, or else that are flaky among their latest executions, as the test catalog reads them: the desktop app runs them first when a change runs them again, and its Tests panel filters by them. Answers `{ tests: [{ filePath, titles, status }], files, truncated }`: each test’s spec as stored, its describe titles then its title, and `failed` or `flaky`; then the spec paths the project stores that share a file name with one of them, each test’s own included; 2,000 of each at most, `truncated` when the project holds more. Authenticated with the key of a connected desktop app that holds `project:read`; refused (403) when the key lacks it (`RUN_TARGET_KEY_CANNOT_COMPARE`), the owner cannot read the project, or the instance or the project declines Compare with team instance (`TEAM_COMPARISON_OFF`).',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
    'x-required-permission': 'project:read',
    security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'The tests' },
      403: {
        description:
          'Not a connected app’s key, a key that cannot compare, an owner who cannot read the project, or a project that declines it',
      },
    },
  },
});

export default eventHandler(async (event) => {
  const caller = await requireRunTarget(event, { permission: 'project:read' });
  const id = requireRouteId(event, 'id', 'project ID');
  if (!can(caller.access, 'project:read', id)) {
    throw apiError({ statusCode: 403, message: 'This app’s owner cannot read this project' });
  }
  if (await isPassiveCapabilityDeclined(caller.db, id, 'team-comparison')) {
    throw apiError({
      statusCode: 403,
      message: 'Compare with team instance is off for this project',
      errorCode: 'TEAM_COMPARISON_OFF',
    });
  }
  return teamTestHistory(caller.db, id);
});

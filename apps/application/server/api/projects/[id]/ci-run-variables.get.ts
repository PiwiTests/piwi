import { readCiRunVariables } from '#shared/handlers/run-variables';
import { getDatabase } from '../../../database';
import { requireProjectAccess, requireRouteId } from '../../../utils/project-access';

defineRouteMeta({
  openAPI: {
    tags: ['Projects'],
    summary: "Get CI's time zone and locale as run variables",
    description:
      "The time zone and locale of the project's latest CI run on its default branch, as the run variables `TZ` and `LANG` that would give every run Piwi starts for the project the same: `{ run: { id, branch, startTime } | null, offers: [{ name, value, current, browserOption: { key, value } }] }`. Each offer is listed only when the project's run variables do not already set it to that value; `current` is the value they set now, null for none, and `browserOption` the Playwright config's `use.timezoneId` or `use.locale` for a browser that does not follow the variable. `run` is null, and `offers` empty, when no CI run on the default branch recorded its runner. Nothing is saved: `PATCH /api/projects/:id` saves the run variables.",
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
    'x-required-permission': 'project:read',
    responses: {
      200: { description: "CI's time zone and locale, offered as run variables" },
      403: { description: 'No access' },
      404: { description: 'No such project' },
    },
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'project ID');
  await requireProjectAccess(event, id);
  const answer = await readCiRunVariables(await getDatabase(), id);
  if (!answer) throw apiError({ statusCode: 404, message: 'Project not found' });
  return answer;
});

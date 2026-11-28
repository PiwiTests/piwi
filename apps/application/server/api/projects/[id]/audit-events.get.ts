import { getDatabase } from '../../../database';
import { requireProjectAccess, requireRouteId } from '../../../utils/project-access';
import { parseAuditEventsFilter } from '#shared/audit-events';
import { listProjectAuditEvents } from '#shared/handlers/audit-events';

defineRouteMeta({
  openAPI: {
    tags: ['Projects'],
    summary: 'Read the history of a project’s access and settings',
    description:
      'Returns the history of this project’s access and settings, newest first, 50 at a time (`limit` up to 1000): the roles given, changed or removed on it or on all projects, the members who joined or left a group holding a role on it, and the changes of its settings and environments, each with who made the change and when, without the client’s address or API key, which only the whole audit log shows. Answers `{ items, nextCursor }`; `nextCursor` is passed back as `before`, and `from` and `to` (ISO instants, both included) filter the events. Requires `project:members` on the project.',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
      { name: 'from', in: 'query', required: false, schema: { type: 'string', format: 'date-time' } },
      { name: 'to', in: 'query', required: false, schema: { type: 'string', format: 'date-time' } },
      { name: 'before', in: 'query', required: false, schema: { type: 'integer' } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 1000 } },
    ],
    'x-required-permission': 'project:members',
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'project ID');
  await requireProjectAccess(event, id);
  return listProjectAuditEvents(await getDatabase(), id, parseAuditEventsFilter(getQuery(event)));
});

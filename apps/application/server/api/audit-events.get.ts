import { getDatabase } from '../database';
import { requireAuth } from '../utils/auth';
import { parseAuditEventsFilter } from '#shared/audit-events';
import { listAuditEvents } from '#shared/handlers/audit-events';

defineRouteMeta({
  openAPI: {
    tags: ['Users'],
    summary: 'Read the audit log',
    description:
      'Returns the audit log, newest first, 50 events at a time (`limit` up to 1000): sign-ins, failed sign-ins and sign-outs, password changes, and every change to users, roles, groups, project access, API keys, MCP clients, the instance’s and projects’ settings, credentials, tracker connections and notification channels, with who made it, from which address, and the operator’s actions. Answers `{ items, nextCursor }`; `nextCursor` is passed back as `before`. `category` (the part of an action before its dot) or `action`, `actorUserId`, `subjectType` (and with it `subjectId`), `projectId`, and `from` and `to` (ISO instants, both included) filter the events. Requires `users:manage` (administrators only).',
    parameters: [
      {
        name: 'category',
        in: 'query',
        required: false,
        schema: {
          type: 'string',
          enum: [
            'auth',
            'user',
            'group',
            'access',
            'api-key',
            'mcp-client',
            'settings',
            'project',
            'credential',
            'connection',
            'channel',
            'operator',
          ],
        },
      },
      { name: 'action', in: 'query', required: false, schema: { type: 'string' } },
      { name: 'actorUserId', in: 'query', required: false, schema: { type: 'integer' } },
      {
        name: 'subjectType',
        in: 'query',
        required: false,
        schema: {
          type: 'string',
          enum: ['user', 'group', 'project', 'credential', 'connection', 'channel', 'instance'],
        },
      },
      { name: 'subjectId', in: 'query', required: false, schema: { type: 'integer' } },
      { name: 'projectId', in: 'query', required: false, schema: { type: 'integer' } },
      { name: 'from', in: 'query', required: false, schema: { type: 'string', format: 'date-time' } },
      { name: 'to', in: 'query', required: false, schema: { type: 'string', format: 'date-time' } },
      { name: 'before', in: 'query', required: false, schema: { type: 'integer' } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 1000 } },
    ],
    'x-required-permission': 'users:manage',
  },
});

export default eventHandler(async (event) => {
  await requireAuth(event);
  return listAuditEvents(await getDatabase(), parseAuditEventsFilter(getQuery(event)));
});

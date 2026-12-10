import { getDatabase } from '../../../../database';
import { requireProjectAccess, requireRouteId } from '../../../../utils/project-access';
import { quarantineTests, readQuarantineRequests } from '#shared/handlers/quarantine';

defineRouteMeta({
  openAPI: {
    tags: ['Test Cases'],
    summary: 'Quarantine several tests',
    description:
      'Quarantines each listed test as `POST /api/projects/:id/quarantine` does, reading the project’s quarantine candidates once for all of them. A test already quarantined keeps its entry and its streak. A test that is not in the project is reported in `results` with `error: "not-found"`, and the others are quarantined all the same. Returns `quarantined`, how many entries were created, and one result per test, in order.',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
    'x-required-permission': 'quarantine:write',
    requestBody: {
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['tests'],
            properties: {
              tests: {
                type: 'array',
                minItems: 1,
                maxItems: 500,
                items: {
                  type: 'object',
                  required: ['testCaseId'],
                  properties: {
                    testCaseId: { type: 'integer' },
                    reason: { type: 'string' },
                    source: {
                      type: 'string',
                      enum: ['manual', 'proposed'],
                      description:
                        '`proposed` applies Piwi’s proposal: stored as such only while the test is one of the `candidates` of `GET /api/projects/:id/quarantine`, else the entry is `manual`.',
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
});

export default eventHandler(async (event) => {
  const projectId = requireRouteId(event, 'id', 'project ID');
  const user = await requireProjectAccess(event, projectId);

  const tests = readQuarantineRequests(await readBody(event));
  if (typeof tests === 'string') throw apiError({ statusCode: 400, message: tests });

  const db = await getDatabase();
  const result = await quarantineTests(db, projectId, tests, {
    createdBy: (user as { id?: number } | null)?.id ?? null,
  });
  return { success: true, ...result };
});

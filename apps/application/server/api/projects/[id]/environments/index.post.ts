import { createEnvironment } from '#shared/handlers/environments';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { projectSectionEvent } from '#shared/handlers/projects';
import { requestAuditActor } from '../../../../utils/audit';
import { environmentInputSchema } from '#shared/environments';
import { getDatabase } from '../../../../database';
import { requireProjectAccess, requireRouteId } from '../../../../utils/project-access';

defineRouteMeta({
  openAPI: {
    tags: ['Projects'],
    summary: 'Add an environment to a project',
    description:
      'Body: `{ key, name, description?, aliases?, runVariables?, appFromCheckout?, protected?, requiredTags?, envFile?, position? }`. `key` is the label its runs report, 1 to 80 characters of letters, digits, spaces and `_ - . , : / @ + =`, unique in the project ignoring case; `aliases` are other labels or `*` patterns that resolve to it; `runVariables` follow the rules of `PATCH /api/projects/:id`; a protected environment needs at least one required tag (`@smoke`); `envFile` is a file name such as `.env.staging`, never a folder; `appFromCheckout` (true when left out, as for a discovered environment) says the application under test is built from the run’s checkout, false for a deployment whose commit comes from its deploy markers or its instrumented server. A discovered environment whose key the new one names is taken over, its runs with it. 409 when a key or an alias already names another environment.',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
    'x-required-permission': 'project:manage',
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'project ID');
  const user = await requireProjectAccess(event, id);
  const parsed = environmentInputSchema.safeParse(await readBody(event));
  if (!parsed.success) throw apiError({ statusCode: 400, message: 'Invalid request body', data: parsed.error.issues });
  const db = await getDatabase();
  const result = await createEnvironment(db, id, parsed.data);
  if (!result.ok) throw apiError({ statusCode: result.statusCode, message: result.problems.join(' ') });
  const created = result.environment;
  await recordAuditEvent(db, requestAuditActor(event, user), () =>
    projectSectionEvent(db, id, { action: 'project.environment-created', environment: created.key }),
  );
  setResponseStatus(event, 201);
  return { environment: result.environment };
});

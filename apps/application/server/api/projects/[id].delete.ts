import { getDatabase } from '../../database';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { projectAuditName, projectDeletedEvent } from '#shared/handlers/projects';
import { requestAuditActor } from '../../utils/audit';
import { projects } from '../../database/schema';
import { eq } from 'drizzle-orm';
import { requireProjectAccess, requireRouteId } from '../../utils/project-access';
import { deleteProject } from '../../utils/delete-project';

defineRouteMeta({
  openAPI: {
    tags: ['Projects'],
    summary: 'Delete a project',
    description:
      'Permanently delete a project and all its associated data including test runs, reports, traces, failure clusters, and test cases. Responds once everything is gone; `GET /api/projects/{id}/deletion` reports the progress meanwhile. A second request while the project is being deleted gets a 409. Requires `project:delete` (administrators only).',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
    'x-required-permission': 'project:delete',
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'project ID');

  const user = await requireProjectAccess(event, id);

  const db = await getDatabase();
  const existing = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, id));

  if (!existing[0]) {
    throw apiError({ statusCode: 404, message: 'Project not found' });
  }

  const name = await projectAuditName(db, id);
  await deleteProject(id);
  await recordAuditEvent(db, requestAuditActor(event, user), projectDeletedEvent(id, name ?? `#${id}`));

  return { success: true };
});

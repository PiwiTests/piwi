import { getDatabase } from '../../database';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { requestAuditActor } from '../../utils/audit';
import { z } from 'zod';
import { requireAuth } from '../../utils/auth';
import { createProject, projectCreatedEvent } from '#shared/handlers/projects';

defineRouteMeta({
  openAPI: {
    tags: ['Projects'],
    summary: 'Create a new project',
    description:
      'Creates a project with optional label, description, and tag associations. Requires `project:create` (administrators only).',
    'x-required-permission': 'project:create',
  },
});

const createProjectSchema = z.object({
  name: z.string().min(1, 'Project name is required').max(100, 'Project name must be at most 100 characters'),
  label: z.string().optional().nullable(),
  description: z.string().optional().nullable(),
  tagIds: z.array(z.number()).optional(),
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);

  const body = await readBody(event);
  const validation = createProjectSchema.safeParse(body);

  if (!validation.success) {
    throw apiError({
      statusCode: 400,
      message: 'Invalid request body',
      data: validation.error.issues,
    });
  }

  const { name, label, description, tagIds } = validation.data;
  const db = await getDatabase();

  try {
    const created = await createProject(db, name, label, description, tagIds);
    await recordAuditEvent(db, requestAuditActor(event, user), projectCreatedEvent(created.project));
    return created;
  } catch (e: any) {
    if (e?.message === 'A project with this name already exists') {
      throw apiError({ statusCode: 409, message: e.message });
    }
    if (e?.message === 'One or more tag IDs are invalid') {
      throw apiError({ statusCode: 400, message: e.message });
    }
    throw e;
  }
});

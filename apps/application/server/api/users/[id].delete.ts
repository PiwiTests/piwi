import { eq } from 'drizzle-orm';
import { getDatabase } from '../../database';
import { runTargets } from '../../database/schema';
import { accessRefusal, deleteUserAccount } from '#shared/handlers/project-access';
import { requireAuth, isAuthEnabled } from '../../utils/auth';
import { requestAuditActor } from '../../utils/audit';
import { requireRouteId } from '../../utils/project-access';
import { deleteUserProfilePictures } from '../../utils/profile-picture';
import { publishToRunTarget } from '../../utils/run-target-events';
import { prepareUserTokenRevocation } from '../../utils/credentials';

defineRouteMeta({
  openAPI: {
    tags: ['Users'],
    summary: 'Delete a user',
    description:
      'Deletes a user by ID, with their API keys (which disconnects their connected apps), role bindings, group memberships and uploaded profile picture, and revokes the share links they created. Refuses deleting your own account and the last administrator (400).',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
    'x-required-permission': 'users:manage',
  },
});

export default eventHandler(async (event) => {
  const currentUser = await requireAuth(event);

  const id = requireRouteId(event, 'id', 'user ID');

  try {
    const db = await getDatabase();
    const targets = await db.select({ id: runTargets.id }).from(runTargets).where(eq(runTargets.userId, id));
    // Their OAuth tokens are opened while the account exists, and revoked at their hosts once it is gone.
    const revokeTokens = await prepareUserTokenRevocation(db, id);
    // The lockout guards are only meaningful when authentication is enabled.
    const result = await deleteUserAccount(db, id, requestAuditActor(event, currentUser), {
      guard: isAuthEnabled(event),
    });
    await revokeTokens();
    // Their connected apps' streams close as their keys go.
    for (const target of targets) publishToRunTarget(target.id, { type: 'revoked' });
    await deleteUserProfilePictures(id);
    return result;
  } catch (err) {
    const refusal = accessRefusal(err);
    if (refusal) throw apiError(refusal);
    throw err;
  }
});

import { eq } from 'drizzle-orm';
import { getDatabase } from '../../../database';
import { users } from '../../../database/schema';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { requestAuditActor } from '../../../utils/audit';
import { requireAuth } from '../../../utils/auth';
import { requireRouteId } from '../../../utils/project-access';
import { removeTwoFactor } from '../../../utils/two-factor';

defineRouteMeta({
  openAPI: {
    tags: ['Users'],
    summary: "Reset a user's two-factor sign-in",
    description:
      "Turns a user's two-factor sign-in off, for someone who lost their authenticator and their recovery codes: they sign in with their password or provider alone, and can turn it on again. It forgets every browser trusted for them. Answers `{ reset }`, false when it was off; 400 for the caller's own account, whose two-factor is turned off from Settings → Account with a code; 404 for an unknown user.",
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
    'x-required-permission': 'users:manage',
  },
});

export default eventHandler(async (event) => {
  const admin = await requireAuth(event);
  const id = requireRouteId(event, 'id', 'user ID');
  if (id === admin.id) {
    throw apiError({
      statusCode: 400,
      message: 'Turn your own two-factor sign-in off from your account, with a code or a recovery code.',
    });
  }
  const db = await getDatabase();
  const [user] = await db.select({ id: users.id, username: users.username }).from(users).where(eq(users.id, id));
  if (!user) throw apiError({ statusCode: 404, message: 'User not found' });
  const reset = await removeTwoFactor(db, id);
  if (reset) {
    await recordAuditEvent(db, requestAuditActor(event, admin), {
      action: 'auth.two-factor-reset',
      subject: { type: 'user', id: user.id, name: user.username },
    });
  }
  return { reset };
});

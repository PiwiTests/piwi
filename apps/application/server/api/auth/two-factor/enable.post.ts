import { z } from 'zod';
import { getDatabase } from '../../../database';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { requestAuditActor } from '../../../utils/audit';
import { requireSessionAuth, revokeUserSessions, setUserSession } from '../../../utils/auth';
import { confirmTwoFactorSetup, withinCodeLimits } from '../../../utils/two-factor';

defineRouteMeta({
  openAPI: {
    tags: ['Auth'],
    summary: 'Turn two-factor sign-in on',
    description:
      'Turns two-factor sign-in on for the signed-in person once `code` is a code the authenticator app shows for the secret `POST /api/auth/two-factor/setup` made, and returns ten recovery codes, each of which signs in once in place of a code. They are shown this once. From then on, every sign-in of the account asks for a code, and its other sessions, opened without one, are signed out. Answers 400 `WRONG_CODE` for a wrong code, 409 when no setup is in progress, and 429 after ten wrong codes in fifteen minutes. Answers a person the instance requires to turn it on, before they have. Refuses an API key (403).',
    'x-required-permission': 'signed-in',
  },
});

const bodySchema = z.object({ code: z.string().min(1).max(64) });

export default eventHandler(async (event) => {
  // Serves a person the instance requires to turn it on, before they have.
  const user = await requireSessionAuth(event, undefined, { beforeTwoFactorSetup: true });
  const parsed = bodySchema.safeParse(await readBody(event));
  if (!parsed.success) {
    throw apiError({ statusCode: 400, message: 'Invalid request body', data: parsed.error.issues });
  }
  const db = await getDatabase();
  const recoveryCodes = await withinCodeLimits(event, user.id, () =>
    confirmTwoFactorSetup(db, user.id, parsed.data.code),
  );
  if (!recoveryCodes) {
    throw apiError({ statusCode: 400, errorCode: 'WRONG_CODE', message: 'That code is not right.' });
  }
  // Every other session of the account was opened without a code: end them, and keep this one, which typed it.
  const epoch = await revokeUserSessions(user.id);
  await setUserSession(event, { userId: user.id, sessionEpoch: epoch });
  setResponseHeader(event, 'cache-control', 'no-store');
  await recordAuditEvent(db, requestAuditActor(event, user), {
    action: 'auth.two-factor-enabled',
    subject: { type: 'user', id: user.id, name: user.username },
  });
  return { recoveryCodes };
});

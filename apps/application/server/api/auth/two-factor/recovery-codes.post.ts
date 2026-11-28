import { z } from 'zod';
import { getDatabase } from '../../../database';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { requestAuditActor } from '../../../utils/audit';
import { requireSessionAuth } from '../../../utils/auth';
import { checkCodeWithinLimits, regenerateRecoveryCodes, twoFactorStatus } from '../../../utils/two-factor';

defineRouteMeta({
  openAPI: {
    tags: ['Auth'],
    summary: 'Make new recovery codes',
    description:
      'Replaces the signed-in person’s recovery codes with ten new ones, returned this once, once `code` is a current authenticator code or one of the old recovery codes. Answers 400 `WRONG_CODE` for a wrong code, 409 while two-factor is off, and 429 after ten wrong codes in fifteen minutes. Refuses an API key (403).',
    'x-required-permission': 'signed-in',
  },
});

const bodySchema = z.object({ code: z.string().min(1).max(64) });

export default eventHandler(async (event) => {
  const user = await requireSessionAuth(event);
  const parsed = bodySchema.safeParse(await readBody(event));
  if (!parsed.success) {
    throw apiError({ statusCode: 400, message: 'Invalid request body', data: parsed.error.issues });
  }
  const db = await getDatabase();
  if (!(await twoFactorStatus(db, user.id)).enabled) {
    throw apiError({ statusCode: 409, message: 'Two-factor sign-in is off.' });
  }
  if (!(await checkCodeWithinLimits(event, db, user.id, parsed.data.code))) {
    throw apiError({ statusCode: 400, errorCode: 'WRONG_CODE', message: 'That code is not right.' });
  }
  const recoveryCodes = await regenerateRecoveryCodes(db, user.id);
  setResponseHeader(event, 'cache-control', 'no-store');
  await recordAuditEvent(db, requestAuditActor(event, user), {
    action: 'auth.recovery-codes-generated',
    subject: { type: 'user', id: user.id, name: user.username },
  });
  return { recoveryCodes };
});

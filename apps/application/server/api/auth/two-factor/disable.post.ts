import { z } from 'zod';
import { getDatabase } from '../../../database';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { requestAuditActor } from '../../../utils/audit';
import { requireSessionAuth } from '../../../utils/auth';
import { checkCodeWithinLimits, removeTwoFactor, twoFactorStatus } from '../../../utils/two-factor';
import { isTwoFactorRequiredOf } from '../../../utils/two-factor-requirement';

defineRouteMeta({
  openAPI: {
    tags: ['Auth'],
    summary: 'Turn two-factor sign-in off',
    description:
      'Turns two-factor sign-in off for the signed-in person once `code` is a current authenticator code or one of their recovery codes, and forgets every browser trusted for them. Answers 400 `WRONG_CODE` for a wrong code, 409 while it is off or while the instance requires it of them, and 429 after ten wrong codes in fifteen minutes. Refuses an API key (403).',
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
  if (await isTwoFactorRequiredOf(db, user)) {
    throw apiError({ statusCode: 409, message: 'This instance requires two-factor sign-in of you, so it stays on.' });
  }
  if (!(await checkCodeWithinLimits(event, db, user.id, parsed.data.code))) {
    throw apiError({ statusCode: 400, errorCode: 'WRONG_CODE', message: 'That code is not right.' });
  }
  await removeTwoFactor(db, user.id);
  await recordAuditEvent(db, requestAuditActor(event, user), {
    action: 'auth.two-factor-disabled',
    subject: { type: 'user', id: user.id, name: user.username },
  });
  return { success: true };
});

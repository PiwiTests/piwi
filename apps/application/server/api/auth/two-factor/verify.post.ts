import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { getDatabase } from '../../../database';
import { users } from '../../../database/schema';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { auditClientIp } from '../../../utils/audit';
import {
  authUserView,
  clearPendingSignIn,
  getPendingSignIn,
  isAuthEnabled,
  setTrustedBrowser,
  setUserSession,
} from '../../../utils/auth';
import { checkCodeWithinLimits, currentTrustId, twoFactorStatus } from '../../../utils/two-factor';

defineRouteMeta({
  openAPI: {
    tags: ['Auth'],
    summary: 'Finish a sign-in with its two-factor code',
    description:
      'Takes the second step of a sign-in whose first step (`POST /api/auth/login`, or a GitHub or Google sign-in) answered that a code is needed: `code` is the six digits the authenticator app shows, or one of the recovery codes, which works once. It creates the session and returns the user as `GET /api/auth/me` does. With `remember: true`, this browser skips the code for the account for 30 days, until its password changes or its two-factor is turned off or reset. Answers 401 `TWO_FACTOR_EXPIRED` once the five minutes after the first step have passed (sign in again), 401 `WRONG_CODE` for a wrong code, and 429 after ten wrong codes for the account in fifteen minutes.',
    security: [],
  },
});

const bodySchema = z.object({
  code: z.string().min(1).max(64),
  remember: z.boolean().optional(),
});

export default eventHandler(async (event) => {
  if (!isAuthEnabled(event)) {
    throw apiError({ statusCode: 400, message: 'Authentication is not enabled' });
  }
  const parsed = bodySchema.safeParse(await readBody(event));
  if (!parsed.success) {
    throw apiError({ statusCode: 400, message: 'Invalid request body', data: parsed.error.issues });
  }

  const expired = () => {
    clearPendingSignIn(event);
    return apiError({
      statusCode: 401,
      errorCode: 'TWO_FACTOR_EXPIRED',
      message: 'This sign-in expired. Sign in again.',
    });
  };
  const pending = await getPendingSignIn(event);
  if (!pending) throw expired();
  const db = await getDatabase();
  const [user] = await db.select().from(users).where(eq(users.id, pending.userId));
  // A password change, a sign-out everywhere, a deleted account or two-factor turned off since the first step ends
  // the sign-in: signing in again opens the session the first step now opens.
  if (!user || (user.sessionEpoch ?? 0) !== pending.sessionEpoch) throw expired();
  if (!(await twoFactorStatus(db, user.id)).enabled) throw expired();

  const checked = await checkCodeWithinLimits(event, db, user.id, parsed.data.code);
  if (!checked) {
    await recordAuditEvent(
      db,
      { kind: 'anonymous', ip: auditClientIp(event) },
      {
        action: 'auth.sign-in-failed',
        subject: { type: 'user', id: user.id, name: user.username },
        details: { method: pending.method, reason: 'wrong-code' },
      },
    );
    throw apiError({ statusCode: 401, errorCode: 'WRONG_CODE', message: 'That code is not right.' });
  }

  clearPendingSignIn(event);
  await setUserSession(event, { userId: user.id, sessionEpoch: user.sessionEpoch });
  if (parsed.data.remember) {
    const trustId = await currentTrustId(db, user.id);
    if (trustId) await setTrustedBrowser(event, { userId: user.id, trustId });
  }
  await recordAuditEvent(
    db,
    { kind: 'user', userId: user.id, name: user.username, ip: auditClientIp(event) },
    {
      action: 'auth.sign-in',
      subject: { type: 'user', id: user.id, name: user.username },
      details: {
        method: pending.method,
        secondFactor: checked.factor,
        ...(parsed.data.remember ? { trustedBrowser: true } : {}),
        ...(checked.factor === 'recovery-code' ? { recoveryCodesLeft: checked.recoveryCodesLeft } : {}),
      },
    },
  );
  return { success: true, user: await authUserView(db, user) };
});

import { getDatabase } from '../../database';
import { authUserView, findLoginAccount, verifyUser, isAuthEnabled } from '../../utils/auth';
import { finishFirstStep } from '../../utils/two-factor';
import { isTwoFactorRequiredOf } from '../../utils/two-factor-requirement';
import { rateLimitClientIp, releaseRateLimit, resetRateLimit, takeRateLimitSlots } from '../../utils/rate-limit';
import { LOGIN_IDENTIFIER_MAX_LENGTH } from '#shared/project-access';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { auditClientIp } from '../../utils/audit';
import { z } from 'zod';

const WINDOW_MS = 15 * 60 * 1000;

defineRouteMeta({
  openAPI: {
    tags: ['Auth'],
    summary: 'Login',
    description:
      "Authenticates a user with a password and creates a session. `username` takes the account's username or its email address, letter case ignored for the email; a username wins over another account's email. Returns the user as `GET /api/auth/me` does. For an account with two-factor sign-in on, it creates no session, unless this browser is trusted for the account: it answers `{ success: true, twoFactor: true }`, and `POST /api/auth/two-factor/verify` takes the code within five minutes. `twoFactorSetupRequired` is true for a person the instance requires to turn two-factor on who has not: their session serves only turning it on and signing out until they do.",
    security: [],
  },
});

// Text longer than any username or email address is refused before it names a rate-limit key.
const loginSchema = z.object({
  username: z.string().min(1).max(LOGIN_IDENTIFIER_MAX_LENGTH),
  password: z.string().min(1),
});

export default eventHandler(async (event) => {
  if (!isAuthEnabled(event)) {
    throw apiError({
      statusCode: 400,
      message: 'Authentication is not enabled',
    });
  }

  const body = await readBody(event);
  const validation = loginSchema.safeParse(body);

  if (!validation.success) {
    throw apiError({
      statusCode: 400,
      message: 'Invalid request body',
      data: validation.error.issues,
    });
  }

  const { username, password } = validation.data;

  const address = rateLimitClientIp(event);
  const db = await getDatabase();
  const found = await findLoginAccount(db, username);
  // An account is counted by its id, whichever of its names was typed; text that
  // names no account is counted by itself, lowercased, under its own prefix.
  const [kind, name] = found ? ['account', String(found.id)] : ['name', username.toLowerCase()];
  const ipKey = `login:ip:${address}`;
  // An address never holds an `@`, so the last one splits this key unambiguously.
  const accountAddressKey = `login:${kind}-ip:${name}@${address}`;
  const accountKey = `login:${kind}:${name}`;
  // Throttle failed attempts so credentials can't be brute-forced online: per
  // source, per account from one source, and a ceiling per account across every
  // source, so failures from elsewhere never lock the owner out below it. Every
  // attempt takes its slots before the password is checked, so attempts sent
  // together count as well; a refused attempt gives back the slots it took.
  const taken = takeRateLimitSlots(
    event,
    [
      [ipKey, 20],
      [accountAddressKey, 5],
      [accountKey, 50],
    ],
    WINDOW_MS,
    'Too many failed attempts. Please wait before trying again.',
  );

  // A check that throws (a busy server's 503) found no wrong password, so it gives its slots back.
  const user = await verifyUser(event, found, password).catch((error: unknown) => {
    for (const slot of taken) releaseRateLimit(slot);
    throw error;
  });
  if (!user) {
    // A failed sign-in names the account the text typed reached, and never keeps the text itself.
    await recordAuditEvent(
      db,
      { kind: 'anonymous', ip: auditClientIp(event) },
      {
        action: 'auth.sign-in-failed',
        subject: found ? { type: 'user', id: found.id, name: found.username } : undefined,
        details: {
          method: 'password',
          reason: !found ? 'unknown-account' : found.password ? 'wrong-password' : 'no-password',
        },
      },
    );
    throw apiError({
      statusCode: 401,
      message: 'Invalid username or password',
    });
  }

  // A valid login does not count: it gives back its slots and clears the
  // account's failures from this source.
  releaseRateLimit(ipKey);
  releaseRateLimit(accountKey);
  resetRateLimit(accountAddressKey);

  const step = await finishFirstStep(event, db, user, 'password');
  if (step === 'code-needed') return { success: true, twoFactor: true as const };
  await recordAuditEvent(
    db,
    { kind: 'user', userId: user.id, name: user.username, ip: auditClientIp(event) },
    {
      action: 'auth.sign-in',
      subject: { type: 'user', id: user.id, name: user.username },
      details: { method: 'password', ...(step === 'trusted-browser' ? { secondFactor: step } : {}) },
    },
  );

  return {
    success: true,
    user: await authUserView(db, user),
    // Only a person without two-factor reaches here without a code.
    twoFactorSetupRequired: step === 'signed-in' && (await isTwoFactorRequiredOf(db, user)),
  };
});

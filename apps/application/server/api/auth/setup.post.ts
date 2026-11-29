import { accountEmailSchema } from '#shared/account-email';
import { findUserByEmail } from '#shared/handlers/users';
import { InstanceRole } from '#shared/permissions';
import { USERNAME_MAX_LENGTH } from '#shared/project-access';
import {
  createUser,
  isAuthEnabled,
  needsInitialSetup,
  claimInitialSetup,
  releaseInitialSetup,
  completeInitialSetup,
  setupTokenMatches,
  usernameTaken,
} from '../../utils/auth';
import { getDatabase } from '../../database';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { auditClientIp } from '../../utils/audit';
import { isUniqueViolation } from '../../utils/db-errors';
import { checkRateLimit, rateLimitClientIp, rateLimitedError, releaseRateLimit } from '../../utils/rate-limit';
import { z } from 'zod';

defineRouteMeta({
  openAPI: {
    tags: ['Auth'],
    summary: 'Initial setup',
    description:
      'Creates the first administrator user. Only available while no administrator exists (a new instance, or one where only members signed in through OAuth). Accepts username, password, and an optional name and email in the request body. With an email, the administrator can reset a forgotten password; an email another account holds answers 409 `EMAIL_TAKEN`. When `PIWI_SETUP_TOKEN` is set, the body must also carry it as `setupToken` (403 otherwise).',
    security: [],
  },
});

const emailTaken = () =>
  apiError({
    statusCode: 409,
    errorCode: 'EMAIL_TAKEN',
    message: 'An account already uses this email address. Choose another one.',
  });

const createAdminSchema = z.object({
  username: z.string().min(3).max(USERNAME_MAX_LENGTH),
  password: z.string().min(8),
  name: z.string().optional(),
  // An empty or null email is no email, as a script that always sends the key means it.
  email: z.preprocess(
    (value) => (value === null || (typeof value === 'string' && !value.trim()) ? undefined : value),
    accountEmailSchema.optional(),
  ),
  setupToken: z.string().optional(),
});

export default eventHandler(async (event) => {
  if (!isAuthEnabled(event)) {
    throw apiError({
      statusCode: 400,
      message: 'Authentication is not enabled',
    });
  }

  const rateKey = `setup:${rateLimitClientIp(event)}`;
  if (!checkRateLimit(rateKey, 5, 15 * 60 * 1000)) {
    throw rateLimitedError(event, [rateKey]);
  }

  const body = await readBody(event);
  const validation = createAdminSchema.safeParse(body);

  if (!validation.success) {
    throw apiError({
      statusCode: 400,
      message: 'Invalid request body',
      data: validation.error.issues,
    });
  }

  const { username, password, name, email, setupToken } = validation.data;

  // Checked once the body has arrived, so a request that took long to send it
  // sees an administrator another setup created meanwhile.
  if (!(await needsInitialSetup())) {
    throw apiError({
      statusCode: 400,
      message: 'An administrator already exists. This endpoint is only for initial setup.',
    });
  }

  if (!setupTokenMatches(setupToken)) {
    throw apiError({
      statusCode: 403,
      message: 'The setup token is missing or wrong. It is the value of PIWI_SETUP_TOKEN on the server.',
    });
  }
  // Members who signed in through OAuth may already hold usernames.
  if (await usernameTaken(username)) {
    throw apiError({ statusCode: 409, message: 'An account already uses this username. Choose another one.' });
  }
  if (email && (await findUserByEmail(await getDatabase(), email))) throw emailTaken();

  // Two concurrent setup requests can both pass the needsInitialSetup() check
  // above. claimInitialSetup() lets exactly one of them create the
  // administrator, and none once an administrator exists; the rest are rejected.
  if (!(await claimInitialSetup())) {
    throw apiError({
      statusCode: 400,
      message: 'An administrator already exists. This endpoint is only for initial setup.',
    });
  }

  try {
    const user = await createUser(event, username, password, InstanceRole.ADMINISTRATOR, name, email);
    await completeInitialSetup();
    await recordAuditEvent(
      await getDatabase(),
      { kind: 'anonymous', ip: auditClientIp(event) },
      { action: 'auth.setup', subject: { type: 'user', id: user.id, name: user.username } },
    );

    return {
      success: true,
      user: {
        id: user.id,
        username: user.username,
        role: user.role as InstanceRole,
        name: user.name,
        email: user.email,
      },
    };
  } catch (err) {
    // Roll back the claim so a transient failure (a busy server's 503) doesn't permanently lock setup, and give
    // back the request's rate-limit slot.
    releaseRateLimit(rateKey);
    await releaseInitialSetup();
    // An account a provider sign-in made meanwhile with the same address.
    if (email && isUniqueViolation(err) && (await findUserByEmail(await getDatabase(), email))) throw emailTaken();
    throw err;
  }
});

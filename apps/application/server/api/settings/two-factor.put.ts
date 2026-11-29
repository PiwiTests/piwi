import { z } from 'zod';
import { getDatabase } from '../../database';
import { settingsChangedEvent } from '#shared/audit-events';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { TWO_FACTOR_REQUIREMENTS } from '#shared/two-factor-requirement';
import { requestAuditActor } from '../../utils/audit';
import { requireAuth } from '../../utils/auth';
import { canEncryptSecrets } from '../../utils/crypto';
import { resolveTwoFactorRequirement, saveTwoFactorRequirement } from '../../utils/two-factor-requirement';

defineRouteMeta({
  openAPI: {
    tags: ['Settings'],
    summary: 'Save the two-factor requirement',
    description:
      'Sets who the instance requires to sign in with two-factor: `optional` (nobody), `administrators` or `everyone`. A person it names who has not turned two-factor on is then served only turning it on and signing out, until they do; their API keys keep working. Answers 409 while `PIWI_AUTH_TWO_FACTOR` pins it, and 409 `SECRET_KEY_NOT_CONFIGURED` for a requirement while `PIWI_SECRET_KEY` is unset, since nobody could turn two-factor on. Requires `users:manage` (administrators only).',
    'x-required-permission': 'users:manage',
  },
});

const bodySchema = z.object({ requirement: z.enum(TWO_FACTOR_REQUIREMENTS) });

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const parsed = bodySchema.safeParse(await readBody(event));
  if (!parsed.success) {
    throw apiError({ statusCode: 400, message: 'Invalid request body', data: parsed.error.issues });
  }
  const { requirement } = parsed.data;
  const db = await getDatabase();
  const before = await resolveTwoFactorRequirement(db);
  if (before.envManaged) {
    throw apiError({
      statusCode: 409,
      message: 'PIWI_AUTH_TWO_FACTOR sets the two-factor requirement on this server.',
    });
  }
  if (requirement !== 'optional' && !canEncryptSecrets()) {
    throw apiError({
      statusCode: 409,
      errorCode: 'SECRET_KEY_NOT_CONFIGURED',
      message:
        'Two-factor sign-in needs PIWI_SECRET_KEY set on the server, which keeps the authenticator keys encrypted: without it, nobody could turn it on.',
    });
  }
  await saveTwoFactorRequirement(db, requirement);
  const changed = settingsChangedEvent('two-factor', { requirement: before.requirement }, { requirement });
  if (changed) await recordAuditEvent(db, requestAuditActor(event, user), changed);
  return { requirement, envManaged: false, canStoreSecrets: canEncryptSecrets() };
});

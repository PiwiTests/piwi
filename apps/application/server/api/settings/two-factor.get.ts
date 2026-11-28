import { getDatabase } from '../../database';
import { requireAuth } from '../../utils/auth';
import { canEncryptSecrets } from '../../utils/crypto';
import { resolveTwoFactorRequirement } from '../../utils/two-factor-requirement';

defineRouteMeta({
  openAPI: {
    tags: ['Settings'],
    summary: 'Get the two-factor requirement',
    description:
      'Who the instance requires to sign in with two-factor: `optional` (nobody), `administrators` or `everyone`. `envManaged` is true when `PIWI_AUTH_TWO_FACTOR` pins it. `canStoreSecrets` is false while `PIWI_SECRET_KEY` is unset, in which case it cannot be required. Requires `users:manage` (administrators only).',
    'x-required-permission': 'users:manage',
  },
});

export default eventHandler(async (event) => {
  await requireAuth(event);
  return { ...(await resolveTwoFactorRequirement(await getDatabase())), canStoreSecrets: canEncryptSecrets() };
});

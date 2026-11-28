import { getDatabase } from '../../../database';
import { requireSessionAuth } from '../../../utils/auth';
import { canEncryptSecrets } from '../../../utils/crypto';
import { twoFactorStatus } from '../../../utils/two-factor';

defineRouteMeta({
  openAPI: {
    tags: ['Auth'],
    summary: 'Read my two-factor sign-in',
    description:
      'Whether two-factor sign-in is on for the signed-in person, and how many of their recovery codes are left. `canStoreSecrets` is false while `PIWI_SECRET_KEY` is unset, in which case it cannot be turned on. Refuses an API key (403).',
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  const user = await requireSessionAuth(event);
  return { ...(await twoFactorStatus(await getDatabase(), user.id)), canStoreSecrets: canEncryptSecrets() };
});

import { getDatabase } from '../../../database';
import { requireSessionAuth } from '../../../utils/auth';
import { canEncryptSecrets } from '../../../utils/crypto';
import { twoFactorStatus } from '../../../utils/two-factor';
import { isTwoFactorRequiredOf } from '../../../utils/two-factor-requirement';

defineRouteMeta({
  openAPI: {
    tags: ['Auth'],
    summary: 'Read my two-factor sign-in',
    description:
      'Whether two-factor sign-in is on for the signed-in person, and how many of their recovery codes are left. `required` is true when the instance requires it of them, in which case it cannot be turned off. `canStoreSecrets` is false while `PIWI_SECRET_KEY` is unset, in which case it cannot be turned on. Answers a person who must turn it on before they have. Refuses an API key (403).',
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  const user = await requireSessionAuth(event, undefined, { beforeTwoFactorSetup: true });
  const db = await getDatabase();
  return {
    ...(await twoFactorStatus(db, user.id)),
    required: await isTwoFactorRequiredOf(db, user),
    canStoreSecrets: canEncryptSecrets(),
  };
});

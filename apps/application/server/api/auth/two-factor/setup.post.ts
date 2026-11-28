import { getDatabase } from '../../../database';
import { requireSessionAuth } from '../../../utils/auth';
import { publicBaseUrl } from '../../../utils/public-base-url';
import { beginTwoFactorSetup } from '../../../utils/two-factor';

defineRouteMeta({
  openAPI: {
    tags: ['Auth'],
    summary: 'Start turning two-factor sign-in on',
    description:
      'Makes a new authenticator secret for the signed-in person and returns it with the `otpauth://` address an authenticator app reads from a QR code. Nothing changes at sign-in until `POST /api/auth/two-factor/enable` takes a code from it; starting again replaces it. Answers 409 when two-factor is already on, and 409 `SECRET_KEY_NOT_CONFIGURED` while `PIWI_SECRET_KEY` is unset. Answers a person the instance requires to turn it on, before they have. Refuses an API key (403).',
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  // Serves a person the instance requires to turn it on, before they have.
  const user = await requireSessionAuth(event, undefined, { beforeTwoFactorSetup: true });
  const setup = await beginTwoFactorSetup(await getDatabase(), user, new URL(publicBaseUrl(event)).host);
  setResponseHeader(event, 'cache-control', 'no-store');
  return setup;
});

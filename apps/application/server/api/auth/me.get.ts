import { getDatabase } from '../../database';
import { authUserView, isAuthEnabled, readSession } from '../../utils/auth';
import { mustTurnOnTwoFactor } from '../../utils/two-factor-requirement';

defineRouteMeta({
  openAPI: {
    tags: ['Auth'],
    summary: 'Get current user',
    description:
      'Returns the currently authenticated user details, with their access (instance role and the project roles they hold, own and through groups), or unauthenticated status. `twoFactorSetupRequired` is true for a person the instance requires to turn two-factor sign-in on who has not: until they do, their session serves only turning it on and signing out.',
    security: [],
  },
});

export default eventHandler(async (event) => {
  if (!isAuthEnabled(event)) {
    return {
      authenticated: false,
      user: null,
    };
  }

  const session = await readSession(event);

  if (!session) {
    return {
      authenticated: false,
      user: null,
    };
  }

  const db = await getDatabase();
  return {
    authenticated: true,
    user: await authUserView(db, session.user),
    twoFactorSetupRequired: await mustTurnOnTwoFactor(db, session),
  };
});

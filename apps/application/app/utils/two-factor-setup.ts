/** The page a person the instance requires two-factor of is sent to until it is on: their session serves nothing else. */
export const TWO_FACTOR_SETUP_PATH = '/two-factor-setup';

/** Sends a person whose session must turn two-factor on first to the setup, which brings them back here after. */
export function goToTwoFactorSetup() {
  const { authState } = useAuth();
  authState.value = { ...authState.value, twoFactorSetupRequired: true };
  return navigateTo({ path: TWO_FACTOR_SETUP_PATH, query: { redirect: useRoute().fullPath } });
}

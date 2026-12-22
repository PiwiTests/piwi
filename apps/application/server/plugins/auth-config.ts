import { DEFAULT_INSECURE_SECRET, canEncryptSecrets } from '../utils/crypto';
import { envTwoFactorRequirement } from '../utils/two-factor-requirement';

/** The shortest session secret the cookie sealing accepts (iron's minimum password length). */
const MIN_AUTH_SECRET_LENGTH = 32;

/** The spellings of `PIWI_AUTH_ENABLED` that leave sign-in off. */
const AUTH_OFF = new Set(['', 'false', '0', 'no', 'off']);

/**
 * Why `PIWI_AUTH_ENABLED` cannot be read, or null. Only `true` turns sign-in on, so any other value that does not
 * plainly turn it off (`1`, `yes`, `TRUE`, a quoted `"true"`) is refused instead of serving everyone without sign-in.
 */
export function authEnabledProblem(value: string | undefined): string | null {
  if (value === undefined || value === 'true' || AUTH_OFF.has(value.trim().toLowerCase())) return null;
  return (
    `PIWI_AUTH_ENABLED is set to ${JSON.stringify(value)}, which does not turn sign-in on. ` +
    'Set it to exactly true to require sign-in, or to false to run without it.'
  );
}

// Fail closed at startup when authentication is enabled without a secure secret, or with a two-factor requirement
// nobody could meet.
//
// An enabled dashboard whose session secret is missing or the built-in default
// has forgeable administrator sessions, so the server refuses to start rather
// than serve it; one shorter than the cookie sealing accepts would fail every
// sign-in. `PIWI_AUTH_*` from the runtime environment is authoritative: on the
// published image the config is baked at build time (with the variables unset),
// and server-side enforcement in `utils/auth.ts` reads the same env.
export default defineNitroPlugin(() => {
  const config = useRuntimeConfig();
  const problem = authEnabledProblem(process.env.PIWI_AUTH_ENABLED);
  if (problem) throw new Error(problem);
  // A two-factor requirement it cannot read is refused, with sign-in on or off.
  const requirement = envTwoFactorRequirement();
  const authEnabled = process.env.PIWI_AUTH_ENABLED === 'true' || String(config.authEnabled) === 'true';
  if (!authEnabled) return;

  const generate =
    "Generate a strong value with node -e \"console.log(require('node:crypto').randomBytes(32).toString('hex'))\" " +
    'and set PIWI_AUTH_SECRET before starting the server.';
  const secret = process.env.PIWI_AUTH_SECRET || config.authSecret;
  if (!secret || secret === DEFAULT_INSECURE_SECRET) {
    throw new Error(
      'Authentication is enabled but PIWI_AUTH_SECRET is missing or set to the built-in default. ' + generate,
    );
  }
  if (secret.length < MIN_AUTH_SECRET_LENGTH) {
    throw new Error(
      `Authentication is enabled but PIWI_AUTH_SECRET is shorter than ${MIN_AUTH_SECRET_LENGTH} characters: ` +
        `the session cookie needs at least ${MIN_AUTH_SECRET_LENGTH}. ` +
        generate,
    );
  }

  // A two-factor requirement nobody could meet locks everyone it names out: refuse one while authenticator keys
  // cannot be stored.
  if (requirement && requirement !== 'optional' && !canEncryptSecrets()) {
    throw new Error(
      `PIWI_AUTH_TWO_FACTOR=${requirement} requires two-factor sign-in, which needs PIWI_SECRET_KEY to keep the authenticator keys encrypted. Set PIWI_SECRET_KEY, or unset PIWI_AUTH_TWO_FACTOR.`,
    );
  }
});

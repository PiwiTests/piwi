import { afterEach, describe, expect, test, vi } from 'vitest';
import { DEFAULT_INSECURE_SECRET } from '../../server/utils/crypto';

/**
 * The startup check of the session secret: with authentication on, the server
 * refuses to start without one, with the built-in default, or with one shorter
 * than the 32 characters the session cookie's sealing needs. And of the
 * two-factor requirement: a value it cannot read, or one that requires
 * two-factor while authenticator keys cannot be stored. And of the sign-in
 * switch itself: a value that neither turns it on nor plainly off.
 */

vi.stubGlobal('defineNitroPlugin', (plugin: unknown) => plugin);
vi.stubGlobal('useRuntimeConfig', () => ({ authEnabled: false, authSecret: DEFAULT_INSECURE_SECRET }));

const plugin = (await import('../../server/plugins/auth-config')).default as unknown as () => void;

afterEach(() => vi.unstubAllEnvs());

describe('auth secret startup check', () => {
  test('passes with authentication off, whatever the secret', () => {
    vi.stubEnv('PIWI_AUTH_ENABLED', '');
    vi.stubEnv('PIWI_AUTH_SECRET', 'short');
    expect(plugin).not.toThrow();
  });

  test('refuses a missing or built-in secret', () => {
    vi.stubEnv('PIWI_AUTH_ENABLED', 'true');
    vi.stubEnv('PIWI_AUTH_SECRET', '');
    expect(plugin).toThrow(/PIWI_AUTH_SECRET is missing or set to the built-in default/);
  });

  test('refuses a secret shorter than 32 characters, naming the variable and the minimum', () => {
    vi.stubEnv('PIWI_AUTH_ENABLED', 'true');
    vi.stubEnv('PIWI_AUTH_SECRET', 'x'.repeat(31));
    expect(plugin).toThrow(/PIWI_AUTH_SECRET is shorter than 32 characters/);
  });

  test('accepts a secret of 32 characters', () => {
    vi.stubEnv('PIWI_AUTH_ENABLED', 'true');
    vi.stubEnv('PIWI_AUTH_SECRET', 'x'.repeat(32));
    expect(plugin).not.toThrow();
  });
});

describe('sign-in switch startup check', () => {
  test.each(['1', 'yes', 'on', 'TRUE', 'True', ' true', 'true ', '"true"', 'enabled', 'treu'])(
    'refuses %j, which does not turn sign-in on',
    (value) => {
      vi.stubEnv('PIWI_AUTH_ENABLED', value);
      vi.stubEnv('PIWI_AUTH_SECRET', 'x'.repeat(32));
      expect(plugin).toThrow(/PIWI_AUTH_ENABLED is set to .* Set it to exactly true/);
    },
  );

  test.each(['', 'false', 'FALSE', '0', 'no', 'off'])('takes %j as sign-in off', (value) => {
    vi.stubEnv('PIWI_AUTH_ENABLED', value);
    expect(plugin).not.toThrow();
  });
});

describe('two-factor requirement startup check', () => {
  const signedIn = () => {
    vi.stubEnv('PIWI_AUTH_ENABLED', 'true');
    vi.stubEnv('PIWI_AUTH_SECRET', 'x'.repeat(32));
  };

  test('refuses a value it cannot read', () => {
    signedIn();
    vi.stubEnv('PIWI_SECRET_KEY', 'a-test-key-for-two-factor-secrets');
    vi.stubEnv('PIWI_AUTH_TWO_FACTOR', 'admins');
    expect(plugin).toThrow(/PIWI_AUTH_TWO_FACTOR must be one of optional, administrators, everyone/);
  });

  test('refuses a requirement while PIWI_SECRET_KEY is unset, and takes optional', () => {
    signedIn();
    vi.stubEnv('PIWI_SECRET_KEY', '');
    vi.stubEnv('PIWI_AUTH_TWO_FACTOR', 'everyone');
    expect(plugin).toThrow(/needs PIWI_SECRET_KEY/);
    vi.stubEnv('PIWI_AUTH_TWO_FACTOR', 'optional');
    expect(plugin).not.toThrow();
  });

  test('accepts a requirement once PIWI_SECRET_KEY is set', () => {
    signedIn();
    vi.stubEnv('PIWI_SECRET_KEY', 'a-test-key-for-two-factor-secrets');
    vi.stubEnv('PIWI_AUTH_TWO_FACTOR', 'administrators');
    expect(plugin).not.toThrow();
  });
});

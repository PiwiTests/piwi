import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { openTempDb, type TempDb } from './temp-db';
import { InstanceRole } from '#shared/permissions';
import { requirementCovers } from '#shared/two-factor-requirement';

// Who an instance requires to sign in with two-factor: the rule, the variable that pins it, the setting of Settings →
// Users, and whether a signed-in person must turn it on first.

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set, so clear it before the modules under
// test load.
delete process.env.PIWI_DATABASE_URL;

const {
  envTwoFactorRequirement,
  isTwoFactorRequiredOf,
  mustTurnOnTwoFactor,
  resolveTwoFactorRequirement,
  saveTwoFactorRequirement,
} = await import('../../server/utils/two-factor-requirement');

const admin = { role: InstanceRole.ADMINISTRATOR };
const member = { role: InstanceRole.MEMBER };

describe('the requirement’s rule', () => {
  test('names administrators, everyone, or nobody', () => {
    expect(requirementCovers('optional', InstanceRole.ADMINISTRATOR)).toBe(false);
    expect(requirementCovers('administrators', InstanceRole.ADMINISTRATOR)).toBe(true);
    expect(requirementCovers('administrators', InstanceRole.MEMBER)).toBe(false);
    expect(requirementCovers('everyone', InstanceRole.MEMBER)).toBe(true);
  });
});

describe('PIWI_AUTH_TWO_FACTOR', () => {
  afterEach(() => vi.unstubAllEnvs());

  test('pins nothing unset, and reads each value', () => {
    vi.stubEnv('PIWI_AUTH_TWO_FACTOR', '');
    expect(envTwoFactorRequirement()).toBeNull();
    for (const value of ['optional', 'administrators', 'everyone'] as const) {
      vi.stubEnv('PIWI_AUTH_TWO_FACTOR', ` ${value} `);
      expect(envTwoFactorRequirement()).toBe(value);
    }
  });

  test('throws on any other value', () => {
    vi.stubEnv('PIWI_AUTH_TWO_FACTOR', 'Everyone');
    expect(() => envTwoFactorRequirement()).toThrow(/must be one of optional, administrators, everyone/);
  });
});

describe('the requirement of an instance', () => {
  let db: TempDb;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ db, close } = await openTempDb());
    vi.stubEnv('PIWI_AUTH_TWO_FACTOR', '');
    // A new database: saving forgets what the last one held.
    await saveTwoFactorRequirement(db, 'optional');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await close();
  });

  test('is optional until Settings → Users saves one, which applies at once', async () => {
    expect(await resolveTwoFactorRequirement(db)).toEqual({ requirement: 'optional', envManaged: false });
    expect(await isTwoFactorRequiredOf(db, admin)).toBe(false);

    await saveTwoFactorRequirement(db, 'administrators');
    expect(await resolveTwoFactorRequirement(db)).toEqual({ requirement: 'administrators', envManaged: false });
    expect(await isTwoFactorRequiredOf(db, admin)).toBe(true);
    expect(await isTwoFactorRequiredOf(db, member)).toBe(false);
  });

  test('is pinned by PIWI_AUTH_TWO_FACTOR over the saved one', async () => {
    await saveTwoFactorRequirement(db, 'administrators');
    vi.stubEnv('PIWI_AUTH_TWO_FACTOR', 'everyone');
    expect(await resolveTwoFactorRequirement(db)).toEqual({ requirement: 'everyone', envManaged: true });
    expect(await isTwoFactorRequiredOf(db, member)).toBe(true);
  });

  test('sends to the setup only a person it names who has two-factor off', async () => {
    await saveTwoFactorRequirement(db, 'administrators');
    expect(await mustTurnOnTwoFactor(db, { user: admin, twoFactorOn: false })).toBe(true);
    expect(await mustTurnOnTwoFactor(db, { user: admin, twoFactorOn: true })).toBe(false);
    expect(await mustTurnOnTwoFactor(db, { user: member, twoFactorOn: false })).toBe(false);

    await saveTwoFactorRequirement(db, 'everyone');
    expect(await mustTurnOnTwoFactor(db, { user: member, twoFactorOn: false })).toBe(true);
  });
});

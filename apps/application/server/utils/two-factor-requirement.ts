/**
 * The instance's two-factor requirement: who must sign in with two-factor (`#shared/two-factor-requirement`), and
 * whether a signed-in person must turn it on before their session serves anything else.
 */
import {
  TWO_FACTOR_REQUIREMENT_KEY,
  TWO_FACTOR_REQUIREMENTS,
  isTwoFactorRequirement,
  requirementCovers,
  type TwoFactorRequirement,
} from '#shared/two-factor-requirement';
import type { DrizzleDB } from '#shared/handlers/db';
import { getAppSetting, setAppSetting } from './app-settings';

/**
 * The requirement `PIWI_AUTH_TWO_FACTOR` pins, or null when it is unset. Throws on any other value, which the server
 * refuses at startup (`server/plugins/auth-config.ts`).
 */
export function envTwoFactorRequirement(): TwoFactorRequirement | null {
  const raw = process.env.PIWI_AUTH_TWO_FACTOR?.trim();
  if (!raw) return null;
  if (!isTwoFactorRequirement(raw)) {
    throw new Error(`PIWI_AUTH_TWO_FACTOR must be one of ${TWO_FACTOR_REQUIREMENTS.join(', ')}, not "${raw}".`);
  }
  return raw;
}

// Every request of a session without two-factor reads the requirement: it is kept here for a few seconds, and forgotten
// when this server saves it.
const CACHE_MS = 10_000;
let cached: { requirement: TwoFactorRequirement; at: number } | null = null;

/** The instance's requirement: `PIWI_AUTH_TWO_FACTOR`, else the one saved in Settings → Users, else `optional`. */
export async function resolveTwoFactorRequirement(
  db: DrizzleDB,
): Promise<{ requirement: TwoFactorRequirement; envManaged: boolean }> {
  const pinned = envTwoFactorRequirement();
  if (pinned) return { requirement: pinned, envManaged: true };
  if (!cached || Date.now() - cached.at > CACHE_MS) {
    const stored = await getAppSetting<unknown>(db, TWO_FACTOR_REQUIREMENT_KEY);
    cached = { requirement: isTwoFactorRequirement(stored) ? stored : 'optional', at: Date.now() };
  }
  return { requirement: cached.requirement, envManaged: false };
}

/** Saves the requirement of Settings → Users. */
export async function saveTwoFactorRequirement(db: DrizzleDB, requirement: TwoFactorRequirement): Promise<void> {
  await setAppSetting(db, TWO_FACTOR_REQUIREMENT_KEY, requirement);
  cached = null;
}

/** Whether the instance requires two-factor of a person, whether or not they have it on. */
export async function isTwoFactorRequiredOf(db: DrizzleDB, person: { role: string }): Promise<boolean> {
  return requirementCovers((await resolveTwoFactorRequirement(db)).requirement, person.role);
}

/**
 * Whether a signed-in person must turn two-factor on before their session serves anything but that and signing out:
 * the instance requires it of them, and they do not have it on.
 */
export async function mustTurnOnTwoFactor(
  db: DrizzleDB,
  session: { user: { role: string }; twoFactorOn: boolean },
): Promise<boolean> {
  return !session.twoFactorOn && (await isTwoFactorRequiredOf(db, session.user));
}

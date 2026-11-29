import { InstanceRole } from './permissions';

/**
 * Who an instance requires to sign in with two-factor: nobody (`optional`), its administrators, or everyone. Set in
 * Settings → Users, or pinned by `PIWI_AUTH_TWO_FACTOR`.
 */
export const TWO_FACTOR_REQUIREMENTS = ['optional', 'administrators', 'everyone'] as const;
export type TwoFactorRequirement = (typeof TWO_FACTOR_REQUIREMENTS)[number];

/** The `app_settings` key of the requirement set in Settings → Users. */
export const TWO_FACTOR_REQUIREMENT_KEY = 'two-factor-requirement';

/** Who the requirement names, as Settings → Users lists the choices. */
export const TWO_FACTOR_REQUIREMENT_LABELS: Record<TwoFactorRequirement, string> = {
  optional: 'Nobody',
  administrators: 'Administrators',
  everyone: 'Everyone',
};

export function isTwoFactorRequirement(value: unknown): value is TwoFactorRequirement {
  return typeof value === 'string' && (TWO_FACTOR_REQUIREMENTS as readonly string[]).includes(value);
}

/** Whether a requirement names a person of this instance role. */
export function requirementCovers(requirement: TwoFactorRequirement, instanceRole: string): boolean {
  return (
    requirement === 'everyone' || (requirement === 'administrators' && instanceRole === InstanceRole.ADMINISTRATOR)
  );
}

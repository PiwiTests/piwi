/**
 * Two-factor sign-in (`user_two_factor`): a person's authenticator secret, sealed with `PIWI_SECRET_KEY`, the hashes of
 * their unused recovery codes, and the `trustId` their trusted browsers name. A sign-in whose first step passed opens
 * its session only once `checkSecondFactor` accepts a code, unless the browser is trusted for the person.
 */
import type { H3Event } from 'h3';
import { and, eq, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { userTwoFactor, type User } from '../database/schema';
import type { DrizzleDB } from '#shared/handlers/db';
import { decryptSecret, encryptSecret, getEncryptionKey } from './crypto';
import { apiError } from './api-error';
import {
  hashRecoveryCode,
  looksLikeRecoveryCode,
  matchTotpCode,
  newRecoveryCodes,
  newTotpSecret,
  otpauthUrl,
} from './totp';
import { getTrustedBrowser, setPendingSignIn, setUserSession } from './auth';
import { rateLimitClientIp, releaseRateLimit, takeRateLimitSlots } from './rate-limit';

type TwoFactorRow = typeof userTwoFactor.$inferSelect;

const newTrustId = () => randomBytes(16).toString('hex');

/** A person's two-factor once it is on (confirmed), or null. */
async function confirmedRow(db: DrizzleDB, userId: number): Promise<TwoFactorRow | null> {
  const [row] = await db
    .select()
    .from(userTwoFactor)
    .where(and(eq(userTwoFactor.userId, userId), isNotNull(userTwoFactor.confirmedAt)));
  return row ?? null;
}

/** Whether a person has two-factor on, and how many recovery codes they have left. */
export async function twoFactorStatus(
  db: DrizzleDB,
  userId: number,
): Promise<{ enabled: boolean; recoveryCodesLeft: number }> {
  const row = await confirmedRow(db, userId);
  return { enabled: Boolean(row), recoveryCodesLeft: row?.recoveryCodes.length ?? 0 };
}

/**
 * Starts turning two-factor on: a new secret, kept sealed until a code from it is typed, and the address the
 * authenticator app reads from the QR code. Answers 409 when it is already on, or when `PIWI_SECRET_KEY` is unset.
 */
export async function beginTwoFactorSetup(
  db: DrizzleDB,
  user: Pick<User, 'id' | 'username'>,
  host: string,
): Promise<{ secret: string; otpauthUrl: string }> {
  if (await confirmedRow(db, user.id)) {
    throw apiError({ statusCode: 409, message: 'Two-factor sign-in is already on: turn it off first.' });
  }
  const secret = newTotpSecret();
  const sealed = encryptSecret(secret, getEncryptionKey());
  const values = { secret: sealed, confirmedAt: null, lastStep: null, recoveryCodes: [], trustId: newTrustId() };
  // A setup replaces another in progress, never two-factor turned on meanwhile.
  const written = await db
    .insert(userTwoFactor)
    .values({ userId: user.id, ...values })
    .onConflictDoUpdate({
      target: userTwoFactor.userId,
      set: { ...values, updatedAt: new Date() },
      setWhere: isNull(userTwoFactor.confirmedAt),
    })
    .returning({ userId: userTwoFactor.userId });
  if (written.length === 0) {
    throw apiError({ statusCode: 409, message: 'Two-factor sign-in is already on: turn it off first.' });
  }
  return { secret, otpauthUrl: otpauthUrl(secret, user.username, host) };
}

const NO_SETUP = 'Start turning two-factor sign-in on again.';

/**
 * Turns two-factor on once a code from the new secret is typed, and answers the recovery codes, shown once; null for
 * a wrong code. Answers 409 when no setup is in progress, or when another request turned it on first.
 */
export async function confirmTwoFactorSetup(db: DrizzleDB, userId: number, code: string): Promise<string[] | null> {
  const [row] = await db
    .select()
    .from(userTwoFactor)
    .where(and(eq(userTwoFactor.userId, userId), isNull(userTwoFactor.confirmedAt)));
  if (!row) throw apiError({ statusCode: 409, message: NO_SETUP });
  let secret: string;
  try {
    secret = decryptSecret(row.secret, getEncryptionKey());
  } catch {
    throw apiError({ statusCode: 409, message: NO_SETUP });
  }
  const step = matchTotpCode(secret, code, null);
  if (step === null) return null;
  const codes = newRecoveryCodes();
  const confirmed = await db
    .update(userTwoFactor)
    .set({
      confirmedAt: new Date(),
      lastStep: step,
      recoveryCodes: codes.map((recoveryCode) => hashRecoveryCode(userId, recoveryCode)),
      trustId: newTrustId(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(userTwoFactor.userId, userId),
        isNull(userTwoFactor.confirmedAt),
        eq(userTwoFactor.updatedAt, row.updatedAt),
      ),
    )
    .returning({ userId: userTwoFactor.userId });
  if (confirmed.length === 0) throw apiError({ statusCode: 409, message: NO_SETUP });
  return codes;
}

/** How a second factor was given: a code from the authenticator app, or a recovery code. */
export type SecondFactor = 'code' | 'recovery-code';

/**
 * Checks a code typed as a person's second factor: a recovery code is used up, and an authenticator code is accepted
 * once. Answers what was given, with the recovery codes left, or null for a wrong code; 409 for an authenticator code
 * while their secret cannot be opened, when a recovery code still works.
 */
export async function checkSecondFactor(
  db: DrizzleDB,
  userId: number,
  typed: string,
): Promise<{ factor: SecondFactor; recoveryCodesLeft: number } | null> {
  const row = await confirmedRow(db, userId);
  if (!row) return null;
  if (looksLikeRecoveryCode(typed)) {
    const hash = hashRecoveryCode(userId, typed);
    if (!row.recoveryCodes.includes(hash)) return null;
    const left = row.recoveryCodes.filter((code) => code !== hash);
    // Only the row as it was read is changed, so a code used twice at once is accepted once.
    const changed = await db
      .update(userTwoFactor)
      .set({ recoveryCodes: left, updatedAt: new Date() })
      .where(and(eq(userTwoFactor.userId, userId), eq(userTwoFactor.updatedAt, row.updatedAt)))
      .returning({ userId: userTwoFactor.userId });
    return changed.length > 0 ? { factor: 'recovery-code', recoveryCodesLeft: left.length } : null;
  }
  let secret: string;
  try {
    secret = decryptSecret(row.secret, getEncryptionKey());
  } catch (error) {
    console.error(
      `[two-factor] The authenticator secret of user ${userId} cannot be opened (was PIWI_SECRET_KEY changed?): only a recovery code signs them in.`,
      error instanceof Error ? error.message : error,
    );
    throw apiError({
      statusCode: 409,
      message:
        'This server cannot check authenticator codes for your account, since its encryption key changed: type one of your recovery codes.',
    });
  }
  const step = matchTotpCode(secret, typed, row.lastStep);
  if (step === null) return null;
  const changed = await db
    .update(userTwoFactor)
    .set({ lastStep: step, updatedAt: new Date() })
    .where(and(eq(userTwoFactor.userId, userId), or(isNull(userTwoFactor.lastStep), lt(userTwoFactor.lastStep, step))))
    .returning({ userId: userTwoFactor.userId });
  return changed.length > 0 ? { factor: 'code', recoveryCodesLeft: row.recoveryCodes.length } : null;
}

/** New recovery codes in place of the old ones, shown once. Answers 409 when two-factor was turned off meanwhile. */
export async function regenerateRecoveryCodes(db: DrizzleDB, userId: number): Promise<string[]> {
  const codes = newRecoveryCodes();
  const written = await db
    .update(userTwoFactor)
    .set({ recoveryCodes: codes.map((code) => hashRecoveryCode(userId, code)), updatedAt: new Date() })
    .where(and(eq(userTwoFactor.userId, userId), isNotNull(userTwoFactor.confirmedAt)))
    .returning({ userId: userTwoFactor.userId });
  if (written.length === 0) throw apiError({ statusCode: 409, message: 'Two-factor sign-in is off.' });
  return codes;
}

/** Turns a person's two-factor off, a setup in progress included. Answers whether it was on. */
export async function removeTwoFactor(db: DrizzleDB, userId: number): Promise<boolean> {
  const removed = await db
    .delete(userTwoFactor)
    .where(eq(userTwoFactor.userId, userId))
    .returning({ confirmedAt: userTwoFactor.confirmedAt });
  return removed.some((row) => row.confirmedAt !== null);
}

/** Forgets every browser a person trusted, as a password change does. */
export async function forgetTrustedBrowsers(db: DrizzleDB, userId: number): Promise<void> {
  await db
    .update(userTwoFactor)
    .set({ trustId: newTrustId(), updatedAt: new Date() })
    .where(eq(userTwoFactor.userId, userId));
}

/** The `trustId` a browser trusted for a person must name, or null when they have no two-factor. */
export async function currentTrustId(db: DrizzleDB, userId: number): Promise<string | null> {
  return (await confirmedRow(db, userId))?.trustId ?? null;
}

/**
 * Ends the first step of a sign-in (a password, or a provider's callback): opens the session at once for a person
 * without two-factor, or on a browser trusted for them, and otherwise keeps the sign-in for its code. Answers which.
 */
export async function finishFirstStep(
  event: H3Event,
  db: DrizzleDB,
  user: Pick<User, 'id' | 'sessionEpoch'>,
  method: string,
): Promise<'signed-in' | 'trusted-browser' | 'code-needed'> {
  const trustId = await currentTrustId(db, user.id);
  if (trustId === null) {
    await setUserSession(event, { userId: user.id, sessionEpoch: user.sessionEpoch });
    return 'signed-in';
  }
  const trusted = await getTrustedBrowser(event);
  if (trusted && trusted.userId === user.id && trusted.trustId === trustId) {
    await setUserSession(event, { userId: user.id, sessionEpoch: user.sessionEpoch });
    return 'trusted-browser';
  }
  await setPendingSignIn(event, { userId: user.id, sessionEpoch: user.sessionEpoch ?? 0, method });
  return 'code-needed';
}

const CODE_WINDOW_MS = 15 * 60 * 1000;

/**
 * Runs an attempt at a code within the code limits: ten wrong codes per account and twenty per address in fifteen
 * minutes, shared by the sign-in's second step and the account's own two-factor changes. An attempt that answers
 * something gives its slots back; null is a wrong code, which keeps them.
 */
export async function withinCodeLimits<T>(
  event: H3Event,
  userId: number,
  attempt: () => Promise<T | null>,
): Promise<T | null> {
  const slots = takeRateLimitSlots(
    event,
    [
      [`two-factor:account:${userId}`, 10],
      [`two-factor:ip:${rateLimitClientIp(event)}`, 20],
    ],
    CODE_WINDOW_MS,
    'Too many wrong codes. Please wait before trying again.',
  );
  const giveBack = () => {
    for (const slot of slots) releaseRateLimit(slot);
  };
  const answer = await attempt().catch((error: unknown) => {
    giveBack();
    throw error;
  });
  if (answer !== null) giveBack();
  return answer;
}

/** Checks a typed code as a person's second factor (`checkSecondFactor`) within the code limits. */
export function checkCodeWithinLimits(
  event: H3Event,
  db: DrizzleDB,
  userId: number,
  typed: string,
): Promise<{ factor: SecondFactor; recoveryCodesLeft: number } | null> {
  return withinCodeLimits(event, userId, () => checkSecondFactor(db, userId, typed));
}

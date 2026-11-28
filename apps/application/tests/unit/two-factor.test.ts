import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';
import {
  base32Decode,
  base32Encode,
  hashRecoveryCode,
  looksLikeRecoveryCode,
  newRecoveryCodes,
  matchTotpCode,
  otpauthUrl,
  totpCode,
  totpStep,
} from '../../server/utils/totp';
import { describeAuditEvent, type AuditEventEntry } from '#shared/audit-events';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set, so clear it before the modules under
// test load.
delete process.env.PIWI_DATABASE_URL;

const cookies = vi.hoisted(() => ({
  trusted: null as { userId: number; trustId: string } | null,
  session: null as { userId: number } | null,
  pending: null as { userId: number; method: string } | null,
}));
vi.mock('../../server/utils/auth', () => ({
  getTrustedBrowser: async () => cookies.trusted,
  setUserSession: async (_event: unknown, session: { userId: number }) => {
    cookies.session = session;
  },
  setPendingSignIn: async (_event: unknown, pending: { userId: number; method: string }) => {
    cookies.pending = pending;
  },
}));
vi.mock('../../server/utils/rate-limit', () => ({
  takeRateLimitSlots: () => [],
  releaseRateLimit: () => {},
  rateLimitClientIp: () => 'test',
}));

const {
  beginTwoFactorSetup,
  checkSecondFactor,
  confirmTwoFactorSetup,
  currentTrustId,
  finishFirstStep,
  forgetTrustedBrowsers,
  regenerateRecoveryCodes,
  removeTwoFactor,
  twoFactorStatus,
} = await import('../../server/utils/two-factor');
const { listUserItems } = await import('../../shared/handlers/project-access');

const SECRET_ASCII = base32Encode(Buffer.from('12345678901234567890'));

describe('authenticator codes', () => {
  test('match the test vectors of RFC 6238 (SHA-1, six digits)', () => {
    expect(SECRET_ASCII).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(totpCode(SECRET_ASCII, totpStep(59_000))).toBe('287082');
    expect(totpCode(SECRET_ASCII, totpStep(1_111_111_109_000))).toBe('081804');
    expect(totpCode(SECRET_ASCII, totpStep(2_000_000_000_000))).toBe('279037');
  });

  test('read base32 whatever its case, spaces and padding', () => {
    expect(base32Decode('gezd gnbv-gy3tqojq gezdgnbvgy3tqojq==')?.toString()).toBe('12345678901234567890');
    expect(base32Decode('not base32!')).toBeNull();
  });

  test('accept the current step and one on either side, once each', () => {
    const now = 1_111_111_109_000;
    const step = totpStep(now);
    expect(matchTotpCode(SECRET_ASCII, totpCode(SECRET_ASCII, step), null, now)).toBe(step);
    expect(matchTotpCode(SECRET_ASCII, totpCode(SECRET_ASCII, step - 1), null, now)).toBe(step - 1);
    expect(matchTotpCode(SECRET_ASCII, totpCode(SECRET_ASCII, step + 1), null, now)).toBe(step + 1);
    expect(matchTotpCode(SECRET_ASCII, totpCode(SECRET_ASCII, step - 2), null, now)).toBeNull();
    // A code of a step no later than the last one accepted is not accepted again.
    expect(matchTotpCode(SECRET_ASCII, totpCode(SECRET_ASCII, step), step, now)).toBeNull();
    expect(matchTotpCode(SECRET_ASCII, totpCode(SECRET_ASCII, step + 1), step, now)).toBe(step + 1);
    expect(matchTotpCode(SECRET_ASCII, ` ${totpCode(SECRET_ASCII, step).replace(/(\d{3})/, '$1 ')}`, null, now)).toBe(
      step,
    );
    expect(matchTotpCode(SECRET_ASCII, 'abcdef', null, now)).toBeNull();
  });

  test('a recovery code holds 80 random bits and reads without its dashes, spaces or letter case', () => {
    const [code] = newRecoveryCodes();
    expect(code).toMatch(/^[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{4}$/);
    expect(hashRecoveryCode(2, 'abcd-efgh-ijkl-mn2p')).toBe(hashRecoveryCode(2, ' ABCDefghIJKLmn2p '));
    // Each person's hashes are their own.
    expect(hashRecoveryCode(2, 'abcd-efgh-ijkl-mn2p')).not.toBe(hashRecoveryCode(3, 'abcd-efgh-ijkl-mn2p'));
    expect(looksLikeRecoveryCode('abcd-efgh-ijkl-mn2p')).toBe(true);
    expect(looksLikeRecoveryCode('123456')).toBe(false);
  });

  test('the QR code names Piwi, the account and the instance, and the key', () => {
    expect(otpauthUrl('ABC', 'robin', 'piwi.example.com')).toBe(
      'otpauth://totp/Piwi%3Arobin%40piwi.example.com?secret=ABC&issuer=Piwi&algorithm=SHA1&digits=6&period=30',
    );
  });
});

describe('a person’s two-factor sign-in', () => {
  let db: TempDb;
  let close: () => Promise<void>;
  const robin = { id: 2, username: 'robin', sessionEpoch: 3 };

  beforeEach(async () => {
    process.env.PIWI_SECRET_KEY = 'a-test-key-for-two-factor-secrets';
    ({ db, close } = await openTempDb());
    await db.insert(schema.users).values([
      { id: 1, username: 'avery', password: '', role: 'administrator' },
      { id: 2, username: 'robin', password: '', role: 'member', sessionEpoch: 3 },
    ]);
    cookies.trusted = null;
    cookies.session = null;
    cookies.pending = null;
  });

  afterEach(async () => {
    vi.useRealTimers();
    delete process.env.PIWI_SECRET_KEY;
    await close();
  });

  /** Turns it on for robin and answers the secret and the recovery codes. */
  async function turnOn() {
    const { secret } = await beginTwoFactorSetup(db, robin, 'piwi.example.com');
    const recoveryCodes = (await confirmTwoFactorSetup(db, robin.id, totpCode(secret, totpStep())))!;
    return { secret, recoveryCodes };
  }

  test('is on once a code from the new secret is typed, with ten recovery codes', async () => {
    const { secret } = await beginTwoFactorSetup(db, robin, 'piwi.example.com');
    expect(await twoFactorStatus(db, robin.id)).toEqual({ enabled: false, recoveryCodesLeft: 0 });
    expect(await confirmTwoFactorSetup(db, robin.id, '000000')).toBeNull();
    const codes = (await confirmTwoFactorSetup(db, robin.id, totpCode(secret, totpStep())))!;
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    expect(await twoFactorStatus(db, robin.id)).toEqual({ enabled: true, recoveryCodesLeft: 10 });
    // Only the hashes are kept, and the secret is sealed.
    const [row] = await db.select().from(schema.userTwoFactor);
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(JSON.stringify(row)).not.toContain(codes[0]);
    await expect(beginTwoFactorSetup(db, robin, 'piwi.example.com')).rejects.toMatchObject({ statusCode: 409 });
    // A second confirmation, as a double submit sends, answers no recovery codes it did not store.
    await expect(confirmTwoFactorSetup(db, robin.id, totpCode(secret, totpStep()))).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(await twoFactorStatus(db, robin.id)).toEqual({ enabled: true, recoveryCodesLeft: 10 });
  });

  test('cannot be turned on without PIWI_SECRET_KEY', async () => {
    delete process.env.PIWI_SECRET_KEY;
    await expect(beginTwoFactorSetup(db, robin, 'piwi.example.com')).rejects.toMatchObject({
      statusCode: 409,
      data: { errorCode: 'SECRET_KEY_NOT_CONFIGURED' },
    });
  });

  test('accepts each authenticator code once, and the next step’s', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T10:00:00Z'), toFake: ['Date'] });
    const { secret } = await turnOn();
    // The code typed to turn it on is spent.
    expect(await checkSecondFactor(db, robin.id, totpCode(secret, totpStep()))).toBeNull();
    vi.setSystemTime(new Date('2026-11-28T10:00:30Z'));
    const code = totpCode(secret, totpStep());
    expect(await checkSecondFactor(db, robin.id, code)).toEqual({ factor: 'code', recoveryCodesLeft: 10 });
    expect(await checkSecondFactor(db, robin.id, code)).toBeNull();
    expect(await checkSecondFactor(db, robin.id, '000000')).toBeNull();
  });

  test('accepts a recovery code once, and new codes replace the old', async () => {
    const { recoveryCodes } = await turnOn();
    expect(await checkSecondFactor(db, robin.id, recoveryCodes[3]!.toUpperCase())).toEqual({
      factor: 'recovery-code',
      recoveryCodesLeft: 9,
    });
    expect(await checkSecondFactor(db, robin.id, recoveryCodes[3]!)).toBeNull();
    const fresh = await regenerateRecoveryCodes(db, robin.id);
    expect(await checkSecondFactor(db, robin.id, recoveryCodes[4]!)).toBeNull();
    expect(await checkSecondFactor(db, robin.id, fresh[0]!)).toMatchObject({ recoveryCodesLeft: 9 });
  });

  test('a sign-in waits for the code, unless the browser is trusted with the current trust id', async () => {
    expect(await finishFirstStep({} as never, db, robin, 'password')).toBe('signed-in');
    expect(cookies.session).toMatchObject({ userId: robin.id });

    cookies.session = null;
    await turnOn();
    expect(await finishFirstStep({} as never, db, robin, 'github')).toBe('code-needed');
    expect(cookies.session).toBeNull();
    expect(cookies.pending).toMatchObject({ userId: robin.id, method: 'github', sessionEpoch: 3 });

    cookies.trusted = { userId: robin.id, trustId: (await currentTrustId(db, robin.id))! };
    expect(await finishFirstStep({} as never, db, robin, 'password')).toBe('trusted-browser');
    expect(cookies.session).toMatchObject({ userId: robin.id });

    // A password change forgets the trusted browsers; another person's trust is not robin's.
    await forgetTrustedBrowsers(db, robin.id);
    expect(await finishFirstStep({} as never, db, robin, 'password')).toBe('code-needed');
    cookies.trusted = { userId: 1, trustId: (await currentTrustId(db, robin.id))! };
    expect(await finishFirstStep({} as never, db, robin, 'password')).toBe('code-needed');
  });

  test('new recovery codes are refused once two-factor is off', async () => {
    await turnOn();
    await removeTwoFactor(db, robin.id);
    await expect(regenerateRecoveryCodes(db, robin.id)).rejects.toMatchObject({ statusCode: 409 });
  });

  test('turned off or reset, it is gone, and the user list says who has it', async () => {
    await turnOn();
    expect((await listUserItems(db)).map((user) => [user.username, user.twoFactor])).toEqual([
      ['avery', false],
      ['robin', true],
    ]);
    expect(await removeTwoFactor(db, robin.id)).toBe(true);
    expect(await removeTwoFactor(db, robin.id)).toBe(false);
    expect(await twoFactorStatus(db, robin.id)).toEqual({ enabled: false, recoveryCodesLeft: 0 });
    expect(await currentTrustId(db, robin.id)).toBeNull();
  });
});

describe('what the audit log says', () => {
  const entry = (action: string, details: Record<string, unknown> | null = null): AuditEventEntry => ({
    id: 1,
    action,
    actorKind: 'user',
    actorUserId: 2,
    actorName: 'robin',
    apiKeyName: null,
    subjectType: 'user',
    subjectId: 2,
    subjectName: 'robin',
    projectId: null,
    projectName: null,
    details,
    ip: null,
    createdAt: new Date(0).toISOString(),
  });

  test('names the second factor of a sign-in, a wrong code and each change', () => {
    expect(describeAuditEvent(entry('auth.sign-in', { method: 'password', secondFactor: 'code' }))).toBe(
      'Signed in with a password and an authenticator code',
    );
    expect(
      describeAuditEvent(
        entry('auth.sign-in', { method: 'github', secondFactor: 'recovery-code', recoveryCodesLeft: 4 }),
      ),
    ).toBe('Signed in with GitHub and a recovery code (4 left)');
    expect(
      describeAuditEvent(entry('auth.sign-in', { method: 'password', secondFactor: 'code', trustedBrowser: true })),
    ).toBe('Signed in with a password and an authenticator code, and trusted this browser for 30 days');
    expect(describeAuditEvent(entry('auth.sign-in', { method: 'google', secondFactor: 'trusted-browser' }))).toBe(
      'Signed in with Google, on a browser trusted for two-factor',
    );
    expect(describeAuditEvent(entry('auth.sign-in-failed', { method: 'password', reason: 'wrong-code' }))).toBe(
      'Failed to sign in as robin with a password: wrong two-factor code',
    );
    expect(describeAuditEvent(entry('auth.two-factor-enabled'))).toBe('Turned two-factor sign-in on for robin');
    expect(describeAuditEvent(entry('auth.two-factor-reset'))).toBe('Reset the two-factor sign-in of robin');
    expect(describeAuditEvent(entry('auth.recovery-codes-generated'))).toBe('Made new recovery codes for robin');
  });
});

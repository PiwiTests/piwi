/**
 * Authenticator codes (TOTP, RFC 6238) as every authenticator app reads them: a 20-byte secret written in base32, six
 * digits, a 30-second step, HMAC-SHA-1. And the recovery codes that stand in for one, each used once.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_STEP_SECONDS = 30;
const DIGITS = 6;

/** Bytes in base32 without padding, as an authenticator app takes a secret. */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** The bytes of a base32 text, spaces, dashes, padding and letter case ignored; null for a text that is not base32. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new secret for an authenticator app, in base32. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** The time step a moment falls in. */
export function totpStep(now = Date.now()): number {
  return Math.floor(now / 1000 / TOTP_STEP_SECONDS);
}

/** The code an authenticator app shows for a secret at a time step. */
export function totpCode(secret: string, step: number): string {
  const key = base32Decode(secret);
  if (!key) throw new Error('Invalid TOTP secret');
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary = hmac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** DIGITS).padStart(DIGITS, '0');
}

/**
 * The time step a typed code is right for: the current one, or the one on either side of it, which a clock a little
 * off or a code typed as it changes falls in. Null for a wrong code, and for one of a step no later than `lastStep`, so
 * a code is accepted once.
 */
export function matchTotpCode(secret: string, typed: string, lastStep: number | null, now = Date.now()): number | null {
  const code = typed.replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return null;
  const current = totpStep(now);
  for (const step of [current - 1, current, current + 1]) {
    if (lastStep !== null && step <= lastStep) continue;
    if (timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(code))) return step;
  }
  return null;
}

/** The address an authenticator app reads from the QR code: the account, the instance's host and the secret. */
export function otpauthUrl(secret: string, account: string, host: string): string {
  const issuer = 'Piwi';
  const label = encodeURIComponent(`${issuer}:${account}@${host}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=${DIGITS}&period=${TOTP_STEP_SECONDS}`;
}

export const RECOVERY_CODE_COUNT = 10;

/** New recovery codes: ten of `xxxx-xxxx-xxxx-xxxx` in base32, 80 random bits each. */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () =>
    base32Encode(randomBytes(10)).toLowerCase().match(/.{4}/g)!.join('-'),
  );
}

/**
 * What is stored of a person's recovery code: the SHA-256 of their id and the code read without its dashes, spaces or
 * letter case. 80 random bits put it out of reach of an offline search, and the id makes each person's a search of
 * its own.
 */
export function hashRecoveryCode(userId: number, code: string): string {
  return createHash('sha256')
    .update(`${userId}:${code.replace(/[\s-]/g, '').toLowerCase()}`)
    .digest('hex');
}

/** Whether a typed text has the shape of a recovery code rather than of an authenticator code. */
export function looksLikeRecoveryCode(typed: string): boolean {
  return /^[a-z2-7]{16}$/i.test(typed.replace(/[\s-]/g, ''));
}

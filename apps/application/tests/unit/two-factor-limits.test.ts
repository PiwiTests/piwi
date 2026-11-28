import { describe, expect, test, vi } from 'vitest';

// The code limits with the real rate limiter: the session cookies are not needed here.
vi.mock('../../server/utils/auth', () => ({
  getTrustedBrowser: async () => null,
  setUserSession: async () => {},
  setPendingSignIn: async () => {},
}));

const { withinCodeLimits } = await import('../../server/utils/two-factor');

/** A request from one address, enough for the rate limiter to read the address and set `Retry-After`. */
function requestFrom(address: string) {
  return {
    context: {},
    node: { req: { headers: {}, socket: { remoteAddress: address } }, res: { setHeader: () => {} } },
  } as never;
}

describe('the code limits', () => {
  test('refuse an account’s eleventh wrong code in fifteen minutes, from any address', async () => {
    for (let i = 0; i < 10; i++) {
      expect(await withinCodeLimits(requestFrom(`198.51.100.${i}`), 41, async () => null)).toBeNull();
    }
    await expect(withinCodeLimits(requestFrom('198.51.100.99'), 41, async () => null)).rejects.toMatchObject({
      statusCode: 429,
    });
    // Another account is not held back by it.
    expect(await withinCodeLimits(requestFrom('198.51.100.99'), 42, async () => 'ok')).toBe('ok');
  });

  test('a right code gives its slot back, so right codes never count', async () => {
    for (let i = 0; i < 25; i++) {
      expect(await withinCodeLimits(requestFrom('203.0.113.7'), 43, async () => 'ok')).toBe('ok');
    }
  });

  test('refuse an address’s twenty-first wrong code, whichever accounts it tries', async () => {
    for (let i = 0; i < 20; i++) {
      expect(await withinCodeLimits(requestFrom('203.0.113.8'), 100 + i, async () => null)).toBeNull();
    }
    await expect(withinCodeLimits(requestFrom('203.0.113.8'), 200, async () => null)).rejects.toMatchObject({
      statusCode: 429,
    });
  });
});

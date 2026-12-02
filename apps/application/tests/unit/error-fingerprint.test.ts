import { describe, test, expect } from 'vitest';
import {
  stripAnsi,
  maskVolatile,
  extractSelector,
  extractLeafSelector,
  extractTopFrameFile,
  extractErrorSignature,
  computeErrorFingerprint,
  condenseErrorText,
  FINGERPRINT_VERSION,
  isGenericFailure,
} from '#shared/error-fingerprint';
import { errorFingerprintV4 } from '#shared/error-fingerprint-v4';
import { FAILURE_STORIES } from '#shared/demo/failure-stories.mjs';
import { HIDDEN_VALUE, hideSecretShapes, hideSecretsInError } from '@piwitests/core/mask';
import { hiddenErrorText } from '../../server/utils/sanitize';

describe('stripAnsi', () => {
  test('removes SGR color codes', () => {
    expect(stripAnsi('\u001B[31mred\u001B[39m text \u001B[0m')).toBe('red text ');
  });

  test('leaves plain text untouched', () => {
    expect(stripAnsi('no colors here')).toBe('no colors here');
  });
});

describe('maskVolatile', () => {
  test('masks bare numbers not glued to a letter (timeouts/durations)', () => {
    expect(maskVolatile('Timeout 30000ms exceeded')).toBe('Timeout <N>ms exceeded');
    expect(maskVolatile('row-5')).toBe('row-<N>');
  });

  test('preserves digits that are part of an identifier', () => {
    expect(maskVolatile('field2 utf8 p1')).toBe('field2 utf8 p1');
  });

  test('masks URLs, emails, and UUIDs', () => {
    expect(maskVolatile('open https://example.com/a?b=1 now')).toBe('open <URL> now');
    expect(maskVolatile('mailto user@example.com')).toBe('mailto <EMAIL>');
    expect(maskVolatile('id 550e8400-e29b-41d4-a716-446655440000 x')).toBe('id <UUID> x');
  });

  test('masks long hashes and mixed short hex tokens', () => {
    expect(maskVolatile('sha deadbeefcafe0123 end')).toBe('sha <HASH> end');
    expect(maskVolatile('commit a1b2c3 done')).toBe('commit <HASH> done');
  });

  test('masks the value part of Received/Expected assertion lines', () => {
    expect(maskVolatile('Expected: "hello world"')).toBe('Expected: <VALUE>');
    expect(maskVolatile('Received: 42')).toBe('Received: <VALUE>');
  });
});

describe('extractSelector', () => {
  test('extracts a balanced locator expression with options', () => {
    expect(extractSelector("page.getByRole('button', { name: 'Submit' }).click()")).toBe(
      "getByRole('button', { name: 'Submit' })",
    );
  });

  test('extracts a plain getByTestId call', () => {
    expect(extractSelector("await page.getByTestId('login').fill('x')")).toBe("getByTestId('login')");
  });

  test('returns null when there is no locator', () => {
    expect(extractSelector('Timeout 30000ms exceeded')).toBeNull();
  });
});

describe('extractLeafSelector', () => {
  test('returns the innermost call of a chained locator', () => {
    const text = "getByRole('row', { name: 'Acme' }).getByRole('button', { name: 'Delete' })";
    expect(extractLeafSelector(text)).toBe("getByRole('button', { name: 'Delete' })");
  });

  test('returns the whole expression for a non-chained locator', () => {
    expect(extractLeafSelector("getByTestId('save')")).toBe("getByTestId('save')");
  });
});

describe('extractTopFrameFile', () => {
  test('returns the first user frame, skipping node_modules', () => {
    const text = [
      'Error: boom',
      '    at Object.<anonymous> (/app/node_modules/@playwright/test/lib.js:5:5)',
      '    at loginTest (/app/tests/login.spec.ts:12:7)',
    ].join('\n');
    expect(extractTopFrameFile(text)).toBe('/app/tests/login.spec.ts');
  });

  test('returns null when there are only internal frames', () => {
    const text = 'Error: boom\n    at /app/node_modules/x.js:1:1';
    expect(extractTopFrameFile(text)).toBeNull();
  });
});

describe('extractErrorSignature — classification', () => {
  const errorType = (t: string) => extractErrorSignature(t).errorType;

  test('classifies strict-mode violations', () => {
    expect(errorType('Error: strict mode violation: locator resolved to 2 elements')).toBe('strict-mode');
  });

  test('classifies assertions, including timed-out expects', () => {
    expect(errorType('expect(received).toBe(expected)')).toBe('assertion');
    expect(errorType('expect(locator).toBeVisible()\nTimeout 5000ms exceeded')).toBe('assertion');
  });

  test('classifies crashes and navigation errors', () => {
    expect(errorType('Target page, context or browser has been closed')).toBe('crash');
    expect(errorType('page.goto: net::ERR_CONNECTION_REFUSED')).toBe('navigation');
  });

  test('classifies plain timeouts and falls back to unknown', () => {
    expect(errorType('Timeout 30000ms exceeded')).toBe('timeout');
    expect(errorType('something entirely unexpected happened')).toBe('unknown');
  });

  test("classifies Playwright's test, hook and fixture timeouts", () => {
    expect(
      errorType(
        "Test timeout of 30000ms exceeded.\n\nError: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Pay' })",
      ),
    ).toBe('timeout');
    expect(errorType('"beforeAll" hook timeout of 30000ms exceeded.')).toBe('timeout');
    expect(errorType('Fixture "page" timeout of 15000ms exceeded during setup.')).toBe('timeout');
    expect(errorType('Tearing down "page" exceeded the test timeout of 30000ms.')).toBe('timeout');
  });

  test('derives a masked signature from the first message line', () => {
    const sig = extractErrorSignature('Timeout 30000ms exceeded\n    at /app/tests/a.spec.ts:1:1');
    expect(sig.signature).toBe('Timeout <N>ms exceeded');
    expect(sig.topFrameFile).toBe('/app/tests/a.spec.ts');
  });
});

describe('computeErrorFingerprint', () => {
  test('is a deterministic 64-char hex hash', async () => {
    const a = await computeErrorFingerprint('expect(received).toBe(expected)');
    const b = await computeErrorFingerprint('expect(received).toBe(expected)');
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  test('groups a failure that names its locator across spec files (its frame not hashed)', async () => {
    const base = "Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole('button', { name: 'Pay' })";
    const fromA = await computeErrorFingerprint(`${base}\n    at /app/tests/a.spec.ts:1:1`);
    const fromB = await computeErrorFingerprint(`${base}\n    at /app/tests/b.spec.ts:99:9`);
    expect(fromA.fingerprint).toBe(fromB.fingerprint);
    // …but the display frame still differs.
    expect(fromA.topFrameFile).not.toBe(fromB.topFrameFile);
  });

  test('separates volatile values that mask to the same shape from genuinely different messages', async () => {
    const one = await computeErrorFingerprint('Expected length 3, got 5');
    const two = await computeErrorFingerprint('Element is not attached to the DOM');
    expect(one.fingerprint).not.toBe(two.fingerprint);
  });

  test('collapses per-row volatile values into one fingerprint', async () => {
    const rowA = await computeErrorFingerprint('Timeout 30000ms exceeded waiting for row 12');
    const rowB = await computeErrorFingerprint('Timeout 45000ms exceeded waiting for row 87');
    expect(rowA.fingerprint).toBe(rowB.fingerprint);
  });

  test('groups per-row expect(locator) failures that differ only by locator options', async () => {
    const rowError = (name: string) =>
      [
        'Error: expect(locator).toBeVisible() failed',
        '',
        `Locator: getByRole('row', { name: '${name}' })`,
        'Expected: visible',
        'Received: <element(s) not found>',
        'Timeout: 5000ms',
        '',
        'Call log:',
        `  - waiting for getByRole('row', { name: '${name}' })`,
        '    at /app/tests/table.spec.ts:20:5',
      ].join('\n');
    const alice = await computeErrorFingerprint(rowError('Alice'));
    const bob = await computeErrorFingerprint(rowError('Bob'));
    expect(alice.fingerprint).toBe(bob.fingerprint);
    expect(alice.normalizedMessage).toContain("Locator: getByRole('row', { name: <STR> })");
    // The unmasked locator stays available for display.
    expect(alice.selector).toBe("getByRole('row', { name: 'Alice' })");
    expect(bob.selector).toBe("getByRole('row', { name: 'Bob' })");
  });

  test('keeps a different locator role or target in a different cluster', async () => {
    const row = await computeErrorFingerprint(
      "Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole('row', { name: 'Alice' })",
    );
    const button = await computeErrorFingerprint(
      "Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole('button', { name: 'Alice' })",
    );
    const testId = await computeErrorFingerprint(
      "Error: expect(locator).toBeVisible() failed\n\nLocator: getByTestId('alice-row')",
    );
    expect(new Set([row.fingerprint, button.fingerprint, testId.fingerprint]).size).toBe(3);
  });

  describe('an action timeout inside a frame', () => {
    const timeoutOn = (locator: string, spec = 'tests/checkout.spec.ts') =>
      [
        'TimeoutError: locator.fill: Timeout 30000ms exceeded.',
        'Call log:',
        `  - waiting for ${locator}`,
        `    at /app/${spec}:31:7`,
      ].join('\n');

    const fingerprint = async (locator: string, spec?: string) =>
      (await computeErrorFingerprint(timeoutOn(locator, spec))).fingerprint;
    const FRAMES = [
      'frameLocator()',
      "frameLocator('#pay')",
      "locator('#pay').contentFrame()",
      "locator('iframe').first().contentFrame()",
      "locator('iframe').nth(2).contentFrame()",
      "locator('iframe').filter({ hasText: 'a' }).contentFrame()",
      "getByTestId('checkout').locator('iframe').contentFrame()",
    ];

    test.each(FRAMES)('in %s, is told apart by the locator inside the frame', async (frame) => {
      const card = await computeErrorFingerprint(timeoutOn(`${frame}.getByLabel('Card number')`));
      expect(card.fingerprint).not.toBe(await fingerprint(`${frame}.getByLabel('Expiry date')`));
      expect(card.selector).toBe(`${frame}.getByLabel('Card number')`);
    });

    test.each(FRAMES)('in %s, groups the same locator across spec files and row names', async (frame) => {
      const row = (name: string, spec: string) => fingerprint(`${frame}.getByRole('row', { name: '${name}' })`, spec);
      expect(await row('Alice', 'tests/a.spec.ts')).toBe(await row('Bob', 'tests/b.spec.ts'));
    });

    test('in a named frame, is told apart by the frame, and groups both spellings of one frame', async () => {
      const card = await fingerprint("locator('#pay').contentFrame().getByLabel('Card number')");
      expect(await fingerprint("locator('#billing').contentFrame().getByLabel('Card number')")).not.toBe(card);
      expect(await fingerprint("frameLocator().getByLabel('Card number')")).not.toBe(card);
      expect(await fingerprint("frameLocator('#pay').getByLabel('Card number')", 'tests/other.spec.ts')).toBe(card);
    });
  });

  test('exposes a positive fingerprint version', () => {
    expect(FINGERPRINT_VERSION).toBeGreaterThan(0);
  });
});

describe('a generic failure', () => {
  const at = (frames: string[]) => frames.map((frame) => `\n    at ${frame}`).join('');
  const toBe = (expected: string, received: string) =>
    `Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: ${expected}\nReceived: ${received}`;

  test('is told apart by the file it failed in: the matchers, test timeouts and TypeErrors of unrelated tests', async () => {
    const pairs = [
      [
        toBe('3', '2') + at(['tests/basic.spec.ts:12:5']),
        toBe('"accepted"', '"declined"') + at(['tests/serial.spec.ts:30:7']),
      ],
      [
        'Test timeout of 30000ms exceeded.' + at(['tests/cart.spec.ts:4:1']),
        'Test timeout of 30000ms exceeded.' + at(['tests/search.spec.ts:9:1']),
      ],
      [
        "TypeError: Cannot read properties of undefined (reading 'id')" + at(['tests/orders.spec.ts:20:15']),
        "TypeError: Cannot read properties of undefined (reading 'id')" + at(['tests/users.spec.ts:7:31']),
      ],
    ];
    for (const [a, b] of pairs) {
      const [fpA, fpB] = await Promise.all([computeErrorFingerprint(a!), computeErrorFingerprint(b!)]);
      expect(isGenericFailure(fpA), a).toBe(true);
      expect(fpA.fingerprint, a).not.toBe(fpB.fingerprint);
    }
  });

  test('reached through one helper from two specs still groups: the helper is the file it failed in', async () => {
    const helper = 'assertTotal (tests/helpers/cart.ts:8:3)';
    const fromCheckout = await computeErrorFingerprint(toBe('3', '2') + at([helper, 'tests/checkout.spec.ts:12:5']));
    const fromCart = await computeErrorFingerprint(toBe('5', '0') + at([helper, 'tests/cart.spec.ts:40:9']));
    expect(fromCheckout.topFrameFile).toBe('tests/helpers/cart.ts');
    expect(fromCheckout.fingerprint).toBe(fromCart.fingerprint);
  });

  test('groups across machines: an absolute frame counts from its last segment', async () => {
    const onCi = await computeErrorFingerprint(
      toBe('3', '2') + at(['/home/runner/work/shop/shop/tests/basic.spec.ts:12:5']),
    );
    const onLaptop = await computeErrorFingerprint(toBe('3', '2') + at(['/Users/alice/shop/tests/basic.spec.ts:12:5']));
    expect(onCi.fingerprint).toBe(onLaptop.fingerprint);
  });

  test('is one that names nothing specific', () => {
    const generic = (text: string) => isGenericFailure(extractErrorSignature(text));
    expect(generic(toBe('3', '2'))).toBe(true);
    expect(
      generic(
        'Error: expect(page).toHaveURL(expected) failed\n\nExpected: "/done"\nReceived: "/cart"\nTimeout: 5000ms',
      ),
    ).toBe(true);
    expect(generic('Test timeout of 30000ms exceeded while running "beforeEach" hook.')).toBe(true);
    expect(generic('ReferenceError: total is not defined')).toBe(true);
    // A locator, a message of the test's own, values the masks keep, or more than a bare TypeError line say what failed.
    expect(
      generic(
        "Test timeout of 30000ms exceeded.\n---\nError: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button')",
      ),
    ).toBe(false);
    expect(generic(`Error: the cart total is wrong\n\n${toBe('3', '2')}`)).toBe(false);
    expect(
      generic(
        'Error: expect(received).toEqual(expected) // deep equality\n\n- Expected  - 1\n+ Received  + 1\n\n-   "status": "accepted",\n+   "status": "declined",',
      ),
    ).toBe(false);
    expect(
      generic("TypeError: Cannot read properties of undefined (reading 'id')\n---\nError: the order page broke"),
    ).toBe(false);
    expect(generic('Error: something broke')).toBe(false);
  });
});

describe('a failure as ingest keeps it, its secrets hidden (`hiddenErrorText`)', () => {
  const key = ['pd_', 'a3'.repeat(32)].join('');
  const fingerprintOf = async (error: string) => (await computeErrorFingerprint(hiddenErrorText(error)!)).fingerprint;

  test('that holds no credential fingerprints as it did', async () => {
    // What version 7 computes for these errors, which hold no credential's shape to hide.
    const STORED = [
      [
        'Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 3\nReceived: 2\n    at tests/basic.spec.ts:12:5',
        '134e111a5288194528115dfde376105643da3d1f2c2199c0eabddb5b66662924',
      ],
      [
        'TimeoutError: locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for getByLabel(\'Password\')\n  - fill("hunter2")\n    at tests/login.spec.ts:20:7',
        'd2ff3b4930d40d2ac4f3f3a7aac23bf38a8eb733d11e6b2c1c6ba5370c8a80b5',
      ],
      [
        'Error: 401 Unauthorized: token expired for session sk_live_short and Bearer abc\n    at tests/api.spec.ts:4:1',
        'e020ebe184d81fac7a5f6637b36587c461386cf7cff3e71562e872def471696a',
      ],
    ] as const;
    for (const [error, stored] of STORED) expect(await fingerprintOf(error), error).toBe(stored);
    for (const story of FAILURE_STORIES) {
      for (const { error } of story.failingCases) {
        expect(hiddenErrorText(error), story.key).toBe(hideSecretsInError(error));
        expect(hideSecretShapes(error), story.key).toBe(error);
        expect(await fingerprintOf(error), story.key).toBe((await computeErrorFingerprint(error)).fingerprint);
      }
    }
  });

  test('that holds one where the masks take values out fingerprints as it did', async () => {
    for (const error of [
      `Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: "ok"\nReceived: "${key}"`,
      `Error: the order was refused\nCall log:\n  - → POST https://api.test/orders ${key}`,
      `Error: the order was refused\n    at login (tests/${key}/helpers.ts:3:5)\n    at tests/orders.spec.ts:9:1`,
    ]) {
      expect(hiddenErrorText(error), error).not.toContain(key);
      expect(await fingerprintOf(error), error).toBe((await computeErrorFingerprint(error)).fingerprint);
    }
  });

  test('that holds one in the message it hashes takes the fingerprint of its hidden text', async () => {
    const token = (n: number) => ['Bearer ', `tok${n}`.padEnd(24, 'Q')].join('');
    const one = `Error: 401 Unauthorized for ${token(1)}\n    at tests/api.spec.ts:4:1`;
    const two = `Error: 401 Unauthorized for ${token(2)}\n    at tests/api.spec.ts:4:1`;
    expect(await fingerprintOf(one)).not.toBe((await computeErrorFingerprint(one)).fingerprint);
    // Two tokens no longer tell one failure apart.
    expect(await fingerprintOf(one)).toBe(await fingerprintOf(two));
    expect((await computeErrorFingerprint(hiddenErrorText(one)!)).signature).toBe(
      `Error: <N> Unauthorized for ${HIDDEN_VALUE}`,
    );
  });
});

describe('errorFingerprintV4', () => {
  // The fingerprints version 4 stored for these errors.
  const STORED = [
    [
      'Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 3\nReceived: 2\n    at tests/basic.spec.ts:12:5',
      'd8d8061611d2c1d592c70fc0bc3285c1a619235cb074d7a31f367ccd59a447f2',
    ],
    [
      "TimeoutError: locator.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Pay' })\n    at tests/checkout.spec.ts:20:7",
      '688fbb833444d91e9ddec5d3c1f443c7533e84b0954f628f54eef9c35e9c945a',
    ],
    [
      "Error: strict mode violation: getByRole('row', { name: 'Alice' }) resolved to 2 elements:\n    1) <tr>…</tr> aka getByRole('row', { name: 'Alice', exact: true })\n    2) <tr>…</tr> aka getByRole('row', { name: 'Alice Smith' })",
      'd92bf5549ef7edad35be2fed3983c03833e0376714494c63643500850e94f022',
    ],
    [
      "Error: ENOENT: no such file or directory, open '/home/runner/work/app/app/fixtures/order_5f3a9c1e2b.json' at 2024-05-01T10:30:00Z",
      '72909a236f188f7e482590a32e422ed0859bcf748075f7b9e86ad94b5e79dcb0',
    ],
    [
      "TimeoutError: locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for frameLocator().getByLabel('Card number')\n    at tests/checkout.spec.ts:31:7",
      '7664641eec870b179648740cd5d9a76ccc2147af370f6cfbf3402f20a1616003',
    ],
    [
      "TimeoutError: locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator('#pay').contentFrame().getByLabel('Card number')\n    at tests/checkout.spec.ts:31:7",
      '8331be188f69a038422dd9e640393f6c1bb68ae6a4d6d79068417537ed23d3df',
    ],
    [
      "TimeoutError: locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for frameLocator('#pay').getByLabel('Card number')\n    at tests/checkout.spec.ts:31:7",
      '904824428190ba83a8a749af144e9cacc1c04b4eb4d6a7e82b216669bdac065d',
    ],
    [
      "TimeoutError: locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator('iframe').first().contentFrame().getByLabel('Expiry')\n    at tests/checkout.spec.ts:31:7",
      '82cbef3b0580b6fa6dcf824cc423cc1c3c2a9afe3df002bba200e6914493b652',
    ],
    [
      "TimeoutError: locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for getByTestId('checkout').locator('iframe').contentFrame().getByLabel('Card number')\n    at tests/checkout.spec.ts:31:7",
      '49ef5b2b76f6b47fa14be9084582d08610e2633e48bedbe59b94ff8ef3f13246',
    ],
  ] as const;

  test('computes what version 4 stored', async () => {
    for (const [error, stored] of STORED) {
      expect(await errorFingerprintV4(error), error).toBe(stored);
      expect((await computeErrorFingerprint(error)).fingerprint, error).not.toBe(stored);
    }
  });
});

describe('condenseErrorText', () => {
  test('collapses consecutive internal frames into a placeholder', () => {
    const text = [
      'boom message',
      '    at userFn (/app/tests/a.spec.ts:1:1)',
      '    at /app/node_modules/x.js:2:2',
      '    at /app/node_modules/y.js:3:3',
      '    at other (/app/tests/b.spec.ts:4:4)',
    ].join('\n');
    const out = condenseErrorText(text);
    expect(out).toContain('at userFn (/app/tests/a.spec.ts:1:1)');
    expect(out).toContain('… (2 internal frames)');
    expect(out).toContain('at other (/app/tests/b.spec.ts:4:4)');
    expect(out).not.toContain('node_modules');
  });

  test('applies a character budget with a truncation marker when there is no stack', () => {
    expect(condenseErrorText('a very long message', 5)).toBe('a ver\n[truncated]');
  });

  test('returns short no-stack text unchanged', () => {
    expect(condenseErrorText('short')).toBe('short');
  });
});

import { describe, test, expect } from 'vitest';
import { HIDDEN_VALUE } from '@piwitests/core/mask';
import { readAssertion, readCallResult, shownStart } from '../../server/utils/trace-call-values';

const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4)}`;

describe('readCallResult', () => {
  test("writes each of Playwright's serialized values as the trace viewer prints it", () => {
    const value = (v: unknown) => readCallResult({ value: v })!.value;
    expect(value({ s: 'Evidence' })).toBe('"Evidence"');
    expect(value({ n: 42 })).toBe('42');
    expect(value({ b: false })).toBe('false');
    expect(value({ v: 'undefined' })).toBe('undefined');
    expect(value({ v: 'NaN' })).toBe('NaN');
    expect(value({ d: '2026-12-02T10:00:00.000Z' })).toBe('2026-12-02T10:00:00.000Z');
    expect(value({ bi: '9007199254740993' })).toBe('9007199254740993n');
    expect(value({ r: { p: 'pa(y|id)', f: 'i' } })).toBe('/pa(y|id)/i');
    expect(value({ e: { n: 'TypeError', m: 'x is not a function\nmore', s: 'stack' } })).toBe(
      'TypeError: x is not a function',
    );
    expect(value({ h: 0 })).toBe('<JSHandle>');
    expect(value({ ta: { b: 'AAE=', k: 'ui8' } })).toBe('<TypedArray>');
    expect(value({ a: [{ v: 'null' }, { o: [{ k: 'stock', v: { n: 3 } }], id: 2 }], id: 1 })).toBe(
      '[null, { stock: 3 }]',
    );
    expect(value({ o: [{ k: 'self', v: { ref: 1 } }], id: 1 })).toBe('{ self: [Circular] }');
    expect(value({ a: [{ o: [{ k: 'x', v: { n: 1 } }], id: 2 }, { ref: 2 }], id: 1 })).toBe('[{ x: 1 }, { x: 1 }]');
    expect(value({ fn: 'myHelper' })).toBe('[Function: myHelper]');
  });

  test("writes the protocol's own values: a channel object, a string, an object, a list", () => {
    expect(readCallResult({ page: '<Page>' })).toEqual({ page: '<Page>' });
    expect(readCallResult({ elements: ['<ElementHandle>'] })).toEqual({ elements: '[<ElementHandle>]' });
    expect(readCallResult({ value: '<Button>' })).toEqual({ value: '"<Button>"' });
    expect(readCallResult({ value: 'Checkout' })).toEqual({ value: '"Checkout"' });
    expect(readCallResult({ values: ['de'] })).toEqual({ values: '["de"]' });
    expect(readCallResult({ response: { status: 200, ok: true } })).toEqual({
      response: '{ status: 200, ok: true }',
    });
  });

  test('a call that returned nothing has no result', () => {
    expect(readCallResult(undefined)).toBeUndefined();
    expect(readCallResult({})).toBeUndefined();
    expect(readCallResult('<Page>')).toBeUndefined();
  });

  test("hides a credential: a key named like one, a header pair's value, a credential's shape, a URL's token", () => {
    const shown = JSON.stringify([
      readCallResult({ value: { o: [{ k: 'password', v: { s: 'hunter2pw' } }] } }),
      readCallResult({
        response: {
          headers: [
            { name: 'set-cookie', value: 'sid=COOKIE12345' },
            { name: 'x', value: 'kept' },
          ],
        },
      }),
      readCallResult({
        value: {
          a: [
            {
              o: [
                { k: 'name', v: { s: 'Authorization' } },
                { k: 'value', v: { s: 'Basic QQ' } },
              ],
            },
          ],
        },
      }),
      readCallResult({ value: { s: `token ${TOKEN}` } }),
      readCallResult({ value: { u: 'https://app.test/cb?access_token=SECRET123' } }),
      readCallResult({
        value: { e: { m: 'GET https://x.test/cb?access_token=SECRET456 failed: password=hunter5pw' } },
      }),
      readCallResult({ value: { o: [{ k: TOKEN, v: { b: true } }] } }),
      readCallResult({ snapshot: '- textbox "Password": hunter6pw' }, 'ariaSnapshot'),
    ]);
    for (const secret of [
      'hunter2pw',
      'COOKIE12345',
      'Basic QQ',
      TOKEN,
      'SECRET123',
      'SECRET456',
      'hunter5pw',
      'hunter6pw',
    ]) {
      expect(shown).not.toContain(secret);
    }
    expect(shown).toContain(HIDDEN_VALUE);
    expect(shown).toContain('kept');
  });

  test('cuts a long value: a long string, a long list and a deep object', () => {
    const long = readCallResult({ value: { s: 'x'.repeat(10_000) } })!.value!;
    expect(long.length).toBeLessThanOrEqual(2001);
    const list = readCallResult({ value: { a: Array.from({ length: 5000 }, (_, n) => ({ n })) } })!.value!;
    expect(list.endsWith(', …]')).toBe(true);
    let deep: unknown = { n: 1 };
    for (let level = 0; level < 20; level++) deep = { o: [{ k: 'child', v: deep }] };
    expect(readCallResult({ value: deep })!.value).toContain('…');
    const content = readCallResult({ value: '<html>'.padEnd(5_000_000, 'x') })!.value!;
    expect(content.length).toBeLessThanOrEqual(2001);
  });

  test('hides a secret the cut would split: masked whole first, and dropped where the read stopped', () => {
    const atCut = readCallResult({ value: { s: `${'x'.repeat(1990)} ${TOKEN}` } })!.value!;
    expect(atCut).not.toContain('ghp_');
    const named = readCallResult({ value: { s: `${'x'.repeat(1980)}{"password":"hunter6pw-and-more"}` } })!.value!;
    expect(named).not.toContain('hun');
    const shrunk = shownStart(`${'x'.repeat(2240)}TOKENTOKENTOKENTOKENTOKEN`, 2000, (text) => text.replace(/x+/, ''));
    expect(shrunk).toBe('…');
  });
});

describe('readAssertion', () => {
  test('reads the matcher and its negation from the title of a runner or of an older trace', () => {
    expect(
      readAssertion({ parts: [{ class: 'Test', title: 'Expect "not toBeVisible"' }], secretField: false }),
    ).toEqual({ matcher: 'toBeVisible', negated: true });
    expect(readAssertion({ parts: [{ class: 'Test', title: 'Expect "soft toHaveURL"' }], secretField: false })).toEqual(
      { matcher: 'toHaveURL', negated: false },
    );
    expect(
      readAssertion({ parts: [{ class: 'Frame', apiName: 'expect.not.toHaveText' }], secretField: false }),
    ).toEqual({ matcher: 'toHaveText', negated: true });
    const named = (apiName: string) => readAssertion({ parts: [{ class: 'Frame', apiName }], secretField: false });
    expect(named('expect.soft.toHaveText')).toEqual({ matcher: 'toHaveText', negated: false });
    expect(named('expect.poll.not.toBe')).toEqual({ matcher: 'toBe', negated: true });
    expect(named('expect.toHaveScreenshot(checkout.png)')).toEqual({ matcher: 'toHaveScreenshot', negated: false });
    expect(
      readAssertion({
        parts: [{ class: 'Test', title: 'Expect "toHaveScreenshot(checkout.png)"' }],
        secretField: false,
      }),
    ).toEqual({ matcher: 'toHaveScreenshot', negated: false });
  });

  test("a passing assertion the test gave a message: its matcher from the library call's expression", () => {
    const parts = (expression: string) => [
      { class: 'Test', title: 'pay button', params: { locator: "getByRole('button')" } },
      { class: 'Frame', params: { expression, isNot: false } },
    ];
    expect(readAssertion({ parts: parts('to.be.enabled'), secretField: false })).toEqual({
      matcher: 'toBeEnabled',
      negated: false,
      locator: "getByRole('button')",
      message: 'pay button',
    });
    expect(readAssertion({ parts: parts('to.have.url'), secretField: false }).matcher).toBe('toHaveURL');
  });

  test("reads what a library call expected: a text, a pattern, a number, a value; never a type's name", () => {
    const library = (params: Record<string, unknown>) =>
      readAssertion({ parts: [{ class: 'Frame', title: 'Expect "toHaveText"', params }], secretField: false }).expected;
    expect(library({ expectedText: [{ string: 'Paid' }] })).toBe('"Paid"');
    expect(library({ expectedText: [{ regexSource: 'pa(y|id)', regexFlags: 'i' }] })).toBe('/pa(y|id)/i');
    expect(library({ expectedNumber: 3 })).toBe('3');
    expect(library({ expectedValue: { value: { s: '- heading' }, handles: [] } })).toBe('"- heading"');
    expect(library({ expectedValue: { value: { v: 'undefined' }, handles: [] } })).toBeUndefined();
    const runner = readAssertion({
      parts: [
        {
          class: 'Test',
          title: 'Expect "toBeEnabled"',
          params: { locator: "getByRole('button')", expected: 'Object' },
        },
      ],
      secretField: false,
    });
    expect(runner).toEqual({ matcher: 'toBeEnabled', negated: false, locator: "getByRole('button')" });
    const listed = readAssertion({
      parts: [
        { class: 'Test', title: 'Expect "toHaveText"', params: { expected: '[Object, Object]' } },
        { class: 'Frame', params: { expectedText: [{ regexSource: 'Paid' }, { regexSource: 'Due' }] } },
      ],
      secretField: false,
    });
    expect(listed.expected).toBe('[/Paid/, /Due/]');
  });

  test('a failed assertion: what it received, its timeout and the message the test gave it', () => {
    const error =
      'Error: the total\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: 41\nReceived: 42';
    expect(
      readAssertion({
        parts: [{ class: 'Test', title: 'the total', params: { expected: '41' } }],
        error,
        secretField: false,
      }),
    ).toEqual({ matcher: 'toBe', negated: false, expected: '41', received: '42', message: 'the total' });
    const timeout = readAssertion({
      parts: [{ class: 'Frame', title: 'Expect "toBeEnabled"', params: { isNot: false, timeout: 500 } }],
      error:
        "Error: expect(locator).toBeEnabled() failed\n\nLocator: getByRole('button')\nExpected: enabled\nReceived: disabled",
      secretField: false,
    });
    expect(timeout).toMatchObject({ expected: 'enabled', received: 'disabled', timeoutMs: 500 });
    const passed = readAssertion({
      parts: [{ class: 'Frame', title: 'Expect "toBeEnabled"', params: { timeout: 500 } }],
      secretField: false,
    });
    expect(passed.timeoutMs).toBeUndefined();
  });

  test('hides what an assertion on a field that holds a secret expected and received', () => {
    const error = 'Error: expect(locator).toHaveValue(expected) failed\n\nExpected: "hunter2"\nReceived: "hunter3"';
    const shown = readAssertion({
      parts: [
        {
          class: 'Test',
          title: 'Expect "toHaveValue"',
          params: { locator: "getByLabel('Password')", expected: 'hunter2' },
        },
      ],
      error,
      secretField: true,
    });
    expect(shown).toMatchObject({ expected: HIDDEN_VALUE, received: HIDDEN_VALUE });
    expect(JSON.stringify(shown)).not.toMatch(/hunter/);
  });
});

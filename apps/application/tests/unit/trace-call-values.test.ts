import { describe, test, expect } from 'vitest';
import { HIDDEN_VALUE } from '@piwitests/core/mask';
import { readAssertion, readCallResult } from '../../server/utils/trace-call-values';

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
  });

  test("writes the protocol's own values: a channel object, a string, an object, a list", () => {
    expect(readCallResult({ page: '<Page>' })).toEqual({ page: '<Page>' });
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
    ]);
    for (const secret of ['hunter2pw', 'COOKIE12345', 'Basic QQ', TOKEN, 'SECRET123']) {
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

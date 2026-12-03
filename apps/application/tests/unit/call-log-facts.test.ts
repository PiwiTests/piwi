import { describe, test, expect } from 'vitest';
import { callLogFacts, retryLineIndexes } from '#shared/call-log-facts';

/** The call log of a click on a disabled button, as `public/demo/traces/checkout-pay-timeout.zip` records it. */
const DISABLED_CLICK = [
  "waiting for getByRole('button', { name: 'Confirming total…' })",
  '  locator resolved to <button id="pay" disabled class="primary">Confirming total…</button>',
  'attempting click action',
  '  waiting for element to be visible, enabled and stable',
  '  element is not enabled',
  'retrying click action',
  '  waiting for element to be visible, enabled and stable',
  '  element is not enabled',
  'retrying click action',
  '  waiting 20ms',
  '  waiting for element to be visible, enabled and stable',
  '  element is not enabled',
];

/** A failing `toBeEnabled`, as Playwright 1.65 records it (`tests/fixtures/trace-evidence-1.65.zip`). */
const DISABLED_EXPECT = [
  'taking page screenshot',
  "Expect \"toBeEnabled\" getByRole('button', { name: 'Pay now' }) with timeout 500ms",
  "waiting for getByRole('button', { name: 'Pay now' })",
  '  locator resolved to <button disabled>Pay now</button>',
  '  unexpected value "disabled"',
  '  locator resolved to <button disabled>Pay now</button>',
  '  unexpected value "disabled"',
  '  locator resolved to <button disabled>Pay now</button>',
  '  unexpected value "disabled"',
];

/** A passing `toHaveText`, as Playwright 1.65 records it: the check that passed logs no line of its own. */
const PASSED_EXPECT = [
  "waiting for getByTestId('cart-total')",
  '  locator resolved to <strong>$95.00</strong>',
  '  unexpected value "$95.00"',
  '  locator resolved to <strong>$85.50</strong>',
];

describe('callLogFacts', () => {
  test('a click on a disabled button: its state, the element, its retries and what it waited for', () => {
    expect(callLogFacts(DISABLED_CLICK, true)).toEqual({
      failed: true,
      state: 'not-enabled',
      stateLine: 'element is not enabled',
      resolvedTo: '<button id="pay" disabled class="primary">Confirming total…</button>',
      retries: 2,
      waitedFor: ['visible', 'enabled', 'stable'],
    });
  });

  test('a failed assertion: the value it received, and its checks after the first', () => {
    const facts = callLogFacts(DISABLED_EXPECT, true);
    expect(facts).toMatchObject({
      received: '"disabled"',
      retries: 2,
      resolvedTo: '<button disabled>Pay now</button>',
    });
    expect(facts.waitedFor).toEqual([]);
  });

  test('a passed assertion: each check that failed before the one that passed is a retry', () => {
    expect(callLogFacts(PASSED_EXPECT, false)).toEqual({
      failed: false,
      retries: 1,
      resolvedTo: '<strong>$85.50</strong>',
      waitedFor: [],
    });
  });

  test('a call that passed has no state: one its log reported before it passed is stale', () => {
    const facts = callLogFacts(
      ["waiting for locator('#name')", 'attempting fill action', '  element is not enabled', 'retrying fill action'],
      false,
    );
    expect(facts.state).toBeUndefined();
    expect(facts.retries).toBe(1);
  });

  test('counts the retries of an action named in several words', () => {
    const lines = [
      'attempting select option action',
      'retrying select option action, attempt #1',
      'retrying move and up action',
    ];
    expect(callLogFacts(lines, false).retries).toBe(2);
  });

  test('reads the lines of an error, bulleted', () => {
    expect(
      callLogFacts(
        DISABLED_CLICK.map((line) => `  - ${line.trim()}`),
        true,
      ),
    ).toEqual(callLogFacts(DISABLED_CLICK, true));
  });

  test('names the element that took the pointer events', () => {
    const facts = callLogFacts(
      [
        "waiting for getByRole('button', { name: 'Pay' })",
        '  locator resolved to <button>Pay</button>',
        'attempting click action',
        '  waiting for element to be visible, enabled and stable',
        '  element is visible, enabled and stable',
        '  scrolling into view if needed',
        '  done scrolling',
        '  <div class="overlay"></div> intercepts pointer events',
        'retrying click action',
      ],
      true,
    );
    expect(facts.state).toBe('intercepts-pointer');
    expect(facts.interceptedBy).toBe('<div class="overlay"></div>');
    expect(facts.retries).toBe(1);
  });

  test('a locator that matched nothing, how many a count matched, and a log with nothing to read', () => {
    expect(callLogFacts(["waiting for locator('#missing')"], true)).toEqual({
      failed: true,
      state: 'not-found',
      stateLine: "waiting for locator('#missing')",
      retries: 0,
      waitedFor: [],
    });
    expect(callLogFacts(["waiting for locator('li')", '  locator resolved to 0 elements'], true)).toMatchObject({
      state: 'resolved-count',
      matched: 0,
    });
    expect(callLogFacts([], true)).toEqual({ failed: true, state: 'unknown', retries: 0, waitedFor: [] });
  });

  test('hides a secret the element printed', () => {
    const facts = callLogFacts(
      [
        "waiting for locator('#token')",
        '  locator resolved to <input id="token" value="eyJabcdefghij.abcdefghij.abcdefghij"/>',
      ],
      true,
    );
    expect(facts.resolvedTo).not.toContain('eyJabcdefghij.abcdefghij.abcdefghij');
  });
});

describe('retryLineIndexes', () => {
  test("marks an action's retries, as many as its facts count", () => {
    expect(retryLineIndexes(DISABLED_CLICK, true)).toEqual([5, 8]);
    expect(retryLineIndexes(DISABLED_CLICK, true)).toHaveLength(callLogFacts(DISABLED_CLICK, true).retries);
  });

  test('marks each check an assertion made again, not the one it gave up at', () => {
    expect(retryLineIndexes(DISABLED_EXPECT, true)).toEqual([4, 6]);
    expect(retryLineIndexes(PASSED_EXPECT, false)).toEqual([2]);
    expect(retryLineIndexes(PASSED_EXPECT, false)).toHaveLength(callLogFacts(PASSED_EXPECT, false).retries);
  });

  test('marks nothing in a call that succeeded at its first try', () => {
    expect(retryLineIndexes(["waiting for getByRole('link')", 'attempting click action'], false)).toEqual([]);
  });
});

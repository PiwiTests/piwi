import { describe, test, expect } from 'vitest';
import { callLogFacts } from '#shared/call-log-facts';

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

describe('callLogFacts', () => {
  test('a click on a disabled button: its state, the element, its retries and what it waited for', () => {
    expect(callLogFacts(DISABLED_CLICK)).toEqual({
      state: 'not-enabled',
      stateLine: 'element is not enabled',
      resolvedTo: '<button id="pay" disabled class="primary">Confirming total…</button>',
      retries: 2,
      waitedFor: ['visible', 'enabled', 'stable'],
    });
  });

  test("an assertion's retries are its checks after the first", () => {
    const facts = callLogFacts(DISABLED_EXPECT);
    expect(facts.retries).toBe(2);
    expect(facts.resolvedTo).toBe('<button disabled>Pay now</button>');
    expect(facts.waitedFor).toEqual([]);
  });

  test('names the element that took the pointer events', () => {
    const facts = callLogFacts([
      "waiting for getByRole('button', { name: 'Pay' })",
      '  locator resolved to <button>Pay</button>',
      'attempting click action',
      '  waiting for element to be visible, enabled and stable',
      '  element is visible, enabled and stable',
      '  scrolling into view if needed',
      '  done scrolling',
      '  <div class="overlay"></div> intercepts pointer events',
      'retrying click action',
    ]);
    expect(facts.state).toBe('intercepts-pointer');
    expect(facts.interceptedBy).toBe('<div class="overlay"></div>');
    expect(facts.retries).toBe(1);
  });

  test('a locator that matched nothing, and a log with nothing to read', () => {
    expect(callLogFacts(["waiting for locator('#missing')"])).toEqual({
      state: 'not-found',
      stateLine: "waiting for locator('#missing')",
      retries: 0,
      waitedFor: [],
    });
    expect(callLogFacts([])).toEqual({ state: 'unknown', retries: 0, waitedFor: [] });
  });

  test('hides a secret the element printed', () => {
    const facts = callLogFacts([
      "waiting for locator('#token')",
      '  locator resolved to <input id="token" value="eyJabcdefghij.abcdefghij.abcdefghij"/>',
    ]);
    expect(facts.resolvedTo).not.toContain('eyJabcdefghij.abcdefghij.abcdefghij');
  });
});

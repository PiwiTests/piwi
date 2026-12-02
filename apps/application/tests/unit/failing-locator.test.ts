import { describe, test, expect } from 'vitest';
import { failingLocatorTarget } from '#shared/failing-locator';
import { parsePlaywrightError } from '#shared/error-parse';

const waitingFor = (locator: string) =>
  `TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for ${locator}\n\n    at tests/cart.spec.ts:9:5`;

describe('failingLocatorTarget', () => {
  test('reads a name holding an escaped apostrophe', () => {
    expect(failingLocatorTarget(waitingFor("getByRole('button', { name: 'Don\\'t save' })"))).toEqual({
      method: 'getByRole',
      role: 'button',
      name: "Don't save",
      nameRegex: null,
      testId: null,
      exact: false,
    });
  });

  test('reads a regex name as its source and flags', () => {
    expect(failingLocatorTarget(waitingFor("getByRole('button', { name: /save/i })"))).toMatchObject({
      role: 'button',
      name: null,
      nameRegex: { source: 'save', flags: 'i' },
    });
    expect(failingLocatorTarget(waitingFor('getByText(/^Total/)'))).toMatchObject({
      method: 'getByText',
      name: null,
      nameRegex: { source: '^Total', flags: '' },
    });
  });

  test('reads a double-quoted string and the exact option', () => {
    const target = failingLocatorTarget(waitingFor('getByRole("heading", { name: "Users", exact: true })'))!;
    expect(target).toMatchObject({ role: 'heading', name: 'Users', exact: true });
  });

  test('reads the leaf of a chained locator', () => {
    const target = failingLocatorTarget(
      waitingFor("getByRole('form', { name: 'Shipping' }).getByLabel('Country').first()"),
    )!;
    expect(target).toMatchObject({ method: 'getByLabel', role: null, name: 'Country' });
  });

  test('reads a getByTestId test id', () => {
    expect(failingLocatorTarget(waitingFor("getByTestId('checkout-total')"))).toMatchObject({
      method: 'getByTestId',
      testId: 'checkout-total',
      name: null,
      role: null,
    });
  });

  test('accepts an already parsed error', () => {
    const parsed = parsePlaywrightError(waitingFor("getByText('Welcome back')"));
    expect(failingLocatorTarget(parsed)).toMatchObject({ method: 'getByText', name: 'Welcome back' });
  });

  test('null for an error with no locator', () => {
    expect(failingLocatorTarget("TypeError: Cannot read properties of undefined (reading 'id')")).toBeNull();
    expect(failingLocatorTarget(null)).toBeNull();
  });
});

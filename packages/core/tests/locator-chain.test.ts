import { describe, expect, test } from 'vitest';
import {
  canonicalLocator,
  isLocatorChainMethod,
  locatorCallValues,
  parseLeafLocatorCall,
  locatorScopes,
  locatorTarget,
  parseLocatorChain,
  quoteJsString,
  renderLocatorChain,
  scanLocatorChain,
  withoutOnlyVisibleLinks,
  tryParseLocatorChain,
} from '../src/locator-chain';

describe('parseLocatorChain', () => {
  // Every expression below is printed verbatim by Playwright 1.63's formatter.
  test.each([
    "getByRole('button', { name: 'Save' })",
    "getByRole('button', { name: 'Save', exact: true })",
    "getByRole('form', { name: 'Shipping' }).getByLabel('Country')",
    "locator('.field').filter({ hasText: 'Country' }).locator('select')",
    "locator('.field').filter({ has: getByRole('combobox') }).first()",
    "getByRole('row', { name: 'Acme' }).getByRole('button', { name: 'Delete' }).first()",
    "locator('iframe#pay').contentFrame().getByRole('textbox', { name: 'Card' })",
    "getByText('France').locator('..')",
    'getByText(/total: \\d+/i)',
    "getByRole('heading', { name: 'Orders', level: 2 })",
    "getByTestId('address-form').nth(2)",
    "getByRole('button').and(getByTitle('Subscribe'))",
    "getByLabel('Country').or(getByRole('combobox'))",
    "locator('.item').filter({ visible: true })",
  ])('round-trips %s', (expr) => {
    expect(renderLocatorChain(parseLocatorChain(expr))).toBe(expr);
  });

  test('normalizes quotes, spacing and a page. prefix', () => {
    expect(canonicalLocator(`await page.getByRole("button",{name:"Save"})`)).toBe(
      "getByRole('button', { name: 'Save' })",
    );
  });

  test('keeps escaped quotes inside strings', () => {
    const chain = parseLocatorChain("getByText('It\\'s done')");
    expect(chain.calls[0]!.args[0]).toEqual({ type: 'string', value: "It's done" });
    expect(renderLocatorChain(chain)).toBe("getByText('It\\'s done')");
  });

  test.each([
    ['a CR LF pair', 'a\r\nb'],
    ['a tab', 'a\tb'],
    ['an escape character', '\u001b[31m'],
    ['a backspace and a form feed', '\b\f'],
    ['quotes of both kinds and a backslash', `it's "done" \\ ok`],
    ['an emoji', 'Save 💾'],
  ])('renders and reads back %s as Playwright prints it', (_label, text) => {
    // Playwright quotes with JSON.stringify inside single quotes.
    const printed = `getByText('${JSON.stringify(text).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}')`;
    const chain = parseLocatorChain(printed);
    expect(chain.calls[0]!.args[0]).toEqual({ type: 'string', value: text });
    expect(renderLocatorChain(chain)).toBe(printed);
  });

  test('decodes \\x, \\u{…} and \\v escapes', () => {
    expect(parseLocatorChain("getByText('\\x41\\u{1F4BE}\\v')").calls[0]!.args[0]).toEqual({
      type: 'string',
      value: 'A💾\v',
    });
  });

  test.each([
    ['an unknown method', "getByRole('button').click()"],
    ['a narrowing call first', 'first()'],
    ['trailing text', "getByText('a') and more"],
    ['an unterminated string', "getByText('a"],
    ['arbitrary code', "locator(eval('1'))"],
    ['getByRef', "getByRef('e2')"],
    ['getByRef as a link', "getByRole('dialog').getByRef('e2')"],
    ['within first', "within(getByRole('dialog'))"],
    ['within without a locator', "getByRole('button').within('dialog')"],
    ['within with two locators', "getByRole('button').within(getByRole('dialog'), getByRole('main'))"],
    ['describe first', "describe('Submit')"],
    ['describe without a string', "getByRole('button').describe(1)"],
    ['describe with two strings', "getByRole('button').describe('Submit', 'button')"],
  ])('refuses %s', (_label, expr) => {
    expect(tryParseLocatorChain(expr)).toBeNull();
  });
});

describe('within() and describe(), as Playwright prints them', () => {
  test.each([
    // `a.within(b)` is `b.locator(a)`, as Playwright's client builds it.
    [
      "getByRole('button', { name: 'Save' }).within(getByRole('dialog'))",
      "getByRole('dialog').locator(getByRole('button', { name: 'Save' }))",
    ],
    [
      "getByRole('row').getByRole('button').within(getByTestId('orders')).first()",
      "getByTestId('orders').locator(getByRole('row').getByRole('button')).first()",
    ],
    [
      "getByText('Total').within(locator('aside').filter({ hasText: 'Cart' }))",
      "locator('aside').filter({ hasText: 'Cart' }).locator(getByText('Total'))",
    ],
    [
      "getByRole('button').within(getByRole('dialog')).within(getByRole('main'))",
      "getByRole('main').locator(getByRole('dialog').locator(getByRole('button')))",
    ],
    [
      "locator('.row').filter({ has: getByText('Ada').within(getByRole('cell')) })",
      "locator('.row').filter({ has: getByRole('cell').locator(getByText('Ada')) })",
    ],
    ["getByRole('button', { name: 'Pay' }).describe('Pay button')", "getByRole('button', { name: 'Pay' })"],
    ['getByRole(\'listitem\').describe("Cart line").nth(2)', "getByRole('listitem').nth(2)"],
    [
      "getByRole('button').describe('Save').within(getByRole('dialog').describe('Editor'))",
      "getByRole('dialog').locator(getByRole('button'))",
    ],
  ])('reads %s', (written, printed) => {
    expect(canonicalLocator(written)).toBe(printed);
  });

  test('a spec line reads the same as the chain Playwright prints', () => {
    expect(
      canonicalLocator("await page.getByRole('button', { name: 'Save' }).describe('Save').within(getByRole('dialog'))"),
    ).toBe("getByRole('dialog').locator(getByRole('button', { name: 'Save' }))");
  });

  test('a within() targets the locator() call it builds, inside the locator it was given', () => {
    const chain = parseLocatorChain("getByRole('button', { name: 'Save' }).within(getByRole('dialog'))");
    expect(locatorTarget(chain)).toBe("locator(getByRole('button', { name: 'Save' }))");
    expect(locatorScopes(chain)).toEqual(["getByRole('dialog')"]);
  });

  test('scanLocatorChain spans the text each call was read from', () => {
    const text = "getByRole('button').describe('Save').within(getByRole('dialog').first()).click()";
    const scanned = scanLocatorChain(text)!;
    expect(renderLocatorChain(scanned.chain)).toBe("getByRole('dialog').first().locator(getByRole('button'))");
    expect(scanned.spans.map((s) => text.slice(s.start, s.end))).toEqual([
      "getByRole('dialog')",
      'first()',
      "getByRole('button').describe('Save')",
    ]);
    expect(text.slice(scanned.end)).toBe('.click()');
  });

  test('a describe() link has no span', () => {
    const text = "getByRole('listitem').describe('Cart line').nth(2) to be visible";
    const scanned = scanLocatorChain(text)!;
    expect(scanned.spans.map((s) => text.slice(s.start, s.end))).toEqual(["getByRole('listitem')", 'nth(2)']);
    expect(text.slice(scanned.end)).toBe(' to be visible');
  });

  test('a scan stops before a within() that holds no locator, as before any link it cannot read', () => {
    const text = "getByRole('button').within(page.getByRole('dialog')).click()";
    const scanned = scanLocatorChain(text)!;
    expect(renderLocatorChain(scanned.chain)).toBe("getByRole('button')");
    expect(text.slice(scanned.end)).toBe(".within(page.getByRole('dialog')).click()");
  });

  test('within and describe are links of a chain; getByRef is not', () => {
    expect(isLocatorChainMethod('within')).toBe(true);
    expect(isLocatorChainMethod('describe')).toBe(true);
    expect(isLocatorChainMethod('visible')).toBe(true);
    expect(isLocatorChainMethod('owner')).toBe(true);
    expect(isLocatorChainMethod('getByRef')).toBe(false);
  });
});

describe('scanLocatorChain', () => {
  test('reads the chain at the start of the text and stops where it ends', () => {
    const text = "getByRole('row', { name: 'A (b)' }).getByRole('button').first().click() to be visible";
    const scanned = scanLocatorChain(text)!;
    expect(renderLocatorChain(scanned.chain)).toBe("getByRole('row', { name: 'A (b)' }).getByRole('button').first()");
    expect(scanned.spans.map((s) => text.slice(s.start, s.end))).toEqual([
      "getByRole('row', { name: 'A (b)' })",
      "getByRole('button')",
      'first()',
    ]);
    expect(text.slice(scanned.end)).toBe('.click() to be visible');
  });

  test('null when the text does not start with a locator call', () => {
    expect(scanLocatorChain("getByRole('button")).toBeNull();
    expect(scanLocatorChain('waiting for')).toBeNull();
  });
});

describe('locatorTarget and locatorScopes', () => {
  test('a chained field: the label is the target, the form the scope', () => {
    const chain = parseLocatorChain("getByRole('form', { name: 'Shipping' }).getByLabel('Country')");
    expect(locatorTarget(chain)).toBe("getByLabel('Country')");
    expect(locatorScopes(chain)).toEqual(["getByRole('form', { name: 'Shipping' })"]);
  });

  test('a filtered container stays whole as the scope', () => {
    const chain = parseLocatorChain("locator('.field').filter({ hasText: 'Country' }).locator('select')");
    expect(locatorTarget(chain)).toBe("locator('select')");
    expect(locatorScopes(chain)).toEqual(["locator('.field').filter({ hasText: 'Country' })"]);
  });

  test('a single call has no scope and is its own target', () => {
    const chain = parseLocatorChain("getByTestId('order-total').first()");
    expect(locatorTarget(chain)).toBe("getByTestId('order-total')");
    expect(locatorScopes(chain)).toEqual([]);
  });
});

describe('parseLeafLocatorCall and locatorCallValues', () => {
  test('the leaf is the last locating call, past narrowing calls', () => {
    const leaf = parseLeafLocatorCall(
      "getByRole('row', { name: 'Acme' }).getByRole('button', { name: 'Delete' }).first()",
    );
    expect(leaf && locatorCallValues(leaf)).toEqual(['button', { name: 'Delete' }]);
    expect(leaf?.method).toBe('getByRole');
  });

  test('values keep options and drop nested locators', () => {
    const leaf = parseLeafLocatorCall("locator('.field', { has: getByRole('combobox'), hasText: 'Country' })");
    expect(leaf && locatorCallValues(leaf)).toEqual(['.field', { hasText: 'Country' }]);
  });

  test('regexes are dropped, or kept as text for display', () => {
    const leaf = parseLeafLocatorCall("getByRole('button', { name: /pay/i })")!;
    expect(locatorCallValues(leaf)).toEqual(['button', {}]);
    expect(locatorCallValues(leaf, { regexAsText: true })).toEqual(['button', { name: '/pay/i' }]);
  });

  test('null for text that is not a locator', () => {
    expect(parseLeafLocatorCall('not a locator')).toBeNull();
  });
});

describe('quoteJsString', () => {
  test('quotes the way Playwright prints a string, on one line', () => {
    expect(quoteJsString('Pay')).toBe("'Pay'");
    expect(quoteJsString(`Don't "stop"`)).toBe(`'Don\\'t "stop"'`);
    expect(quoteJsString('a\\b')).toBe("'a\\\\b'");
    expect(quoteJsString('a\nb\rc\u2028d\u2029e\u001b')).toBe("'a\\nb\\rc\\u2028d\\u2029e\\u001b'");
  });

  test('reads back as the same string', () => {
    for (const value of ["it's", 'a\\"b', 'line\nbreak', '\u2028\u2029', "x'), evil(('", "\\'"]) {
      const call = parseLocatorChain(`getByText(${quoteJsString(value)})`).calls[0]!;
      expect(call.args).toEqual([{ type: 'string', value }]);
    }
  });
});

describe('withoutOnlyVisibleLinks', () => {
  // The chains Playwright 1.66 reports for these calls in a context with `locateOnlyVisible`.
  test.each([
    ["getByRole('button', { name: 'Save' }).visible()", "getByRole('button', { name: 'Save' })"],
    ["getByRole('listitem').visible().nth(1)", "getByRole('listitem').nth(1)"],
    ["getByRole('listitem').filter({ hasText: 'b' }).visible()", "getByRole('listitem').filter({ hasText: 'b' })"],
    [
      "getByRole('listitem').visible().last().getByRole('generic').or(locator('b')).visible().first()",
      "getByRole('listitem').last().getByRole('generic').or(locator('b')).first()",
    ],
    [
      "getByRole('listitem').filter({ has: locator('b').visible().first() }).visible().nth(1)",
      "getByRole('listitem').filter({ has: locator('b').first() }).nth(1)",
    ],
    [
      "locator('iframe').contentFrame().getByRole('button').visible()",
      "locator('iframe').contentFrame().getByRole('button')",
    ],
  ])('reads %s as the test wrote it', (reported, written) => {
    expect(withoutOnlyVisibleLinks(reported)).toBe(written);
  });

  test('keeps a visible() Playwright adds nowhere, and a nested one at the end of its locator', () => {
    const own = "getByRole('listitem').visible().filter({ has: locator('b').visible() }).getByRole('button')";
    expect(withoutOnlyVisibleLinks(own)).toBe(own);
  });

  test('keeps the text as given when it is no chain or holds no added link', () => {
    expect(withoutOnlyVisibleLinks('https://example.com/a.visible()')).toBe('https://example.com/a.visible()');
    expect(withoutOnlyVisibleLinks('getByText("it\'s")')).toBe('getByText("it\'s")');
  });
});

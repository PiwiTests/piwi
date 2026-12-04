/**
 * One model per test of the demo's projects 1 to 4, as the Test Map is for project 5: the steps its spec file runs,
 * each with its call site and the page it runs on, the requests its pages and its steps make, and the origin a run in
 * each environment tests. The seed generator builds every execution of a test from it, so a test's passing and
 * failing executions describe the same page, and a failure story runs the same steps up to its failing call. Pure
 * plain-JS module, read by the seed generator, the demo's run simulator and their tests.
 */

import { DEMO_PROJECTS, SOURCE_FILES, lineOf } from './failure-stories.mjs';

/**
 * Each project's origin in each environment its runs report: Production at the project's own domain, every other
 * environment at a host of its own. A developer's runs alternate between the local servers `development` lists.
 */
export const PROJECT_ORIGINS = {
  1: {
    production: ['https://checkout.example.com'],
    staging: ['https://staging.checkout.example.com'],
    integration: ['https://integration.checkout.example.com'],
    development: ['http://localhost:3000', 'http://localhost:5173'],
  },
  2: {
    production: ['https://api.shop.example.com'],
    staging: ['https://api.staging.shop.example.com'],
    integration: ['https://api.integration.shop.example.com'],
    development: ['http://localhost:8080'],
  },
  3: {
    production: ['https://design.example.com'],
    staging: ['https://staging.design.example.com'],
    integration: ['https://integration.design.example.com'],
    development: ['http://localhost:6006'],
  },
  4: {
    production: ['https://m.shop.example.com'],
    staging: ['https://m.staging.shop.example.com'],
    integration: ['https://m.integration.shop.example.com'],
    development: ['http://localhost:3000'],
  },
};

/** The origin a run of `projectId` in `environment` tests; `index` picks among a developer's local servers. */
export function projectOrigin(projectId, environment, index = 0) {
  const origins = PROJECT_ORIGINS[projectId]?.[environment === 'local' ? 'development' : environment];
  return origins ? origins[index % origins.length] : null;
}

// A request: [method, path or absolute URL, status, resourceType (`fetch` when absent), contentType]. Only the requests
// the reporter records: documents and API calls, no script, stylesheet, font or image.
const doc = (path) => ['GET', path, 200, 'document', 'text/html'];
const api = (method, path, status = 200) => [method, path, status];

/** The requests each page makes as it loads, by project and path (a path with a query has requests of its own). */
const PAGES = {
  1: {
    '/checkout': [doc('/checkout'), api('GET', '/api/cart'), api('POST', '/api/checkout/quote')],
    '/orders/1042': [doc('/orders/1042'), api('GET', '/api/orders/1042')],
    '/cart': [doc('/cart'), api('GET', '/api/cart')],
    '/products/espresso-grinder': [doc('/products/espresso-grinder'), api('GET', '/api/products/espresso-grinder')],
    '/checkout/address': [doc('/checkout/address'), api('GET', '/api/addresses')],
  },
  2: {},
  3: {
    '/components/button': [doc('/components/button'), api('GET', '/api/tokens')],
    '/components/modal': [doc('/components/modal')],
    '/components/modal?content=long': [doc('/components/modal?content=long'), api('GET', '/api/content/long-article')],
    '/components/form': [doc('/components/form')],
    '/components/table': [
      doc('/components/table'),
      api('GET', '/api/table/rows?page=1'),
      api('GET', '/api/table/count'),
    ],
  },
  4: {
    '/': [doc('/'), api('GET', '/api/products/featured')],
    '/browse': [api('GET', '/api/categories')],
    '/products': [doc('/products'), api('GET', '/api/products')],
    '/products/42': [doc('/products/42'), api('GET', '/api/products/42')],
    '/notifications': [doc('/notifications'), api('GET', '/api/notifications')],
    '/checkout': [doc('/checkout'), api('GET', '/api/cart')],
  },
};

// The steps of a test, as its spec runs them. A locator step finds its call site by its locator (or `needle`), from
// the test's declaration on; `before` steps run in the file's beforeEach hook; `calls` are the requests the step
// makes, and `arrive` the page it leads to.
const goto = (path) => ({ kind: 'goto', path, needle: `goto('${path}')` });
const before = (path) => ({ ...goto(path), hook: true });
const fill = (locator, value, opts = {}) => ({ kind: 'fill', locator, value, ...opts });
const click = (locator, opts = {}) => ({ kind: 'click', locator, ...opts });
const tap = (locator, opts = {}) => ({ kind: 'tap', locator, ...opts });
const expectTo = (locator, matcher, opts = {}) => ({ kind: 'expect', locator, matcher, ...opts });
const check = (needle, matcher) => ({ kind: 'check', needle, matcher });
const waitFor = (selector) => ({
  kind: 'wait',
  locator: `locator('${selector}')`,
  needle: `waitForSelector('${selector}')`,
});
const evaluate = (locator, needle) => ({ kind: 'evaluate', locator, needle });
const dragTo = (locator, needle, opts = {}) => ({ kind: 'drag', locator, needle, ...opts });
const goBack = (arrive) => ({ kind: 'goBack', needle: 'page.goBack()', arrive });
const fetch = (method, path, status, needle) => ({ kind: 'fetch', method, path, status, needle });
const helper = (name) => ({ kind: 'helper', name });

const PAY = "getByRole('button', { name: 'Pay' })";
const EMAIL = "getByLabel('Email address')";
/** The email field by its role and a name both its labels hold: "Email address", and "Contact email" after ee12ab3. */
const ANY_EMAIL = "getByRole('textbox', { name: /email/i })";
const CONFIRMED = "getByText('Order confirmed')";

/** The helpers specs call, each in its own file. */
const HELPERS = {
  fillPaymentDetails: {
    file: 'tests/helpers/payment.ts',
    steps: [
      fill("getByLabel('Card number')", '4242 4242 4242 4242', { needle: 'TEST_CARD)' }),
      fill("getByLabel('Expiry date')", '12/30'),
      fill("getByLabel('CVV')", '123'),
      click(PAY, { calls: [api('POST', '/api/payments/authorize', 201)], arrive: '/orders/1042' }),
    ],
  },
  openDeliveryDatePicker: {
    file: 'tests/helpers/delivery.ts',
    steps: [click("getByLabel('Delivery date')", { calls: [api('GET', '/api/delivery/slots')] })],
  },
};

/** Each test's steps, by project and title. */
const TESTS = {
  1: {
    'should complete checkout with credit card': [
      before('/checkout'),
      fill(ANY_EMAIL, 'buyer@example.com'),
      helper('fillPaymentDetails'),
      expectTo(CONFIRMED, 'toBeVisible'),
    ],
    'should complete checkout with PayPal': [
      before('/checkout'),
      fill(ANY_EMAIL, 'buyer@example.com'),
      click("getByRole('button', { name: 'Continue with PayPal' })", {
        calls: [api('POST', '/api/payments/paypal/session', 201)],
      }),
      helper('fillPaymentDetails'),
      expectTo(CONFIRMED, 'toBeVisible'),
    ],
    'should complete checkout with Apple Pay': [
      before('/checkout'),
      fill(EMAIL, 'buyer@example.com'),
      click("getByRole('button', { name: 'Apple Pay' })", {
        calls: [api('POST', '/api/payments/apple-pay/session', 201)],
        arrive: '/orders/1042',
      }),
      expectTo(CONFIRMED, 'toBeVisible'),
    ],
    'should show error for expired card': [
      before('/checkout'),
      fill(ANY_EMAIL, 'buyer@example.com'),
      fill("getByLabel('Card number')", '4000 0000 0000 0069'),
      fill("getByLabel('Expiry date')", '01/20'),
      click(PAY, { calls: [api('POST', '/api/payments/authorize', 402)] }),
      expectTo("getByText('Your card has expired')", 'toBeVisible'),
    ],
    'should show error for invalid CVV': [
      before('/checkout'),
      fill("getByLabel('Card number')", '4242 4242 4242 4242'),
      fill("getByLabel('CVV')", '12'),
      click(PAY, { calls: [api('POST', '/api/payments/authorize', 422)] }),
      expectTo("getByText('Check your CVV')", 'toBeVisible'),
    ],
    'should add item to cart': [
      goto('/products/espresso-grinder'),
      click("getByRole('button', { name: 'Add to cart' })", { calls: [api('POST', '/api/cart/items', 201)] }),
      expectTo("getByTestId('cart-count')", 'toHaveText'),
    ],
    'should remove item from cart': [
      goto('/cart'),
      click("getByRole('button', { name: 'Remove' })", {
        calls: [api('DELETE', '/api/cart/items/espresso-grinder', 204)],
      }),
      expectTo("getByText('Your cart is empty')", 'toBeVisible'),
    ],
    'should update item quantity': [
      goto('/cart'),
      fill("getByLabel('Quantity')", '3', { calls: [api('PATCH', '/api/cart/items/espresso-grinder')] }),
      expectTo("getByTestId('cart-count')", 'toHaveText'),
    ],
    'should apply discount code': [
      goto('/cart'),
      fill("getByLabel('Coupon')", 'SPRING10'),
      click("getByRole('button', { name: 'Apply coupon' })", {
        calls: [api('POST', '/api/cart/coupon'), api('GET', '/api/cart')],
      }),
      expectTo("getByTestId('cart-discount')", 'toHaveText'),
    ],
    'should display cart total correctly': [
      goto('/cart'),
      click("getByRole('button', { name: 'Add to cart' })", { calls: [api('POST', '/api/cart/items', 201)] }),
      fill("getByLabel('Quantity')", '2', { calls: [api('PATCH', '/api/cart/items/espresso-grinder')] }),
      expectTo("getByTestId('cart-total')", 'toHaveText'),
    ],
    'should fill and save shipping address': [
      goto('/checkout/address'),
      fill("getByLabel('Full name')", 'Ada Lovelace'),
      fill("getByLabel('Street address')", '12 Analytical Row'),
      fill("getByLabel('City')", 'London'),
      click("getByRole('button', { name: 'Save address' })", { calls: [api('PUT', '/api/addresses/shipping')] }),
      expectTo("getByText('Address saved')", 'toBeVisible'),
    ],
    'should validate required address fields': [
      goto('/checkout/address'),
      click("getByRole('button', { name: 'Save address' })"),
      expectTo("getByText('Full name is required')", 'toBeVisible'),
      expectTo("getByText('Street address is required')", 'toBeVisible'),
    ],
  },
  2: {
    'POST /auth/login returns 200 with valid credentials': [
      fetch('POST', '/auth/login', 200, 'request.post('),
      check('expect(res.status()).toBe(200)', 'toBe'),
    ],
    'POST /auth/login returns 401 with invalid credentials': [
      fetch('POST', '/auth/login', 401, 'request.post('),
      check('expect(res.status()).toBe(401)', 'toBe'),
    ],
    'GET /auth/me returns current user': [
      fetch('POST', '/auth/login', 200, 'request.post('),
      check('expect(login.status()).toBe(200)', 'toBe'),
      fetch('GET', '/auth/me', 200, 'request.get('),
      check('expect(me.status()).toBe(200)', 'toBe'),
    ],
    'GET /products returns paginated list': [
      fetch('GET', '/products?page=1', 200, 'request.get('),
      check('expect(res.status())', 'toBe'),
      check('toHaveLength(20)', 'toHaveLength'),
    ],
    'GET /products/:id returns product details': [
      fetch('GET', '/products/42', 200, 'request.get('),
      check('expect(res.status())', 'toBe'),
      check('toMatchObject', 'toMatchObject'),
    ],
    'POST /products creates product (admin)': [
      fetch('POST', '/products', 201, 'request.post('),
      check('expect(res.status())', 'toBe'),
      check('toBeGreaterThan(0)', 'toBeGreaterThan'),
    ],
    'DELETE /products/:id removes product (admin)': [
      fetch('DELETE', '/products/42', 204, 'request.delete('),
      check('expect(res.status())', 'toBe'),
    ],
    'POST /orders creates order': [
      fetch('POST', '/orders', 201, 'request.post('),
      check('expect(res.status())', 'toBe'),
    ],
    'GET /orders/:id returns order details': [
      fetch('GET', '/orders/1001', 200, 'request.get('),
      check('expect(res.status())', 'toBe'),
    ],
    'PUT /orders/:id/status updates order status': [
      fetch('PUT', '/orders/1001/status', 200, 'request.put('),
      check("expect(body.status).toContain('confirmed')", 'toContain'),
    ],
    'GET /search returns results': [
      fetch('GET', '/search?q=grinder', 200, 'request.get('),
      check('expect(res.status())', 'toBe'),
      check('toBeGreaterThan(0)', 'toBeGreaterThan'),
    ],
    'GET /search handles empty query': [
      fetch('GET', '/search?q=', 200, 'request.get('),
      check('expect(res.status())', 'toBe'),
      check('toEqual([])', 'toEqual'),
    ],
    'GET /users/:id returns user profile': [
      fetch('GET', '/users/7', 200, 'request.get('),
      check('expect(res.status())', 'toBe'),
      check('toMatchObject', 'toMatchObject'),
    ],
    'PUT /users/:id updates user profile': [
      fetch('PUT', '/users/7', 200, 'request.put('),
      check('expect(res.status())', 'toBe'),
      check("toBe('Ada L.')", 'toBe'),
    ],
  },
  3: {
    'Button primary variant renders correctly': [
      before('/components/button'),
      click("getByRole('button')"),
      expectTo("locator('.btn-primary')", 'toHaveClass'),
    ],
    'Button disabled state renders correctly': [
      before('/components/button'),
      expectTo("getByRole('button', { name: 'Disabled' })", 'toBeDisabled'),
    ],
    'Button loading state renders correctly': [
      before('/components/button'),
      expectTo("getByRole('button', { name: 'Loading' })", 'toHaveAttribute'),
    ],
    'Modal opens and closes correctly': [
      goto('/components/modal'),
      click("getByRole('button', { name: 'Open modal' })"),
      waitFor('.modal.is-open'),
      click("getByRole('button', { name: 'Close' })"),
      expectTo("locator('.modal')", 'toBeHidden'),
    ],
    'Modal with large content scrolls correctly': [
      goto('/components/modal?content=long'),
      click("getByRole('button', { name: 'Open modal' })"),
      waitFor('.modal.is-open'),
      evaluate("locator('.modal-body')", "locator('.modal-body').evaluate"),
      expectTo("locator('.modal-footer')", 'toBeInViewport'),
    ],
    'Form validation shows errors correctly': [
      goto('/components/form'),
      fill("getByLabel('Email')", 'not-an-email'),
      click("getByRole('button', { name: 'Submit' })"),
      expectTo("getByText('Enter a valid email address')", 'toBeVisible'),
    ],
    'Form submit button disabled when invalid': [
      goto('/components/form'),
      fill("getByLabel('Email')", ''),
      expectTo("getByRole('button', { name: 'Submit' })", 'toBeDisabled'),
    ],
    'Table sorts by column correctly': [
      goto('/components/table'),
      click("getByRole('columnheader', { name: 'Name' })", { calls: [api('GET', '/api/table/rows?page=1&sort=name')] }),
      expectTo("getByRole('row').nth(1)", 'toContainText'),
    ],
    'Table pagination works correctly': [
      goto('/components/table'),
      click("getByRole('button', { name: 'Next page' })", { calls: [api('GET', '/api/table/rows?page=2')] }),
      expectTo("getByTestId('page-indicator')", 'toHaveText'),
    ],
    'Table search filters results': [
      goto('/components/table'),
      fill("getByRole('searchbox', { name: 'Search' })", 'Lovelace', {
        calls: [api('GET', '/api/table/rows?page=1&q=Lovelace')],
      }),
      expectTo("getByRole('row')", 'toHaveCount'),
    ],
  },
  4: {
    'Tab bar navigation works correctly': [
      goto('/'),
      click("getByRole('tab', { name: 'Browse' })", { arrive: '/browse' }),
      expectTo("getByRole('heading', { name: 'Browse' })", 'toBeVisible'),
    ],
    'Back gesture navigates correctly': [
      goto('/products'),
      goto('/products/42'),
      goBack('/products'),
      check('expect(page).toHaveURL', 'toHaveURL'),
    ],
    'Swipe to dismiss works': [
      goto('/notifications'),
      tap("getByRole('button', { name: 'Dismiss' }).first()", { calls: [api('DELETE', '/api/notifications/3', 204)] }),
      expectTo("getByTestId('notification')", 'toHaveCount'),
    ],
    'Pull to refresh triggers reload': [
      goto('/'),
      dragTo("locator('main')", 'feed.dragTo', { calls: [api('GET', '/api/products/featured?refresh=1')] }),
      expectTo("getByTestId('refresh-spinner')", 'toBeVisible'),
    ],
    'Text input shows keyboard on focus': [
      goto('/checkout'),
      fill("getByLabel('Delivery notes')", 'Leave at the door'),
      expectTo("locator('.keyboard-spacer')", 'toBeVisible'),
    ],
    'Date picker works correctly': [
      goto('/checkout'),
      helper('openDeliveryDatePicker'),
      expectTo("getByRole('dialog', { name: 'Choose date' })", 'toBeVisible'),
    ],
    'Images load with correct dimensions': [
      goto('/'),
      expectTo("getByRole('img', { name: 'Spring collection' })", 'toBeVisible', { needle: 'expect(hero)' }),
      evaluate("getByRole('img', { name: 'Spring collection' })", 'hero.evaluate'),
      check('toBe(1170)', 'toBe'),
    ],
  },
};

/** The spec file of a modeled test, as the project lists it. */
function specFileOf(projectId, title) {
  return DEMO_PROJECTS.find((p) => p.id === projectId)?.cases.find((c) => c.title === title)?.file ?? null;
}

/** The method a step calls, as its line spells it: Playwright reports a call's column at that name. */
function methodOf(step) {
  if (step.kind === 'expect' || step.kind === 'check') return `.${step.matcher}(`;
  if (step.kind === 'fetch') return `.${step.method.toLowerCase()}(`;
  return (
    { goto: 'goto(', goBack: 'goBack(', wait: 'waitForSelector(', drag: '.dragTo(' }[step.kind] ?? `.${step.kind}(`
  );
}

/**
 * `file:line:col` of the `nth` line holding `needle` from line `from` (1-based) of `file`: the column of the method the
 * step calls there.
 */
function callSite(file, needle, from, nth, method) {
  const lines = SOURCE_FILES[file];
  if (!lines) throw new Error(`demo test models: no source for ${file}`);
  // A test's calls end where the next test of its file is declared.
  const next = lines.findIndex((line, i) => i >= from && /^\s*test(\.(only|skip|fixme|fail))?\('/.test(line));
  const end = next < 0 ? lines.length : next;
  let seen = 0;
  for (let i = from - 1; i < end; i++) {
    if (!lines[i].includes(needle)) continue;
    if (seen === nth) {
      const at = lines[i].indexOf(method, lines[i].indexOf(needle) - method.length);
      if (at < 0) throw new Error(`demo test models: ${method} is not on ${file}:${i + 1}`);
      const column = at + (method.startsWith('.') ? 2 : 1);
      return `${file}:${i + 1}:${column}`;
    }
    seen++;
  }
  throw new Error(`demo test models: ${needle} is not in ${file} after line ${from}`);
}

/** A test's steps with helpers inlined, each with the file and the line its call site is searched from. */
function flatSteps(projectId, title) {
  const steps = TESTS[projectId]?.[title];
  if (!steps) return null;
  const file = specFileOf(projectId, title);
  const decl = lineOf(SOURCE_FILES[file], `test('${title.replace(/'/g, "\\'")}'`);
  return steps.flatMap((step) =>
    step.kind === 'helper'
      ? HELPERS[step.name].steps.map((s) => ({ ...s, file: HELPERS[step.name].file, from: 1 }))
      : [{ ...step, file, from: step.hook ? 1 : decl }],
  );
}

const STEP_WEIGHTS = { goto: 900, fill: 700, click: 700, tap: 600, drag: 800, expect: 500, check: 100 };

/**
 * A test's steps in the seed's step-template form (Playwright 1.63's shape: a bare title, its target in `subtitle`,
 * curated `params`), with the call site of each, the page a locator call runs on and whether it ran on arrival there.
 * Null for a test outside the model.
 */
export function testModelSteps(projectId, title, origin) {
  const steps = flatSteps(projectId, title);
  if (!steps) return null;
  const seen = new Map();
  let page = null;
  let arrival = true;
  return steps.map((step) => {
    const needle = step.needle ?? step.locator;
    const key = `${step.file}\x00${step.from}\x00${needle}`;
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    const location = callSite(step.file, needle, step.from, nth, methodOf(step));
    const weight = STEP_WEIGHTS[step.kind] ?? 400;
    if (step.kind === 'goto') {
      page = step.path.split('?')[0];
      arrival = true;
      return {
        title: 'Navigate',
        subtitle: step.path,
        category: 'navigation',
        weight,
        params: { url: `${origin}${step.path}` },
        location,
      };
    }
    if (step.kind === 'goBack') {
      page = step.arrive;
      arrival = true;
      return { title: 'Go back', category: 'navigation', weight: 600, location };
    }
    if (step.kind === 'fetch') {
      return {
        title: step.method,
        subtitle: step.path,
        category: 'action',
        weight: 900,
        params: { url: `${origin}${step.path}`, method: step.method },
        location,
      };
    }
    if (step.kind === 'check') return { title: `Expect "${step.matcher}"`, category: 'assertion', weight, location };
    const shaped = {
      title:
        step.kind === 'fill'
          ? `Fill "${step.value}"`
          : step.kind === 'expect'
            ? `Expect "${step.matcher}"`
            : { click: 'Click', tap: 'Tap', drag: 'Drag and drop', wait: 'Wait for selector', evaluate: 'Evaluate' }[
                step.kind
              ],
      subtitle: step.locator,
      category:
        step.kind === 'expect'
          ? 'assertion'
          : step.kind === 'fill'
            ? 'input'
            : step.kind === 'wait'
              ? 'wait'
              : 'action',
      weight,
      params: step.kind === 'fill' ? { locator: step.locator, value: step.value } : { locator: step.locator },
      location,
      page,
      arrival,
    };
    if (step.arrive) {
      page = step.arrive;
      arrival = true;
    } else if (step.kind !== 'expect' && step.kind !== 'wait') {
      arrival = false;
    }
    return shaped;
  });
}

/** How long a test usually runs against its project's other tests: its steps' weight over their mean. */
export function testModelDurationFactor(projectId, title) {
  const weightOf = (t) => flatSteps(projectId, t).reduce((sum, s) => sum + (STEP_WEIGHTS[s.kind] ?? 400), 0);
  const titles = Object.keys(TESTS[projectId] ?? {});
  if (!titles.includes(title)) return 1;
  const mean = titles.reduce((sum, t) => sum + weightOf(t), 0) / titles.length;
  return weightOf(title) / mean;
}

/** The average duration of a project's tests, in ms, from which each test's usual duration follows its model. */
export const PROJECT_AVERAGE_TEST_MS = { 1: 4200, 2: 2100, 3: 8500, 4: 5800, 5: 5200 };

/** How long a test usually runs, in ms: its project's average times its model's duration factor. */
export function testModelUsualMs(projectId, title) {
  return Math.round(PROJECT_AVERAGE_TEST_MS[projectId] * testModelDurationFactor(projectId, title));
}

/** The checkout test that skips itself where its CI has no card network sandbox (`CARD_SANDBOX_URL`). */
export const EXPIRED_CARD_TEST = 'should show error for expired card';

/** How many of the checkout project's newest runs had the card network sandbox on staging: it reached staging then. */
const STAGING_CARD_SANDBOX_RUNS = 8;

/**
 * Whether a checkout run in `environment` had the card network sandbox, `newest` its place among the project's runs
 * (0 the newest). Production and integration have it, development never, staging for its newest runs.
 */
function hasCardSandbox(environment, newest) {
  if (environment === 'development' || environment === 'local') return false;
  return environment !== 'staging' || newest < STAGING_CARD_SANDBOX_RUNS;
}

/** How many of the checkout project's newest runs have the CVV test switched off with `test.fixme()`. */
const FIXME_NEWEST_RUNS = 6;

/**
 * The annotations a checkout test is skipped with in a run in `environment`, `newest` its place among the project's
 * runs (0 the newest); null when it runs. The CVV test is switched off with `test.fixme()` in the newest runs, and
 * the expired-card test skips itself with `test.skip(condition, reason)` without the card network sandbox.
 */
export function checkoutSkipAnnotations(title, environment, newest) {
  if (title === 'should show error for invalid CVV' && newest < FIXME_NEWEST_RUNS) return [{ type: 'fixme' }];
  if (title === EXPIRED_CARD_TEST && !hasCardSandbox(environment, newest)) {
    return [{ type: 'skip', description: 'Needs the card network sandbox (CARD_SANDBOX_URL)' }];
  }
  return null;
}

/**
 * The error of the checkout discount test's failed first attempt, in its flaky runs: the cart recalculated after the
 * coupon answered, once the assertion had given up.
 */
export const CHECKOUT_FLAKY_ERROR =
  'Error: expect(locator).toHaveText(expected) failed\n\n' +
  "Locator:  getByTestId('cart-discount')\n" +
  'Expected: "-$9.50"\n' +
  'Received: "$0.00"\n' +
  'Timeout:  5000ms\n' +
  `    at ${testModelSteps(1, 'should apply discount code', '').at(-1).location}`;

/**
 * The index of the step of a test's model at the `file:line` of `location`, a failing call's: the step a failing
 * execution stops at. -1 when no step of the model is there.
 */
export function testModelStepIndex(projectId, title, location) {
  const at = location?.replace(/:\d+$/, '');
  return testModelSteps(projectId, title, '')?.findIndex((step) => step.location.replace(/:\d+$/, '') === at) ?? -1;
}

/**
 * The pages a test visits, in order, by path: its navigations and the pages its steps lead to. With `stop`, the index
 * of the step its execution failed at, only the pages it reached: those of the earlier steps, and the page a failing
 * navigation was loading.
 */
export function testModelPages(projectId, title, stop = -1) {
  return (
    testModelPageVisits(projectId, title)
      ?.filter((visit) => stop < 0 || visit.step < stop || (visit.step === stop && visit.navigation))
      .map((visit) => visit.path) ?? null
  );
}

/** Each page a test opens, in order: its path, the index of the step that opens it and whether that step navigates. */
export function testModelPageVisits(projectId, title) {
  const steps = flatSteps(projectId, title);
  if (!steps) return null;
  return steps.flatMap((s, step) => {
    if (s.kind === 'goto') return [{ path: s.path, step, navigation: true }];
    return s.arrive ? [{ path: s.arrive, step, navigation: false }] : [];
  });
}

const BASE_DURATIONS = { document: 140, fetch: 60 };

/**
 * The requests one execution of a test makes, in order: each page's as it loads, then each step's own, at `origin`
 * unless absolute, each with the index of the step that makes it (`step`). A duration is the request's usual one,
 * from its position. An API test's requests come from its request context, with no resource type; a 204 answer has
 * no content type. With `stop`, the index of the step its execution failed at, only the requests of the earlier steps
 * and of the page a failing navigation was loading. Null for a test outside the model.
 */
export function testModelRequests(projectId, title, origin, stop = -1) {
  const steps = flatSteps(projectId, title);
  if (!steps) return null;
  const out = [];
  const add = (step, [method, path, status, resourceType, contentType], fromContext = false) => {
    const url = /^https?:/.test(path) ? path : `${origin}${path}`;
    const type = fromContext ? null : (resourceType ?? 'fetch');
    const i = out.length;
    out.push({
      method,
      url,
      status,
      duration: BASE_DURATIONS[type ?? 'fetch'] + ((i * 37 + path.length * 11) % 160),
      resourceType: type,
      contentType: status === 204 ? null : (contentType ?? 'application/json'),
      step,
    });
  };
  const load = (step, path) => {
    const requests = PAGES[projectId][path] ?? PAGES[projectId][path.split('?')[0]];
    if (!requests) throw new Error(`demo test models: no page ${path} in project ${projectId}`);
    for (const request of requests) add(step, request);
  };
  for (const [i, step] of steps.entries()) {
    if (stop >= 0 && i > stop) break;
    if (step.kind === 'goto') load(i, step.path);
    if (stop >= 0 && i === stop) break;
    if (step.kind === 'fetch') add(i, [step.method, step.path, step.status], true);
    for (const call of step.calls ?? []) add(i, call);
    if (step.arrive) load(i, step.arrive);
  }
  return out;
}

/**
 * The clip recorded for a test, by project and title (`scripts/record-demo-media.mjs`): the tests the newest checkout
 * run's Video tab plays.
 */
export const TEST_CLIPS = {
  1: {
    'should add item to cart': 'cart-add-item-blocked.webm',
    'should fill and save shipping address': 'address-save.webm',
    'should validate required address fields': 'address-validation.webm',
    'should show error for expired card': 'expired-card.webm',
  },
};

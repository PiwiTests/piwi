/**
 * Single source of truth for every demo failure story.
 *
 * A "story" is one failure cluster told end-to-end: the spec source that fails,
 * the exact failing line/column, the Playwright error text (built in the same
 * format the reporter's `buildErrorText` produces), the captured source
 * snippets (same format as the reporter's `readSourceSnippet`), the ARIA
 * snapshot of the failing page, the themed evidence (console/network/server
 * logs), the app source files and suspect commit that explain the failure, and
 * the suggested-fix patch (derived from those same source lines, so
 * `validatePatch` always reports `applies`).
 *
 * Consumed by:
 *  - `scripts/generate-demo-seed.mjs` (Node) — seeds errors, snippets, line
 *    numbers, evidence, clusters and diagnoses from the stories
 *  - `app/demo/demo-scm.ts` — builds the canned repos (source files, commits,
 *    suspect SHAs) from the same data
 *  - `app/demo/simulator.ts` — replays the exact same error text so simulated
 *    failures fingerprint into the seeded clusters
 *  - `tests/unit/demo-seed-consistency.test.ts` — asserts all of the above
 *    stays coherent
 *
 * Plain ESM + JSDoc (not TypeScript) because the seed script runs under plain
 * Node; types for TS consumers live in `failure-stories.d.mts`.
 */

// ── Source-snippet helpers (mirror reporter/src/internal/support/source-snippet.ts) ──

/**
 * Render a line-numbered snippet of `lines` around `anchor`, marking the
 * failing line with `> ` and the declaration line with `* ` — the exact format
 * the reporter's `readSourceSnippet` produces.
 *
 * @param {string[]} lines Full file content as an array of lines (1-based indexing via position).
 * @param {{ declLine?: number | null, failingLine?: number | null, context: number }} opts
 * @returns {string}
 */
export function renderSnippet(lines, { declLine = null, failingLine = null, context }) {
  const anchor = failingLine ?? declLine ?? 1;
  const start = Math.max(0, anchor - context - 1);
  const end = Math.min(lines.length, anchor + context);
  return lines
    .slice(start, end)
    .map((l, i) => {
      const lineNum = start + i + 1;
      const hasFailingLine = failingLine != null;
      const isFailing = hasFailingLine && lineNum === failingLine;
      const isDecl = lineNum === declLine && !isFailing;
      let marker = '  ';
      if (isFailing) marker = '> ';
      else if (isDecl) marker = hasFailingLine ? '* ' : '> ';
      return `${marker}${String(lineNum).padStart(4)} | ${l}`;
    })
    .join('\n');
}

/**
 * 1-based line number of the first (or nth) line containing `needle`.
 * Throws when absent so a story can never silently drift from its source.
 *
 * @param {string[]} lines @param {string} needle @param {number} [nth]
 * @returns {number}
 */
export function lineOf(lines, needle, nth = 0) {
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(needle)) {
      if (seen === nth) return i + 1;
      seen++;
    }
  }
  throw new Error(`lineOf: needle not found in source: ${needle}`);
}

/**
 * 1-based column of the call of `method` on the first line containing `needle`, after the needle: the column of the
 * method's name, as a stack frame of the call gives it.
 *
 * @param {string[]} lines @param {string} needle @param {string} method
 * @returns {number}
 */
export function callColumn(lines, needle, method) {
  const line = lines[lineOf(lines, needle) - 1];
  const at = line.indexOf(`.${method}(`, line.indexOf(needle));
  if (at < 0) throw new Error(`callColumn: ${method} is not called on ${needle}`);
  return at + 2;
}

// ── Error-text builders (mirror reporter/src/internal/collect/error-text.ts output) ──

const ESC = '\u001b';
/** Wrap a value in the green/red SGR codes Playwright's expect output uses. */
const green = (s) => `${ESC}[32m${s}${ESC}[39m`;
const red = (s) => `${ESC}[31m${s}${ESC}[39m`;

/**
 * Render stack-frame lines the way `buildErrorText` stores them: 4-space
 * indent, optional enclosing function name, always `file:line:column`.
 *
 * @param {Array<{ file: string, line: number, column: number, fn?: string }>} frames
 */
function renderFrames(frames) {
  return frames
    .map((f) => (f.fn ? `    at ${f.fn} (${f.file}:${f.line}:${f.column})` : `    at ${f.file}:${f.line}:${f.column}`))
    .join('\n');
}

/**
 * A test-timeout capture: Playwright reports the bare test timeout as the
 * primary error and the interrupted action (with its call log) as a secondary
 * error; the reporter joins them with `\n---\n` (see error-text.ts).
 *
 * @param {{ timeoutMs: number, action: string, callLog: string[], frames: Array<{file: string, line: number, column: number, fn?: string}> }} p
 */
export function buildTestTimeoutError({ timeoutMs, action, callLog, frames }) {
  return [
    `Test timeout of ${timeoutMs}ms exceeded.`,
    '---',
    `${action}: Test timeout of ${timeoutMs}ms exceeded.`,
    'Call log:',
    ...callLog.map((l) => `  - ${l}`),
    '',
    renderFrames(frames),
  ].join('\n');
}

/**
 * An action that exceeded its own (explicit or config) timeout — Playwright
 * throws a TimeoutError whose message carries the call log.
 *
 * @param {{ action: string, timeoutMs: number, callLog: string[], frames: Array<{file: string, line: number, column: number, fn?: string}> }} p
 */
export function buildActionTimeoutError({ action, timeoutMs, callLog, frames }) {
  return [
    `TimeoutError: ${action}: Timeout ${timeoutMs}ms exceeded.`,
    'Call log:',
    ...callLog.map((l) => `  - ${l}`),
    '',
    renderFrames(frames),
  ].join('\n');
}

/**
 * A value assertion (`expect(x).toBe(y)` and friends) — no call log, the
 * reporter appends the synthetic frame directly after the Received line.
 *
 * @param {{ matcherLine: string, body: string[], frames: Array<{file: string, line: number, column: number, fn?: string}> }} p
 */
export function buildValueAssertionError({ matcherLine, body, frames }) {
  return [`Error: ${matcherLine}`, '', ...body, renderFrames(frames)].join('\n');
}

/**
 * A web-first assertion (`expect(locator).toBeVisible()` etc., Playwright ≥1.49
 * format): Locator/Expected/Received/Timeout header, then a call log.
 *
 * @param {{ matcher: string, locator: string, expected: string, received: string, timeoutMs: number,
 *           callLog: string[], frames: Array<{file: string, line: number, column: number, fn?: string}>, ansi?: boolean }} p
 */
export function buildWebAssertionError({ matcher, locator, expected, received, timeoutMs, callLog, frames, ansi }) {
  const exp = ansi ? green(expected) : expected;
  const rec = ansi ? red(received) : received;
  return [
    `Error: ${matcher} failed`,
    '',
    `Locator:  ${locator}`,
    `Expected: ${exp}`,
    `Received: ${rec}`,
    `Timeout:  ${timeoutMs}ms`,
    '',
    'Call log:',
    ...callLog.map((l) => (l.startsWith(' ') ? `  ${l}` : `  - ${l}`)),
    '',
    renderFrames(frames),
  ].join('\n');
}

/**
 * A strict-mode violation: the resolved elements are listed with `aka`
 * suggestions, followed by the call log.
 *
 * @param {{ action: string, selector: string, elements: string[], callLog: string[], frames: Array<{file: string, line: number, column: number, fn?: string}> }} p
 */
export function buildStrictModeError({ action, selector, elements, callLog, frames }) {
  return [
    `Error: ${action}: Error: strict mode violation: ${selector} resolved to ${elements.length} elements:`,
    ...elements.map((el, i) => `    ${i + 1}) ${el}`),
    '',
    'Call log:',
    ...callLog.map((l) => `  - ${l}`),
    '',
    renderFrames(frames),
  ].join('\n');
}

/**
 * A page/browser crash interrupting an action.
 *
 * @param {{ action: string, callLog: string[], frames: Array<{file: string, line: number, column: number, fn?: string}> }} p
 */
export function buildCrashError({ action, callLog, frames }) {
  return [
    `Error: ${action}: Target page, context or browser has been closed`,
    'Call log:',
    ...callLog.map((l) => `  - ${l}`),
    '',
    renderFrames(frames),
  ].join('\n');
}

// ── Unified-diff derivation (keeps suggested-fix patches glued to the sources) ──

/**
 * Build a unified diff from the file's actual source lines, so the hunk
 * headers and context can never drift from the content `validatePatch` checks
 * it against.
 *
 * One edit gives one hunk. Several edits give one hunk each, and edits whose
 * context lines overlap or touch share a hunk, the way `git diff` groups them.
 *
 * @param {string} file Repo-relative path.
 * @param {string[]} source Full file content as lines.
 * @param {PatchEdit | PatchEdit[]} edits One edit, or several on distinct lines.
 * @returns {string}
 *
 * @typedef {{ at: number, remove?: number, add?: string[], context?: number }} PatchEdit
 *   `at` — 1-based line where the change starts; `remove` — how many lines are
 *   deleted there (default 0); `add` — lines inserted in their place;
 *   `context` — unchanged lines shown around the change (default 1).
 */
export function derivePatch(file, source, edits) {
  const changes = (Array.isArray(edits) ? edits : [edits])
    .map(({ at, remove = 0, add = [], context = 1 }) => ({
      at,
      remove,
      add,
      // The 1-based first and last source lines the hunk shows for this edit.
      from: Math.max(1, at - context),
      to: Math.min(source.length, at - 1 + remove + context),
    }))
    .sort((a, b) => a.at - b.at);

  /** @type {Array<{ from: number, to: number, changes: typeof changes }>} */
  const hunks = [];
  for (const change of changes) {
    const last = hunks.at(-1);
    if (last && change.from <= last.to + 1) {
      last.to = Math.max(last.to, change.to);
      last.changes.push(change);
    } else {
      hunks.push({ from: change.from, to: change.to, changes: [change] });
    }
  }

  const out = [`--- a/${file}`, `+++ b/${file}`];
  // Lines added minus lines removed by the hunks already written.
  let shift = 0;
  for (const hunk of hunks) {
    const body = [];
    let line = hunk.from;
    let added = 0;
    let removed = 0;
    for (const change of hunk.changes) {
      for (; line < change.at; line++) body.push(` ${source[line - 1]}`);
      for (let i = 0; i < change.remove; i++, line++) body.push(`-${source[line - 1]}`);
      body.push(...change.add.map((l) => `+${l}`));
      added += change.add.length;
      removed += change.remove;
    }
    for (; line <= hunk.to; line++) body.push(` ${source[line - 1]}`);
    const oldCount = hunk.to - hunk.from + 1;
    out.push(`@@ -${hunk.from},${oldCount} +${hunk.from + shift},${oldCount - removed + added} @@`, ...body);
    shift += added - removed;
  }
  return out.join('\n');
}

/**
 * The file `derivePatch` turns `source` into: each edit's lines removed and
 * its added lines in their place.
 *
 * @param {string[]} source @param {PatchEdit[]} edits On distinct lines.
 * @returns {string[]}
 */
function applyEdits(source, edits) {
  const out = [...source];
  for (const { at, remove = 0, add = [] } of [...edits].sort((a, b) => b.at - a.at)) out.splice(at - 1, remove, ...add);
  return out;
}

// ── Spec & app sources ──────────────────────────────────────────────────────
// Every file the stories reference, as line arrays. These are the exact
// contents `demo-scm.ts` serves as "Source files", the snippets are cut from
// them, and the error stack frames/line numbers point into them.

const CHECKOUT_SPEC = [
  "import { test, expect } from '@playwright/test';",
  "import { fillPaymentDetails } from '../helpers/payment';",
  '',
  "test.describe('Checkout', () => {",
  '  test.beforeEach(async ({ page }) => {',
  "    await page.goto('/checkout');",
  '  });',
  '',
  "  test('should complete checkout with credit card', async ({ page }) => {",
  "    await page.getByRole('textbox', { name: /email/i }).fill('buyer@example.com');",
  '    await fillPaymentDetails(page);',
  "    await expect(page.getByText('Order confirmed')).toBeVisible();",
  '  });',
  '',
  "  test('should complete checkout with PayPal', async ({ page }) => {",
  "    await page.getByRole('textbox', { name: /email/i }).fill('buyer@example.com');",
  "    await page.getByRole('button', { name: 'Continue with PayPal' }).click();",
  '    await fillPaymentDetails(page);',
  "    await expect(page.getByText('Order confirmed')).toBeVisible();",
  '  });',
  '',
  "  test('should complete checkout with Apple Pay', async ({ page }) => {",
  "    await page.getByLabel('Email address').fill('buyer@example.com');",
  "    await page.getByRole('button', { name: 'Apple Pay' }).click();",
  "    await expect(page.getByText('Order confirmed')).toBeVisible();",
  '  });',
  '',
  "  test('should show error for expired card', async ({ page }) => {",
  "    test.skip(!process.env.CARD_SANDBOX_URL, 'Needs the card network sandbox (CARD_SANDBOX_URL)');",
  "    await page.getByRole('textbox', { name: /email/i }).fill('buyer@example.com');",
  "    await page.getByLabel('Card number').fill('4000 0000 0000 0069');",
  "    await page.getByLabel('Expiry date').fill('01/20');",
  "    await page.getByRole('button', { name: 'Pay' }).click();",
  "    await expect(page.getByText('Your card has expired')).toBeVisible();",
  '  });',
  '',
  "  test.fixme('should show error for invalid CVV', async ({ page }) => {",
  "    await page.getByLabel('Card number').fill('4242 4242 4242 4242');",
  "    await page.getByLabel('CVV').fill('12');",
  "    await page.getByRole('button', { name: 'Pay' }).click();",
  "    await expect(page.getByText('Check your CVV')).toBeVisible();",
  '  });',
  '});',
];

const PAYMENT_HELPER = [
  "import type { Page } from '@playwright/test';",
  '',
  "export const TEST_CARD = '4242 4242 4242 4242';",
  '',
  '/**',
  ' * Fills the payment form and submits it.',
  ' *',
  ' * The Pay button stays disabled until the checkout price quote resolves,',
  ' * so the final click waits on the button becoming enabled.',
  ' */',
  'export async function fillPaymentDetails(page: Page) {',
  "  await page.getByLabel('Card number').fill(TEST_CARD);",
  "  await page.getByLabel('Expiry date').fill('12/30');",
  "  await page.getByLabel('CVV').fill('123');",
  '  // Pay stays disabled until the async price quote resolves',
  "  await page.getByRole('button', { name: 'Pay' }).click();",
  '}',
];

const CHECKOUT_FORM_VUE = [
  '<script setup lang="ts">',
  "import { ref, onMounted } from 'vue';",
  "import { loadPaymentProvider } from '~/lib/payment-provider';",
  '',
  'const ready = ref(false);',
  '',
  'onMounted(async () => {',
  '  // New payment provider SDK is fetched from a third-party CDN before the',
  '  // form becomes interactive. On a slow CI runner this can take several seconds.',
  '  await loadPaymentProvider();',
  '  ready.value = true;',
  '});',
  '</script>',
  '',
  '<template>',
  '  <form class="checkout-form" data-testid="checkout-form">',
  '    <PaymentFields />',
  '    <button type="submit" data-testid="checkout-pay" :disabled="!ready">Pay now</button>',
  '  </form>',
  '</template>',
];

const AUTH_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Auth', () => {",
  "  test('POST /auth/login returns 200 with valid credentials', async ({ request }) => {",
  "    const res = await request.post('/auth/login', {",
  "      data: { email: 'user@example.com', password: 'correct-horse-battery' },",
  '    });',
  '    expect(res.status()).toBe(200);',
  '  });',
  '',
  "  test('POST /auth/login returns 401 with invalid credentials', async ({ request }) => {",
  "    const res = await request.post('/auth/login', {",
  "      data: { email: 'user@example.com', password: 'wrong' },",
  '    });',
  '    expect(res.status()).toBe(401);',
  '  });',
  '',
  "  test('GET /auth/me returns current user', async ({ request }) => {",
  "    const login = await request.post('/auth/login', {",
  "      data: { email: 'user@example.com', password: 'correct-horse-battery' },",
  '    });',
  '    expect(login.status()).toBe(200);',
  "    const me = await request.get('/auth/me', {",
  '      headers: { Authorization: `Bearer ${(await login.json()).token}` },',
  '    });',
  '    expect(me.status()).toBe(200);',
  '  });',
  '});',
];

const AUTH_HANDLER = [
  "import { verifyCredentials } from '../services/credentials';",
  "import { signSession } from '../services/session';",
  '',
  'export async function loginHandler(req, res) {',
  '  const { email, password } = req.body;',
  '  // Refactor regression: verifyCredentials now returns null (not throws) on a',
  '  // missing user, and this path dereferences user.id without a guard → 500.',
  '  const user = await verifyCredentials(email, password);',
  '  const token = signSession(user.id);',
  '  return res.status(200).json({ token });',
  '}',
];

const ORDERS_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Orders', () => {",
  "  test('POST /orders creates order', async ({ request }) => {",
  "    const res = await request.post('/orders', { data: { items: [{ sku: 'SKU-100', qty: 2 }] } });",
  '    expect(res.status()).toBe(201);',
  '  });',
  '',
  "  test('GET /orders/:id returns order details', async ({ request }) => {",
  "    const res = await request.get('/orders/1001');",
  '    expect(res.status()).toBe(200);',
  '  });',
  '',
  "  test('PUT /orders/:id/status updates order status', async ({ request }) => {",
  "    const res = await request.put('/orders/1001/status', { data: { status: 'confirmed' } });",
  '    const body = await res.json();',
  "    expect(body.status).toContain('confirmed');",
  '  });',
  '});',
];

const ORDERS_SERVICE = [
  "import { db } from '../db';",
  '',
  'const TRANSITIONS = {',
  "  draft: ['payment_pending'],",
  "  payment_pending: ['confirmed', 'cancelled'],",
  "  confirmed: ['shipped'],",
  '};',
  '',
  'export async function updateOrderStatus(id, requested) {',
  '  const order = await db.orders.get(id);',
  '  // Regression: the payment webhook no longer advances payment_pending →',
  '  // confirmed before this runs, so the requested transition is rejected and',
  '  // the order is returned unchanged.',
  '  const allowed = TRANSITIONS[order.status] ?? [];',
  '  if (!allowed.includes(requested)) return order;',
  '  return db.orders.update(id, { status: requested });',
  '}',
];

const BUTTON_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Button', () => {",
  '  test.beforeEach(async ({ page }) => {',
  "    await page.goto('/components/button');",
  '  });',
  '',
  "  test('Button primary variant renders correctly', async ({ page }) => {",
  '    // The gallery renders every variant side by side',
  "    await page.getByRole('button').click();",
  "    await expect(page.locator('.btn-primary')).toHaveClass(/is-active/);",
  '  });',
  '',
  "  test('Button disabled state renders correctly', async ({ page }) => {",
  "    await expect(page.getByRole('button', { name: 'Disabled' })).toBeDisabled();",
  '  });',
  '',
  "  test('Button loading state renders correctly', async ({ page }) => {",
  "    await expect(page.getByRole('button', { name: 'Loading' })).toHaveAttribute('aria-busy', 'true');",
  '  });',
  '});',
];

const BUTTON_PAGE_VUE = [
  '<template>',
  '  <section class="button-gallery">',
  '    <AppButton variant="primary">Primary</AppButton>',
  '    <AppButton variant="secondary" disabled>Disabled</AppButton>',
  '    <AppButton variant="secondary" loading>Loading…</AppButton>',
  '  </section>',
  '</template>',
];

const MODAL_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Modal', () => {",
  "  test('Modal opens and closes correctly', async ({ page }) => {",
  "    await page.goto('/components/modal');",
  "    await page.getByRole('button', { name: 'Open modal' }).click();",
  "    await page.waitForSelector('.modal.is-open');",
  "    await page.getByRole('button', { name: 'Close' }).click();",
  "    await expect(page.locator('.modal')).toBeHidden();",
  '  });',
  '',
  "  test('Modal with large content scrolls correctly', async ({ page }) => {",
  "    await page.goto('/components/modal?content=long');",
  "    await page.getByRole('button', { name: 'Open modal' }).click();",
  "    await page.waitForSelector('.modal.is-open');",
  "    await page.locator('.modal-body').evaluate((el) => el.scrollTo(0, 9999));",
  "    await expect(page.locator('.modal-footer')).toBeInViewport();",
  '  });',
  '});',
];

const MODAL_CONTROLLER = [
  'export class ModalController {',
  '  constructor(root) {',
  '    this.root = root;',
  '    // Regression: `focusTrap` is created lazily on first open(), but the',
  "    // teleport refactor moved the trap's mount target out of `root`, so",
  '    // `this.trap` stays undefined and open() throws before adding the class.',
  '  }',
  '',
  '  open() {',
  '    this.trap.activate();',
  "    this.root.classList.add('is-open');",
  '  }',
  '}',
];

const MOBILE_NAV_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Navigation', () => {",
  "  test('Tab bar navigation works correctly', async ({ page }) => {",
  "    await page.goto('/');",
  "    await page.getByRole('tab', { name: 'Browse' }).click();",
  "    await expect(page.getByRole('heading', { name: 'Browse' })).toBeVisible();",
  '  });',
  '',
  "  test('Back gesture navigates correctly', async ({ page }) => {",
  "    await page.goto('/products');",
  "    await page.goto('/products/42');",
  '    await page.goBack();',
  '    await expect(page).toHaveURL(/\\/products$/);',
  '  });',
  '});',
];

const MOBILE_LANDING_VUE = [
  '<template>',
  '  <main>',
  '    <img',
  '      src="/hero-4k.png"',
  '      alt="Hero"',
  '      class="hero"',
  '    />',
  '    <Nav />',
  '    <ProductGrid />',
  '  </main>',
  '</template>',
];

const MOBILE_FORMS_SPEC = [
  "import { test, expect } from '@playwright/test';",
  "import { openDeliveryDatePicker } from '../helpers/delivery';",
  '',
  "test.describe('Forms', () => {",
  "  test('Text input shows keyboard on focus', async ({ page }) => {",
  "    await page.goto('/checkout');",
  "    await page.getByLabel('Delivery notes').fill('Leave at the door');",
  "    await expect(page.locator('.keyboard-spacer')).toBeVisible();",
  '  });',
  '',
  "  test('Date picker works correctly', async ({ page }) => {",
  "    await page.goto('/checkout');",
  '    await openDeliveryDatePicker(page);',
  "    await expect(page.getByRole('dialog', { name: 'Choose date' })).toBeVisible();",
  '  });',
  '});',
];

const DELIVERY_HELPER = [
  "import type { Page } from '@playwright/test';",
  '',
  '/** Opens the date picker of the checkout delivery form. */',
  'export async function openDeliveryDatePicker(page: Page) {',
  "  await page.getByLabel('Delivery date').click();",
  '}',
];

const MOBILE_CHECKOUT_VUE = [
  '<template>',
  '  <form class="delivery">',
  '    <label for="delivery-notes">Delivery notes</label>',
  '    <textarea id="delivery-notes" />',
  '    <label for="delivery-date">Date of delivery</label>',
  '    <input id="delivery-date" type="date" />',
  '    <SignaturePad />',
  '    <button type="submit">Continue to payment</button>',
  '  </form>',
  '</template>',
];

const SIGNATURE_PAD = [
  'const DPR = window.devicePixelRatio || 1;',
  '',
  'export function mountSignaturePad(canvas) {',
  '  // Regression: the pad now allocates a full-resolution backing store for the',
  '  // whole page height. On a 3× mobile device this is a ~180 MB canvas — WebKit',
  '  // on iOS kills the page (Playwright sees the target closing mid-action).',
  '  canvas.width = window.innerWidth * DPR;',
  '  canvas.height = document.body.scrollHeight * DPR;',
  "  return canvas.getContext('2d');",
  '}',
];

const REPORTS_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Reports', () => {",
  "  test('renders the revenue chart', async ({ page }) => {",
  "    await page.goto('/reports/monthly');",
  "    await expect(page.getByRole('img', { name: 'Revenue chart' })).toBeVisible();",
  '  });',
  '',
  "  test('exports the monthly report as CSV', async ({ page }) => {",
  "    await page.goto('/reports/monthly');",
  "    const download = page.waitForEvent('download');",
  "    await expect(page.getByRole('button', { name: 'Export CSV' })).toBeVisible();",
  "    await page.getByRole('button', { name: 'Export CSV' }).click();",
  "    expect((await download).suggestedFilename()).toBe('monthly-report.csv');",
  '  });',
  '});',
];

const THEME_CSS = [
  '.export-btn {',
  '  color: var(--text-primary);',
  '  background: var(--surface-raised);',
  '}',
  '',
  '@media (prefers-color-scheme: dark) {',
  '  .export-btn {',
  '    /* Regression: the dark-theme sweep set the raised surface to the page',
  '       background and hid "secondary" actions until hover — the Export button',
  '       is invisible (and unclickable) in dark mode. */',
  '    visibility: hidden;',
  '  }',
  '}',
];

const USERS_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Users', () => {",
  "  test('Users table paginates 25 rows per page', async ({ page }) => {",
  "    await page.goto('/users');",
  '    // Header row + 25 data rows',
  "    await expect(page.getByRole('row')).toHaveCount(26);",
  '  });',
  '',
  "  test('invites a user by email', async ({ page }) => {",
  "    await page.goto('/users');",
  "    await page.getByRole('button', { name: 'Invite user' }).click();",
  "    await page.getByLabel('Email address').fill('new.admin@example.com');",
  "    await page.getByRole('button', { name: 'Send invite' }).click();",
  "    await expect(page.getByText('Invite sent')).toBeVisible();",
  '  });',
  '',
  "  test('filters users by role', async ({ page }) => {",
  "    await page.goto('/users');",
  "    await page.getByRole('combobox', { name: 'Role' }).selectOption('admin');",
  "    await expect(page.getByRole('row', { name: /admin/i }).first()).toBeVisible();",
  '  });',
  '});',
];

/**
 * The users endpoints of the web dashboard's ASP.NET Core API (`api/`), which
 * the dashboard's origin routes `/api/users` to.
 */
const USERS_ENDPOINTS_PATH = 'api/Users/UsersEndpoints.cs';

/**
 * The users endpoints as they were before the server-driven pagination
 * commit: `ListUsers` returned every user in one page, and the table paginated
 * them itself.
 */
const USERS_ENDPOINTS_BEFORE_PAGINATION = [
  'using AdminDashboard.Api.Data;',
  'using Microsoft.AspNetCore.Http.HttpResults;',
  'using Microsoft.EntityFrameworkCore;',
  '',
  'namespace AdminDashboard.Api.Users;',
  '',
  'public sealed record UserRow(int Id, string Name, string Email, string Role);',
  '',
  'public sealed record UserPage(IReadOnlyList<UserRow> Rows, int Page, int PageSize, int Total);',
  '',
  'public sealed record UpdateUserRequest(string? Name, string? Role);',
  '',
  'public static class UsersEndpoints',
  '{',
  '    private static readonly string[] Roles = ["admin", "editor", "viewer"];',
  '',
  '    public static RouteGroupBuilder MapUsersEndpoints(this IEndpointRouteBuilder app)',
  '    {',
  '        var users = app.MapGroup("/api/users").RequireAuthorization("admin");',
  '        users.MapGet("", ListUsers);',
  '        users.MapPatch("/{id:int}", UpdateUser);',
  '        users.MapDelete("/{id:int}", DeactivateUser);',
  '        return users;',
  '    }',
  '',
  '    public static async Task<Ok<UserPage>> ListUsers(',
  '        AdminDb db,',
  '        string? role = null,',
  '        CancellationToken ct = default)',
  '    {',
  '        var query = db.Users.AsNoTracking().Where(u => u.DeactivatedAt == null);',
  '        if (role is not null)',
  '            query = query.Where(u => u.Role == role);',
  '',
  '        var ordered = query.OrderBy(u => u.Name).Select(u => new UserRow(u.Id, u.Name, u.Email, u.Role));',
  '        var rows = await ordered.ToListAsync(ct);',
  '        return TypedResults.Ok(new UserPage(rows, 1, rows.Count, rows.Count));',
  '    }',
  '',
  '    public static async Task<Results<Ok<UserRow>, NotFound, ValidationProblem>> UpdateUser(',
  '        int id,',
  '        UpdateUserRequest request,',
  '        AdminDb db,',
  '        CancellationToken ct = default)',
  '    {',
  '        if (request.Role is not null && !Roles.Contains(request.Role))',
  '            return TypedResults.ValidationProblem(new Dictionary<string, string[]>',
  '            {',
  '                ["role"] = [$"Role must be one of {string.Join(", ", Roles)}."],',
  '            });',
  '',
  '        var user = await db.Users.FindAsync([id], ct);',
  '        if (user is null || user.DeactivatedAt is not null)',
  '            return TypedResults.NotFound();',
  '',
  '        user.Name = request.Name?.Trim() ?? user.Name;',
  '        user.Role = request.Role ?? user.Role;',
  '        await db.SaveChangesAsync(ct);',
  '        return TypedResults.Ok(new UserRow(user.Id, user.Name, user.Email, user.Role));',
  '    }',
  '',
  '    public static async Task<Results<NoContent, NotFound>> DeactivateUser(',
  '        int id,',
  '        AdminDb db,',
  '        TimeProvider clock,',
  '        CancellationToken ct = default)',
  '    {',
  '        var user = await db.Users.FindAsync([id], ct);',
  '        if (user is null)',
  '            return TypedResults.NotFound();',
  '',
  '        user.DeactivatedAt ??= clock.GetUtcNow();',
  '        await db.SaveChangesAsync(ct);',
  '        return TypedResults.NoContent();',
  '    }',
  '}',
];

/**
 * The server-driven pagination commit: `ListUsers` takes the page and an
 * optional page size, and a request that names no page size gets the API's
 * default of 50 rows, where the table shows 25. Written with git's three lines
 * of context, as the host's patch shows it.
 *
 * @type {PatchEdit[]}
 */
const USERS_PAGINATION_EDITS = [
  {
    at: lineOf(USERS_ENDPOINTS_BEFORE_PAGINATION, 'private static readonly string[] Roles'),
    add: ['    private const int DefaultPageSize = 50;', ''],
    context: 3,
  },
  {
    at: lineOf(USERS_ENDPOINTS_BEFORE_PAGINATION, 'string? role = null,'),
    add: ['        int page = 1,', '        int? pageSize = null,'],
    context: 3,
  },
  {
    at: lineOf(USERS_ENDPOINTS_BEFORE_PAGINATION, 'var rows = await ordered.ToListAsync(ct);'),
    remove: 2,
    add: [
      '        var size = pageSize ?? DefaultPageSize;',
      '        var rows = await ordered.Skip((page - 1) * size).Take(size).ToListAsync(ct);',
      '        return TypedResults.Ok(new UserPage(rows, page, size, await query.CountAsync(ct)));',
    ],
    context: 3,
  },
];

/** The users endpoints at the head of the canned history, with the pagination commit applied. */
const USERS_ENDPOINTS = applyEdits(USERS_ENDPOINTS_BEFORE_PAGINATION, USERS_PAGINATION_EDITS);

/** The pagination commit's patch, as the host gives it: the hunks, without the file headers. */
const USERS_PAGINATION_PATCH = derivePatch(
  USERS_ENDPOINTS_PATH,
  USERS_ENDPOINTS_BEFORE_PAGINATION,
  USERS_PAGINATION_EDITS,
)
  .split('\n')
  .slice(2)
  .join('\n');

/**
 * The git blob id of the users endpoints the story fails on, as `git hash-object`
 * gives it for `sourceText`: the canned history names it on the change that
 * broke the file, and the server coverage of the story's run names it on the
 * file, so the two refer to the same version. `demo-suspect-lines.test.ts`
 * recomputes it.
 */
const USERS_ENDPOINTS_BLOB = '9eccc2710a72897ea23a202703c1c9068909bbb4';

/** The git blob id of the users endpoints once the story's fix landed, recomputed by the same test. */
const USERS_ENDPOINTS_FIXED_BLOB = '1bb704c818b7424062f29919109b6ec91c2e421b';

/**
 * The server coverage one request to `GET /api/users` records of the users
 * endpoints: `ListUsers` as the function that ran, and the lines of its
 * statements, with the role filter's when the request names a role. The
 * compiler marks statements only, so the signature, the constant and the
 * blank lines never count as executed.
 *
 * @param {{ role?: boolean }} [request]
 * @returns {import('./failure-stories.d.mts').StoryServerCoverage}
 */
function listUsersCoverage({ role = false } = {}) {
  const line = (needle) => lineOf(USERS_ENDPOINTS, needle);
  const start = line('ListUsers(');
  const end = USERS_ENDPOINTS.indexOf('    }', start) + 1;
  const statements = [
    'var query = db.Users',
    'if (role is not null)',
    ...(role ? ['query = query.Where(u => u.Role == role);'] : []),
    'var ordered = query',
    'var size = pageSize',
    'var rows = await ordered',
    'return TypedResults.Ok(new UserPage',
  ];
  /** @type {Array<[number, number]>} */
  const lines = [];
  for (const n of statements.map(line).sort((a, b) => a - b)) {
    const last = lines.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else lines.push([n, n]);
  }
  return {
    path: USERS_ENDPOINTS_PATH,
    runtime: 'server',
    blob: USERS_ENDPOINTS_BLOB,
    functions: [[start, end]],
    lines,
  };
}

// ── The rest of the web dashboard's ASP.NET Core API ─────────────────────────
// The files a request to `GET /api/users` runs besides the endpoint: the
// session sign-in, the organization scope, the admin requirement and the
// database context. Each is written with the lines its coverage build marks
// executable (the first line of each statement), the methods a request runs
// and, for the run's coverage, what runs once at startup.

const SESSION_HANDLER_PATH = 'api/Auth/SessionAuthenticationHandler.cs';
const SESSION_HANDLER = [
  'using System.Security.Claims;',
  'using System.Text.Encodings.Web;',
  'using AdminDashboard.Api.Data;',
  'using Microsoft.AspNetCore.Authentication;',
  'using Microsoft.EntityFrameworkCore;',
  'using Microsoft.Extensions.Options;',
  '',
  'namespace AdminDashboard.Api.Auth;',
  '',
  '/// <summary>Signs a request in from its admin session cookie.</summary>',
  'public sealed class SessionAuthenticationHandler(',
  '    IOptionsMonitor<AuthenticationSchemeOptions> options,',
  '    ILoggerFactory logger,',
  '    UrlEncoder encoder,',
  '    AdminDb db,',
  '    TimeProvider clock)',
  '    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)',
  '{',
  '    public const string SchemeName = "AdminSession";',
  '    private const string CookieName = "admin_session";',
  '',
  '    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()',
  '    {',
  '        if (!Request.Cookies.TryGetValue(CookieName, out var token) || string.IsNullOrEmpty(token))',
  '            return AuthenticateResult.NoResult();',
  '',
  '        var session = await db.Sessions.AsNoTracking()',
  '            .Include(s => s.User)',
  '            .SingleOrDefaultAsync(s => s.Token == token, Context.RequestAborted);',
  '        if (session is null || session.ExpiresAt <= clock.GetUtcNow())',
  '            return AuthenticateResult.Fail("The session has expired.");',
  '',
  '        var identity = new ClaimsIdentity(',
  '        [',
  '            new Claim(ClaimTypes.NameIdentifier, session.UserId.ToString()),',
  '            new Claim(ClaimTypes.Email, session.User.Email),',
  '            new Claim(ClaimTypes.Role, session.User.Role),',
  '            new Claim("org", session.User.OrganizationId.ToString()),',
  '        ], SchemeName);',
  '        return AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(identity), SchemeName));',
  '    }',
  '',
  '    protected override Task HandleChallengeAsync(AuthenticationProperties properties)',
  '    {',
  '        Response.StatusCode = StatusCodes.Status401Unauthorized;',
  '        return Task.CompletedTask;',
  '    }',
  '}',
];

/** The git blob id of the session handler, as `git hash-object` gives it for `sourceText`; `demo-suspect-lines.test.ts` recomputes it. */
const SESSION_HANDLER_BLOB = '40c527e588a249507c5ea9e3569162924e76d5ec';

const ORGANIZATION_SCOPE_PATH = 'api/Organizations/OrganizationScopeMiddleware.cs';
const ORGANIZATION_SCOPE = [
  'using System.Security.Claims;',
  'using AdminDashboard.Api.Data;',
  '',
  'namespace AdminDashboard.Api.Organizations;',
  '',
  "/// <summary>Scopes the request's queries to the signed-in user's organization.</summary>",
  'public sealed class OrganizationScopeMiddleware(RequestDelegate next)',
  '{',
  '    public async Task InvokeAsync(HttpContext context, AdminDb db)',
  '    {',
  '        var org = context.User.FindFirstValue("org");',
  '        if (org is not null && int.TryParse(org, out var organizationId))',
  '            db.CurrentOrganizationId = organizationId;',
  '',
  '        await next(context);',
  '    }',
  '}',
];

/** The git blob id of the organization scope, as `git hash-object` gives it for `sourceText`; `demo-suspect-lines.test.ts` recomputes it. */
const ORGANIZATION_SCOPE_BLOB = '061e65f9ab913fd4e163a5fbc7da5411d86dcd1c';

const ADMIN_REQUIREMENT_PATH = 'api/Auth/AdminRequirementHandler.cs';
const ADMIN_REQUIREMENT = [
  'using System.Security.Claims;',
  'using Microsoft.AspNetCore.Authorization;',
  '',
  'namespace AdminDashboard.Api.Auth;',
  '',
  '/// <summary>Requires the signed-in user to hold the admin role.</summary>',
  'public sealed class AdminRequirement : IAuthorizationRequirement;',
  '',
  'public sealed class AdminRequirementHandler(ILogger<AdminRequirementHandler> logger)',
  '    : AuthorizationHandler<AdminRequirement>',
  '{',
  '    protected override Task HandleRequirementAsync(AuthorizationHandlerContext context, AdminRequirement requirement)',
  '    {',
  '        if (context.User.IsInRole("admin"))',
  '        {',
  '            context.Succeed(requirement);',
  '            return Task.CompletedTask;',
  '        }',
  '',
  '        logger.LogWarning(',
  '            "User {UserId} was refused an admin endpoint",',
  '            context.User.FindFirstValue(ClaimTypes.NameIdentifier));',
  '        return Task.CompletedTask;',
  '    }',
  '}',
];

/** The git blob id of the admin requirement, as `git hash-object` gives it for `sourceText`; `demo-suspect-lines.test.ts` recomputes it. */
const ADMIN_REQUIREMENT_BLOB = '0825bf49adbd01d719bb8d93ee7519f0923fbfb5';

const ADMIN_DB_PATH = 'api/Data/AdminDb.cs';
const ADMIN_DB = [
  'using Microsoft.EntityFrameworkCore;',
  '',
  'namespace AdminDashboard.Api.Data;',
  '',
  'public sealed class AdminDb(DbContextOptions<AdminDb> options) : DbContext(options)',
  '{',
  '    public DbSet<User> Users => Set<User>();',
  '',
  '    public DbSet<Session> Sessions => Set<Session>();',
  '',
  '    /// <summary>The organization every query on users is scoped to.</summary>',
  '    public int CurrentOrganizationId { get; set; }',
  '',
  '    protected override void OnModelCreating(ModelBuilder model)',
  '    {',
  '        model.Entity<User>(user =>',
  '        {',
  '            user.HasIndex(u => u.Email).IsUnique();',
  '            user.Property(u => u.Role).HasMaxLength(16);',
  '            user.HasQueryFilter(u => u.OrganizationId == CurrentOrganizationId);',
  '        });',
  '        model.Entity<Session>().HasIndex(s => s.Token).IsUnique();',
  '    }',
  '}',
];

/** The git blob id of the database context, as `git hash-object` gives it for `sourceText`; `demo-suspect-lines.test.ts` recomputes it. */
const ADMIN_DB_BLOB = 'a571cafeabda2da6a7cc9cfe1925aebc43e16487';

/**
 * A line of a file named by a substring of it: the first line containing it,
 * or with `[needle, nth]` the nth (0-based).
 *
 * @typedef {string | [string, number]} LineNeedle
 */

/**
 * A file of the API as its coverage build reads it: the first line of each
 * statement (its executable lines) and what runs once at startup.
 *
 * @typedef {{
 *   path: string,
 *   lines: string[],
 *   blob: string,
 *   statements: LineNeedle[],
 *   startup?: { methods: LineNeedle[], statements: LineNeedle[] },
 * }} ApiFile
 */

/** @param {string[]} lines @param {LineNeedle} needle */
function needleLine(lines, needle) {
  return typeof needle === 'string' ? lineOf(lines, needle) : lineOf(lines, needle[0], needle[1]);
}

/**
 * Line numbers as sorted ranges, adjacent lines merged.
 *
 * @param {number[]} numbers @returns {Array<[number, number]>}
 */
function lineRanges(numbers) {
  /** @type {Array<[number, number]>} */
  const ranges = [];
  for (const n of [...new Set(numbers)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else ranges.push([n, n]);
  }
  return ranges;
}

/**
 * A method's lines: from its first line to its closing brace, or its own line
 * when it is expression-bodied.
 *
 * @param {string[]} lines @param {LineNeedle} needle @returns {[number, number]}
 */
function methodRange(lines, needle) {
  const start = needleLine(lines, needle);
  if (lines[start - 1].trimEnd().endsWith(';')) return [start, start];
  let open = start - 1;
  while (lines[open].trim() !== '{') open++;
  const indent = lines[open].slice(0, lines[open].indexOf('{'));
  return [start, lines.indexOf(`${indent}}`, open) + 1];
}

/**
 * The coverage of a file one request records: the methods it ran and the
 * lines of the statements it ran.
 *
 * @param {ApiFile} file @param {{ methods: LineNeedle[], statements: LineNeedle[] }} ran
 * @returns {import('./failure-stories.d.mts').StoryServerCoverage}
 */
function requestCoverage(file, ran) {
  return {
    path: file.path,
    runtime: 'server',
    blob: file.blob,
    functions: ran.methods.map((m) => methodRange(file.lines, m)).sort((a, b) => a[0] - b[0] || a[1] - b[1]),
    lines: lineRanges(ran.statements.map((s) => needleLine(file.lines, s))),
  };
}

/** @type {ApiFile} */
const USERS_ENDPOINTS_FILE = {
  path: USERS_ENDPOINTS_PATH,
  lines: USERS_ENDPOINTS,
  blob: USERS_ENDPOINTS_BLOB,
  statements: [
    'private static readonly string[] Roles',
    'var users = app.MapGroup',
    'users.MapGet(',
    'users.MapPatch(',
    'users.MapDelete(',
    'return users;',
    'var query = db.Users',
    'if (role is not null)',
    'query = query.Where(u => u.Role == role);',
    'var ordered = query',
    'var size = pageSize',
    'var rows = await ordered',
    'return TypedResults.Ok(new UserPage',
    'if (request.Role is not null',
    'return TypedResults.ValidationProblem',
    ['var user = await db.Users.FindAsync', 0],
    'if (user is null || user.DeactivatedAt',
    ['return TypedResults.NotFound();', 0],
    'user.Name = request.Name',
    'user.Role = request.Role',
    ['await db.SaveChangesAsync(ct);', 0],
    'return TypedResults.Ok(new UserRow',
    ['var user = await db.Users.FindAsync', 1],
    ['if (user is null', 1],
    ['return TypedResults.NotFound();', 1],
    'user.DeactivatedAt ??=',
    ['await db.SaveChangesAsync(ct);', 1],
    'return TypedResults.NoContent();',
  ],
  // The endpoints are mapped once, when the app starts.
  startup: {
    methods: ['MapUsersEndpoints('],
    statements: ['var users = app.MapGroup', 'users.MapGet(', 'users.MapPatch(', 'users.MapDelete(', 'return users;'],
  },
};

/** @type {ApiFile} */
const SESSION_HANDLER_FILE = {
  path: SESSION_HANDLER_PATH,
  lines: SESSION_HANDLER,
  blob: SESSION_HANDLER_BLOB,
  statements: [
    'if (!Request.Cookies.TryGetValue',
    'return AuthenticateResult.NoResult();',
    'var session = await db.Sessions',
    'if (session is null',
    'return AuthenticateResult.Fail(',
    'var identity = new ClaimsIdentity(',
    'return AuthenticateResult.Success(',
    'Response.StatusCode =',
    'return Task.CompletedTask;',
  ],
};

/** @type {ApiFile} */
const ORGANIZATION_SCOPE_FILE = {
  path: ORGANIZATION_SCOPE_PATH,
  lines: ORGANIZATION_SCOPE,
  blob: ORGANIZATION_SCOPE_BLOB,
  statements: [
    'var org = ',
    'if (org is not null',
    'db.CurrentOrganizationId = organizationId;',
    'await next(context);',
  ],
};

/** @type {ApiFile} */
const ADMIN_REQUIREMENT_FILE = {
  path: ADMIN_REQUIREMENT_PATH,
  lines: ADMIN_REQUIREMENT,
  blob: ADMIN_REQUIREMENT_BLOB,
  statements: [
    'if (context.User.IsInRole',
    'context.Succeed(requirement);',
    ['return Task.CompletedTask;', 0],
    'logger.LogWarning(',
    ['return Task.CompletedTask;', 1],
  ],
};

/** @type {ApiFile} */
const ADMIN_DB_FILE = {
  path: ADMIN_DB_PATH,
  lines: ADMIN_DB,
  blob: ADMIN_DB_BLOB,
  statements: [
    'public DbSet<User> Users',
    'public DbSet<Session> Sessions',
    'model.Entity<User>(user =>',
    'user.HasIndex(u => u.Email)',
    'user.Property(u => u.Role)',
    'user.HasQueryFilter(',
    'model.Entity<Session>()',
  ],
  // The model is built once, on the context's first use.
  startup: {
    methods: ['OnModelCreating('],
    statements: [
      'model.Entity<User>(user =>',
      'user.HasIndex(u => u.Email)',
      'user.Property(u => u.Role)',
      'user.HasQueryFilter(',
      'model.Entity<Session>()',
    ],
  },
};

/** The API's files, in the order its run coverage lists them. */
const API_FILES = [
  ADMIN_REQUIREMENT_FILE,
  SESSION_HANDLER_FILE,
  ADMIN_DB_FILE,
  ORGANIZATION_SCOPE_FILE,
  USERS_ENDPOINTS_FILE,
];

/**
 * What a request to `GET /api/users` by a signed-in admin records besides the
 * endpoint: the session sign-in, the organization scope, the admin
 * requirement, and the two sets of the database context it reads.
 */
const USERS_REQUEST_COVERAGE = [
  requestCoverage(SESSION_HANDLER_FILE, {
    methods: ['HandleAuthenticateAsync()'],
    statements: [
      'if (!Request.Cookies.TryGetValue',
      'var session = await db.Sessions',
      'if (session is null',
      'var identity = new ClaimsIdentity(',
      'return AuthenticateResult.Success(',
    ],
  }),
  requestCoverage(ORGANIZATION_SCOPE_FILE, {
    methods: ['InvokeAsync('],
    statements: [
      'var org = ',
      'if (org is not null',
      'db.CurrentOrganizationId = organizationId;',
      'await next(context);',
    ],
  }),
  requestCoverage(ADMIN_REQUIREMENT_FILE, {
    methods: ['HandleRequirementAsync('],
    statements: ['if (context.User.IsInRole', 'context.Succeed(requirement);', ['return Task.CompletedTask;', 0]],
  }),
  requestCoverage(ADMIN_DB_FILE, {
    methods: ['public DbSet<User> Users', 'public DbSet<Session> Sessions'],
    statements: ['public DbSet<User> Users', 'public DbSet<Session> Sessions'],
  }),
];

/**
 * `listUsersCoverage` with what the invitation's role update records of
 * `UpdateUser`: the method, its role check and the update, without the lookup
 * between them, which no test of the suite runs.
 *
 * @param {import('./failure-stories.d.mts').StoryServerCoverage} coverage
 * @returns {import('./failure-stories.d.mts').StoryServerCoverage}
 */
function withRoleUpdateCoverage(coverage) {
  const line = (needle) => lineOf(USERS_ENDPOINTS, needle);
  return {
    ...coverage,
    functions: [...coverage.functions, methodRange(USERS_ENDPOINTS, 'UpdateUser(')],
    lines: [
      ...coverage.lines,
      [line('if (request.Role is not null'), line('return TypedResults.ValidationProblem')],
      [line('user.Name = request.Name'), line('return TypedResults.Ok(new UserRow')],
    ],
  };
}

/**
 * The coverage of the users story's covered run, per test: the users pages'
 * browser files for each test of the spec (recorded in Chromium), and for each
 * of the three tests that request `GET /api/users`, the endpoint's lines and
 * the rest of the API the request runs; the invitation also updates the
 * invited user's role.
 *
 * @type {import('./failure-stories.d.mts').StoryCoverage}
 */
const USERS_STORY_COVERAGE = {
  'tests/admin/users.spec.ts': [
    'src/components/UsersTable.vue',
    'src/composables/usePagination.ts',
    'src/pages/users/index.vue',
  ],
  'tests/admin/users.spec.ts › Users table paginates 25 rows per page': [
    listUsersCoverage(),
    ...USERS_REQUEST_COVERAGE,
  ],
  'tests/admin/users.spec.ts › invites a user by email': [
    withRoleUpdateCoverage(listUsersCoverage()),
    ...USERS_REQUEST_COVERAGE,
  ],
  'tests/admin/users.spec.ts › filters users by role': [listUsersCoverage({ role: true }), ...USERS_REQUEST_COVERAGE],
};

/**
 * The run coverage the reporter sends at the end of a run whose tests
 * recorded `coverage`: per file of the API, the union of what the tests and
 * the app's startup ran, with the file's executable lines.
 *
 * @param {import('./failure-stories.d.mts').StoryCoverage} coverage
 * @returns {import('./failure-stories.d.mts').StoryRunCoverageFile[]}
 */
function apiRunCoverage(coverage) {
  const recorded = Object.values(coverage)
    .flat()
    .filter((entry) => typeof entry !== 'string');
  return API_FILES.map((file) => {
    const ran = recorded.filter((entry) => entry.path === file.path);
    if (file.startup) ran.push(requestCoverage(file, file.startup));
    const functions = new Map(ran.flatMap((entry) => entry.functions).map((range) => [range.join('-'), range]));
    return {
      path: file.path,
      runtime: 'server',
      blob: file.blob,
      functions: [...functions.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]),
      lines: lineRanges(ran.flatMap((entry) => entry.lines.flatMap(([start, end]) => rangeLines(start, end)))),
      executable: lineRanges(file.statements.map((s) => needleLine(file.lines, s))),
    };
  });
}

// ── The settings race behind `toggles dark mode` ─────────────────────────────
// Two more files of the API: the current organization, which `updates the
// organization name` saves, and the signed-in user's preferences, which
// `toggles dark mode` saves. Both save the signed-in admin's user row: the
// organization save stamps who changed it last, and the theme lives on the
// row. When the organization save lands while the theme save is in flight, the
// theme save conflicts on the row's version, and the handler keeps what is
// stored: the theme stays light.

const ORGANIZATION_ENDPOINTS_PATH = 'api/Organizations/OrganizationEndpoints.cs';
const ORGANIZATION_ENDPOINTS = [
  'using System.Security.Claims;',
  'using AdminDashboard.Api.Audit;',
  'using AdminDashboard.Api.Data;',
  'using Microsoft.AspNetCore.Http.HttpResults;',
  'using Microsoft.EntityFrameworkCore;',
  '',
  'namespace AdminDashboard.Api.Organizations;',
  '',
  'public sealed record OrganizationDto(int Id, string Name, string Plan);',
  '',
  'public sealed record UpdateOrganizationRequest(string Name);',
  '',
  'public static class OrganizationEndpoints',
  '{',
  '    public static RouteGroupBuilder MapOrganizationEndpoints(this IEndpointRouteBuilder app)',
  '    {',
  '        var orgs = app.MapGroup("/api/orgs").RequireAuthorization();',
  '        orgs.MapGet("/current", GetCurrentOrganization);',
  '        orgs.MapPatch("/current", UpdateCurrentOrganization).RequireAuthorization("admin");',
  '        return orgs;',
  '    }',
  '',
  '    public static async Task<Ok<OrganizationDto>> GetCurrentOrganization(',
  '        ClaimsPrincipal principal,',
  '        AdminDb db,',
  '        CancellationToken ct = default)',
  '    {',
  '        var id = int.Parse(principal.FindFirstValue(ClaimTypes.NameIdentifier)!);',
  '        var user = await db.Users.AsNoTracking().Include(u => u.Organization).SingleAsync(u => u.Id == id, ct);',
  '        var org = user.Organization;',
  '        return TypedResults.Ok(new OrganizationDto(org.Id, org.Name, org.Plan));',
  '    }',
  '',
  '    public static async Task<Results<Ok<OrganizationDto>, ValidationProblem>> UpdateCurrentOrganization(',
  '        UpdateOrganizationRequest request,',
  '        ClaimsPrincipal principal,',
  '        AdminDb db,',
  '        IAuditLog audit,',
  '        TimeProvider clock,',
  '        ILogger<OrganizationDto> logger,',
  '        CancellationToken ct = default)',
  '    {',
  '        var name = request.Name.Trim();',
  '        if (name.Length is 0 or > 80)',
  '            return TypedResults.ValidationProblem(new Dictionary<string, string[]>',
  '            {',
  '                ["name"] = ["The name is 1 to 80 characters."],',
  '            });',
  '',
  '        var id = int.Parse(principal.FindFirstValue(ClaimTypes.NameIdentifier)!);',
  '        var user = await db.Users.Include(u => u.Organization).SingleAsync(u => u.Id == id, ct);',
  '        user.Organization.Name = name;',
  '        user.LastActiveAt = clock.GetUtcNow();',
  '        await db.SaveChangesAsync(ct);',
  '',
  '        try',
  '        {',
  '            await audit.WriteAsync(new AuditEvent("organization.renamed", user.Id, name), ct);',
  '        }',
  '        catch (Exception error)',
  '        {',
  '            logger.LogError(error, "audit event write failed: {Reason}", error.Message);',
  '        }',
  '',
  '        var org = user.Organization;',
  '        return TypedResults.Ok(new OrganizationDto(org.Id, org.Name, org.Plan));',
  '    }',
  '}',
];

/** The git blob id of the organization endpoints, as `git hash-object` gives it for `sourceText`; `demo-coverage-insights.test.ts` recomputes it. */
const ORGANIZATION_ENDPOINTS_BLOB = 'fa0ce4c86906c0399337498c802d7428f16c37ee';

const PREFERENCES_ENDPOINTS_PATH = 'api/Preferences/PreferencesEndpoints.cs';
const PREFERENCES_ENDPOINTS = [
  'using System.Security.Claims;',
  'using AdminDashboard.Api.Data;',
  'using Microsoft.AspNetCore.Http.HttpResults;',
  'using Microsoft.EntityFrameworkCore;',
  '',
  'namespace AdminDashboard.Api.Preferences;',
  '',
  'public sealed record PreferencesDto(string Theme);',
  '',
  'public sealed record UpdatePreferencesRequest(string Theme);',
  '',
  'public static class PreferencesEndpoints',
  '{',
  '    private static readonly string[] Themes = ["light", "dark"];',
  '',
  '    public static RouteGroupBuilder MapPreferencesEndpoints(this IEndpointRouteBuilder app)',
  '    {',
  '        var preferences = app.MapGroup("/api/me/preferences").RequireAuthorization();',
  '        preferences.MapGet("", GetPreferences);',
  '        preferences.MapPut("", UpdatePreferences);',
  '        return preferences;',
  '    }',
  '',
  '    public static async Task<Ok<PreferencesDto>> GetPreferences(',
  '        ClaimsPrincipal principal,',
  '        AdminDb db,',
  '        CancellationToken ct = default)',
  '    {',
  '        var id = int.Parse(principal.FindFirstValue(ClaimTypes.NameIdentifier)!);',
  '        var user = await db.Users.AsNoTracking().SingleAsync(u => u.Id == id, ct);',
  '        return TypedResults.Ok(new PreferencesDto(user.Theme ?? "light"));',
  '    }',
  '',
  '    public static async Task<Results<Ok<PreferencesDto>, ValidationProblem>> UpdatePreferences(',
  '        UpdatePreferencesRequest request,',
  '        ClaimsPrincipal principal,',
  '        AdminDb db,',
  '        IPreferenceEvents events,',
  '        ILogger<PreferencesDto> logger,',
  '        CancellationToken ct = default)',
  '    {',
  '        if (!Themes.Contains(request.Theme))',
  '            return TypedResults.ValidationProblem(new Dictionary<string, string[]>',
  '            {',
  '                ["theme"] = [$"Theme must be one of {string.Join(", ", Themes)}."],',
  '            });',
  '',
  '        var id = int.Parse(principal.FindFirstValue(ClaimTypes.NameIdentifier)!);',
  '        var user = await db.Users.SingleAsync(u => u.Id == id, ct);',
  '        user.Theme = request.Theme;',
  '        try',
  '        {',
  '            await db.SaveChangesAsync(ct);',
  '            await events.PublishAsync(new ThemeChanged(user.Id, user.Theme), ct);',
  '        }',
  '        catch (DbUpdateConcurrencyException conflict)',
  '        {',
  '            await conflict.Entries.Single().ReloadAsync(ct);',
  '            logger.LogWarning("User {UserId} changed during the theme save; kept the stored theme", user.Id);',
  '        }',
  '',
  '        return TypedResults.Ok(new PreferencesDto(user.Theme ?? "light"));',
  '    }',
  '}',
];

/** The git blob id of the preferences endpoints, as `git hash-object` gives it for `sourceText`; `demo-coverage-insights.test.ts` recomputes it. */
const PREFERENCES_ENDPOINTS_BLOB = 'ed6673c241155316546d61aa6c81f7c11c8dce75';

/** @type {ApiFile} */
const ORGANIZATION_ENDPOINTS_FILE = {
  path: ORGANIZATION_ENDPOINTS_PATH,
  lines: ORGANIZATION_ENDPOINTS,
  blob: ORGANIZATION_ENDPOINTS_BLOB,
  statements: [],
};

/** @type {ApiFile} */
const PREFERENCES_ENDPOINTS_FILE = {
  path: PREFERENCES_ENDPOINTS_PATH,
  lines: PREFERENCES_ENDPOINTS,
  blob: PREFERENCES_ENDPOINTS_BLOB,
  statements: [],
};

/** What any signed-in request records besides its endpoint: the session sign-in, the organization scope and the user set. */
const SIGNED_IN_REQUEST_COVERAGE = USERS_REQUEST_COVERAGE.filter((entry) => entry.path !== ADMIN_REQUIREMENT_PATH);

/** `GET /api/orgs/current`: the signed-in user's organization. */
const GET_ORGANIZATION_RAN = {
  methods: ['GetCurrentOrganization('],
  statements: [
    ['var id = int.Parse(', 0],
    'var user = await db.Users.AsNoTracking()',
    ['var org = user.Organization;', 0],
    ['return TypedResults.Ok(new OrganizationDto', 0],
  ],
};

/** `GET /api/me/preferences`, then `PUT /api/me/preferences` up to the save. */
const PREFERENCES_RAN = {
  methods: ['GetPreferences(', 'UpdatePreferences('],
  statements: [
    ['var id = int.Parse(', 0],
    'var user = await db.Users.AsNoTracking()',
    ['return TypedResults.Ok(new PreferencesDto', 0],
    'if (!Themes.Contains(request.Theme))',
    ['var id = int.Parse(', 1],
    'var user = await db.Users.SingleAsync(',
    'user.Theme = request.Theme;',
    'await db.SaveChangesAsync(ct);',
    ['return TypedResults.Ok(new PreferencesDto', 1],
  ],
};

/**
 * The web dashboard's order-dependent flake: `toggles dark mode` fails its
 * first attempt in the runs where `updates the organization name` had not
 * finished when it started, and its retry, after the organization save,
 * passes. The coverage each records, as a run with server coverage stores it:
 * the organization test's, the toggle's when its theme save went through, and
 * the toggle's when the save conflicted (the reload and the warning in place
 * of the event the save publishes).
 *
 * @type {import('./failure-stories.d.mts').OrderFlake}
 */
export const ORDER_FLAKE = {
  projectId: 5,
  specFile: 'tests/admin/settings.spec.ts',
  test: 'toggles dark mode',
  earlier: 'updates the organization name',
  conflictPath: PREFERENCES_ENDPOINTS_PATH,
  minRaces: 3,
  coverage: {
    earlier: [
      ...USERS_REQUEST_COVERAGE,
      requestCoverage(ORGANIZATION_ENDPOINTS_FILE, {
        methods: ['GetCurrentOrganization(', 'UpdateCurrentOrganization('],
        statements: [
          ...GET_ORGANIZATION_RAN.statements,
          'var name = request.Name.Trim();',
          'if (name.Length is 0',
          ['var id = int.Parse(', 1],
          'var user = await db.Users.Include(',
          'user.Organization.Name = name;',
          'user.LastActiveAt = clock.GetUtcNow();',
          'await db.SaveChangesAsync(ct);',
          'await audit.WriteAsync(',
          'logger.LogError(',
          ['var org = user.Organization;', 1],
          ['return TypedResults.Ok(new OrganizationDto', 1],
        ],
      }),
    ],
    saved: [
      ...SIGNED_IN_REQUEST_COVERAGE,
      requestCoverage(ORGANIZATION_ENDPOINTS_FILE, GET_ORGANIZATION_RAN),
      requestCoverage(PREFERENCES_ENDPOINTS_FILE, {
        methods: PREFERENCES_RAN.methods,
        statements: [...PREFERENCES_RAN.statements, 'await events.PublishAsync('],
      }),
    ],
    conflicted: [
      ...SIGNED_IN_REQUEST_COVERAGE,
      requestCoverage(ORGANIZATION_ENDPOINTS_FILE, GET_ORGANIZATION_RAN),
      requestCoverage(PREFERENCES_ENDPOINTS_FILE, {
        methods: PREFERENCES_RAN.methods,
        statements: [...PREFERENCES_RAN.statements, 'await conflict.Entries.Single()', 'logger.LogWarning('],
      }),
    ],
  },
};

/** @param {number} start @param {number} end @returns {number[]} */
function rangeLines(start, end) {
  return Array.from({ length: end - start + 1 }, (_, i) => start + i);
}

const LOGIN_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Login', () => {",
  "  test('signs in with SSO redirect', async ({ page }) => {",
  "    await page.goto('/login');",
  "    await page.getByRole('button', { name: 'Continue with SSO' }).click();",
  '    await expect(page).toHaveURL(/\\/dashboard$/);',
  '  });',
  '',
  "  test('shows an error for a revoked account', async ({ page }) => {",
  "    await page.goto('/login?sso=revoked');",
  "    await expect(page.getByText('Your account has been deactivated')).toBeVisible();",
  '  });',
  '});',
];

const SETTINGS_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Settings', () => {",
  "  test.describe.configure({ mode: 'parallel' });",
  '',
  "  test('updates the organization name', async ({ page }) => {",
  "    await page.goto('/settings/organization');",
  "    await page.getByLabel('Organization name').fill('Acme Corp');",
  "    await page.getByRole('button', { name: 'Save' }).click();",
  "    await expect(page.getByText('Settings saved')).toBeVisible();",
  '  });',
  '',
  "  test('rotates the API token', async ({ page }) => {",
  "    await page.goto('/settings/api');",
  "    await page.getByRole('button', { name: 'Rotate token' }).click();",
  "    await page.getByTestId('confirm-rotate').click();",
  "    await expect(page.getByText('New token generated')).toBeVisible();",
  '  });',
  '',
  "  test('toggles dark mode', async ({ page }) => {",
  "    await page.goto('/settings/organization');",
  "    await page.getByRole('link', { name: 'Appearance' }).click();",
  "    await page.getByRole('switch', { name: 'Dark mode' }).click();",
  "    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');",
  '  });',
  '});',
];

const CART_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe.serial('Cart', () => {",
  "  test('should add item to cart', async ({ page }) => {",
  "    await page.goto('/products/espresso-grinder');",
  "    await page.getByRole('button', { name: 'Add to cart' }).click();",
  "    await expect(page.getByTestId('cart-count')).toHaveText('1');",
  '  });',
  '',
  "  test('should remove item from cart', async ({ page }) => {",
  "    await page.goto('/cart');",
  "    await page.getByRole('button', { name: 'Remove' }).click();",
  "    await expect(page.getByText('Your cart is empty')).toBeVisible();",
  '  });',
  '',
  '  // A quantity change saves as soon as the field changes.',
  "  test('should update item quantity', async ({ page }) => {",
  "    await page.goto('/cart');",
  "    await page.getByLabel('Quantity').fill('3');",
  "    await expect(page.getByTestId('cart-count')).toHaveText('3');",
  '  });',
  '',
  '  // SPRING10 takes 10% off the $95.00 cart.',
  "  test('should apply discount code', async ({ page }) => {",
  "    await page.goto('/cart');",
  "    await page.getByLabel('Coupon').fill('SPRING10');",
  "    await page.getByRole('button', { name: 'Apply coupon' }).click();",
  '    // The cart answers with the discount once it has recalculated:',
  '    // 10% of the $95.00 cart.',
  "    await expect(page.getByTestId('cart-discount')).toHaveText('-$9.50');",
  '  });',
  "  test('should display cart total correctly', async ({ page }) => {",
  "    await page.goto('/cart');",
  "    await page.getByRole('button', { name: 'Add to cart' }).click();",
  "    await page.getByLabel('Quantity').fill('2');",
  "    await expect(page.getByTestId('cart-total')).toHaveText('$59.98');",
  '  });',
  '});',
];

const ADDRESS_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Address', () => {",
  "  test('should fill and save shipping address', async ({ page }) => {",
  "    await page.goto('/checkout/address');",
  "    await page.getByLabel('Full name').fill('Ada Lovelace');",
  "    await page.getByLabel('Street address').fill('12 Analytical Row');",
  "    await page.getByLabel('City').fill('London');",
  "    await page.getByRole('button', { name: 'Save address' }).click();",
  "    await expect(page.getByText('Address saved')).toBeVisible();",
  '  });',
  '',
  "  test('should validate required address fields', async ({ page }) => {",
  "    await page.goto('/checkout/address');",
  "    await page.getByRole('button', { name: 'Save address' }).click();",
  "    await expect(page.getByText('Full name is required')).toBeVisible();",
  "    await expect(page.getByText('Street address is required')).toBeVisible();",
  '  });',
  '});',
];

const PRODUCTS_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Products', () => {",
  '  // Product 42 is created once per worker, for the reads and the delete below.',
  '  test.beforeAll(async ({ playwright }) => {',
  '    const api = await playwright.request.newContext({ baseURL: process.env.BASE_URL });',
  "    await api.post('/test-fixtures/products', { data: { id: 42, name: 'Espresso grinder' } });",
  '    await api.dispose();',
  '  });',
  '',
  "  test('GET /products returns paginated list', async ({ request }) => {",
  "    const res = await request.get('/products?page=1');",
  '    expect(res.status()).toBe(200);',
  '    expect((await res.json()).items).toHaveLength(20);',
  '  });',
  '',
  '  // The product the beforeAll hook created.',
  "  test('GET /products/:id returns product details', async ({ request }) => {",
  "    const res = await request.get('/products/42');",
  '    expect(res.status()).toBe(200);',
  '    expect(await res.json()).toMatchObject({ id: 42 });',
  '  });',
  '',
  "  // The admin routes run with the admin's storage state.",
  "  test('POST /products creates product (admin)', async ({ request }) => {",
  "    const res = await request.post('/products', {",
  "      data: { name: 'Pour-over kettle', price: 4900 },",
  '    });',
  '    expect(res.status()).toBe(201);',
  '    expect((await res.json()).id).toBeGreaterThan(0);',
  '  });',
  '',
  "  test('DELETE /products/:id removes product (admin)', async ({ request }) => {",
  "    const res = await request.delete('/products/42');",
  '    expect(res.status()).toBe(204);',
  '  });',
  '});',
];

const SEARCH_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Search', () => {",
  "  test('GET /search returns results', async ({ request }) => {",
  "    const res = await request.get('/search', { params: { q: 'grinder' } });",
  '    expect(res.status()).toBe(200);',
  '    const body = await res.json();',
  '    expect(body.results.length).toBeGreaterThan(0);',
  '  });',
  '',
  '  // An empty query answers no results rather than an error.',
  "  test('GET /search handles empty query', async ({ request }) => {",
  "    const res = await request.get('/search', { params: { q: '' } });",
  '    expect(res.status()).toBe(200);',
  '    expect((await res.json()).results).toEqual([]);',
  '  });',
  '});',
];

const USERS_API_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Users', () => {",
  "  test('GET /users/:id returns user profile', async ({ request }) => {",
  "    const res = await request.get('/users/7');",
  '    expect(res.status()).toBe(200);',
  "    expect(await res.json()).toMatchObject({ id: 7, email: 'user@example.com' });",
  '  });',
  '',
  "  // User 7 is the API's fixture user, whose token the",
  "  // project's storage state holds.",
  "  test('PUT /users/:id updates user profile', async ({ request }) => {",
  "    const res = await request.put('/users/7', { data: { displayName: 'Ada L.' } });",
  '    expect(res.status()).toBe(200);',
  "    expect((await res.json()).displayName).toBe('Ada L.');",
  '  });',
  '});',
];

const FORM_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Form', () => {",
  "  test('Form validation shows errors correctly', async ({ page }) => {",
  "    await page.goto('/components/form');",
  "    await page.getByLabel('Email').fill('not-an-email');",
  "    await page.getByRole('button', { name: 'Submit' }).click();",
  "    await expect(page.getByText('Enter a valid email address')).toBeVisible();",
  '  });',
  '',
  '  // The button stays disabled until every required field is valid.',
  "  test('Form submit button disabled when invalid', async ({ page }) => {",
  "    await page.goto('/components/form');",
  "    await page.getByLabel('Email').fill('');",
  "    await expect(page.getByRole('button', { name: 'Submit' })).toBeDisabled();",
  '  });',
  '});',
];

const TABLE_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Table', () => {",
  "  test('Table sorts by column correctly', async ({ page }) => {",
  "    await page.goto('/components/table');",
  "    await page.getByRole('columnheader', { name: 'Name' }).click();",
  "    await expect(page.getByRole('row').nth(1)).toContainText('Aaliyah');",
  '  });',
  '',
  '  // The table shows 25 rows a page, from the',
  "  // rows endpoint's first page.",
  "  test('Table pagination works correctly', async ({ page }) => {",
  "    await page.goto('/components/table');",
  "    await page.getByRole('button', { name: 'Next page' }).click();",
  '    // The second page of rows loads from GET /api/table/rows,',
  '    // and the page count from GET /api/table/count.',
  "    await expect(page.getByTestId('page-indicator')).toHaveText('Page 2 of 8');",
  '  });',
  '',
  "  test('Table search filters results', async ({ page }) => {",
  "    await page.goto('/components/table');",
  "    await page.getByRole('searchbox', { name: 'Search' }).fill('Lovelace');",
  "    await expect(page.getByRole('row')).toHaveCount(2);",
  '  });',
  '});',
];

const GESTURES_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Gestures', () => {",
  "  test('Swipe to dismiss works', async ({ page }) => {",
  "    await page.goto('/notifications');",
  '    // A swipe reveals the dismiss handle; a tap on it dismisses.',
  "    await page.getByRole('button', { name: 'Dismiss' }).first().tap();",
  "    await expect(page.getByTestId('notification')).toHaveCount(2);",
  '  });',
  '',
  '  // Pulling the feed past the threshold reloads it.',
  "  test('Pull to refresh triggers reload', async ({ page }) => {",
  "    await page.goto('/');",
  "    const feed = page.locator('main');",
  '    await feed.dragTo(feed, { sourcePosition: { x: 195, y: 120 }, targetPosition: { x: 195, y: 480 } });',
  "    await expect(page.getByTestId('refresh-spinner')).toBeVisible();",
  '  });',
  '});',
];

const MEDIA_SPEC = [
  "import { test, expect } from '@playwright/test';",
  '',
  "test.describe('Media', () => {",
  "  test('Images load with correct dimensions', async ({ page }) => {",
  "    await page.goto('/');",
  "    const hero = page.getByRole('img', { name: 'Spring collection' });",
  '    await expect(hero).toBeVisible();',
  '    expect(await hero.evaluate((img) => img.naturalWidth)).toBe(1170);',
  '  });',
  '});',
];

/** Every authored source file, keyed by repo-relative path. */
export const SOURCE_FILES = {
  'tests/checkout/checkout.spec.ts': CHECKOUT_SPEC,
  'tests/helpers/payment.ts': PAYMENT_HELPER,
  'src/components/CheckoutForm.vue': CHECKOUT_FORM_VUE,
  'tests/api/auth.spec.ts': AUTH_SPEC,
  'src/routes/auth.ts': AUTH_HANDLER,
  'tests/api/orders.spec.ts': ORDERS_SPEC,
  'src/services/orders.ts': ORDERS_SERVICE,
  'tests/ui/button.spec.ts': BUTTON_SPEC,
  'src/pages/components/button.vue': BUTTON_PAGE_VUE,
  'tests/ui/modal.spec.ts': MODAL_SPEC,
  'src/components/modal-controller.ts': MODAL_CONTROLLER,
  'tests/mobile/navigation.spec.ts': MOBILE_NAV_SPEC,
  'src/pages/index.vue': MOBILE_LANDING_VUE,
  'tests/mobile/forms.spec.ts': MOBILE_FORMS_SPEC,
  'tests/helpers/delivery.ts': DELIVERY_HELPER,
  'src/pages/checkout.vue': MOBILE_CHECKOUT_VUE,
  'src/lib/signature-pad.ts': SIGNATURE_PAD,
  'tests/admin/reports.spec.ts': REPORTS_SPEC,
  'src/styles/theme.css': THEME_CSS,
  'tests/admin/users.spec.ts': USERS_SPEC,
  [USERS_ENDPOINTS_PATH]: USERS_ENDPOINTS,
  [SESSION_HANDLER_PATH]: SESSION_HANDLER,
  [ORGANIZATION_SCOPE_PATH]: ORGANIZATION_SCOPE,
  [ADMIN_REQUIREMENT_PATH]: ADMIN_REQUIREMENT,
  [ADMIN_DB_PATH]: ADMIN_DB,
  [ORGANIZATION_ENDPOINTS_PATH]: ORGANIZATION_ENDPOINTS,
  [PREFERENCES_ENDPOINTS_PATH]: PREFERENCES_ENDPOINTS,
  'tests/admin/login.spec.ts': LOGIN_SPEC,
  'tests/admin/settings.spec.ts': SETTINGS_SPEC,
  'tests/checkout/cart.spec.ts': CART_SPEC,
  'tests/checkout/address.spec.ts': ADDRESS_SPEC,
  'tests/api/products.spec.ts': PRODUCTS_SPEC,
  'tests/api/search.spec.ts': SEARCH_SPEC,
  'tests/api/users.spec.ts': USERS_API_SPEC,
  'tests/ui/form.spec.ts': FORM_SPEC,
  'tests/ui/table.spec.ts': TABLE_SPEC,
  'tests/mobile/gestures.spec.ts': GESTURES_SPEC,
  'tests/mobile/media.spec.ts': MEDIA_SPEC,
};

/** Full file content (string) for a path in SOURCE_FILES. */
export function sourceText(path) {
  const lines = SOURCE_FILES[path];
  if (!lines) throw new Error(`sourceText: unknown source file ${path}`);
  return lines.join('\n') + '\n';
}

// ── Authored failure-time DOM snapshots ─────────────────────────────────────
// Full-page DOM snapshots for the locator-centric stories, served by the demo
// dom-snapshot mirror as if they had been extracted from the case's trace ZIP
// (source 'dom', with a viewport for the picker's proportional zoom). The
// committed trace ZIPs are genuine recordings but of deliberately tiny fixture
// pages — too bare for the locator picker to feel real — so each story that
// showcases healing carries an authored page that matches its ARIA snapshot,
// its captured element attributes, and its seeded alternative locators.
// Coherence is enforced by tests/unit/demo-seed-consistency.test.ts (every
// named ARIA candidate must appear in the page).

/** Shared viewport for authored snapshots — the picker scales to fit. */
const DOM_SNAPSHOT_VIEWPORT = { width: 1280, height: 720 };

/** Cluster 1 — checkout page mid-payment: quote pending, Pay disabled. */
const CHECKOUT_PAY_DOM = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Checkout — Shop</title><style>
  body { margin: 0; font: 15px/1.5 system-ui, sans-serif; color: #1f2430; background: #f6f7f9; }
  header { background: #101828; color: #fff; padding: 14px 32px; font-weight: 600; }
  .layout { display: grid; grid-template-columns: 1fr 320px; gap: 24px; max-width: 980px; margin: 32px auto; }
  form { background: #fff; border: 1px solid #e4e7ec; border-radius: 10px; padding: 24px; }
  label { display: block; font-weight: 600; margin: 14px 0 4px; }
  input, select { width: 100%; box-sizing: border-box; padding: 9px 10px; border: 1px solid #cfd4dc; border-radius: 6px; font: inherit; background: #fff; }
  .field { padding: 2px 0; border: 0; margin: 0; }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  button { margin-top: 20px; width: 100%; padding: 11px; border: 0; border-radius: 6px; background: #4353ff; color: #fff; font: inherit; font-weight: 600; }
  button[disabled] { background: #b6bcf5; }
  .quote { margin-top: 10px; color: #98652b; background: #fdf3e3; border: 1px solid #f5dcae; border-radius: 6px; padding: 8px 10px; font-size: 13px; }
  aside { background: #fff; border: 1px solid #e4e7ec; border-radius: 10px; padding: 20px; height: fit-content; }
  aside h2 { margin: 0 0 12px; font-size: 16px; }
  .line { display: flex; justify-content: space-between; padding: 4px 0; }
  .total { font-weight: 700; border-top: 1px solid #e4e7ec; margin-top: 8px; padding-top: 10px; }
</style></head><body>
<header>Shop — Secure checkout</header>
<div class="layout">
  <form id="checkout" data-testid="checkout-form" aria-label="Checkout">
    <fieldset class="field" data-testid="email-field">
      <label for="contact-method">Contact method</label>
      <select id="contact-method" data-testid="contact-method" name="contactMethod">
        <option value="email">Email</option>
        <option value="sms">Text message</option>
      </select>
      <input id="checkout-email" type="email" name="email" aria-label="Contact email" />
    </fieldset>
    <label for="card-number">Card number</label>
    <input id="card-number" data-testid="card-number" name="cardNumber" placeholder="4242 4242 4242 4242" inputmode="numeric" />
    <div class="row">
      <div>
        <label for="card-expiry">Expiry date</label>
        <input id="card-expiry" data-testid="card-expiry" name="cardExpiry" placeholder="MM / YY" />
      </div>
      <div>
        <label for="card-cvv">CVV</label>
        <input id="card-cvv" data-testid="card-cvv" name="cardCvv" placeholder="123" />
      </div>
    </div>
    <button type="submit" id="checkout-pay" data-testid="checkout-pay" disabled>Pay now</button>
    <p class="quote">Waiting for the final price quote — payment unlocks once it arrives.</p>
  </form>
  <aside>
    <h2>Order summary</h2>
    <div class="line"><span>Wireless keyboard</span><span>$ 89.00</span></div>
    <div class="line"><span>USB-C hub</span><span>$ 39.00</span></div>
    <div class="line"><span>Shipping</span><span>$ 6.50</span></div>
    <div class="line total"><span>Total</span><span>$ 134.50</span></div>
  </aside>
</div>
</body></html>`;

/** Cluster 2 — the restructured contact step: email input replaced by a contact-method combobox. */
const CHECKOUT_CONTACT_DOM = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Checkout — Shop</title><style>
  body { margin: 0; font: 15px/1.5 system-ui, sans-serif; color: #1f2430; background: #f6f7f9; }
  header { background: #101828; color: #fff; padding: 14px 32px; font-weight: 600; }
  form { background: #fff; border: 1px solid #e4e7ec; border-radius: 10px; padding: 24px; max-width: 620px; margin: 32px auto; }
  label { display: block; font-weight: 600; margin: 14px 0 4px; }
  input, select { width: 100%; box-sizing: border-box; padding: 9px 10px; border: 1px solid #cfd4dc; border-radius: 6px; font: inherit; background: #fff; }
  .field { padding: 2px 0; border: 0; margin: 0; }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  button { margin-top: 20px; width: 100%; padding: 11px; border: 0; border-radius: 6px; background: #4353ff; color: #fff; font: inherit; font-weight: 600; }
</style></head><body>
<header>Shop — Secure checkout</header>
<form id="checkout" data-testid="checkout-form" aria-label="Checkout">
  <fieldset class="field" data-testid="email-field">
    <label for="contact-method">Contact method</label>
    <select id="contact-method" data-testid="contact-method" name="contactMethod">
      <option value="email">Email</option>
      <option value="sms">Text message</option>
    </select>
    <input id="checkout-email" type="email" name="email" aria-label="Contact email" />
  </fieldset>
  <label for="card-number">Card number</label>
  <input id="card-number" data-testid="card-number" name="cardNumber" placeholder="4242 4242 4242 4242" inputmode="numeric" />
  <div class="row">
    <div>
      <label for="card-expiry">Expiry date</label>
      <input id="card-expiry" data-testid="card-expiry" name="cardExpiry" placeholder="MM / YY" />
    </div>
    <div>
      <label for="card-cvv">CVV</label>
      <input id="card-cvv" data-testid="card-cvv" name="cardCvv" placeholder="123" />
    </div>
  </div>
  <button type="submit" id="checkout-pay" data-testid="checkout-pay">Pay now</button>
</form>
</body></html>`;

/** Cluster 6 — the button gallery whose variants all match getByRole('button'). */
const BUTTON_GALLERY_DOM = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Components / Button</title><style>
  body { margin: 0; font: 15px/1.5 system-ui, sans-serif; color: #23262f; background: #fff; }
  header { border-bottom: 1px solid #e6e8ec; padding: 16px 32px; }
  h1 { font-size: 18px; margin: 0; }
  section { padding: 32px; display: flex; gap: 16px; align-items: center; }
  .btn { padding: 10px 18px; border-radius: 8px; border: 1px solid transparent; font: inherit; font-weight: 600; }
  .btn-primary { background: #4353ff; color: #fff; }
  .btn[disabled] { background: #eceef2; color: #9aa0ab; }
  .btn-loading { background: #4353ff66; color: #fff; }
</style></head><body>
<header><h1>Components / Button</h1></header>
<section>
  <button class="btn btn-primary" data-testid="primary-btn">Primary</button>
  <button class="btn" disabled>Disabled</button>
  <button class="btn btn-loading">Loading…</button>
</section>
</body></html>`;

/** Cluster 9 — the admin reports page in dark mode; Export CSV is in the DOM but hidden. */
const REPORTS_DARK_DOM = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Monthly report — Admin</title><style>
  body { margin: 0; font: 15px/1.5 system-ui, sans-serif; display: grid; grid-template-columns: 220px 1fr; min-height: 100vh; background: #0f1115; color: #e6e8ee; }
  nav { background: #161a22; padding: 24px 0; }
  nav a { display: block; padding: 10px 24px; color: #aab2c0; text-decoration: none; }
  nav a[aria-current] { color: #fff; background: #232a36; }
  main { padding: 28px 36px; }
  .toolbar { display: flex; gap: 10px; align-items: center; margin-bottom: 20px; }
  h1 { font-size: 22px; margin: 0 auto 0 0; }
  button { padding: 8px 14px; border-radius: 6px; border: 1px solid #2c3442; background: #1b212c; color: #e6e8ee; font: inherit; }
  .export-btn { background: #2f6feb; border-color: #2f6feb; color: #fff; visibility: hidden; }
  img { width: 100%; max-width: 720px; border-radius: 8px; background: #161a22; }
  table { border-collapse: collapse; margin-top: 24px; min-width: 420px; }
  caption { text-align: left; font-weight: 600; padding-bottom: 8px; }
  th, td { border-bottom: 1px solid #232a36; padding: 8px 14px; text-align: left; }
</style></head><body>
<nav aria-label="Admin">
  <a href="/dashboard">Dashboard</a>
  <a href="/reports/monthly" aria-current="page">Reports</a>
  <a href="/users">Users</a>
</nav>
<main>
  <div class="toolbar">
    <h1>Monthly report</h1>
    <button type="button">Toggle theme</button>
    <button type="button">Refresh data</button>
    <button type="button" class="export-btn" hidden>Export CSV</button>
  </div>
  <img alt="Revenue chart" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='720' height='240'%3E%3Crect width='720' height='240' fill='%23161a22'/%3E%3Cpolyline points='20,200 140,150 260,170 380,110 500,120 620,60 700,80' fill='none' stroke='%232f6feb' stroke-width='4'/%3E%3C/svg%3E" />
  <table>
    <caption>Totals</caption>
    <thead><tr><th>Month</th><th>Revenue</th></tr></thead>
    <tbody>
      <tr><td>June</td><td>$ 48,120</td></tr>
      <tr><td>May</td><td>$ 44,930</td></tr>
    </tbody>
  </table>
</main>
</body></html>`;

// ── Failure stories ─────────────────────────────────────────────────────────

const checkoutPayLocator = "getByRole('button', { name: 'Pay' })";
const deliveryDateLocator = "getByLabel('Delivery date')";
const deliveryDateClickLine = lineOf(DELIVERY_HELPER, `${deliveryDateLocator}.click()`);
const datePickerCallLine = lineOf(MOBILE_FORMS_SPEC, 'await openDeliveryDatePicker(page);');
const payClickLine = lineOf(PAYMENT_HELPER, ".getByRole('button', { name: 'Pay' }).click()");

const PAY_CALL_LOG = [
  `waiting for ${checkoutPayLocator}`,
  'locator resolved to <button disabled type="submit" data-testid="checkout-pay">Pay now</button>',
  'attempting click action',
  'waiting for element to be visible, enabled and stable',
  'element is not enabled',
  'retrying click action',
  'waiting 20ms',
  'waiting for element to be visible, enabled and stable',
  'element is not enabled',
  'retrying click action',
  'waiting 100ms',
];

/**
 * @typedef {{ file: string, line: number, column: number, fn?: string }} StoryFrame
 * @typedef {{ title: string, category: string, subtitle?: string, params?: Record<string, string>, location?: string, duration?: number, hook?: 'beforeEach' }} StoryStep
 * @typedef {StoryStep & { timeoutMs: number | null, timeout: 'test' | 'action' | 'expect' | null, location: string }} FailingCall
 * @typedef {{ title: string, failingLine: number, column: number, frames: StoryFrame[], error: string, call: FailingCall, before?: StoryStep[] }} FailingCase
 */

// ── The failing call, as the step Playwright reports for it ──
// `timeout` names whose timeout the error reports: the test's, the action's or
// the expect's; null when the call failed without one.

const testTimeout = (ms) => ({ timeoutMs: ms, timeout: 'test' });
const actionTimeout = (ms) => ({ timeoutMs: ms, timeout: 'action' });
const expectTimeout = (ms) => ({ timeoutMs: ms, timeout: 'expect' });
const noTimeout = { timeoutMs: null, timeout: null };

const clickCall = (locator, timeout = noTimeout) => ({
  title: 'Click',
  category: 'action',
  subtitle: locator,
  params: { locator },
  ...timeout,
});
const fillCall = (locator, value, timeout = noTimeout) => ({
  title: `Fill "${value}"`,
  category: 'input',
  subtitle: locator,
  params: { locator, value },
  ...timeout,
});
const waitForSelectorCall = (locator, timeout = noTimeout) => ({
  title: 'Wait for selector',
  category: 'wait',
  subtitle: locator,
  params: { locator },
  ...timeout,
});
const navigateCall = (url, absoluteUrl, timeout = noTimeout) => ({
  title: 'Navigate',
  category: 'navigation',
  subtitle: url,
  params: { url: absoluteUrl },
  ...timeout,
});
const expectCall = (matcher, locator, timeout = noTimeout) => ({
  title: `Expect "${matcher}"`,
  category: 'assertion',
  ...(locator ? { subtitle: locator, params: { locator } } : {}),
  ...timeout,
});

/**
 * Build a failing case entry: frames innermost-first; the error carries them.
 * `call` is the failing call's step, located at the innermost frame; `before`,
 * when given, lists the steps the test ran before it, in order.
 */
function failingCase(title, specFile, failingLine, column, buildErr, extraInnerFrames, { call, before } = {}) {
  const frames = [...(extraInnerFrames ?? []), { file: specFile, line: failingLine, column }];
  const inner = frames[0];
  return {
    title,
    failingLine,
    column,
    frames,
    error: buildErr(frames),
    call: { ...call, location: `${inner.file}:${inner.line}:${inner.column}` },
    ...(before ? { before } : {}),
  };
}

/** `file:line:col` of a call in an authored source: the line holding `needle`, the column of `method(`. */
function callSite(file, needle, method, nth = 0) {
  const line = lineOf(SOURCE_FILES[file], needle, nth);
  return `${file}:${line}:${SOURCE_FILES[file][line - 1].indexOf(`${method}(`) + 1}`;
}

/**
 * The steps a checkout test runs before the helper's Pay click, as Playwright
 * reports them: the beforeEach navigation, the email of the `nth` test that
 * fills it, `extra` steps of the test itself, then the helper's card fields.
 * Durations are typical for a CI runner, in ms.
 *
 * @param {number} nth @param {StoryStep[]} [extra]
 * @returns {StoryStep[]}
 */
function checkoutStepsBefore(nth, extra = []) {
  const spec = 'tests/checkout/checkout.spec.ts';
  const helper = 'tests/helpers/payment.ts';
  const field = (label, value, needle, file, duration, n = 0) => ({
    ...fillCall(`getByLabel('${label}')`, value),
    location: callSite(file, needle, 'fill', n),
    duration,
  });
  return [
    {
      ...navigateCall('/checkout', 'https://staging.checkout.example.com/checkout'),
      location: callSite(spec, "await page.goto('/checkout');", 'goto'),
      duration: 900,
      hook: 'beforeEach',
    },
    {
      ...fillCall("getByRole('textbox', { name: /email/i })", 'buyer@example.com'),
      location: callSite(
        spec,
        "await page.getByRole('textbox', { name: /email/i }).fill('buyer@example.com');",
        'fill',
        nth,
      ),
      duration: 420,
    },
    ...extra,
    field('Card number', '4242 4242 4242 4242', "await page.getByLabel('Card number').fill(TEST_CARD);", helper, 380),
    field('Expiry date', '12/30', "await page.getByLabel('Expiry date').fill('12/30');", helper, 260),
    field('CVV', '123', "await page.getByLabel('CVV').fill('123');", helper, 240),
  ];
}

export const FAILURE_STORIES = [
  {
    key: 'checkout-pay-timeout',
    clusterId: 1,
    projectId: 1,
    specFile: 'tests/checkout/checkout.spec.ts',
    locator: checkoutPayLocator,
    /** The locator call site healing snapshots are keyed on (innermost frame). */
    captureLocation: `tests/helpers/payment.ts:${payClickLine}:51`,
    failingCases: [
      failingCase(
        'should complete checkout with credit card',
        'tests/checkout/checkout.spec.ts',
        lineOf(CHECKOUT_SPEC, 'await fillPaymentDetails(page);', 0),
        // The helper's caller, as V8 names an awaited call: the column of its `await`.
        5,
        (frames) => buildTestTimeoutError({ timeoutMs: 30000, action: 'locator.click', callLog: PAY_CALL_LOG, frames }),
        [{ file: 'tests/helpers/payment.ts', line: payClickLine, column: 51, fn: 'fillPaymentDetails' }],
        { call: clickCall(checkoutPayLocator, testTimeout(30000)), before: checkoutStepsBefore(0) },
      ),
      failingCase(
        'should complete checkout with PayPal',
        'tests/checkout/checkout.spec.ts',
        lineOf(CHECKOUT_SPEC, 'await fillPaymentDetails(page);', 1),
        5,
        (frames) => buildTestTimeoutError({ timeoutMs: 30000, action: 'locator.click', callLog: PAY_CALL_LOG, frames }),
        [{ file: 'tests/helpers/payment.ts', line: payClickLine, column: 51, fn: 'fillPaymentDetails' }],
        {
          call: clickCall(checkoutPayLocator, testTimeout(30000)),
          before: checkoutStepsBefore(1, [
            {
              ...clickCall("getByRole('button', { name: 'Continue with PayPal' })"),
              location: callSite(
                'tests/checkout/checkout.spec.ts',
                "getByRole('button', { name: 'Continue with PayPal' }).click()",
                'click',
              ),
              duration: 650,
            },
          ]),
        },
      ),
    ],
    aria:
      '- document:\n  - form "Checkout":\n' +
      '    - group:\n      - combobox "Contact method":\n        - option "Email" [selected]\n' +
      '        - option "Text message"\n      - textbox "Contact email"\n    - textbox "Card number"\n' +
      '    - textbox "Expiry date"\n    - textbox "CVV"\n    - button "Pay now" [disabled]',
    // The page as it last passed: the pay button was named "Pay" and enabled.
    // Diffed against the failure it reads as a renamed, now-disabled button —
    // exactly why the `name: 'Pay'` locator stopped matching.
    baselineAria:
      '- document:\n  - form "Checkout":\n' +
      '    - group:\n      - combobox "Contact method":\n        - option "Email" [selected]\n' +
      '        - option "Text message"\n      - textbox "Contact email"\n    - textbox "Card number"\n' +
      '    - textbox "Expiry date"\n    - textbox "CVV"\n    - button "Pay"',
    domSnapshot: { viewport: DOM_SNAPSHOT_VIEWPORT, html: CHECKOUT_PAY_DOM },
    evidence: {
      consoleOnFail: [
        {
          type: 'warning',
          text: '[checkout] price quote still pending after 20s — Pay stays disabled',
          // 0-based, as the capture fixtures store a console message's place: line 1, column 48211 in an editor.
          location: 'https://staging.checkout.example.com/assets/checkout-D4kXqz.js:0:48210',
          // The page's own timer, 20 s into the quote request.
          intoSlowRequestMs: 20040,
        },
      ],
      // The quote starts once the card fields are filled and is still in
      // flight when the test timeout stops the Pay click.
      failingNetwork: [
        {
          method: 'POST',
          url: 'https://staging.checkout.example.com/api/checkout/quote',
          status: 200,
          duration: 28400,
          resourceType: 'fetch',
        },
      ],
      // The payment authorization the Pay click sends never goes out.
      unreachedNetwork: [{ method: 'POST', url: 'https://staging.checkout.example.com/api/payments/authorize' }],
      // A confirm dialog left open at the failure moment blocks the page until
      // it is dismissed, so the Pay action never resolves.
      dialogOnFail: {
        type: 'confirm',
        message: 'Your session is about to expire. Stay signed in?',
      },
      pageStateDropKeys: ['quote'],
      // The warning Node writes to stderr the first time the worker loads a
      // dependency that still requires `punycode`: noise next to the failure,
      // as most of what a test writes is.
      outputOnFail: {
        stderr:
          '(node:48213) [DEP0040] DeprecationWarning: The `punycode` module is deprecated. Please use a userland alternative instead.\n' +
          '(Use `node --trace-deprecation ...` to show where the warning was created)\n',
      },
      // The CVV the helper typed last still holds focus, caret after its three
      // digits, when the test timeout stops the Pay click.
      pageInteraction: {
        focus: {
          element: { path: 'html:1/body:1/div:1/form:1/div:1/div:2/input:1', label: 'input#card-cvv' },
          visible: true,
          selection: [3, 3],
        },
      },
    },
    appFiles: ['tests/helpers/payment.ts', 'src/components/CheckoutForm.vue'],
    suspectSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4',
    diagnosis: {
      seeded: true,
      kind: 'timeout-interaction',
      area: 'checkout / payment',
      fix: {
        description:
          'Wait for the price quote the Pay button depends on, and give the flow the time the quote takes on CI.',
        file: 'tests/helpers/payment.ts',
        patch: derivePatch('tests/helpers/payment.ts', PAYMENT_HELPER, [
          {
            at: lineOf(PAYMENT_HELPER, "import type { Page } from '@playwright/test';"),
            remove: 1,
            add: ["import { test, type Page } from '@playwright/test';"],
            context: 3,
          },
          {
            at: lineOf(PAYMENT_HELPER, "await page.getByLabel('Card number').fill(TEST_CARD);"),
            add: ['  test.slow();', "  const quoteResponse = page.waitForResponse('**/api/checkout/quote');"],
            context: 3,
          },
          { at: payClickLine, add: ['  await quoteResponse;'], context: 3 },
        ]),
      },
    },
    media: {
      screenshot: 'checkout-error-banner.png',
      trace: 'checkout-pay-timeout.zip',
      video: 'checkout-pay-timeout.webm',
      visualDiffBaseline: 'checkout-order-confirmed.png',
    },
    firing: { startAgo: 5, chance: 0.75 },
  },

  {
    key: 'checkout-email-renamed',
    clusterId: 2,
    projectId: 1,
    specFile: 'tests/checkout/checkout.spec.ts',
    locator: "getByLabel('Email address')",
    captureLocation: `tests/checkout/checkout.spec.ts:${lineOf(CHECKOUT_SPEC, "await page.getByLabel('Email address').fill('buyer@example.com');")}:44`,
    failingCases: [
      failingCase(
        'should complete checkout with Apple Pay',
        'tests/checkout/checkout.spec.ts',
        lineOf(CHECKOUT_SPEC, "await page.getByLabel('Email address').fill('buyer@example.com');"),
        44,
        (frames) =>
          buildActionTimeoutError({
            action: 'locator.fill',
            timeoutMs: 10000,
            callLog: [`waiting for getByLabel('Email address')`],
            frames,
          }),
        [],
        {
          call: fillCall("getByLabel('Email address')", 'buyer@example.com', actionTimeout(10000)),
          before: [
            {
              ...navigateCall('/checkout', 'https://staging.checkout.example.com/checkout'),
              location: callSite('tests/checkout/checkout.spec.ts', "await page.goto('/checkout');", 'goto'),
              duration: 900,
              hook: 'beforeEach',
            },
          ],
        },
      ),
    ],
    aria:
      '- document:\n  - form "Checkout":\n' +
      '    - group:\n      - combobox "Contact method":\n        - option "Email" [selected]\n' +
      '        - option "Text message"\n      - textbox "Contact email"\n    - textbox "Card number"\n' +
      '    - textbox "Expiry date"\n    - textbox "CVV"\n    - button "Pay now"',
    domSnapshot: { viewport: DOM_SNAPSHOT_VIEWPORT, html: CHECKOUT_CONTACT_DOM },
    evidence: {},
    appFiles: [],
    suspectSha: 'ee12ab34cd56ef7890a1b2c3d4e5f60718293a4c',
    diagnosis: {
      seeded: false,
      kind: 'stale-locator',
      area: 'checkout / contact details',
      fix: {
        description: 'Find the field by its role and its new name, “Contact email”, as locator healing recommends.',
        file: 'tests/checkout/checkout.spec.ts',
        patch: derivePatch('tests/checkout/checkout.spec.ts', CHECKOUT_SPEC, {
          at: lineOf(CHECKOUT_SPEC, "await page.getByLabel('Email address').fill('buyer@example.com');"),
          remove: 1,
          add: ["    await page.getByRole('textbox', { name: 'Contact email' }).fill('buyer@example.com');"],
        }),
      },
    },
    media: { screenshot: 'checkout-contact-restructured.png', trace: 'email-label-renamed.zip' },
    firing: { startAgo: 2, chance: 1 },
  },

  {
    key: 'auth-login-500',
    clusterId: 3,
    projectId: 2,
    specFile: 'tests/api/auth.spec.ts',
    locator: null,
    failingCases: [
      failingCase(
        'POST /auth/login returns 200 with valid credentials',
        'tests/api/auth.spec.ts',
        lineOf(AUTH_SPEC, 'expect(res.status()).toBe(200);'),
        26,
        (frames) =>
          buildValueAssertionError({
            matcherLine: 'expect(received).toBe(expected) // Object.is equality',
            body: ['Expected: 200', 'Received: 500'],
            frames,
          }),
        [],
        { call: expectCall('toBe') },
      ),
      failingCase(
        'GET /auth/me returns current user',
        'tests/api/auth.spec.ts',
        lineOf(AUTH_SPEC, 'expect(login.status()).toBe(200);'),
        28,
        (frames) =>
          buildValueAssertionError({
            matcherLine: 'expect(received).toBe(expected) // Object.is equality',
            body: ['Expected: 200', 'Received: 500'],
            frames,
          }),
        [],
        { call: expectCall('toBe') },
      ),
    ],
    aria: null,
    evidence: {
      failingNetwork: [
        {
          method: 'POST',
          url: 'https://api.staging.shop.example.com/auth/login',
          status: 500,
          duration: 210,
          resourceType: null,
          serverLogs: [
            {
              timestamp: 1745568000000,
              level: 'error',
              category: 'http',
              message: 'POST /auth/login — 500 Internal Server Error',
              stack:
                "TypeError: Cannot read properties of null (reading 'id')\n    at loginHandler (src/routes/auth.ts:9:29)\n    at Layer.handle (node_modules/express/lib/router/layer.js:95:5)",
            },
            {
              timestamp: 1745568000010,
              level: 'warn',
              category: 'auth',
              message: 'verifyCredentials returned null for user@example.com',
            },
          ],
        },
      ],
    },
    appFiles: ['src/routes/auth.ts'],
    suspectSha: 'f1e2d3c4b5a6079887766554433221100ffeeddc',
    diagnosis: {
      seeded: true,
      kind: 'http-500',
      area: 'authentication / login',
      fix: {
        description:
          'Restore the missing-user guard the refactor dropped, so the handler returns 401 instead of dereferencing null.',
        file: 'src/routes/auth.ts',
        patch: derivePatch('src/routes/auth.ts', AUTH_HANDLER, {
          at: lineOf(AUTH_HANDLER, 'const token = signSession(user.id);'),
          add: ['  if (!user) {', "    return res.status(401).json({ error: 'Invalid credentials' });", '  }'],
        }),
      },
    },
    media: {},
    firing: { startAgo: 4, chance: 0.8 },
  },

  {
    key: 'orders-status-transition',
    clusterId: 4,
    projectId: 2,
    specFile: 'tests/api/orders.spec.ts',
    locator: null,
    failingCases: [
      failingCase(
        'PUT /orders/:id/status updates order status',
        'tests/api/orders.spec.ts',
        lineOf(ORDERS_SPEC, "expect(body.status).toContain('confirmed');"),
        25,
        (frames) =>
          buildValueAssertionError({
            matcherLine: 'expect(received).toContain(expected) // indexOf',
            body: ['Expected substring: "confirmed"', 'Received string:    "payment_pending"'],
            frames,
          }),
        [],
        { call: expectCall('toContain') },
      ),
    ],
    aria: null,
    evidence: {
      failingNetwork: [
        {
          method: 'PUT',
          url: 'https://api.staging.shop.example.com/orders/1001/status',
          status: 200,
          duration: 96,
          resourceType: null,
        },
      ],
    },
    appFiles: ['src/services/orders.ts'],
    suspectSha: '2837465564738291a0b1c2d3e4f5060718293a4b',
    diagnosis: {
      seeded: false,
      kind: 'assertion-mismatch',
      area: 'orders / status transitions',
      fix: {
        description: 'Allow the payment_pending → confirmed transition again when the payment is already captured.',
        file: 'src/services/orders.ts',
        patch: derivePatch('src/services/orders.ts', ORDERS_SERVICE, {
          at: lineOf(ORDERS_SERVICE, 'if (!allowed.includes(requested)) return order;'),
          remove: 1,
          add: ['  if (!allowed.includes(requested)) throw new ConflictError(`${order.status} → ${requested}`);'],
        }),
      },
    },
    media: {},
    firing: { startAgo: 1, chance: 1 },
  },

  {
    key: 'modal-never-opens',
    clusterId: 5,
    projectId: 3,
    specFile: 'tests/ui/modal.spec.ts',
    locator: "locator('.modal.is-open')",
    failingCases: [
      failingCase(
        'Modal opens and closes correctly',
        'tests/ui/modal.spec.ts',
        lineOf(MODAL_SPEC, "await page.waitForSelector('.modal.is-open');", 0),
        16,
        (frames) =>
          buildActionTimeoutError({
            action: 'page.waitForSelector',
            timeoutMs: 5000,
            callLog: ["waiting for locator('.modal.is-open') to be visible"],
            frames,
          }),
        [],
        { call: waitForSelectorCall("locator('.modal.is-open')", actionTimeout(5000)) },
      ),
      failingCase(
        'Modal with large content scrolls correctly',
        'tests/ui/modal.spec.ts',
        lineOf(MODAL_SPEC, "await page.waitForSelector('.modal.is-open');", 1),
        16,
        (frames) =>
          buildActionTimeoutError({
            action: 'page.waitForSelector',
            timeoutMs: 5000,
            callLog: ["waiting for locator('.modal.is-open') to be visible"],
            frames,
          }),
        [],
        { call: waitForSelectorCall("locator('.modal.is-open')", actionTimeout(5000)) },
      ),
    ],
    aria: '- document:\n  - main:\n    - heading "Modal"\n    - button "Open modal"',
    evidence: {
      consoleOnFail: [
        {
          // The exception the page threw and nothing caught, as the capture fixtures record it, placed 0-based.
          type: 'pageerror',
          text: "TypeError: Cannot read properties of undefined (reading 'activate')",
          location: 'https://integration.design.example.com/assets/modal-C7hQx2.js:1:1380',
        },
      ],
    },
    appFiles: ['src/components/modal-controller.ts'],
    suspectSha: '5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f',
    diagnosis: {
      seeded: false,
      kind: 'js-error',
      area: 'UI components / modal',
      fix: {
        description:
          'Create the focus trap before activating it, so open() no longer throws on the teleported mount target.',
        file: 'src/components/modal-controller.ts',
        patch: derivePatch('src/components/modal-controller.ts', MODAL_CONTROLLER, {
          at: lineOf(MODAL_CONTROLLER, 'this.trap.activate();'),
          remove: 1,
          add: ['    this.trap ??= createFocusTrap(this.root);', '    this.trap.activate();'],
        }),
      },
    },
    media: { screenshot: 'components-modal-stuck.png' },
    firing: { startAgo: 6, chance: 1 },
    // The browser coverage of the newest run the cluster fails in: the modal
    // tests run the modal controller, the button tests the button page. Of the
    // two files changed since its last green run, the failing tests reached
    // only the controller, so it is the cluster's one suspect.
    coverage: {
      'tests/ui/modal.spec.ts': ['src/components/modal-controller.ts'],
      'tests/ui/button.spec.ts': ['src/pages/components/button.vue'],
    },
  },

  {
    key: 'button-strict-mode',
    clusterId: 6,
    projectId: 3,
    specFile: 'tests/ui/button.spec.ts',
    locator: "getByRole('button')",
    captureLocation: `tests/ui/button.spec.ts:${lineOf(BUTTON_SPEC, "await page.getByRole('button').click();")}:36`,
    failingCases: [
      failingCase(
        'Button primary variant renders correctly',
        'tests/ui/button.spec.ts',
        lineOf(BUTTON_SPEC, "await page.getByRole('button').click();"),
        36,
        (frames) =>
          buildStrictModeError({
            action: 'locator.click',
            selector: "getByRole('button')",
            elements: [
              `<button class="btn btn-primary">Primary</button> aka getByRole('button', { name: 'Primary' })`,
              `<button disabled class="btn btn-secondary">Disabled</button> aka getByRole('button', { name: 'Disabled' })`,
              `<button class="btn btn-secondary" aria-busy="true">Loading…</button> aka getByRole('button', { name: 'Loading…' })`,
            ],
            callLog: ["waiting for getByRole('button')"],
            frames,
          }),
        [],
        { call: clickCall("getByRole('button')") },
      ),
    ],
    aria: '- document:\n  - section:\n    - button "Primary"\n    - button "Disabled" [disabled]\n    - button "Loading…"',
    domSnapshot: { viewport: DOM_SNAPSHOT_VIEWPORT, html: BUTTON_GALLERY_DOM },
    evidence: {},
    appFiles: ['src/pages/components/button.vue'],
    suspectSha: '3a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d',
    diagnosis: {
      seeded: true,
      kind: 'strict-mode',
      area: 'UI components / button',
      fix: {
        description: 'Scope the locator to a specific variant with a name filter so it matches exactly one button.',
        file: 'tests/ui/button.spec.ts',
        patch: derivePatch('tests/ui/button.spec.ts', BUTTON_SPEC, {
          at: lineOf(BUTTON_SPEC, "await page.getByRole('button').click();"),
          remove: 1,
          add: ["    await page.getByRole('button', { name: 'Primary' }).click();"],
        }),
      },
    },
    media: {
      screenshot: 'button-gallery-strict.png',
      trace: 'button-strict-mode.zip',
      video: 'button-strict-mode.webm',
    },
    firing: { startAgo: 8, chance: 0.5 },
  },

  {
    key: 'mobile-goto-timeout',
    clusterId: 7,
    projectId: 4,
    specFile: 'tests/mobile/navigation.spec.ts',
    locator: null,
    failingCases: [
      failingCase(
        'Tab bar navigation works correctly',
        'tests/mobile/navigation.spec.ts',
        lineOf(MOBILE_NAV_SPEC, "await page.goto('/');"),
        16,
        (frames) =>
          buildActionTimeoutError({
            action: 'page.goto',
            timeoutMs: 30000,
            callLog: ['navigating to "https://m.staging.shop.example.com/", waiting until "load"'],
            frames,
          }),
        [],
        {
          call: navigateCall('/', 'https://m.staging.shop.example.com/', actionTimeout(30000)),
          before: [],
        },
      ),
      failingCase(
        'Back gesture navigates correctly',
        'tests/mobile/navigation.spec.ts',
        lineOf(MOBILE_NAV_SPEC, "await page.goto('/products/42');"),
        16,
        (frames) =>
          buildActionTimeoutError({
            action: 'page.goto',
            timeoutMs: 30000,
            callLog: ['navigating to "https://m.staging.shop.example.com/products/42", waiting until "load"'],
            frames,
          }),
        [],
        {
          call: navigateCall('/products/42', 'https://m.staging.shop.example.com/products/42', actionTimeout(30000)),
          before: [
            {
              ...navigateCall('/products', 'https://m.staging.shop.example.com/products'),
              location: callSite('tests/mobile/navigation.spec.ts', "await page.goto('/products');", 'goto'),
              duration: 900,
            },
          ],
        },
      ),
    ],
    aria: '- document:\n  - navigation "Loading…"\n  - img "Hero"',
    // The landing page's hero image, which the reporter does not record, is still loading when the navigation gives up
    // on "load".
    evidence: {},
    appFiles: ['src/pages/index.vue'],
    suspectSha: '6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
    diagnosis: {
      seeded: true,
      kind: 'goto-timeout',
      area: 'mobile navigation',
      fix: {
        description: 'Raise the navigation timeout for the mobile profile while the asset weight is addressed.',
        file: 'tests/mobile/navigation.spec.ts',
        patch: derivePatch('tests/mobile/navigation.spec.ts', MOBILE_NAV_SPEC, {
          at: lineOf(MOBILE_NAV_SPEC, "await page.goto('/');"),
          remove: 1,
          add: ["    await page.goto('/', { timeout: 60000 });"],
        }),
      },
    },
    media: { screenshot: 'mobile-nav-loading.png', video: 'mobile-nav-timeout.webm' },
    firing: { startAgo: 3, chance: 0.8 },
  },

  {
    key: 'mobile-webkit-crash',
    clusterId: 8,
    projectId: 4,
    specFile: 'tests/mobile/forms.spec.ts',
    locator: "getByLabel('Delivery notes')",
    failingCases: [
      failingCase(
        'Text input shows keyboard on focus',
        'tests/mobile/forms.spec.ts',
        lineOf(MOBILE_FORMS_SPEC, "await page.getByLabel('Delivery notes').fill('Leave at the door');"),
        45,
        (frames) =>
          buildCrashError({
            action: 'locator.fill',
            callLog: [
              "waiting for getByLabel('Delivery notes')",
              'locator resolved to <textarea id="delivery-notes"></textarea>',
              'fill("<hidden>")',
              'attempting fill action',
            ],
            frames,
          }),
        [],
        { call: fillCall("getByLabel('Delivery notes')", 'Leave at the door') },
      ),
    ],
    // The page is gone after the crash — nothing to snapshot.
    aria: null,
    evidence: { noPageArtifacts: true },
    appFiles: ['src/lib/signature-pad.ts'],
    suspectSha: '8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2',
    diagnosis: {
      seeded: false,
      kind: 'crash',
      area: 'mobile forms',
      fix: {
        description:
          'Cap the signature-pad backing store to the visible viewport so WebKit stops killing the page on 3× devices.',
        file: 'src/lib/signature-pad.ts',
        patch: derivePatch('src/lib/signature-pad.ts', SIGNATURE_PAD, {
          at: lineOf(SIGNATURE_PAD, 'canvas.height = document.body.scrollHeight * DPR;'),
          remove: 1,
          add: ['  canvas.height = window.innerHeight * DPR;'],
        }),
      },
    },
    media: {},
    firing: { startAgo: 2, chance: 0.7 },
  },

  {
    key: 'dark-mode-export-hidden',
    clusterId: 9,
    projectId: 5,
    specFile: 'tests/admin/reports.spec.ts',
    locator: "getByRole('button', { name: 'Export CSV' })",
    /**
     * The locator is never acted on — it only ever appears in
     * `expect(…).toBeVisible()` — so its healing snapshot comes from the
     * reporter's assertion capture, keyed at the expect() call site (the
     * error's innermost frame).
     */
    captureLocation: `tests/admin/reports.spec.ts:${lineOf(REPORTS_SPEC, "await expect(page.getByRole('button', { name: 'Export CSV' })).toBeVisible();")}:${callColumn(REPORTS_SPEC, "await expect(page.getByRole('button', { name: 'Export CSV' })).toBeVisible();", 'toBeVisible')}`,
    failingCases: [
      failingCase(
        'exports the monthly report as CSV',
        'tests/admin/reports.spec.ts',
        lineOf(REPORTS_SPEC, "await expect(page.getByRole('button', { name: 'Export CSV' })).toBeVisible();"),
        callColumn(
          REPORTS_SPEC,
          "await expect(page.getByRole('button', { name: 'Export CSV' })).toBeVisible();",
          'toBeVisible',
        ),
        (frames) =>
          buildWebAssertionError({
            matcher: 'expect(locator).toBeVisible()',
            locator: "getByRole('button', { name: 'Export CSV' })",
            expected: 'visible',
            received: 'hidden',
            timeoutMs: 5000,
            callLog: [
              'Expect "toBeVisible" with timeout 5000ms',
              "waiting for getByRole('button', { name: 'Export CSV' })",
              '  9 × locator resolved to <button hidden class="export-btn">Export CSV</button>',
              '    - unexpected value "hidden"',
            ],
            frames,
            ansi: true,
          }),
        [],
        { call: expectCall('toBeVisible', "getByRole('button', { name: 'Export CSV' })", expectTimeout(5000)) },
      ),
    ],
    aria:
      '- document:\n  - navigation "Admin":\n    - link "Dashboard"\n    - link "Reports"\n    - link "Users"\n' +
      '  - main:\n    - heading "Monthly report" [level=1]\n    - button "Toggle theme"\n    - button "Refresh data"\n' +
      '    - img "Revenue chart"\n    - table "Totals":\n      - row "Month Revenue"\n      - row "June $ 48,120"',
    domSnapshot: { viewport: DOM_SNAPSHOT_VIEWPORT, html: REPORTS_DARK_DOM },
    evidence: {},
    appFiles: ['src/styles/theme.css'],
    suspectSha: '9a8b7c6d5e4f30211203f4e5d6c7b8a99a8b7c6d',
    diagnosis: {
      seeded: false,
      kind: 'env-visibility',
      area: 'reports / dark mode',
      fix: {
        description: 'Restore the raised surface for secondary actions in dark mode instead of hiding them.',
        file: 'src/styles/theme.css',
        patch: derivePatch('src/styles/theme.css', THEME_CSS, {
          at: lineOf(THEME_CSS, 'visibility: hidden;'),
          remove: 1,
          add: ['    background: var(--surface-raised-dark);'],
        }),
      },
    },
    media: { screenshot: 'admin-dark-dashboard.png', trace: 'admin-dark-dashboard.zip' },
    firing: { startAgo: 2, chance: 1, requiresColorScheme: 'dark' },
  },

  {
    key: 'users-table-page-size',
    clusterId: 10,
    projectId: 5,
    specFile: 'tests/admin/users.spec.ts',
    locator: "getByRole('row')",
    failingCases: [
      failingCase(
        'Users table paginates 25 rows per page',
        'tests/admin/users.spec.ts',
        lineOf(USERS_SPEC, "await expect(page.getByRole('row')).toHaveCount(26);"),
        callColumn(USERS_SPEC, "await expect(page.getByRole('row')).toHaveCount(26);", 'toHaveCount'),
        (frames) =>
          buildWebAssertionError({
            matcher: 'expect(locator).toHaveCount(expected)',
            locator: "getByRole('row')",
            expected: '26',
            received: '51',
            timeoutMs: 5000,
            callLog: [
              'Expect "toHaveCount" with timeout 5000ms',
              "waiting for getByRole('row')",
              '  9 × locator resolved to 51 elements',
              '    - unexpected value "51"',
            ],
            frames,
          }),
        [],
        { call: expectCall('toHaveCount', "getByRole('row')", expectTimeout(5000)) },
      ),
    ],
    aria: '- document:\n  - main:\n    - heading "Users"\n    - table "Users":\n      - row "Name Email Role"\n      - row "Ada Lovelace ada@example.com admin"',
    // The page as it last passed: a rows-per-page control and pagination that
    // vanished on the failure, which is why every row renders at once.
    baselineAria:
      '- document:\n  - main:\n    - heading "User directory"\n    - button "Rows per page: 25"\n' +
      '    - table "Users":\n      - row "Name Email Role"\n      - row "Ada Lovelace ada@example.com admin"\n' +
      '    - navigation "Pagination":\n      - button "Next page"',
    evidence: {
      failingNetwork: [
        {
          method: 'GET',
          url: 'https://admin.example.com/api/users?page=1',
          status: 200,
          duration: 340,
          resourceType: 'fetch',
        },
      ],
    },
    appFiles: [USERS_ENDPOINTS_PATH],
    suspectSha: 'c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7',
    diagnosis: {
      seeded: true,
      kind: 'assertion-mismatch',
      area: 'users table / pagination',
      fix: {
        description: 'Restore the dashboard page size the server-driven pagination change overrode.',
        file: USERS_ENDPOINTS_PATH,
        patch: derivePatch(USERS_ENDPOINTS_PATH, USERS_ENDPOINTS, {
          at: lineOf(USERS_ENDPOINTS, 'private const int DefaultPageSize = 50;'),
          remove: 1,
          add: ['    private const int DefaultPageSize = 25;'],
        }),
      },
    },
    media: { screenshot: 'admin-users-table.png' },
    firing: { startAgo: 4, chance: 1 },
    // The coverage of the newest run the cluster fails in, recorded from a
    // coverage build of the ASP.NET Core API and from Chromium: the three users
    // tests request `GET /api/users`, and the other tests make no request to
    // it. Of the pagination commit's changed lines, the statements that page
    // the query ran in the failing test and in the two passing ones. The run's
    // own coverage adds what the API ran at startup and its executable lines.
    coverage: USERS_STORY_COVERAGE,
    runCoverage: apiRunCoverage(USERS_STORY_COVERAGE),
  },

  {
    // The hero-image commit also relabeled the checkout's delivery date field
    // "Date of delivery"; the test's helper still finds it by its old label.
    // No locator snapshot was captured for this test, so locator healing reads
    // the failure-time ARIA snapshot, and the locator lives in the helper, so
    // the test's own line has nothing to rewrite: the fix is a locator to copy.
    key: 'mobile-delivery-date-relabeled',
    clusterId: 11,
    projectId: 4,
    specFile: 'tests/mobile/forms.spec.ts',
    locator: deliveryDateLocator,
    failingCases: [
      failingCase(
        'Date picker works correctly',
        'tests/mobile/forms.spec.ts',
        datePickerCallLine,
        MOBILE_FORMS_SPEC[datePickerCallLine - 1].indexOf('openDeliveryDatePicker(') + 1,
        (frames) =>
          buildActionTimeoutError({
            action: 'locator.click',
            timeoutMs: 10000,
            callLog: [`waiting for ${deliveryDateLocator}`],
            frames,
          }),
        [
          {
            file: 'tests/helpers/delivery.ts',
            line: deliveryDateClickLine,
            column: DELIVERY_HELPER[deliveryDateClickLine - 1].indexOf('click(') + 1,
            fn: 'openDeliveryDatePicker',
          },
        ],
        { call: clickCall(deliveryDateLocator, actionTimeout(10000)) },
      ),
    ],
    aria:
      '- document:\n  - banner:\n    - link "Shop home"\n    - button "Open cart"\n  - main:\n' +
      '    - heading "Checkout" [level=1]\n    - textbox "Delivery notes"\n    - textbox "Date of delivery"\n' +
      '    - button "Continue to payment"',
    // The page as it last passed, with the field still labeled "Delivery date".
    baselineAria:
      '- document:\n  - banner:\n    - link "Shop home"\n    - button "Open cart"\n  - main:\n' +
      '    - heading "Checkout" [level=1]\n    - textbox "Delivery notes"\n    - textbox "Delivery date"\n' +
      '    - button "Continue to payment"',
    evidence: {},
    appFiles: ['tests/helpers/delivery.ts', 'src/pages/checkout.vue'],
    suspectSha: '6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
    diagnosis: {
      seeded: false,
      kind: 'stale-locator',
      area: 'mobile forms',
      fix: {
        description: 'Find the delivery date field by its new label, “Date of delivery”, in the date picker helper.',
        file: 'tests/helpers/delivery.ts',
        patch: derivePatch('tests/helpers/delivery.ts', DELIVERY_HELPER, {
          at: deliveryDateClickLine,
          remove: 1,
          add: ["  await page.getByLabel('Date of delivery').click();"],
        }),
      },
    },
    media: {},
    // The three newest runs, which fail already: naming them draws nothing from
    // the seed's random stream, so every other row stays as it was.
    firing: { runs: [0, 1, 2] },
  },
];

/**
 * The coverage one test of a story's covered run recorded: the entries of its
 * spec file, then those of the test itself (`<spec file> › <title>`).
 *
 * @param {import('./failure-stories.d.mts').FailureStory} story
 * @param {string} file @param {string} title
 * @returns {import('./failure-stories.d.mts').StoryCoverageFile[]}
 */
export function storyCoverageFiles(story, file, title) {
  return [...(story.coverage?.[file] ?? []), ...(story.coverage?.[`${file} › ${title}`] ?? [])];
}

// ── Derived captured artifacts (testSource / testSourceFrames) ──────────────

/**
 * The legacy single-string `testSource` for a failing case — line-numbered,
 * context 30 around the failing line, declaration marked (mirrors
 * `readSourceSnippet(file, declLine, 30, failingLine)`).
 *
 * @param {{ specFile: string }} story
 * @param {{ failingLine: number }} failing
 * @param {number} declLine
 */
export function buildTestSource(story, failing, declLine) {
  return renderSnippet(SOURCE_FILES[story.specFile], {
    declLine,
    failingLine: failing.failingLine,
    context: 30,
  });
}

/**
 * The `test_source_frames` array for a failing case — one frame per in-project
 * stack frame, innermost first, context 8 (mirrors `collectSourceFrames`).
 *
 * @param {{ frames: Array<{file: string, line: number}> }} failing
 */
export function buildSourceFrames(failing) {
  return failing.frames.map((f) => ({
    file: f.file,
    line: f.line,
    snippet: renderSnippet(SOURCE_FILES[f.file], { declLine: f.line, failingLine: f.line, context: 8 }),
  }));
}

// ── Failure timing (where a story's failing step and evidence sit in its execution) ──

/** How long the test runs on after its failing call: the after hooks and fixture teardown, in ms. */
export const FAILURE_TEARDOWN_MS = 250;

/** A request at least this slow is in flight through the failing step (the clue engine's default threshold). */
const SLOW_STORY_REQUEST_MS = 1500;

/**
 * How long a failing call lasts, in ms: until the test timeout for a test
 * timeout (`at` is when the call started, in ms from the test start), its own
 * timeout for an action or expect timeout, `fallbackMs` when it failed without one.
 *
 * @param {FailingCall} call @param {number} at @param {number} fallbackMs
 */
export function failingCallDuration(call, at, fallbackMs) {
  if (call.timeout === 'test') return Math.max(1, call.timeoutMs - at);
  if (call.timeout === 'action' || call.timeout === 'expect') return call.timeoutMs;
  return fallbackMs;
}

/**
 * The failing call as a stored step, failed with the first line of the case's
 * error, starting `at` ms from the test start.
 *
 * @param {FailingCase} failing @param {number} at @param {number} duration
 */
export function failingStep(failing, at, duration) {
  const { title, category, subtitle, params, location } = failing.call;
  return {
    title,
    duration,
    category,
    at,
    ...(subtitle ? { subtitle } : {}),
    ...(params ? { params } : {}),
    location,
    failed: true,
    error: { message: failing.error.split('\n')[0] },
  };
}

/** An authored duration at `scale`, in ms. */
const scaledMs = (duration, scale) => Math.round((duration ?? 0) * scale);

/**
 * The steps of a failing case that carries its authored steps, ending with the
 * failing call: each with `at`, in ms from the test start, and its `duration`.
 * The first starts at `startMs`, once the test's fixtures are set up; `scale`
 * stretches the authored durations, as a slower or faster runner would. Null
 * when the case carries none.
 *
 * @param {FailingCase} failing @param {{ scale?: number, startMs?: number, fallbackMs?: number }} [opts]
 */
export function authoredFailureSteps(failing, { scale = 1, startMs = 0, fallbackMs = 500 } = {}) {
  if (!failing.before) return null;
  let at = startMs;
  // The step as the reporter sends it: no timeout keys, no hook marker.
  const steps = failing.before.map(({ duration, timeoutMs: _ms, timeout: _kind, hook: _hook, ...step }) => {
    const ms = scaledMs(duration, scale);
    const out = { title: step.title, duration: ms, category: step.category, at, ...step };
    at += ms;
    return out;
  });
  steps.push(failingStep(failing, at, failingCallDuration(failing.call, at, fallbackMs)));
  return steps;
}

/**
 * How long the beforeEach hook of a case with authored steps runs, in ms at
 * `scale`: the authored steps it holds, 0 when its spec has no beforeEach.
 *
 * @param {FailingCase} failing @param {{ scale?: number }} [opts]
 */
export function authoredBeforeEachMs(failing, { scale = 1 } = {}) {
  return (failing.before ?? [])
    .filter((step) => step.hook === 'beforeEach')
    .reduce((sum, step) => sum + scaledMs(step.duration, scale), 0);
}

/**
 * Where a story's own evidence sits around its failing step, in ms from the
 * test start: a slow request starts `intoStepMs` (default 30 ms) into the step
 * and is still in flight through it, any other request ends 40 ms before the
 * step starts; a console entry with `intoSlowRequestMs` is logged that long
 * after the slow request started, any other 250 ms before the step; the dialog
 * closes 150 ms before the failure.
 *
 * @param {FailureStory} story @param {{ at: number, duration: number }} step
 * @returns {{ requests: number[], console: number[], dialogClosedAt: number }}
 */
export function storyEvidenceTimes(story, step) {
  const network = story.evidence.failingNetwork ?? [];
  const requests = network.map((req) =>
    req.duration >= SLOW_STORY_REQUEST_MS ? step.at + (req.intoStepMs ?? 30) : Math.max(0, step.at - 40 - req.duration),
  );
  const slowIndex = network.findIndex((req) => req.duration >= SLOW_STORY_REQUEST_MS);
  const console = (story.evidence.consoleOnFail ?? []).map((entry, i) =>
    entry.intoSlowRequestMs != null && slowIndex >= 0
      ? requests[slowIndex] + entry.intoSlowRequestMs
      : Math.max(0, step.at - 250 + i * 40),
  );
  return { requests, console, dialogClosedAt: step.at + step.duration - 150 };
}

// ── Simulator exports ───────────────────────────────────────────────────────
// The simulator replays these verbatim so live runs fingerprint into the
// seeded clusters (same message head + same selector ⇒ same fingerprint).

export const SIMULATOR_ERRORS = {
  /** Joins cluster 1 (checkout Pay timeout). */
  checkoutPayTimeout: FAILURE_STORIES[0].failingCases[0].error,
  checkoutPayTimeoutPaypal: FAILURE_STORIES[0].failingCases[1].error,
  /** Joins cluster 2 (renamed email label — locator healing showcase). */
  emailLabelRenamed: FAILURE_STORIES[1].failingCases[0].error,
};

/**
 * The call logs the simulator's workers play in a run's live view, as cluster 1's errors carry them: the Pay click
 * that waits on the disabled button.
 */
export const SIMULATOR_CALL_LOGS = {
  checkoutPay: PAY_CALL_LOG,
};

// ── Environment incident ────────────────────────────────────────────────────
// The staging host that refuses every connection in the seeded incident run
// and in the simulator's "Staging down" scenario: both build the error of a
// test that failed there from these, so a live incident reads like the seeded one.

/** The host the demo's environment incident cannot reach. */
export const INCIDENT_HOST = 'staging.checkout.example.com';

/**
 * The navigation a checkout test opens its first page with, at its call site: the first `page.goto` of its file's
 * beforeEach hook, which runs first, else of its body.
 *
 * @param {{ file: string, title: string }} test
 * @returns {{ path: string, location: string }}
 */
export function firstNavigation(test) {
  const lines = SOURCE_FILES[test.file] ?? [];
  const isTest = (line) => /^\s*test(\.(only|skip|fixme|fail))?\('/.test(line);
  const decl = declarationLine(lines, test.title) - 1;
  const end = lines.findIndex((line, i) => i > decl && isTest(line));
  const body = lines.slice(decl, end < 0 ? lines.length : end).map((line, i) => [decl + i, line]);
  const hookStart = lines.findIndex((line) => /^\s*test\.beforeEach\(/.test(line));
  const hookEnd = lines.findIndex((line, i) => i > hookStart && /^\s*\}\);/.test(line));
  const hook = hookStart < 0 ? [] : lines.slice(hookStart, hookEnd).map((line, i) => [hookStart + i, line]);
  for (const [index, line] of [...hook, ...body]) {
    const path = /page\.goto\('([^']+)'\)/.exec(line)?.[1];
    if (path) return { path, location: `${test.file}:${index + 1}:${line.indexOf('goto(') + 1}` };
  }
  throw new Error(`incidentUrl: ${test.title} opens no page`);
}

/**
 * The staging page a checkout test opens first.
 *
 * @param {{ file: string, title: string }} test
 * @returns {string}
 */
export function incidentUrl(test) {
  return `https://${INCIDENT_HOST}${firstNavigation(test).path}`;
}

/**
 * The error of a test whose first navigation found the staging host refusing connections, as Playwright reports it,
 * with that navigation's call site as its frame.
 *
 * @param {{ file: string, title: string }} test
 * @returns {string}
 */
export function incidentNavigationError(test) {
  const url = incidentUrl(test);
  return (
    `Error: page.goto: net::ERR_CONNECTION_REFUSED at ${url}\n` +
    `Call log:\n  - navigating to "${url}", waiting until "load"\n\n` +
    `    at ${firstNavigation(test).location}`
  );
}

/** Story lookup by cluster id. */
export function storyByClusterId(clusterId) {
  return FAILURE_STORIES.find((s) => s.clusterId === clusterId) ?? null;
}

/**
 * The story a seeded test case belongs to, resolved by the case's identity
 * (project + spec file + title). Used by the demo dom-snapshot mirror to serve
 * a story's authored failure-time DOM for any of its failing cases.
 */
export function storyForCase(projectId, filePath, title) {
  return (
    FAILURE_STORIES.find(
      (s) => s.projectId === projectId && s.specFile === filePath && s.failingCases.some((fc) => fc.title === title),
    ) ?? null
  );
}

// ── Demo projects ───────────────────────────────────────────────────────────
// The five demo projects with their test cases (file + title + declaration
// location — Playwright's `test.location` points at the `test(` call), browser
// profiles, and per-project evidence themes. The seed generator, the simulator
// and the consistency test all read the same lists.

/**
 * Declaration line (1-based) of `test('<title>', …)` in an authored source file, `test.fixme('<title>', …)` and the
 * other modifiers included.
 */
export function declarationLine(sourceLines, title) {
  const quoted = `('${title.replace(/'/g, "\\'")}'`;
  const at = sourceLines.findIndex(
    (line) => /^\s*test(\.(only|skip|fixme|fail))?\(/.test(line) && line.includes(quoted),
  );
  if (at < 0) throw new Error(`declarationLine: no test ${title}`);
  return at + 1;
}

const DESKTOP = { deviceScaleFactor: 1, isMobile: false, hasTouch: false };

export const DEMO_PROJECTS = [
  {
    id: 1,
    name: 'e2e-checkout',
    baseUrl: 'https://staging.checkout.example.com',
    cases: [
      {
        file: 'tests/checkout/checkout.spec.ts',
        title: 'should complete checkout with credit card',
        declLine: declarationLine(CHECKOUT_SPEC, 'should complete checkout with credit card'),
        declColumn: 3,
      },
      {
        file: 'tests/checkout/checkout.spec.ts',
        title: 'should complete checkout with PayPal',
        declLine: declarationLine(CHECKOUT_SPEC, 'should complete checkout with PayPal'),
        declColumn: 3,
      },
      {
        file: 'tests/checkout/checkout.spec.ts',
        title: 'should complete checkout with Apple Pay',
        declLine: declarationLine(CHECKOUT_SPEC, 'should complete checkout with Apple Pay'),
        declColumn: 3,
      },
      {
        file: 'tests/checkout/checkout.spec.ts',
        title: 'should show error for expired card',
        declLine: declarationLine(CHECKOUT_SPEC, 'should show error for expired card'),
        declColumn: 3,
      },
      {
        file: 'tests/checkout/checkout.spec.ts',
        title: 'should show error for invalid CVV',
        declLine: declarationLine(CHECKOUT_SPEC, 'should show error for invalid CVV'),
        declColumn: 3,
      },
      {
        file: 'tests/checkout/cart.spec.ts',
        title: 'should add item to cart',
        declLine: declarationLine(CART_SPEC, 'should add item to cart'),
        declColumn: 3,
      },
      {
        file: 'tests/checkout/cart.spec.ts',
        title: 'should remove item from cart',
        declLine: declarationLine(CART_SPEC, 'should remove item from cart'),
        declColumn: 3,
      },
      {
        file: 'tests/checkout/cart.spec.ts',
        title: 'should update item quantity',
        declLine: declarationLine(CART_SPEC, 'should update item quantity'),
        declColumn: 3,
      },
      {
        file: 'tests/checkout/cart.spec.ts',
        title: 'should apply discount code',
        declLine: declarationLine(CART_SPEC, 'should apply discount code'),
        declColumn: 3,
      },
      {
        file: 'tests/checkout/cart.spec.ts',
        title: 'should display cart total correctly',
        declLine: declarationLine(CART_SPEC, 'should display cart total correctly'),
        declColumn: 3,
      },
      {
        file: 'tests/checkout/address.spec.ts',
        title: 'should fill and save shipping address',
        declLine: declarationLine(ADDRESS_SPEC, 'should fill and save shipping address'),
        declColumn: 3,
      },
      {
        file: 'tests/checkout/address.spec.ts',
        title: 'should validate required address fields',
        declLine: declarationLine(ADDRESS_SPEC, 'should validate required address fields'),
        declColumn: 3,
      },
    ],
    suites: {
      'tests/checkout/checkout.spec.ts': { suitePath: ['Checkout'], mode: 'parallel', annotations: [] },
      'tests/checkout/cart.spec.ts': { suitePath: ['Cart'], mode: 'serial', annotations: [] },
      'tests/checkout/address.spec.ts': { suitePath: ['Address'], mode: 'default', annotations: [] },
    },
    // Every run runs each of these Playwright projects, in this order: the config lists Chromium last.
    browsers: [
      {
        projectName: 'Firefox',
        browserName: 'firefox',
        channel: null,
        viewport: { width: 1280, height: 720 },
        ...DESKTOP,
        locale: 'en-US',
        timezoneId: 'America/New_York',
        colorScheme: 'light',
      },
      {
        projectName: 'Chrome Stable',
        browserName: 'chromium',
        channel: 'chrome',
        viewport: { width: 1280, height: 720 },
        ...DESKTOP,
        locale: 'en-US',
        timezoneId: 'America/New_York',
        colorScheme: 'light',
      },
      {
        projectName: 'Chromium',
        browserName: 'chromium',
        channel: null,
        viewport: { width: 1280, height: 720 },
        ...DESKTOP,
        locale: 'en-US',
        timezoneId: 'America/New_York',
        colorScheme: 'light',
      },
    ],
    // A passing test's console: `{path}` stands for each page it opens, and an entry with `pages` is logged on those only.
    consolePassing: [
      {
        type: 'log',
        text: '[analytics] page view: {path}',
        location: 'https://staging.checkout.example.com/assets/analytics-Bh2kQ9.js:0:2209',
      },
    ],
    webVitals: true,
    pageState: {
      url: 'https://staging.checkout.example.com/checkout',
      localStorage: [
        { key: 'cart', length: 182 },
        { key: 'theme', length: 5 },
        { key: 'quote', length: 64 },
      ],
      sessionStorage: [{ key: 'checkout-session', length: 36 }],
      cookies: [
        {
          name: 'sid',
          domain: '.staging.checkout.example.com',
          path: '/',
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
        },
        { name: 'ab_variant', domain: '.staging.checkout.example.com', path: '/', httpOnly: false, secure: true },
      ],
    },
  },
  {
    id: 2,
    name: 'api-integration',
    baseUrl: null,
    cases: [
      {
        file: 'tests/api/auth.spec.ts',
        title: 'POST /auth/login returns 200 with valid credentials',
        declLine: declarationLine(AUTH_SPEC, 'POST /auth/login returns 200 with valid credentials'),
        declColumn: 3,
      },
      {
        file: 'tests/api/auth.spec.ts',
        title: 'POST /auth/login returns 401 with invalid credentials',
        declLine: declarationLine(AUTH_SPEC, 'POST /auth/login returns 401 with invalid credentials'),
        declColumn: 3,
      },
      {
        file: 'tests/api/auth.spec.ts',
        title: 'GET /auth/me returns current user',
        declLine: declarationLine(AUTH_SPEC, 'GET /auth/me returns current user'),
        declColumn: 3,
      },
      {
        file: 'tests/api/products.spec.ts',
        title: 'GET /products returns paginated list',
        declLine: 11,
        declColumn: 3,
      },
      {
        file: 'tests/api/products.spec.ts',
        title: 'GET /products/:id returns product details',
        declLine: 18,
        declColumn: 3,
      },
      {
        file: 'tests/api/products.spec.ts',
        title: 'POST /products creates product (admin)',
        declLine: 25,
        declColumn: 3,
      },
      {
        file: 'tests/api/products.spec.ts',
        title: 'DELETE /products/:id removes product (admin)',
        declLine: 33,
        declColumn: 3,
      },
      {
        file: 'tests/api/orders.spec.ts',
        title: 'POST /orders creates order',
        declLine: declarationLine(ORDERS_SPEC, 'POST /orders creates order'),
        declColumn: 3,
      },
      {
        file: 'tests/api/orders.spec.ts',
        title: 'GET /orders/:id returns order details',
        declLine: declarationLine(ORDERS_SPEC, 'GET /orders/:id returns order details'),
        declColumn: 3,
      },
      {
        file: 'tests/api/orders.spec.ts',
        title: 'PUT /orders/:id/status updates order status',
        declLine: declarationLine(ORDERS_SPEC, 'PUT /orders/:id/status updates order status'),
        declColumn: 3,
      },
      { file: 'tests/api/search.spec.ts', title: 'GET /search returns results', declLine: 4, declColumn: 3 },
      { file: 'tests/api/search.spec.ts', title: 'GET /search handles empty query', declLine: 12, declColumn: 3 },
      { file: 'tests/api/users.spec.ts', title: 'GET /users/:id returns user profile', declLine: 4, declColumn: 3 },
      { file: 'tests/api/users.spec.ts', title: 'PUT /users/:id updates user profile', declLine: 12, declColumn: 3 },
    ],
    suites: {
      'tests/api/auth.spec.ts': { suitePath: ['Auth'], mode: 'default', annotations: [] },
      'tests/api/products.spec.ts': { suitePath: ['Products'], mode: 'default', annotations: [] },
      'tests/api/orders.spec.ts': { suitePath: ['Orders'], mode: 'default', annotations: [] },
      'tests/api/search.spec.ts': { suitePath: ['Search'], mode: 'default', annotations: [] },
      'tests/api/users.spec.ts': { suitePath: ['Users'], mode: 'default', annotations: [] },
    },
    browsers: [
      // API tests run in a browserless Playwright project — no page, no viewport.
      { projectName: 'API', browserName: 'chromium', channel: null, viewport: null },
    ],
    consolePassing: null,
    webVitals: false,
    pageState: null,
  },
  {
    id: 3,
    name: 'ui-components',
    baseUrl: 'https://integration.design.example.com',
    cases: [
      {
        file: 'tests/ui/button.spec.ts',
        title: 'Button primary variant renders correctly',
        declLine: declarationLine(BUTTON_SPEC, 'Button primary variant renders correctly'),
        declColumn: 3,
      },
      {
        file: 'tests/ui/button.spec.ts',
        title: 'Button disabled state renders correctly',
        declLine: declarationLine(BUTTON_SPEC, 'Button disabled state renders correctly'),
        declColumn: 3,
      },
      {
        file: 'tests/ui/button.spec.ts',
        title: 'Button loading state renders correctly',
        declLine: declarationLine(BUTTON_SPEC, 'Button loading state renders correctly'),
        declColumn: 3,
      },
      {
        file: 'tests/ui/modal.spec.ts',
        title: 'Modal opens and closes correctly',
        declLine: declarationLine(MODAL_SPEC, 'Modal opens and closes correctly'),
        declColumn: 3,
      },
      {
        file: 'tests/ui/modal.spec.ts',
        title: 'Modal with large content scrolls correctly',
        declLine: declarationLine(MODAL_SPEC, 'Modal with large content scrolls correctly'),
        declColumn: 3,
      },
      { file: 'tests/ui/form.spec.ts', title: 'Form validation shows errors correctly', declLine: 4, declColumn: 3 },
      { file: 'tests/ui/form.spec.ts', title: 'Form submit button disabled when invalid', declLine: 12, declColumn: 3 },
      { file: 'tests/ui/table.spec.ts', title: 'Table sorts by column correctly', declLine: 4, declColumn: 3 },
      { file: 'tests/ui/table.spec.ts', title: 'Table pagination works correctly', declLine: 12, declColumn: 3 },
      { file: 'tests/ui/table.spec.ts', title: 'Table search filters results', declLine: 20, declColumn: 3 },
    ],
    suites: {
      'tests/ui/button.spec.ts': { suitePath: ['Button'], mode: 'parallel', annotations: [{ type: 'smoke' }] },
      'tests/ui/modal.spec.ts': { suitePath: ['Modal'], mode: 'serial', annotations: [] },
      'tests/ui/form.spec.ts': { suitePath: ['Form'], mode: 'default', annotations: [] },
      'tests/ui/table.spec.ts': { suitePath: ['Table'], mode: 'default', annotations: [] },
    },
    browsers: [
      // Visual-regression profile: retina scale factor, animations disabled.
      {
        projectName: 'Chromium',
        browserName: 'chromium',
        channel: null,
        viewport: { width: 1280, height: 720 },
        deviceScaleFactor: 2,
        isMobile: false,
        hasTouch: false,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
      },
    ],
    consolePassing: [
      {
        type: 'warning',
        text: '[Vue warn]: Extraneous non-props attributes (variant) were passed to component',
        location: 'https://integration.design.example.com/assets/components-Bq7Yz.js:0:8411',
        pages: ['/components/button'],
      },
    ],
    webVitals: true,
    pageState: {
      url: 'https://integration.design.example.com/components/button',
      localStorage: [{ key: 'docs-theme', length: 5 }],
      sessionStorage: [],
      cookies: [],
    },
  },
  {
    id: 4,
    name: 'mobile-safari',
    baseUrl: 'https://m.staging.shop.example.com',
    cases: [
      {
        file: 'tests/mobile/navigation.spec.ts',
        title: 'Tab bar navigation works correctly',
        declLine: declarationLine(MOBILE_NAV_SPEC, 'Tab bar navigation works correctly'),
        declColumn: 3,
      },
      {
        file: 'tests/mobile/navigation.spec.ts',
        title: 'Back gesture navigates correctly',
        declLine: declarationLine(MOBILE_NAV_SPEC, 'Back gesture navigates correctly'),
        declColumn: 3,
      },
      { file: 'tests/mobile/gestures.spec.ts', title: 'Swipe to dismiss works', declLine: 4, declColumn: 3 },
      { file: 'tests/mobile/gestures.spec.ts', title: 'Pull to refresh triggers reload', declLine: 12, declColumn: 3 },
      {
        file: 'tests/mobile/forms.spec.ts',
        title: 'Text input shows keyboard on focus',
        declLine: declarationLine(MOBILE_FORMS_SPEC, 'Text input shows keyboard on focus'),
        declColumn: 3,
      },
      {
        file: 'tests/mobile/forms.spec.ts',
        title: 'Date picker works correctly',
        declLine: declarationLine(MOBILE_FORMS_SPEC, 'Date picker works correctly'),
        declColumn: 3,
      },
      { file: 'tests/mobile/media.spec.ts', title: 'Images load with correct dimensions', declLine: 4, declColumn: 3 },
    ],
    suites: {
      'tests/mobile/navigation.spec.ts': { suitePath: ['Navigation'], mode: 'default', annotations: [] },
      'tests/mobile/gestures.spec.ts': { suitePath: ['Gestures'], mode: 'default', annotations: [] },
      'tests/mobile/forms.spec.ts': { suitePath: ['Forms'], mode: 'default', annotations: [] },
      'tests/mobile/media.spec.ts': { suitePath: ['Media'], mode: 'default', annotations: [] },
    },
    browsers: [
      // Real device-emulation profile (iPhone 13-class).
      {
        projectName: 'Mobile Safari',
        browserName: 'webkit',
        channel: null,
        viewport: { width: 390, height: 664 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
        locale: 'en-GB',
        timezoneId: 'Europe/London',
        colorScheme: 'light',
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
      },
    ],
    consolePassing: null,
    webVitals: true,
    pageState: {
      url: 'https://m.staging.shop.example.com/',
      localStorage: [{ key: 'recently-viewed', length: 96 }],
      sessionStorage: [],
      cookies: [
        {
          name: 'sid',
          domain: '.m.staging.shop.example.com',
          path: '/',
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
        },
      ],
    },
  },
  {
    id: 5,
    name: 'web-dashboard',
    baseUrl: 'https://admin.example.com',
    cases: [
      {
        file: 'tests/admin/login.spec.ts',
        title: 'signs in with SSO redirect',
        declLine: declarationLine(LOGIN_SPEC, 'signs in with SSO redirect'),
        declColumn: 3,
      },
      {
        file: 'tests/admin/login.spec.ts',
        title: 'shows an error for a revoked account',
        declLine: declarationLine(LOGIN_SPEC, 'shows an error for a revoked account'),
        declColumn: 3,
      },
      {
        file: 'tests/admin/users.spec.ts',
        title: 'Users table paginates 25 rows per page',
        declLine: declarationLine(USERS_SPEC, 'Users table paginates 25 rows per page'),
        declColumn: 3,
      },
      {
        file: 'tests/admin/users.spec.ts',
        title: 'invites a user by email',
        declLine: declarationLine(USERS_SPEC, 'invites a user by email'),
        declColumn: 3,
      },
      {
        file: 'tests/admin/users.spec.ts',
        title: 'filters users by role',
        declLine: declarationLine(USERS_SPEC, 'filters users by role'),
        declColumn: 3,
      },
      {
        file: 'tests/admin/reports.spec.ts',
        title: 'renders the revenue chart',
        declLine: declarationLine(REPORTS_SPEC, 'renders the revenue chart'),
        declColumn: 3,
      },
      {
        file: 'tests/admin/reports.spec.ts',
        title: 'exports the monthly report as CSV',
        declLine: declarationLine(REPORTS_SPEC, 'exports the monthly report as CSV'),
        declColumn: 3,
      },
      {
        file: 'tests/admin/settings.spec.ts',
        title: 'updates the organization name',
        declLine: declarationLine(SETTINGS_SPEC, 'updates the organization name'),
        declColumn: 3,
      },
      {
        file: 'tests/admin/settings.spec.ts',
        title: 'rotates the API token',
        declLine: declarationLine(SETTINGS_SPEC, 'rotates the API token'),
        declColumn: 3,
      },
      {
        file: 'tests/admin/settings.spec.ts',
        title: 'toggles dark mode',
        declLine: declarationLine(SETTINGS_SPEC, 'toggles dark mode'),
        declColumn: 3,
      },
    ],
    suites: {
      'tests/admin/login.spec.ts': { suitePath: ['Login'], mode: 'default', annotations: [] },
      'tests/admin/users.spec.ts': { suitePath: ['Users'], mode: 'default', annotations: [] },
      'tests/admin/reports.spec.ts': { suitePath: ['Reports'], mode: 'default', annotations: [] },
      'tests/admin/settings.spec.ts': { suitePath: ['Settings'], mode: 'parallel', annotations: [] },
    },
    browsers: [
      {
        projectName: 'Chromium',
        browserName: 'chromium',
        channel: null,
        viewport: { width: 1440, height: 900 },
        ...DESKTOP,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
      },
      {
        projectName: 'Firefox',
        browserName: 'firefox',
        channel: null,
        viewport: { width: 1440, height: 900 },
        ...DESKTOP,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
      },
      {
        projectName: 'WebKit',
        browserName: 'webkit',
        channel: null,
        viewport: { width: 1440, height: 900 },
        ...DESKTOP,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
      },
      // The Chromium project after the dark-scheme rollout that breaks the CSV export (`rollout`): the same project
      // name, so the environment diff, which pins its baseline by browser_name, compares its dark failures with the
      // light passes before it.
      {
        projectName: 'Chromium',
        browserName: 'chromium',
        channel: null,
        viewport: { width: 1440, height: 900 },
        ...DESKTOP,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'dark',
      },
    ],
    /** The newest runs run the dark Chromium project (config 3) in place of the light one (config 0). */
    rollout: { browser: 3, replaces: 0, newestRuns: 12 },
    network: [
      {
        method: 'GET',
        url: 'https://admin.example.com/api/metrics?range=30d',
        status: 200,
        duration: 210,
        resourceType: 'fetch',
      },
      {
        method: 'GET',
        url: 'https://admin.example.com/api/users?page=1',
        status: 200,
        duration: 160,
        resourceType: 'fetch',
      },
      {
        method: 'GET',
        url: 'https://admin.example.com/api/orgs/current',
        status: 200,
        duration: 55,
        resourceType: 'fetch',
      },
    ],
    consolePassing: [
      {
        type: 'log',
        text: '[telemetry] session started (sampled)',
        location: 'https://admin.example.com/assets/app-Cw1pR7.js:3:1021',
      },
    ],
    webVitals: true,
    pageState: {
      url: 'https://admin.example.com/dashboard',
      localStorage: [
        { key: 'sidebar-collapsed', length: 4 },
        { key: 'table-density', length: 7 },
      ],
      sessionStorage: [{ key: 'csrf', length: 32 }],
      cookies: [
        {
          name: 'admin_session',
          domain: 'admin.example.com',
          path: '/',
          httpOnly: true,
          secure: true,
          sameSite: 'Strict',
        },
      ],
    },
    stepTitles: [
      {
        title: 'Sign in',
        category: 'test.step',
        weight: 900,
        children: [
          {
            title: 'Fill "admin@example.com"',
            category: 'input',
            weight: 200,
            subtitle: "getByLabel('Email')",
            params: { locator: "getByLabel('Email')", value: 'admin@example.com' },
          },
          {
            title: 'Fill "<hidden>"',
            category: 'input',
            weight: 200,
            subtitle: "getByLabel('Password')",
            params: { locator: "getByLabel('Password')", value: '<hidden>' },
          },
          {
            title: 'Click',
            category: 'action',
            weight: 500,
            subtitle: "getByRole('button', { name: 'Sign in' })",
            params: { locator: "getByRole('button', { name: 'Sign in' })" },
          },
        ],
      },
      {
        title: 'Navigate to section',
        category: 'test.step',
        weight: 600,
        children: [
          {
            title: 'Click',
            category: 'action',
            weight: 300,
            subtitle: "getByRole('link', { name: 'Users' })",
            params: { locator: "getByRole('link', { name: 'Users' })" },
          },
          { title: 'Wait for load state', category: 'wait', weight: 300 },
        ],
      },
      {
        title: 'Perform admin action',
        category: 'test.step',
        weight: 1000,
        children: [
          {
            title: 'Click',
            category: 'action',
            weight: 400,
            subtitle: "getByRole('row', { name: 'Ada Lovelace' }).getByRole('button', { name: 'Edit' })",
            params: { locator: "getByRole('row', { name: 'Ada Lovelace' })" },
          },
          {
            title: 'Fill "Editor"',
            category: 'input',
            weight: 300,
            subtitle: "getByLabel('Role')",
            params: { locator: "getByLabel('Role')", value: 'Editor' },
          },
          {
            title: 'Click',
            category: 'action',
            weight: 300,
            subtitle: "getByRole('button', { name: 'Save' })",
            params: { locator: "getByRole('button', { name: 'Save' })" },
          },
        ],
      },
      {
        title: 'Assert table state',
        category: 'test.step',
        weight: 700,
        children: [
          {
            title: 'Expect "toHaveText"',
            category: 'assertion',
            weight: 400,
            subtitle: "getByRole('cell', { name: 'Editor' })",
            params: { locator: "getByRole('cell', { name: 'Editor' })" },
          },
          {
            title: 'Expect "toBeVisible"',
            category: 'assertion',
            weight: 300,
            subtitle: "getByText('Saved')",
            params: { locator: "getByText('Saved')" },
          },
        ],
      },
    ],
  },
];

// ── Canned SCM repositories ─────────────────────────────────────────────────
// Commits per project (newest first). Suspect commits — the ones the stories'
// diagnoses blame — MUST be in these lists; run metadata walks these SHAs so
// every commit shown on a run header exists in the repo history.

/** A helper appended to the payment helpers, which the checkout's tests do not call. */
const PAYMENT_FRAME_HELPER = [
  '',
  '/** Waits until the payment provider has attached its card frame. */',
  'export async function waitForPaymentFrame(page: Page) {',
  '  await page.locator(\'iframe[name="payment-card"]\').waitFor();',
  '}',
];

/** The hunk of a story's suggested fix, as a commit's patch lists it: the fix that landed. */
function landedFix(key) {
  const { patch } = FAILURE_STORIES.find((story) => story.key === key).diagnosis.fix;
  return patch.replace(/^--- .*\n\+\+\+ .*\n/, '');
}

/**
 * The people who commit to each project's repository: the team that owns it. Riley Park, the demo's developer persona,
 * works on the checkout and on the design system it uses.
 */
export const DEMO_TEAMS = {
  1: { name: 'Checkout team', members: ['Alice Chen', 'Riley Park', 'Bob Smith'] },
  2: { name: 'Platform team', members: ['David Lee', 'Carol White'] },
  3: { name: 'Design systems', members: ['Eva Brown', 'Riley Park'] },
  4: { name: 'Mobile team', members: ['Marco Rossi', 'Lena Novak'] },
  5: { name: 'Admin team', members: ['Sofia Garcia', 'Tom Becker'] },
};

/**
 * A changed file of a commit: one hunk, its lines prefixed with ` `, `+` or `-` as a patch lists them, counted.
 */
function changedFile(filename, startLine, lines) {
  const additions = lines.filter((line) => line.startsWith('+')).length;
  const deletions = lines.filter((line) => line.startsWith('-')).length;
  const before = lines.length - additions;
  const after = lines.length - deletions;
  return {
    filename,
    status: 'modified',
    additions,
    deletions,
    patch: `@@ -${startLine},${before} +${startLine},${after} @@\n${lines.join('\n')}`,
  };
}

/** The change of #412: Pay stays disabled until the card form is valid. */
const PAY_BUTTON_STATE = changedFile('src/components/PayButton.vue', 1, [
  ' <script setup lang="ts">',
  '-defineProps<{ ready: boolean }>();',
  '+defineProps<{ ready: boolean; cardValid: boolean }>();',
  ' </script>',
  ' ',
  ' <template>',
  '-  <button type="submit" :disabled="!ready">Pay</button>',
  '+  <button type="submit" :disabled="!ready || !cardValid">Pay</button>',
  ' </template>',
]);

/**
 * The checkout repository's pull requests that ran its CI: their commits are on their own branch, outside the history
 * of `main` that the runs walk. #412 keeps Pay disabled until the card form is valid, which brings back the disabled
 * Pay button of cluster 1; it was merged into `main` by its merge commit. #418 lets a shopper add a note to an order and is still open.
 */
const CHECKOUT_PULL_REQUESTS = [
  {
    number: 412,
    title: 'Keep Pay disabled until the card form is valid',
    branch: 'fix/pay-button-state',
    baseBranch: 'main',
    author: 'Alice Chen',
    state: 'merged',
    commits: [
      {
        sha: 'b4c1d2e3f405162738495a6b7c8d9e0f1a2b3c4d',
        message: 'fix: keep Pay disabled until the card form is valid',
        author: 'Alice Chen',
        date: '2025-04-24T08:52:00Z',
        branch: 'fix/pay-button-state',
        files: [PAY_BUTTON_STATE],
      },
    ],
  },
  {
    number: 418,
    title: 'Let a shopper add a note to an order',
    branch: 'feature/DEMO-66-order-notes',
    baseBranch: 'main',
    author: 'Riley Park',
    state: 'open',
    // Newest first, as a repository lists them.
    commits: [
      {
        sha: 'd1e2f3a4b5c6d7e8f90a1b2c3d4e5f6a7b8c9d0e',
        message: 'fix: keep the order note when the cart is refreshed',
        author: 'Riley Park',
        date: '2025-04-25T05:48:00Z',
        branch: 'feature/DEMO-66-order-notes',
        files: [
          changedFile('src/api/cart.ts', 18, [
            '   const cart = await loadCart(sessionId);',
            '-  return { items: cart.items, total: cart.total };',
            '+  return { items: cart.items, total: cart.total, note: cart.note ?? null };',
            ' }',
          ]),
        ],
      },
      {
        sha: 'c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f91',
        message: 'feat: let a shopper add a note to an order (DEMO-66)',
        author: 'Riley Park',
        date: '2025-04-24T14:58:00Z',
        branch: 'feature/DEMO-66-order-notes',
        files: [
          changedFile('src/api/orders.post.ts', 12, [
            ' export default defineEventHandler(async (event) => {',
            '-  const { cartId, payment } = await readBody(event);',
            '+  const { cartId, payment, note } = await readBody(event);',
            '+  if (note != null && (typeof note !== "string" || note.length > NOTE_MAX_LENGTH)) {',
            "+    throw createError({ statusCode: 400, statusMessage: 'The note is too long' });",
            '+  }',
            '   const cart = await loadCart(cartId);',
            '-  const order = await createOrder(cart, payment);',
            '+  const order = await createOrder(cart, payment, { note: note?.trim() || null });',
            '+  if (order.note) await notifyFulfillment(order.id, order.note);',
            '   return { orderId: order.id };',
            ' });',
          ]),
          changedFile('src/api/cart.ts', 30, [
            ' export async function updateCart(sessionId: string, patch: CartPatch) {',
            '+  if (patch.note !== undefined) patch.note = patch.note?.slice(0, NOTE_MAX_LENGTH) ?? null;',
            '   return saveCart(sessionId, patch);',
            ' }',
          ]),
        ],
      },
    ],
  },
];

export const SCM_REPOS = {
  1: {
    repositoryUrl: 'https://github.com/example/shop-web',
    defaultBranch: 'main',
    branches: ['main', 'develop', 'feature/new-ui'],
    commits: [
      {
        // #412 merged after its run: the newest runs on main build its change, and cluster 1 fails again there.
        sha: 'f4c12a3b5d6e7f80912a3b4c5d6e7f8091a2b3c4',
        message: 'Merge pull request #412 from example/fix/pay-button-state',
        author: 'Alice Chen',
        date: '2025-04-24T17:05:00Z',
        branch: 'main',
        newestRuns: 3,
        files: [PAY_BUTTON_STATE],
      },
      {
        sha: '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c',
        message: 'test: add a helper that waits for the payment frame',
        author: 'Riley Park',
        date: '2025-04-24T16:40:00Z',
        branch: 'main',
        newestRuns: 2,
        files: [
          {
            filename: 'tests/helpers/payment.ts',
            status: 'modified',
            additions: PAYMENT_FRAME_HELPER.length,
            deletions: 0,
            patch: derivePatch('tests/helpers/payment.ts', PAYMENT_HELPER, {
              at: PAYMENT_HELPER.length + 1,
              add: PAYMENT_FRAME_HELPER,
              context: 3,
            }).replace(/^--- .*\n\+\+\+ .*\n/, ''),
          },
        ],
      },
      {
        sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4',
        message: 'feat: add new payment provider integration',
        author: 'Alice Chen',
        date: '2025-04-24T14:12:00Z',
        branch: 'main',
        files: [
          {
            filename: 'src/components/CheckoutForm.vue',
            status: 'modified',
            additions: 9,
            deletions: 1,
            patch: `@@ -1,6 +1,14 @@\n <script setup lang="ts">\n-import { ref } from 'vue';\n+import { ref, onMounted } from 'vue';\n+import { loadPaymentProvider } from '~/lib/payment-provider';\n\n const ready = ref(false);\n+\n+onMounted(async () => {\n+  // Fetch the third-party payment SDK before enabling the form.\n+  await loadPaymentProvider();\n+  ready.value = true;\n+});\n </script>`,
          },
          {
            filename: 'src/lib/payment-provider.ts',
            status: 'added',
            additions: 8,
            deletions: 0,
            patch: `@@ -0,0 +1,8 @@\n+export async function loadPaymentProvider(): Promise<void> {\n+  const s = document.createElement('script');\n+  s.src = 'https://cdn.pay.example.com/sdk.js';\n+  document.head.appendChild(s);\n+  await new Promise((resolve) => {\n+    s.onload = resolve;\n+  });\n+}`,
          },
        ],
      },
      {
        sha: 'ee12ab34cd56ef7890a1b2c3d4e5f60718293a4c',
        message: 'feat: replace the email field with a contact-method selector',
        author: 'Riley Park',
        date: '2025-04-24T11:40:00Z',
        branch: 'main',
        files: [
          {
            filename: 'src/components/ContactFields.vue',
            status: 'modified',
            additions: 6,
            deletions: 3,
            patch: `@@ -2,9 +2,12 @@\n   <fieldset data-testid="email-field">\n-    <label for="checkout-email">Email address</label>\n-    <input id="checkout-email" type="email" autocomplete="email" />\n+    <label for="contact-method">Contact method</label>\n+    <select id="contact-method" data-testid="contact-method">\n+      <option value="email">Email</option>\n+      <option value="sms">Text message</option>\n+    </select>\n+    <input id="checkout-email" type="email" aria-label="Contact email" />\n   </fieldset>`,
          },
        ],
      },
      {
        sha: 'b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5',
        message: 'chore: bump eslint to 9.39.1',
        author: 'Bob Smith',
        date: '2025-04-23T09:30:00Z',
        branch: 'main',
        files: [{ filename: 'package.json', status: 'modified', additions: 1, deletions: 1 }],
      },
      {
        sha: 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6',
        message: 'fix: correct discount code rounding',
        author: 'Bob Smith',
        date: '2025-04-22T16:05:00Z',
        branch: 'main',
        files: [{ filename: 'src/lib/cart.ts', status: 'modified', additions: 4, deletions: 2 }],
      },
      {
        sha: 'd4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f607',
        message: 'test: add Apple Pay checkout coverage',
        author: 'Alice Chen',
        date: '2025-04-21T11:20:00Z',
        branch: 'main',
        files: [{ filename: 'tests/checkout/checkout.spec.ts', status: 'modified', additions: 18, deletions: 0 }],
      },
      {
        sha: 'e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718',
        message: 'refactor: extract cart totals helper',
        author: 'Riley Park',
        date: '2025-04-20T13:45:00Z',
        branch: 'main',
        files: [{ filename: 'src/lib/cart.ts', status: 'modified', additions: 22, deletions: 15 }],
      },
    ],
    simulatedHead: {
      sha: '7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f809',
      message: 'fix: label the contact email field Email address again',
      author: 'Riley Park',
      date: '2025-04-25T10:15:00Z',
      branch: 'main',
      files: [
        {
          filename: 'src/components/ContactFields.vue',
          status: 'modified',
          additions: 2,
          deletions: 1,
          patch: `@@ -6,4 +6,5 @@\n       <option value="sms">Text message</option>\n     </select>\n-    <input id="checkout-email" type="email" aria-label="Contact email" />\n+    <label for="checkout-email">Email address</label>\n+    <input id="checkout-email" type="email" autocomplete="email" />\n   </fieldset>`,
        },
      ],
    },
    pullRequests: CHECKOUT_PULL_REQUESTS,
  },
  2: {
    repositoryUrl: 'https://github.com/example/shop-api',
    defaultBranch: 'main',
    branches: ['main', 'develop'],
    commits: [
      {
        sha: '7c1d9e2f4a6b8c0d1e3f5a7b9c2d4e6f8a0b1c3d',
        message: 'feat: send rate limit headers on every response',
        author: 'Carol White',
        date: '2025-04-24T16:40:00Z',
        branch: 'main',
        files: [{ filename: 'src/middleware/rate-limit.ts', status: 'modified', additions: 11, deletions: 2 }],
      },
      {
        sha: '4e8a2c6f1b3d5e7a9c0b2d4f6a8c1e3b5d7f9a0c',
        message: 'fix: answer 401 when the login credentials do not match',
        author: 'David Lee',
        date: '2025-04-24T13:15:00Z',
        branch: 'main',
        files: [
          {
            filename: 'src/routes/auth.ts',
            status: 'modified',
            additions: 3,
            deletions: 0,
            patch: landedFix('auth-login-500'),
          },
        ],
      },
      {
        sha: 'b9d3f5a7c1e2b4d6f8a0c3e5b7d9f1a2c4e6b8d0',
        message: 'fix: reject an order status change the transitions do not allow',
        author: 'Carol White',
        date: '2025-04-24T11:20:00Z',
        branch: 'main',
        files: [
          {
            filename: 'src/services/orders.ts',
            status: 'modified',
            additions: 1,
            deletions: 1,
            patch: landedFix('orders-status-transition'),
          },
        ],
      },
      {
        sha: 'f1e2d3c4b5a6079887766554433221100ffeeddc',
        message: 'refactor: simplify auth flow',
        author: 'David Lee',
        date: '2025-04-24T10:02:00Z',
        branch: 'main',
        files: [
          {
            filename: 'src/routes/auth.ts',
            status: 'modified',
            additions: 1,
            deletions: 4,
            patch: `@@ -5,10 +5,7 @@ export async function loginHandler(req, res) {\n   const { email, password } = req.body;\n-  const user = await verifyCredentials(email, password);\n-  if (!user) {\n-    return res.status(401).json({ error: 'Invalid credentials' });\n-  }\n+  const user = await verifyCredentials(email, password);\n   const token = signSession(user.id);\n   return res.status(200).json({ token });\n }`,
          },
          {
            filename: 'src/services/credentials.ts',
            status: 'modified',
            additions: 1,
            deletions: 1,
            patch: `@@ -8,7 +8,7 @@ export async function verifyCredentials(email, password) {\n   const user = await db.users.findByEmail(email);\n-  if (!user) throw new UnauthorizedError();\n+  if (!user) return null;\n   return (await bcrypt.compare(password, user.hash)) ? user : null;\n }`,
          },
        ],
      },
      {
        sha: '2837465564738291a0b1c2d3e4f5060718293a4b',
        message: 'refactor: move payment capture to an async webhook',
        author: 'Carol White',
        date: '2025-04-23T17:25:00Z',
        branch: 'main',
        files: [
          {
            filename: 'src/services/orders.ts',
            status: 'modified',
            additions: 4,
            deletions: 2,
            patch: `@@ -9,6 +9,8 @@ export async function updateOrderStatus(id, requested) {\n   const order = await db.orders.get(id);\n-  await capturePayment(order);\n-  order.status = 'confirmed';\n+  // Payment capture now happens out-of-band; the webhook advances the\n+  // order to confirmed once the provider acknowledges the charge.\n   const allowed = TRANSITIONS[order.status] ?? [];`,
          },
        ],
      },
      {
        sha: '0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d',
        message: 'feat: paginate GET /products',
        author: 'David Lee',
        date: '2025-04-23T15:40:00Z',
        branch: 'main',
        files: [{ filename: 'src/routes/products.ts', status: 'modified', additions: 14, deletions: 3 }],
      },
      {
        sha: '19283a4b5c6d7e8f90a1b2c3d4e5f60718293a4b',
        message: 'build: upgrade the postgres driver to 3.4.5',
        author: 'Carol White',
        date: '2025-04-22T08:15:00Z',
        branch: 'main',
        files: [{ filename: 'package.json', status: 'modified', additions: 1, deletions: 1 }],
      },
    ],
  },
  3: {
    repositoryUrl: 'https://github.com/example/design-system',
    defaultBranch: 'main',
    branches: ['main', 'feature/new-ui'],
    commits: [
      {
        sha: '7a8b9c0d1e2f30415263748596a7b8c9d0e1f2a3',
        message: 'style: tighten the spacing of the new card grid',
        author: 'Eva Brown',
        date: '2025-04-24T11:30:00Z',
        branch: 'feature/new-ui',
        newestRuns: 3,
        files: [
          {
            filename: 'src/styles/card-grid.css',
            status: 'modified',
            additions: 2,
            deletions: 2,
            patch: `@@ -1,5 +1,5 @@\n .card-grid {\n   display: grid;\n-  gap: 24px;\n-  padding: 16px;\n+  gap: 16px;\n+  padding: 12px;\n }`,
          },
        ],
      },
      {
        sha: '3a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d',
        message: 'feat: showcase all button variants on demo page',
        author: 'Eva Brown',
        date: '2025-04-24T09:50:00Z',
        branch: 'feature/new-ui',
        files: [
          {
            filename: 'src/pages/components/button.vue',
            status: 'modified',
            additions: 2,
            deletions: 0,
            patch: `@@ -2,5 +2,7 @@\n   <section class="button-gallery">\n     <AppButton variant="primary">Primary</AppButton>\n+    <AppButton variant="secondary" disabled>Disabled</AppButton>\n+    <AppButton variant="secondary" loading>Loading…</AppButton>\n   </section>`,
          },
        ],
      },
      {
        sha: '5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f',
        message: 'refactor: teleport the modal to document.body',
        author: 'Riley Park',
        date: '2025-04-23T10:10:00Z',
        branch: 'main',
        files: [
          {
            filename: 'src/components/modal-controller.ts',
            status: 'modified',
            additions: 2,
            deletions: 3,
            patch: `@@ -1,8 +1,7 @@\n export class ModalController {\n   constructor(root) {\n     this.root = root;\n-    this.trap = createFocusTrap(root);\n+    // The focus trap is created lazily on first open() since the teleport\n+    // target may not be mounted yet.\n   }`,
          },
        ],
      },
      {
        sha: '4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e',
        message: 'style: tune focus ring tokens',
        author: 'Eva Brown',
        date: '2025-04-22T14:25:00Z',
        branch: 'main',
        files: [{ filename: 'src/tokens/focus.css', status: 'modified', additions: 3, deletions: 3 }],
      },
    ],
  },
  4: {
    repositoryUrl: 'https://github.com/example/mobile-web',
    defaultBranch: 'main',
    branches: ['main', 'develop'],
    commits: [
      {
        sha: '6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
        message: 'feat: add full-bleed hero image to landing page',
        author: 'Marco Rossi',
        date: '2025-04-22T17:30:00Z',
        branch: 'main',
        files: [
          {
            filename: 'src/pages/index.vue',
            status: 'modified',
            additions: 5,
            deletions: 0,
            patch: `@@ -1,6 +1,11 @@\n <template>\n   <main>\n+    <img\n+      src="/hero-4k.png"\n+      alt="Hero"\n+      class="hero"\n+    />\n     <Nav />`,
          },
          {
            filename: 'src/pages/checkout.vue',
            status: 'modified',
            additions: 1,
            deletions: 1,
            patch: `@@ -2,6 +2,6 @@\n   <form class="delivery">\n     <label for="delivery-notes">Delivery notes</label>\n     <textarea id="delivery-notes" />\n-    <label for="delivery-date">Delivery date</label>\n+    <label for="delivery-date">Date of delivery</label>\n     <input id="delivery-date" type="date" />\n     <SignaturePad />`,
          },
        ],
      },
      {
        sha: '8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2',
        message: 'feat: add a signature pad to the delivery form',
        author: 'Lena Novak',
        date: '2025-04-21T11:45:00Z',
        branch: 'main',
        files: [
          {
            filename: 'src/lib/signature-pad.ts',
            status: 'added',
            additions: 10,
            deletions: 0,
            patch: `@@ -0,0 +1,10 @@\n+const DPR = window.devicePixelRatio || 1;\n+\n+export function mountSignaturePad(canvas) {\n+  canvas.width = window.innerWidth * DPR;\n+  canvas.height = document.body.scrollHeight * DPR;\n+  return canvas.getContext('2d');\n+}`,
          },
        ],
      },
      {
        sha: 'c2e4a6b8d0f1a3c5e7b9d2f4a6c8e0b1d3f5a7c9',
        message: 'feat: remember the last delivery address',
        author: 'Marco Rossi',
        date: '2025-04-20T15:10:00Z',
        branch: 'main',
        files: [{ filename: 'src/lib/delivery-address.ts', status: 'added', additions: 38, deletions: 0 }],
      },
      {
        sha: 'e1f3a5c7b9d2e4f6a8c0b3d5f7a9c1e2b4d6f8a0',
        message: 'fix: keep the cart badge above the tab bar',
        author: 'Lena Novak',
        date: '2025-04-19T10:25:00Z',
        branch: 'main',
        files: [{ filename: 'src/components/TabBar.vue', status: 'modified', additions: 2, deletions: 2 }],
      },
      {
        sha: '7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1',
        message: 'chore: enable Safari 17 in CI matrix',
        author: 'Marco Rossi',
        date: '2025-04-18T09:05:00Z',
        branch: 'main',
        files: [{ filename: '.github/workflows/ci.yml', status: 'modified', additions: 2, deletions: 0 }],
      },
    ],
  },
  5: {
    repositoryUrl: 'https://github.com/example/admin-dashboard',
    defaultBranch: 'main',
    branches: ['main', 'develop'],
    commits: [
      {
        sha: 'b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6',
        message: 'fix: list 25 users per page again',
        author: 'Sofia Garcia',
        date: '2025-04-24T09:00:00Z',
        branch: 'main',
        files: [
          {
            filename: USERS_ENDPOINTS_PATH,
            status: 'modified',
            additions: 1,
            deletions: 1,
            patch: landedFix('users-table-page-size'),
            blob: USERS_ENDPOINTS_FIXED_BLOB,
          },
        ],
      },
      {
        sha: 'c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7',
        message: 'feat: server-driven pagination for the users table',
        author: 'Sofia Garcia',
        date: '2025-04-23T13:20:00Z',
        branch: 'main',
        files: [
          {
            filename: USERS_ENDPOINTS_PATH,
            status: 'modified',
            additions: USERS_PAGINATION_EDITS.reduce((n, edit) => n + (edit.add?.length ?? 0), 0),
            deletions: USERS_PAGINATION_EDITS.reduce((n, edit) => n + (edit.remove ?? 0), 0),
            patch: USERS_PAGINATION_PATCH,
            blob: USERS_ENDPOINTS_BLOB,
          },
        ],
      },
      {
        sha: '9a8b7c6d5e4f30211203f4e5d6c7b8a99a8b7c6d',
        message: 'style: dark theme pass over secondary actions',
        author: 'Tom Becker',
        date: '2025-04-22T15:05:00Z',
        branch: 'main',
        files: [
          {
            filename: 'src/styles/theme.css',
            status: 'modified',
            additions: 6,
            deletions: 0,
            patch: `@@ -3,3 +3,9 @@\n   background: var(--surface-raised);\n }\n+\n+@media (prefers-color-scheme: dark) {\n+  .export-btn {\n+    visibility: hidden;\n+  }\n+}`,
          },
        ],
      },
      {
        sha: 'd5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708',
        message: 'feat: add CSV export to monthly reports',
        author: 'Sofia Garcia',
        date: '2025-04-22T10:30:00Z',
        branch: 'main',
        files: [{ filename: 'src/pages/reports/monthly.vue', status: 'modified', additions: 24, deletions: 2 }],
      },
      {
        sha: 'e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70819',
        message: 'fix: chart tooltip overflow on narrow screens',
        author: 'Tom Becker',
        date: '2025-04-21T16:10:00Z',
        branch: 'main',
        files: [{ filename: 'src/components/RevenueChart.vue', status: 'modified', additions: 6, deletions: 3 }],
      },
    ],
  },
};

/**
 * The authored files a project's coverage names (the files its stories' tests,
 * its runs and the order-dependent flake's tests ran), which its canned
 * repository serves by git blob.
 *
 * @param {number} projectId @returns {string[]}
 */
export function projectCoveredFilePaths(projectId) {
  const paths = new Set();
  const entries = [];
  for (const s of FAILURE_STORIES) {
    if (s.projectId !== projectId) continue;
    entries.push(...Object.values(s.coverage ?? {}).flat(), ...(s.runCoverage ?? []));
  }
  if (ORDER_FLAKE.projectId === projectId) entries.push(...Object.values(ORDER_FLAKE.coverage).flat());
  for (const entry of entries) {
    const path = typeof entry === 'string' ? entry : entry.path;
    if (SOURCE_FILES[path]) paths.add(path);
  }
  return [...paths];
}

/** All authored source files for a project (specs + app files its stories touch). */
export function projectSourceFilePaths(projectId) {
  const paths = new Set();
  for (const c of DEMO_PROJECTS.find((p) => p.id === projectId)?.cases ?? []) {
    if (SOURCE_FILES[c.file]) paths.add(c.file);
  }
  for (const s of FAILURE_STORIES) {
    if (s.projectId !== projectId) continue;
    paths.add(s.specFile);
    for (const f of s.appFiles) paths.add(f);
    for (const fc of s.failingCases) for (const fr of fc.frames) if (SOURCE_FILES[fr.file]) paths.add(fr.file);
  }
  return [...paths];
}

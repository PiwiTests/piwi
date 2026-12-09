#!/usr/bin/env node
/**
 * Records the demo's committed trace archives and failure videos.
 *
 * The demo SPA has no server-side file storage, so the traces/videos shown on
 * seeded failures are real Playwright artifacts committed to the repo
 * (public/demo/traces/, public/demo/videos/). This script regenerates them
 * against the fake pages in `demo-pages.mjs`, served from a throwaway local
 * HTTP server — never a real application, since traces embed full page
 * snapshots.
 *
 * Each scenario below mirrors one seeded failure story in
 * `shared/demo/failure-stories.mjs` (same page, same interaction, same
 * failure mode), so the recorded evidence is authentic — not just realistic
 * decoration.
 *
 * Usage (from application/):
 *   node scripts/record-demo-media.mjs                 every scenario
 *   node scripts/record-demo-media.mjs <name> [name…]  the named scenarios alone
 *
 * Output (committed to repo):
 *   public/demo/traces/*.zip
 *   public/demo/videos/*.webm
 */

import { createRequire } from 'module';
import { createServer } from 'http';
import { spawn } from 'child_process';
import {
  mkdirSync,
  copyFileSync,
  statSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  readdirSync,
  readFileSync,
  existsSync,
} from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';

import {
  checkoutFormPage,
  buttonGalleryPage,
  adminReportsPage,
  mobileNavPage,
  cartDiscountPage,
  productPage,
  addressFormPage,
} from './demo-pages.mjs';
import { resolveChromium } from './lib/dev-server.mjs';
import { sourceText } from '../shared/demo/failure-stories.mjs';

const require = createRequire(import.meta.url);
const pw = require('playwright');
const { expect } = require('@playwright/test');
const chromium = pw.chromium;

const __dirname = dirname(fileURLToPath(import.meta.url));
const TRACES_DIR = join(__dirname, '../public/demo/traces');
const VIDEOS_DIR = join(__dirname, '../public/demo/videos');
const ROOT_DIR = join(__dirname, '../../..');
const EXECUTABLE = process.env.PIWI_DEMO_CHROMIUM || resolveChromium();

/**
 * Each scenario declares the routes its page needs (path → html, or a
 * function returning `{ status, contentType, body }` for non-200/HTML
 * responses like the hung quote fetch), a `viewport`, an optional
 * `colorScheme`, the `run(page)` interaction, and which outputs to capture.
 * A scenario with a `test` runs that test of the story's seeded sources with
 * the Playwright test runner instead of a `run`.
 */
/** A JSON answer. */
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** The cart's answer after `ms`: the discounted cart. */
const cartAnswer = (ms) =>
  new Promise((resolve) => setTimeout(() => resolve(json({ discount: '-$9.50', total: '$85.50' })), ms));

/** The flaky discount test, as `tests/checkout/cart.spec.ts` runs it. */
async function applyDiscount(page, baseUrl) {
  await page.goto(`${baseUrl}/cart`);
  await page.getByLabel('Coupon').fill('SPRING10');
  await page.getByRole('button', { name: 'Apply coupon' }).click();
  await expect(page.getByTestId('cart-discount'))
    .toHaveText('-$9.50', { timeout: 5000 })
    .catch(() => {});
}

const SCENARIOS = [
  {
    // The serial cart group's first test: the cart refuses the item, so its badge stays at 0.
    name: 'cart-add-item-blocked',
    viewport: { width: 640, height: 360 },
    routes: {
      '/products/espresso-grinder': () => productPage(),
      '/api/cart/items': () => json({ error: 'Cart service unavailable' }, 503),
    },
    async run(page, baseUrl) {
      await page.goto(`${baseUrl}/products/espresso-grinder`);
      await page.getByRole('button', { name: 'Add to cart' }).click();
      await expect(page.getByTestId('cart-count'))
        .toHaveText('1', { timeout: 5000 })
        .catch(() => {});
    },
    outputs: ['video'],
  },
  {
    name: 'address-save',
    viewport: { width: 640, height: 480 },
    routes: { '/checkout/address': () => addressFormPage(), '/api/addresses/shipping': () => json({ ok: true }) },
    async run(page, baseUrl) {
      await page.goto(`${baseUrl}/checkout/address`);
      await page.getByLabel('Full name').fill('Ada Lovelace');
      await page.getByLabel('Street address').fill('12 Analytical Row');
      await page.getByLabel('City').fill('London');
      await page.getByRole('button', { name: 'Save address' }).click();
      await expect(page.getByText('Address saved')).toBeVisible();
    },
    outputs: ['video'],
  },
  {
    name: 'address-validation',
    viewport: { width: 640, height: 480 },
    routes: { '/checkout/address': () => addressFormPage() },
    async run(page, baseUrl) {
      await page.goto(`${baseUrl}/checkout/address`);
      await page.getByRole('button', { name: 'Save address' }).click();
      await expect(page.getByText('Full name is required')).toBeVisible();
      await expect(page.getByText('Street address is required')).toBeVisible();
    },
    outputs: ['video'],
  },
  {
    // The flaky discount test's failed attempt: the cart answers after the assertion gave up.
    name: 'cart-discount-failed-attempt',
    viewport: { width: 640, height: 360 },
    routes: {
      '/cart': () => cartDiscountPage(),
      '/api/cart/coupon': () => json({}),
      '/api/cart': () => cartAnswer(6000),
    },
    run: applyDiscount,
    outputs: ['trace'],
  },
  {
    // Its retry: the cart answers soon, and the assertion passes once it has.
    name: 'cart-discount-retry',
    viewport: { width: 640, height: 360 },
    routes: {
      '/cart': () => cartDiscountPage(),
      '/api/cart/coupon': () => json({}),
      '/api/cart': () => cartAnswer(300),
    },
    run: applyDiscount,
    outputs: ['trace'],
  },
  {
    name: 'checkout-pay-timeout',
    viewport: { width: 640, height: 480 },
    routes: {
      '/checkout': () => checkoutFormPage({ pending: true, contactRestructured: true }),
      // Never resolves — the Pay button stays disabled, so the click genuinely
      // waits for "enabled" until the test timeout (real actionability check).
      '/api/quote': () => new Promise(() => {}),
    },
    // The story's own test, run by the Playwright test runner from its seeded
    // sources: the trace's actions, call sites and error are the seeded steps'.
    test: {
      files: ['tests/checkout/checkout.spec.ts', 'tests/helpers/payment.ts'],
      title: 'should complete checkout with credit card',
      timeout: 30000,
      status: 'timedOut',
      error: 'Test timeout of 30000ms exceeded.',
    },
    outputs: ['trace', 'video'],
  },
  {
    // The expired-card test where the card network sandbox declines the card.
    name: 'expired-card',
    viewport: { width: 640, height: 480 },
    routes: {
      '/checkout': () => checkoutFormPage({ declinesExpiredCard: true, contactRestructured: true }),
      '/api/payments/authorize': () => json({ error: 'card_expired' }, 402),
    },
    async run(page, baseUrl) {
      await page.goto(`${baseUrl}/checkout`);
      await page.getByRole('textbox', { name: /email/i }).fill('buyer@example.com');
      await page.getByLabel('Card number').fill('4000 0000 0000 0069');
      await page.getByLabel('Expiry date').fill('01/20');
      await page.getByRole('button', { name: 'Pay' }).click();
      await expect(page.getByText('Your card has expired')).toBeVisible();
    },
    outputs: ['video'],
  },
  {
    name: 'email-label-renamed',
    viewport: { width: 640, height: 480 },
    routes: { '/checkout': () => checkoutFormPage({ contactRestructured: true }) },
    async run(page, baseUrl) {
      await page.goto(`${baseUrl}/checkout`);
      // The label-based locator does not resolve — the field is an
      // aria-labeled input behind a "Contact method" selector.
      await page
        .getByLabel('Email address')
        .fill('buyer@example.com', { timeout: 2000 })
        .catch(() => {});
    },
    outputs: ['trace'],
  },
  {
    name: 'button-strict-mode',
    viewport: { width: 640, height: 360 },
    routes: { '/components/button': () => buttonGalleryPage() },
    async run(page, baseUrl) {
      await page.goto(`${baseUrl}/components/button`);
      // Strict mode violation — resolves to 3 elements, throws immediately.
      await page
        .getByRole('button')
        .click({ timeout: 2000 })
        .catch(() => {});
    },
    outputs: ['trace', 'video'],
  },
  {
    name: 'admin-dark-dashboard',
    viewport: { width: 720, height: 480 },
    colorScheme: 'dark',
    routes: { '/reports/monthly': () => adminReportsPage({ dark: true }) },
    async run(page, baseUrl) {
      await page.goto(`${baseUrl}/reports/monthly`);
      // The button is present but visibility:hidden under the dark theme.
      await page
        .getByRole('button', { name: 'Export CSV' })
        .waitFor({ state: 'visible', timeout: 2000 })
        .catch(() => {});
    },
    outputs: ['trace'],
  },
  {
    name: 'mobile-nav-timeout',
    viewport: { width: 390, height: 664 },
    routes: {
      '/': () => mobileNavPage({ heroImage: true }),
      // Never resolves — the "load" event can't fire until every embedded
      // resource settles, so goto() genuinely times out.
      '/hero-4k.png': () => new Promise(() => {}),
    },
    async run(page, baseUrl) {
      await page.goto(`${baseUrl}/`, { waitUntil: 'load', timeout: 2500 }).catch(() => {});
    },
    outputs: ['video'],
  },
];

/** Serve a scenario's routes on an ephemeral port. */
function startServer(routes) {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const handler = routes[req.url];
      if (!handler) {
        res.writeHead(404);
        res.end();
        return;
      }
      const result = await handler();
      if (typeof result === 'string') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(result);
      } else if (result) {
        res.writeHead(result.status, { 'content-type': result.contentType });
        res.end(result.body);
      }
      // else: the handler's promise never resolves (simulated hang) — the
      // request just stays open, which is the point for the quote endpoint.
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** A terminal color code, as the test runner writes them into an error's message. */
const TERMINAL_COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/** The results of a test runner's JSON report: each test's last result, with its title. */
function resultsOf(report) {
  const out = [];
  const visit = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) out.push({ title: spec.title, result: test.results?.at(-1) ?? null });
    }
    for (const child of suite.suites ?? []) visit(child);
  };
  for (const suite of report.suites ?? []) visit(suite);
  return out;
}

/**
 * Run a scenario's `test` once with the Playwright test runner, from a throwaway project holding the story's source
 * files, recording `output` (`trace` or `video`), and return the file it wrote. The run must end as the story does:
 * the test's last result has the scenario's `status` and its error starts with the scenario's `error`.
 */
async function runTest(scenario, baseUrl, output) {
  const dir = join(tmpdir(), 'acme-shop');
  rmSync(dir, { recursive: true, force: true });
  try {
    for (const file of scenario.test.files) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), sourceText(file));
    }
    // A junction on Windows, which needs no privilege; a plain directory link elsewhere.
    symlinkSync(join(ROOT_DIR, 'node_modules'), join(dir, 'node_modules'), 'junction');
    const config = {
      testDir: 'tests',
      timeout: scenario.test.timeout,
      workers: 1,
      retries: 0,
      reporter: [['line'], ['json', { outputFile: 'results.json' }]],
      outputDir: 'test-results',
      use: {
        baseURL: baseUrl,
        viewport: scenario.viewport,
        colorScheme: scenario.colorScheme,
        trace: output === 'trace' ? 'on' : 'off',
        video: output === 'video' ? { mode: 'on', size: scenario.viewport } : 'off',
        launchOptions: { executablePath: EXECUTABLE, args: ['--no-sandbox', '--disable-setuid-sandbox'] },
      },
    };
    writeFileSync(join(dir, 'playwright.config.js'), `module.exports = ${JSON.stringify(config, null, 2)};\n`);
    const cli = join(ROOT_DIR, 'node_modules/@playwright/test/cli.js');
    // A grep matches the project name, the file and the title path, joined by spaces: the title ends it.
    const grep = `${scenario.test.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
    // The test runner runs in a process of its own: this one serves the pages the test opens.
    await new Promise((resolve, reject) => {
      const run = spawn(process.execPath, [cli, 'test', '--grep', grep], { cwd: dir, stdio: 'inherit' });
      run.on('error', reject);
      run.on('exit', resolve);
    });

    const report = join(dir, 'results.json');
    const results = existsSync(report) ? resultsOf(JSON.parse(readFileSync(report, 'utf8'))) : [];
    const ran = results.find((r) => r.title === scenario.test.title)?.result;
    // The runner's message, its terminal colors left out.
    const message = (ran?.errors?.[0]?.message ?? ran?.error?.message ?? '').replace(TERMINAL_COLOR, '');
    if (results.length !== 1 || ran?.status !== scenario.test.status || !message.startsWith(scenario.test.error)) {
      throw new Error(
        `${scenario.name}: the test did not end as its story does (${results.length} test(s), ` +
          `${ran?.status ?? 'no result'}: ${message.split('\n')[0] || 'no error'})`,
      );
    }

    const outputDir = join(dir, 'test-results');
    const [testDir] = readdirSync(outputDir).filter((name) => !name.startsWith('.'));
    if (!testDir) throw new Error(`${scenario.name}: the test runner wrote no results`);
    const target =
      output === 'trace' ? join(TRACES_DIR, `${scenario.name}.zip`) : join(VIDEOS_DIR, `${scenario.name}.webm`);
    copyFileSync(join(outputDir, testDir, output === 'trace' ? 'trace.zip' : 'video.webm'), target);
    return target;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Record a scenario's `test`: its trace and its video each in a run of their own, so the trace holds no video. */
async function recordTest(scenario, baseUrl) {
  const outputs = [];
  for (const output of ['trace', 'video']) {
    if (scenario.outputs.includes(output)) outputs.push(await runTest(scenario, baseUrl, output));
  }
  return outputs;
}

async function recordScenario(browser, scenario) {
  const server = await startServer(scenario.routes);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const contextOpts = { viewport: scenario.viewport, colorScheme: scenario.colorScheme };

  if (scenario.test) {
    try {
      return await recordTest(scenario, baseUrl);
    } finally {
      server.close();
    }
  }

  const outputs = [];

  if (scenario.outputs.includes('trace')) {
    const context = await browser.newContext(contextOpts);
    // sources: true embeds this script's own source under resources/src@… so the
    // demo can show the full-call-stack-with-source evidence view.
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    const page = await context.newPage();
    await scenario.run(page, baseUrl);
    const tracePath = join(TRACES_DIR, `${scenario.name}.zip`);
    await context.tracing.stop({ path: tracePath });
    await context.close();
    outputs.push(tracePath);
  }

  if (scenario.outputs.includes('video')) {
    const context = await browser.newContext({
      ...contextOpts,
      recordVideo: { dir: tmpdir(), size: scenario.viewport },
    });
    const page = await context.newPage();
    await scenario.run(page, baseUrl);
    await page.waitForTimeout(400);
    const video = page.video();
    await context.close();
    const videoPath = join(VIDEOS_DIR, `${scenario.name}.webm`);
    copyFileSync(await video.path(), videoPath);
    outputs.push(videoPath);
  }

  server.close();
  return outputs;
}

async function main() {
  mkdirSync(TRACES_DIR, { recursive: true });
  mkdirSync(VIDEOS_DIR, { recursive: true });

  const browser = await chromium.launch({
    executablePath: EXECUTABLE,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const names = process.argv.slice(2);
  const unknown = names.filter((name) => !SCENARIOS.some((scenario) => scenario.name === name));
  if (unknown.length) throw new Error(`No scenario named ${unknown.join(', ')}`);
  for (const scenario of SCENARIOS.filter((s) => names.length === 0 || names.includes(s.name))) {
    console.log(`Recording ${scenario.name}…`);
    const outputs = await recordScenario(browser, scenario);
    for (const file of outputs) {
      console.log(`  ${file} — ${(statSync(file).size / 1024).toFixed(1)} KB`);
    }
  }

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

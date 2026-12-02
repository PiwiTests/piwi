#!/usr/bin/env node
/**
 * Records the trace of the format watch (`tests/unit/trace-format.test.ts`): a test, run by the workspace's Playwright
 * test runner with tracing on, that leaves every kind of content a trace holds. It opens an iframe, a dialog, a
 * download and a popup, mocks a route and a WebSocket, calls an API, attaches a file inside a step, writes to stdout
 * and stderr, moves the page's clock, reads a value back from the page, makes the page throw an uncaught error, and
 * fails a soft assertion before its last assertion fails the test.
 *
 * Usage (from apps/application/), after a Playwright upgrade:
 *   node scripts/record-evidence-trace.mjs
 *
 * The test runs in `.data/record-evidence-trace/` (gitignored), so it resolves the workspace's `@playwright/test`.
 * `CHROMIUM_PATH` points at a Chromium to launch when that Playwright has none of its own installed.
 *
 * Output (committed): tests/fixtures/trace-evidence-<major>.<minor>.zip
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(APP_DIR, 'package.json'));
const version = require('@playwright/test/package.json').version.split('.').slice(0, 2).join('.');
const WORK = join(APP_DIR, '.data', 'record-evidence-trace');

const CONFIG = `export default {
  testDir: '.',
  outputDir: './out',
  reporter: 'line',
  workers: 1,
  retries: 0,
  use: {
    browserName: 'chromium',
    trace: 'on',
    ${process.env.CHROMIUM_PATH ? `launchOptions: { executablePath: ${JSON.stringify(process.env.CHROMIUM_PATH)} },` : ''}
  },
};
`;

const SPEC = `import http from 'node:http';
import { test, expect } from '@playwright/test';

const PAGE = \`<!doctype html><html><head><title>Evidence</title></head><body><main>
<h1>Checkout</h1>
<label>Email <input id="email"></label>
<button onclick="document.getElementById('answer').textContent = confirm('Pay now?') ? 'confirmed' : 'cancelled'">Confirm</button>
<span id="answer"></span>
<a href="/report.txt" download>Download report</a>
<a href="/popup" target="_blank">Open popup</a>
<button onclick="throw new Error('Uncaught in the page')">Break</button>
<iframe id="frame" src="/frame"></iframe>
<button disabled>Pay now</button>
</main><script>console.log('the page loaded'); console.warn('a warning from the page');</script></body></html>\`;

let server;
let base;

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const send = (type, body, headers = {}) => {
      res.writeHead(200, { 'content-type': type, ...headers });
      res.end(body);
    };
    if (req.url === '/api/items') return send('application/json', JSON.stringify({ items: [1, 2] }));
    if (req.url === '/report.txt') return send('text/plain', 'report', { 'content-disposition': 'attachment; filename="report.txt"' });
    if (req.url === '/popup') return send('text/html', '<!doctype html><title>Popup</title><h1>Popup page</h1>');
    if (req.url === '/frame') return send('text/html', '<!doctype html><p id="in-frame">inside the frame</p>');
    return send('text/html', PAGE);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = \`http://127.0.0.1:\${server.address().port}\`;
});

test.afterAll(() => new Promise((resolve) => server.close(resolve)));

test('checkout leaves every kind of evidence', async ({ page, request }, testInfo) => {
  console.log('stdout: the test starts');
  console.error('stderr: a warning the test wrote');
  await page.clock.install({ time: new Date('2026-01-02T03:04:05Z') });
  await page.route('**/api/price', (route) => route.fulfill({ json: { price: 42 } }));
  await page.routeWebSocket('ws://127.0.0.1/ws', (ws) => ws.onMessage((message) => ws.send(\`echo \${message}\`)));
  await page.goto(base + '/');

  await test.step('fill the form', async () => {
    await page.getByLabel('Email').fill('a@b.test');
    await testInfo.attach('form-state', { body: 'filled', contentType: 'text/plain' });
  });

  expect(await page.evaluate(() => document.title)).toBe('Evidence');
  const price = await page.evaluate(() => fetch('/api/price').then((response) => response.json()));
  expect((await request.get(base + '/api/items')).ok()).toBe(true);
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const ws = new WebSocket('ws://127.0.0.1/ws');
        ws.onopen = () => ws.send('hello');
        ws.onmessage = (event) => {
          ws.close();
          resolve(event.data);
        };
      }),
  );

  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.locator('#answer')).toHaveText('confirmed');

  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download report' }).click();
  await (await download).path();

  const popupOpened = page.waitForEvent('popup');
  await page.getByRole('link', { name: 'Open popup' }).click();
  const popup = await popupOpened;
  await popup.waitForLoadState();
  await popup.close();

  await expect(page.frameLocator('#frame').locator('#in-frame')).toHaveText('inside the frame');
  await page.clock.runFor(1000);
  await page.getByRole('button', { name: 'Break' }).click();
  await expect(page.getByRole('main')).toMatchAriaSnapshot('- heading "Checkout" [level=1]');

  expect.soft(price.price, 'the mocked price').toBe(41);
  await expect(page.getByRole('button', { name: 'Pay now' })).toBeEnabled({ timeout: 500 });
});
`;

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
writeFileSync(join(WORK, 'playwright.config.mjs'), CONFIG);
writeFileSync(join(WORK, 'evidence.spec.mjs'), SPEC);

// The test fails on purpose: its trace is a failing test's, as the fixtures Piwi reads are.
spawnSync(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '--config', 'playwright.config.mjs'], {
  cwd: WORK,
  stdio: 'inherit',
});

/** The trace the run wrote, wherever under `out/` the runner put it. */
function findTrace(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      const found = findTrace(path);
      if (found) return found;
    } else if (name === 'trace.zip') return path;
  }
  return null;
}

const trace = findTrace(join(WORK, 'out'));
if (!trace) {
  console.error('The run wrote no trace.');
  process.exit(1);
}
const out = join(APP_DIR, 'tests', 'fixtures', `trace-evidence-${version}.zip`);
copyFileSync(trace, out);
console.log(`Recorded ${out}`);

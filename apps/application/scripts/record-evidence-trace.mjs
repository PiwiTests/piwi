#!/usr/bin/env node
/**
 * Records the trace of the format watch (`tests/unit/trace-format.test.ts`): a test, run by the workspace's Playwright
 * test runner with tracing on (DOM, accessibility tree and screenshot at each action), that leaves every kind of
 * content a trace holds. It opens an iframe, a dialog, a download and a popup, answers, aborts and continues routed
 * requests, mocks a WebSocket and talks to a real one, posts to an API, attaches a file inside a step, writes to stdout
 * and stderr, moves the page's clock, reads a value back from the page, makes the page throw an uncaught error, and
 * fails a soft assertion before its last assertion fails the test. The recording is refused when the test fails
 * anywhere else. Each image the trace holds (`screenshots/`, `screencast/`) is replaced by a 1-pixel image of the same
 * type: the watch reads what a trace holds, not its pictures, and the committed file stays small.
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
import { unzipSync, zipSync } from 'fflate';
import sharp from 'sharp';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  reporter: [['line'], ['json', { outputFile: 'results.json' }]],
  workers: 1,
  retries: 0,
  use: {
    browserName: 'chromium',
    trace: { mode: 'on', snapshots: { dom: true, aria: true, screen: true } },
    ${process.env.CHROMIUM_PATH ? `launchOptions: { executablePath: ${JSON.stringify(process.env.CHROMIUM_PATH)} },` : ''}
  },
};
`;

const SPEC = `import { createHash } from 'node:crypto';
import http from 'node:http';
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
const sockets = new Set();

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const send = (type, body, headers = {}) => {
      res.writeHead(200, { 'content-type': type, ...headers });
      res.end(body);
    };
    if (req.url === '/api/items') return send('application/json', JSON.stringify({ items: [1, 2] }));
    if (req.url === '/api/stock') return send('application/json', JSON.stringify({ stock: 3 }));
    if (req.url === '/report.txt') return send('text/plain', 'report', { 'content-disposition': 'attachment; filename="report.txt"' });
    if (req.url === '/popup') return send('text/html', '<!doctype html><title>Popup</title><h1>Popup page</h1>');
    if (req.url === '/frame') return send('text/html', '<!doctype html><p id="in-frame">inside the frame</p>');
    return send('text/html', PAGE);
  });
  // A WebSocket that greets the page once: the handshake, then one text frame.
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(\`HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: \${accept}\\r\\n\\r\\n\`);
    const text = Buffer.from('welcome');
    socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = \`http://127.0.0.1:\${server.address().port}\`;
});

test.afterAll(() => {
  for (const socket of sockets) socket.destroy();
  return new Promise((resolve) => server.close(resolve));
});

test('checkout leaves every kind of evidence', async ({ page, request }, testInfo) => {
  console.log('stdout: the test starts');
  console.error('stderr: a warning the test wrote');
  await page.clock.install({ time: new Date('2026-01-02T03:04:05Z') });
  await page.route('**/api/price', (route) => route.fulfill({ json: { price: 42 } }));
  await page.route('**/api/blocked', (route) => route.abort());
  await page.route('**/api/stock', (route) => route.continue());
  await page.routeWebSocket('ws://127.0.0.1/ws', (ws) => ws.onMessage((message) => ws.send(\`echo \${message}\`)));
  await page.goto(base + '/');

  await test.step('fill the form', async () => {
    await page.getByLabel('Email').fill('a@b.test');
    await testInfo.attach('form-state', { body: 'filled', contentType: 'text/plain' });
  });

  expect(await page.evaluate(() => document.title)).toBe('Evidence');
  const price = await page.evaluate(() => fetch('/api/price').then((response) => response.json()));
  await page.evaluate(() =>
    Promise.all([fetch('/api/blocked').catch(() => null), fetch('/api/stock').then((response) => response.json())]),
  );
  expect((await request.post(base + '/api/items', { data: { item: 3 } })).ok()).toBe(true);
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
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const ws = new WebSocket('ws://' + location.host + '/live');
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
const run = spawnSync(
  process.execPath,
  [require.resolve('@playwright/test/cli'), 'test', '--config', 'playwright.config.mjs'],
  { cwd: WORK, stdio: 'inherit' },
);
if (run.error || run.signal) {
  console.error(`The test run did not finish: ${run.error?.message ?? run.signal}`);
  process.exit(1);
}

/** Every error the run reported: the run's own, then each test result's. */
function reportedErrors(report) {
  const errors = (report.errors ?? []).map((error) => error.message ?? '');
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        for (const result of test.results ?? []) errors.push(...(result.errors ?? []).map((e) => e.message ?? ''));
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report.suites ?? []) walk(suite);
  return errors;
}

// Only the two failures the test makes on purpose: the soft assertion, then the last one.
const results = join(WORK, 'results.json');
if (!existsSync(results)) {
  console.error('The test run wrote no results, so its trace is not recorded.');
  process.exit(1);
}
const errors = reportedErrors(JSON.parse(readFileSync(results, 'utf8')));
const expected = [/the mocked price/, /toBeEnabled/];
const unexpected = errors.filter((message) => !expected.some((pattern) => pattern.test(message)));
if (unexpected.length > 0 || !expected.every((pattern) => errors.some((message) => pattern.test(message)))) {
  console.error('The test failed somewhere it should not, so its trace is not recorded:');
  for (const message of errors) console.error(`- ${message.split('\n')[0]}`);
  process.exit(1);
}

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
const pixel = sharp({ create: { width: 1, height: 1, channels: 3, background: '#ffffff' } });
const PIXELS = { '.png': await pixel.clone().png().toBuffer(), '.jpeg': await pixel.clone().jpeg().toBuffer() };
PIXELS['.jpg'] = PIXELS['.jpeg'];
/** The 1-pixel image that stands for the entry `name`, or null when it is no image of the trace's. */
const imageOf = (name) =>
  /^(?:screenshots|screencast)\//.test(name) ? (PIXELS[name.slice(name.lastIndexOf('.'))] ?? null) : null;

const files = {};
for (const [name, data] of Object.entries(unzipSync(readFileSync(trace)))) {
  const image = imageOf(name);
  files[name] = image ? [new Uint8Array(image), { level: 0 }] : data;
}
const out = join(APP_DIR, 'tests', 'fixtures', `trace-evidence-${version}.zip`);
writeFileSync(out, zipSync(files, { level: 9 }));
console.log(`Recorded ${out}`);

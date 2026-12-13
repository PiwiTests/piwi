import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatRecordChannel } from '@piwitests/core/ide-recorder';
import {
  ASSISTED_ANNOTATION,
  parseRunToHub,
  readRunRecord,
  runChannelReader,
  type HubToRun,
  type RunToHub,
} from '@piwitests/core/run-channel';
import { startServer, type FakeServer, withoutCi } from './_helpers.js';

/**
 * Assist, in a real Playwright run through the built package: a fake editor service on the socket the run names turns
 * the worker's lane view on, as a person's Watch does, and assists the running test `assisted`, whose page waits for a
 * click and for text no code of its own gives: the clicks and the text it sends play on the page while the test runs,
 * and the attempt carries the assisted annotation. Input before Assist, for another test, and once the test ended is
 * refused, and the test after it, which nobody assists, carries no annotation.
 */

const pkgRoot = path.join(import.meta.dirname, '..');
const dist = path.join(pkgRoot, 'dist', 'index.js');
const project = path.join(pkgRoot, 'tests', `.run-assist-${process.pid}`);
const REF = 'ed-a5515a55';
const TOKEN = 'run-assist-token-0123456789';
const requireHere = createRequire(import.meta.url);
const VIEWPORT = { width: 800, height: 600 };

/** A button at `GO` that names the page clicked, and a field at `FIELD` the test waits to read `hi` in. */
const GO = { x: 90, y: 60 };
const FIELD = { x: 190, y: 160 };
const PAGE = `<!doctype html><meta charset="utf-8"><style>body { margin: 0; font: 16px sans-serif }
#go { position: absolute; left: 40px; top: 40px; width: 100px; height: 40px }
#name { position: absolute; left: 40px; top: 140px; width: 300px; height: 40px }</style>
<h1 style="position:absolute;left:40px;top:220px">Waiting</h1>
<button id="go" onclick="document.querySelector('h1').textContent = 'Clicked'">Go</button>
<input id="name" aria-label="Name">`;

const SPEC = (base: string) => `const { test, expect } = require('../fixture.cjs');
test('assisted', async ({ page }) => {
  await page.goto('${base}/');
  await expect(page.locator('h1')).toHaveText('Clicked', { timeout: 20000 });
  await expect(page.getByLabel('Name')).toHaveValue('hi', { timeout: 20000 });
});
test('alone', async ({ page }) => {
  await page.goto('${base}/');
  await expect(page.locator('h1')).toHaveText('Waiting');
});
`;

const RESULTS_REPORTER = `const fs = require('node:fs');
module.exports = class {
  constructor(options) { this.file = options.outputFile; this.tests = []; }
  onTestEnd(test, result) {
    this.tests.push({ title: test.title, status: result.status, annotations: result.annotations ?? [] });
  }
  onEnd() { fs.writeFileSync(this.file, JSON.stringify(this.tests)); }
};
`;

let server: FakeServer;
let hub: net.Server;
let folder = '';
const heard: RunToHub[] = [];
let socket: net.Socket | null = null;
/** Playwright's id of each test, by title. */
const ids: Record<string, string> = {};
/** What the worker answered, in order. */
const said: Record<string, string> = {};
let tests: Array<{ title: string; status: string; annotations: Array<{ type: string; description?: string }> }> = [];
let output = '';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(read: () => T | undefined, ms = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined && value !== false) return value;
    if (Date.now() - start > ms) throw new Error('timed out');
    await sleep(20);
  }
}

let requests = 0;
async function ask(message: Record<string, unknown> & { what: string }): Promise<{ ok: boolean; message: string }> {
  const request = ++requests;
  socket!.write(`${JSON.stringify({ type: 'request', request, ...message } as HubToRun)}\n`);
  const answer = await waitFor(() => heard.find((m) => m.type === 'answer' && m.request === request));
  return (answer as { value: { ok: boolean; message: string } }).value;
}

const click = (at: { x: number; y: number }) => [
  { type: 'mouse', action: 'move', ...at },
  { type: 'mouse', action: 'click', ...at, button: 'left', clickCount: 1 },
];

/** The editor's side: the lane view on as the worker attaches, then Assist through the test `assisted`. */
async function onMessage(message: RunToHub): Promise<void> {
  if (message.type === 'run-attach') {
    socket!.write(`${JSON.stringify({ type: 'bytes' } as HubToRun)}\n`);
    said.view = (await ask({ what: 'view-lane', on: true })).message;
    return;
  }
  if (message.type === 'test-end' && message.testId === ids.assisted) {
    said.afterEnd = (await ask({ what: 'assist-input', test: message.testId, events: click(GO) })).message;
    return;
  }
  if (message.type !== 'test-begin') return;
  const title = message.title[message.title.length - 1]!;
  ids[title] = message.testId;
  if (title !== 'assisted') return;
  const test = message.testId;
  // Its page shows first: the input goes to the page the lane shows.
  await waitFor(() => heard.some((m) => m.type === 'lane-frame' && m.test === test));
  said.before = (await ask({ what: 'assist-input', test, events: click(GO) })).message;
  said.other = (await ask({ what: 'assist', test: 'id-of-another-test', on: true })).message;
  said.on = (await ask({ what: 'assist', test, on: true })).message;
  said.click = (await ask({ what: 'assist-input', test, events: click(GO) })).message;
  said.type = (
    await ask({ what: 'assist-input', test, events: [...click(FIELD), { type: 'text', text: 'hi' }] })
  ).message;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  fs.writeFileSync(path.join(project, file), text);
}

beforeAll(async () => {
  if (!fs.existsSync(dist)) throw new Error(`${dist} is missing: run \`npm run reporter:build\` before this spec`);
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-run-assist-'));
  const socketPath = path.join(folder, 'channel.sock');
  hub = net.createServer((connection) => {
    socket = connection;
    connection.on('error', () => connection.destroy());
    const hear = (message: RunToHub) => {
      heard.push(message);
      void onMessage(message).catch(() => undefined);
    };
    connection.on(
      'data',
      runChannelReader(
        (line) => {
          const message = parseRunToHub(line);
          if (message) hear(message);
        },
        (header, data) => {
          const record = readRunRecord(header, data);
          if (record) hear({ ...record, data: Buffer.from(data).toString('base64') });
        },
        () => connection.destroy(),
      ),
    );
  });
  await new Promise<void>((resolve) => hub.listen(socketPath, resolve));
  server = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  });
  write('tests/assist.spec.cjs', SPEC(server.url));
  write(
    'fixture.cjs',
    `const { test: base, expect } = require('@playwright/test');
const { extendPiwiFixtures } = require(${JSON.stringify(dist)});
exports.test = extendPiwiFixtures(base);
exports.expect = expect;
`,
  );
  write('results-reporter.cjs', RESULTS_REPORTER);
  write(
    'playwright.config.cjs',
    `const { defineConfig } = require('@playwright/test');
module.exports = defineConfig({
  testDir: './tests',
  outputDir: './test-results',
  timeout: 30000,
  workers: 1,
  reporter: [['./results-reporter.cjs', { outputFile: 'results.json' }]],
  use: { headless: true, viewport: ${JSON.stringify(VIEWPORT)} },
});
`,
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIWI_RUN_CHANNEL: formatRecordChannel({ path: socketPath, token: TOKEN }),
    PIWI_ORIGIN: 'editor',
    PIWI_ORIGIN_REF: REF,
  };
  for (const name of ['PWDEBUG', 'PIWI_DASHBOARD_URL', 'PIWI_EDITOR_SEND', 'PIWI_RECORD_CHANNEL', 'PIWI_PAUSE_AT']) {
    delete env[name];
  }
  withoutCi(env);
  await new Promise<void>((resolve) => {
    execFile(
      process.execPath,
      [requireHere.resolve('@playwright/test/cli'), 'test'],
      { cwd: project, env, timeout: 90_000 },
      (_error, stdout, stderr) => {
        output = `${stdout}\n${stderr}`;
        resolve();
      },
    );
  });
  const results = path.join(project, 'results.json');
  tests = fs.existsSync(results) ? JSON.parse(fs.readFileSync(results, 'utf8')) : [];
  // The answer to the input sent once the test ended comes after the run's last test.
  await waitFor(() => said.afterEnd, 5000).catch(() => undefined);
}, 120_000);

afterAll(async () => {
  fs.rmSync(project, { recursive: true, force: true });
  socket?.destroy();
  await new Promise<void>((resolve) => hub?.close(() => resolve()));
  if (folder) fs.rmSync(folder, { recursive: true, force: true });
  await server?.close();
});

describe('Assist on a running test', () => {
  it('plays the clicks and the text of the person assisting on the page while the test runs', () => {
    expect(
      tests.map((t) => [t.title, t.status]),
      output,
    ).toEqual([
      ['assisted', 'passed'],
      ['alone', 'passed'],
    ]);
    expect(said.view).toBe('The live view is on.');
    expect(said.on).toBe('The test is assisted.');
    expect(said.click).toBe('Played 2 events.');
    expect(said.type).toBe('Played 3 events.');
  });

  it('refuses input before Assist, Assist of a test that does not run, and input once the test ended', () => {
    expect(said.before).toBe('Assist the test first.');
    expect(said.other).toBe('The test went on.');
    expect(said.afterEnd).toMatch(/^(Assist the test first\.|The test went on\.)$/);
  });

  it('marks the assisted attempt alone', () => {
    const [assisted, alone] = tests;
    expect(assisted?.annotations.filter((a) => a.type === ASSISTED_ANNOTATION)).toHaveLength(1);
    expect(alone?.annotations.some((a) => a.type === ASSISTED_ANNOTATION)).toBe(false);
  });
});

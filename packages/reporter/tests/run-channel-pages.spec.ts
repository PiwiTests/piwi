import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatRecordChannel, lineReader } from '@piwitests/core/ide-recorder';
import { parseRunToHub, type HubToRun, type LanePage, type RunToHub } from '@piwitests/core/run-channel';
import { startServer, type FakeServer, withoutCi } from './_helpers.js';

/**
 * The pages of a worker's lane, in a real Playwright run through the built package: a fake editor service on the socket
 * the run names asks the worker's lane, then for its pages (`pins`, none yet), hears them listed as a test opens a
 * second page and navigates it, pins that page, and hears its frames apart from the lane's, each naming its page.
 */

const pkgRoot = path.join(import.meta.dirname, '..');
const dist = path.join(pkgRoot, 'dist', 'index.js');
const project = path.join(pkgRoot, 'tests', `.run-pages-${process.pid}`);
const REF = 'ed-9a9e9a9e';
const TOKEN = 'run-pages-token-0123456789';
const requireHere = createRequire(import.meta.url);
const VIEWPORT = { width: 1000, height: 640 };
const SECOND = { width: 500, height: 400 };
/** How long the test looks at its pages, before and after the second one navigates. */
const LOOK_MS = 1500;

/** A page that paints all the time. */
const ANIMATED = `<!doctype html><meta charset="utf-8"><style>body { margin: 0 }
#spin { position: absolute; left: 100px; top: 100px; width: 80px; height: 80px; background: linear-gradient(red, blue); animation: s 1s linear infinite } @keyframes s { to { transform: rotate(360deg) } }</style><div id="spin"></div>`;

const SPEC = (base: string) => `const { test } = require('../fixture.cjs');
test('two pages', async ({ page, context }) => {
  await page.goto('${base}/main');
  const second = await context.newPage();
  await second.setViewportSize(${JSON.stringify(SECOND)});
  await second.goto('${base}/second?token=hunter2');
  await page.waitForTimeout(${LOOK_MS});
  await second.goto('${base}/third');
  await page.waitForTimeout(${LOOK_MS});
});
`;

const RESULTS_REPORTER = `const fs = require('node:fs');
module.exports = class {
  constructor(options) { this.file = options.outputFile; this.tests = []; }
  onTestEnd(test, result) { this.tests.push({ title: test.title, status: result.status }); }
  onEnd() { fs.writeFileSync(this.file, JSON.stringify(this.tests)); }
};
`;

type LaneFrame = Extract<RunToHub, { type: 'lane-frame'; data: string }>;

let server: FakeServer;
let hub: net.Server;
let folder = '';
let socket: net.Socket | null = null;
const heard: RunToHub[] = [];
/** The page the service pinned, once the lane listed a page it does not show. */
let pinned: string | null = null;
let tests: Array<{ title: string; status: string }> = [];
let output = '';
let requests = 0;

const send = (message: HubToRun) => socket!.write(`${JSON.stringify(message)}\n`);

/** The editor's side: the lane view on and its pages asked from the attach, the first page it does not show pinned. */
function onMessage(message: RunToHub): void {
  if (message.type === 'run-attach') {
    send({ type: 'request', request: ++requests, what: 'view-lane', on: true });
    send({ type: 'pins', pages: [] });
    return;
  }
  if (message.type !== 'lane-pages' || pinned) return;
  const other = message.pages.find((page) => !page.shown);
  if (!other) return;
  pinned = other.page;
  send({ type: 'pins', pages: [pinned] });
}

const lanePages = () =>
  heard.filter((m): m is Extract<RunToHub, { type: 'lane-pages' }> => m.type === 'lane-pages' && m.test !== null);
const laneFrames = () => heard.filter((m): m is LaneFrame => m.type === 'lane-frame' && 'data' in m);

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  fs.writeFileSync(path.join(project, file), text);
}

beforeAll(async () => {
  if (!fs.existsSync(dist)) throw new Error(`${dist} is missing: run \`npm run reporter:build\` before this spec`);
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-run-pages-'));
  const socketPath = path.join(folder, 'channel.sock');
  hub = net.createServer((connection) => {
    socket = connection;
    connection.setEncoding('utf8');
    connection.on('error', () => connection.destroy());
    connection.on(
      'data',
      lineReader(
        (line) => {
          const message = parseRunToHub(line);
          if (!message) return;
          heard.push(message);
          onMessage(message);
        },
        () => connection.destroy(),
      ),
    );
  });
  await new Promise<void>((resolve) => hub.listen(socketPath, resolve));
  server = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(ANIMATED);
  });
  write('tests/pages.spec.cjs', SPEC(server.url));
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
  timeout: 15000,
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
      { cwd: project, env, timeout: 60_000 },
      (_error, stdout, stderr) => {
        output = `${stdout}\n${stderr}`;
        resolve();
      },
    );
  });
  const results = path.join(project, 'results.json');
  tests = fs.existsSync(results) ? JSON.parse(fs.readFileSync(results, 'utf8')) : [];
}, 90_000);

afterAll(async () => {
  fs.rmSync(project, { recursive: true, force: true });
  socket?.destroy();
  await new Promise<void>((resolve) => hub?.close(() => resolve()));
  if (folder) fs.rmSync(folder, { recursive: true, force: true });
  await server?.close();
});

describe('the pages of a worker’s lane', () => {
  it('lets the test pass', () => {
    expect(tests, output).toEqual([{ title: 'two pages', status: 'passed' }]);
  });

  it('lists the lane’s pages as the test opens and navigates them, the page shown marked, credentials hidden', () => {
    const lists = lanePages();
    expect(lists.length, output).toBeGreaterThan(1);
    const both = lists.find((m) => m.pages.length === 2)!;
    const [shown, other] = [both.pages.find((p) => p.shown)!, both.pages.find((p) => !p.shown)!];
    expect(shown).toMatchObject({ url: `${server.url}/main`, ...VIEWPORT });
    expect(other.page).toBe(pinned);
    const urls = lists.flatMap((m) => m.pages.filter((p: LanePage) => p.page === other.page).map((p) => p.url));
    expect(urls.some((url) => url.endsWith('/third'))).toBe(true);
    expect(JSON.stringify(lists)).not.toContain('hunter2');
  });

  it('sends the pinned page’s frames apart from the lane’s, each naming its page', () => {
    const frames = laneFrames();
    const ofPin = frames.filter((m) => m.pinned);
    const ofLane = frames.filter((m) => !m.pinned);
    expect(ofPin.length, output).toBeGreaterThan(0);
    expect(ofLane.length).toBeGreaterThan(0);
    for (const frame of ofPin) expect(frame).toMatchObject({ page: pinned, ...SECOND });
    const shown = lanePages()
      .find((m) => m.pages.length === 2)!
      .pages.find((p) => p.shown)!.page;
    for (const frame of ofLane) expect(frame).toMatchObject({ page: shown, ...VIEWPORT });
  });
});

// The run window: serves the viewer and the sample app, starts runs of the suite, and relays between them.
//
//   node apps/run-window-poc/start.mjs [--headed] [--workers 3] [--fps 15] [--port 7600] [--no-window]
//
//   viewer   -> here    : run, stop                       (JSON)
//   viewer   -> worker  : input, popout                   (JSON, routed by lane)
//   reporter -> viewers : each attempt's begin and end, the call each test is in (JSON)
//   worker   -> viewers : frames (binary: u32 header length, JSON header, JPEG), stream start and end (JSON)
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';

const here = fileURLToPath(new URL('.', import.meta.url));
const { values: options } = parseArgs({
  options: {
    headed: { type: 'boolean', default: false },
    workers: { type: 'string', default: '3' },
    fps: { type: 'string', default: '15' },
    quality: { type: 'string', default: '85' },
    port: { type: 'string', default: '7600' },
    'no-window': { type: 'boolean', default: false },
  },
});
const port = Number(options.port);
/** What the window's Settings change: the workers and headed mode from the next run, the frames at once. */
const settings = readSettings({
  workers: options.workers,
  headed: options.headed,
  fps: options.fps,
  quality: options.quality,
  still: true,
  scrollbars: true,
});
const origin = `http://127.0.0.1:${port}`;
// Workers and the reporter name it; a page of another origin cannot read it, nor open the viewer's socket.
const token = randomBytes(16).toString('hex');
const playwrightCli = createRequire(import.meta.url).resolve('@playwright/test/cli');
const config = join(here, 'poc.config.mjs');

const FILES = {
  '/': ['viewer/index.html', 'text/html'],
  '/viewer.js': ['viewer/viewer.js', 'text/javascript'],
  '/viewer.css': ['viewer/viewer.css', 'text/css'],
  '/sample/app.html': ['sample/app.html', 'text/html'],
};

const viewers = new Set();
const workers = new Map();
const state = { tests: [], listError: null, run: null };

function toViewers(data, binary = false) {
  for (const viewer of viewers) if (viewer.readyState === viewer.OPEN) viewer.send(data, { binary });
}
const tell = (message) => toViewers(JSON.stringify(message));

const server = http.createServer((req, res) => {
  const file = FILES[new URL(req.url, origin).pathname];
  if (!file) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': `${file[1]}; charset=utf-8`, 'cache-control': 'no-store' });
  res.end(readFileSync(join(here, file[0])));
});

const sockets = new WebSocketServer({ server });
sockets.on('connection', (socket, req) => {
  const url = new URL(req.url, origin);
  const role = url.searchParams.get('role');
  if (role === 'viewer') {
    if (req.headers.origin !== origin) return socket.close(1008, 'origin');
    viewers.add(socket);
    socket.send(
      JSON.stringify({
        type: 'hello',
        settings,
        tests: state.tests,
        listError: state.listError,
        run: state.run?.shown ?? null,
      }),
    );
    socket.on('message', (raw) => onViewerMessage(JSON.parse(String(raw))));
    socket.on('close', () => viewers.delete(socket));
    return;
  }
  if (url.searchParams.get('token') !== token) return socket.close(1008, 'token');
  if (role === 'worker') {
    const lane = Number(url.searchParams.get('lane'));
    workers.set(lane, socket);
    socket.send(JSON.stringify(liveSettings()));
    socket.on('message', (raw, binary) => toViewers(binary ? raw : String(raw), binary));
    socket.on('close', () => workers.get(lane) === socket && workers.delete(lane));
  } else if (role === 'reporter') {
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      state.run?.shown.events.push(message);
      tell(message);
    });
  }
});

/** The settings a running worker takes at once. */
function liveSettings() {
  return { type: 'settings', fps: settings.fps, quality: settings.quality, still: settings.still };
}

/** Settings in their ranges, from the command line or the window. */
function readSettings(given) {
  const whole = (value, min, max) => Math.min(Math.max(Math.round(Number(value)) || min, min), max);
  return {
    workers: whole(given.workers, 1, 16),
    headed: given.headed === true,
    fps: whole(given.fps, 1, 30),
    quality: whole(given.quality, 10, 100),
    still: given.still !== false,
    scrollbars: given.scrollbars !== false,
  };
}

function onViewerMessage(message) {
  if (message.type === 'run') void startRun(message.ids ?? null);
  else if (message.type === 'stop') stopRun();
  else if (message.type === 'input' || message.type === 'popout')
    workers.get(message.lane)?.send(JSON.stringify(message));
  else if (message.type === 'settings') {
    Object.assign(settings, readSettings({ ...settings, ...message.settings }));
    tell({ type: 'settings', settings });
    const live = JSON.stringify(liveSettings());
    for (const worker of workers.values()) if (worker.readyState === worker.OPEN) worker.send(live);
  }
}

/** Runs Playwright with the run window's variables, Playwright's own output going to this terminal. */
function playwright(args, { capture = false } = {}) {
  return spawn(process.execPath, [playwrightCli, 'test', '-c', config, ...args], {
    cwd: here,
    env: {
      ...process.env,
      POC_HOST: `ws://127.0.0.1:${port}`,
      POC_TOKEN: token,
      POC_PORT: String(port),
      POC_FPS: String(settings.fps),
      POC_QUALITY: String(settings.quality),
      POC_HEADED: settings.headed ? '1' : '0',
      POC_SCROLLBARS: settings.scrollbars ? '1' : '0',
    },
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : ['ignore', 'inherit', 'inherit'],
  });
}

/** The suite's tests, as `--list` reads them: each with what `--test-list` takes to run it alone. */
async function listTests() {
  const child = playwright(['--list', '--reporter=json'], { capture: true });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  await new Promise((resolve) => child.on('close', resolve));
  try {
    const report = JSON.parse(out);
    const tests = [];
    const walk = (suite, path) => {
      for (const spec of suite.specs ?? [])
        tests.push({ id: spec.id, title: spec.title, file: spec.file, line: spec.line, path: [...path, spec.title] });
      for (const child of suite.suites ?? []) walk(child, child.title ? [...path, child.title] : path);
    };
    for (const file of report.suites ?? []) walk(file, [file.title]);
    state.tests = tests;
    state.listError = report.errors?.[0]?.message ?? null;
  } catch {
    state.listError = 'Playwright did not list the tests: see the terminal.';
  }
  tell({ type: 'list', tests: state.tests, listError: state.listError });
}

async function startRun(ids) {
  if (state.run) return;
  const args = ['--workers', String(settings.workers), '--reporter', `list,${join(here, 'reporter.mjs')}`];
  let listDir = null;
  if (ids?.length) {
    const lines = state.tests.filter((test) => ids.includes(test.id)).map((test) => test.path.join(' › '));
    listDir = mkdtempSync(join(tmpdir(), 'run-window-'));
    writeFileSync(join(listDir, 'tests.txt'), `${lines.join('\n')}\n`);
    args.push('--test-list', join(listDir, 'tests.txt'));
  }
  const child = playwright(args);
  const shown = { startedAt: Date.now(), ids, events: [], settings: { ...settings } };
  state.run = { child, shown };
  tell({ type: 'run-start', run: shown });
  child.on('close', (code) => {
    if (listDir) rmSync(listDir, { recursive: true, force: true });
    state.run = null;
    tell({ type: 'run-end', code, at: Date.now() });
  });
}

function stopRun() {
  const child = state.run?.child;
  if (!child) return;
  // Windows has no SIGINT for a child: end the runner and its workers' browsers together.
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGINT');
}

/** The viewer as an app window of Playwright's Chromium; null where it cannot open one. */
async function openWindow() {
  try {
    const { chromium } = await import('playwright');
    const profile = mkdtempSync(join(tmpdir(), 'run-window-profile-'));
    const context = await chromium.launchPersistentContext(profile, {
      headless: false,
      viewport: null,
      args: [`--app=${origin}/`, '--window-size=1500,950', '--window-position=40,40'],
    });
    context.on('close', () => {
      rmSync(profile, { recursive: true, force: true });
      shutDown();
    });
    return context;
  } catch (error) {
    console.log(`Could not open the window (${error.message.split('\n')[0]}): open ${origin}/ in a browser.`);
    return null;
  }
}

let window = null;
let closing = false;
function shutDown() {
  if (closing) return;
  closing = true;
  stopRun();
  void window?.close().catch(() => {});
  sockets.close();
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutDown);

server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${port} is in use: pass --port <another>.` : error.message);
  process.exit(1);
});
server.listen(port, '127.0.0.1', async () => {
  console.log(
    `Run window on ${origin}/  (${settings.headed ? 'headed' : 'headless'}, ${settings.workers} workers, ${settings.fps} fps, quality ${settings.quality}: change them in the window's Settings)`,
  );
  await listTests();
  if (!options['no-window']) window = await openWindow();
});

// The run window: serves the viewer and the sample app, starts runs of a suite (the sample, or yours with --config),
// and shows each worker's page from the run window's side: through the DevTools port its Chromium serves, or for its
// Firefox through the worker, which relays its pages.
//
//   node apps/run-window-poc/start.mjs [--config <playwright config> | --example firefox|multipage|all] [--headed]
//     [--workers 3] [--fps 15] [--port 7600]
//
//   viewer   -> here    : run, stop, settings; input, show (a page in the tile), popout for a lane; watch (JSON)
//   worker   -> here    : POST /lane, the DevTools port of the lane's Chromium; for its Firefox, a socket that relays
//                         its pages (worker-pages.mjs: pages and frames here, which pages to stream and input there)
//   reporter -> viewers : each attempt's begin and end, the call each test is in (JSON)
//   here     -> viewers : frames (binary: u32 header length, JSON header, image), pages, lists, menus, cursor (JSON)
//
// A viewer is the run window, which shows the page each lane's tile shows, or a page window (viewer/page.html), which
// watches one page of a lane: it gets that page's frames alone.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';
import { relayLane, watchLane } from './lanes.mjs';
import { laneUsage, memoryOf, MEMORY_MEASURE } from './usage.mjs';
import { iconSvg } from './viewer/icon.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const { values: options } = parseArgs({
  options: {
    config: { type: 'string' },
    example: { type: 'string' },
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
/** The suite's config, and its own Playwright: the one its config and tests import. */
/** The example suites, by name: `--example firefox` runs examples/firefox.config.mjs. */
const examples = readdirSync(join(here, 'examples')).flatMap((file) => /^(.+)\.config\.mjs$/.exec(file)?.[1] ?? []);
if (options.example && !examples.includes(options.example)) {
  console.error(`No example named ${options.example}: try ${examples.join(', ')}.`);
  process.exit(1);
}
const config = options.config
  ? resolve(options.config)
  : join(here, options.example ? `examples/${options.example}.config.mjs` : 'poc.config.mjs');
/** The suite as the window names it. */
const suite = options.config ? basename(config) : options.example ? `${options.example} example` : 'sample suite';
const playwrightCli = suitePlaywright();

const FILES = {
  '/': ['viewer/index.html', 'text/html'],
  '/viewer.js': ['viewer/viewer.js', 'text/javascript'],
  '/viewer.css': ['viewer/viewer.css', 'text/css'],
  '/screen.js': ['viewer/screen.js', 'text/javascript'],
  '/screen.css': ['viewer/screen.css', 'text/css'],
  '/page': ['viewer/page.html', 'text/html'],
  '/page.js': ['viewer/page.js', 'text/javascript'],
  '/page.css': ['viewer/page.css', 'text/css'],
  '/icon.js': ['viewer/icon.js', 'text/javascript'],
};

const viewers = new Set();
const lanes = new Map();
/** Each lane's usage of the machine (see usage.mjs). */
const usage = new Map();
const state = { tests: [], listError: null, run: null };
/** The run window's side of the lanes (see lanes.mjs). */
const host = {
  settings,
  headed: settings.headed,
  popped: new Map(),
  laneTests: new Map(),
  testOf: (lane) => host.laneTests.get(lane) ?? null,
  watched: (lane) => [...viewers].flatMap((viewer) => (viewer.watch?.lane === lane ? [viewer.watch.target] : [])),
  toViewers,
};

/** A viewer with this much waiting to go skips frames: it gets the latest of each page once it catches up. */
const MAX_BUFFERED = 4 * 1024 * 1024;

/**
 * Sends to each viewer. A page's frame (`page`: its lane, its target and whether the lane's tile shows it) goes to the
 * viewers that show that page, and is one a viewer that is behind can skip: the latest it skipped of each page goes
 * once it has caught up, so it never keeps an older frame than the page shows.
 */
function toViewers(data, { binary = false, page = null } = {}) {
  const latest = page && `${page.lane}:${page.target}`;
  for (const viewer of viewers) {
    if (viewer.readyState !== viewer.OPEN || (page && !shows(viewer, page))) continue;
    if (latest && viewer.bufferedAmount > MAX_BUFFERED) {
      viewer.held.set(latest, data);
      continue;
    }
    if (latest) viewer.held.delete(latest);
    viewer.send(data, { binary }, () => sendHeld(viewer));
  }
}

/**
 * Whether a viewer shows a page: the run window, the page each lane's tile shows; a page window, the page it watches,
 * or the one its lane's tile shows once that page has closed (`target` null).
 */
function shows(viewer, { lane, target, shown }) {
  if (!viewer.watch) return shown;
  return viewer.watch.lane === lane && (viewer.watch.target ? viewer.watch.target === target : shown);
}

/** The frames a viewer skipped while it was behind, each the latest of its page, as soon as it has room for them. */
function sendHeld(viewer) {
  for (const [key, data] of viewer.held) {
    if (viewer.readyState !== viewer.OPEN || viewer.bufferedAmount > MAX_BUFFERED) return;
    viewer.held.delete(key);
    viewer.send(data, { binary: true }, () => sendHeld(viewer));
  }
}
const tell = (message) => toViewers(JSON.stringify(message));

const server = http.createServer((req, res) => {
  const url = new URL(req.url, origin);
  // A worker names the DevTools port of its lane's Chromium: the run window shows that browser's pages from now on.
  if (req.method === 'POST' && url.pathname === '/lane') {
    const lane = Number(url.searchParams.get('lane'));
    const port = Number(url.searchParams.get('port'));
    if (url.searchParams.get('token') !== token || !Number.isInteger(lane) || !Number.isInteger(port))
      return void res.writeHead(403).end();
    lanes.get(lane)?.close();
    if (state.run) lanes.set(lane, watchLane(lane, port, host));
    if (state.run) usage.set(lane, laneUsage());
    return void res.writeHead(204).end();
  }
  // A worker's own CPU, in microseconds: its browser's comes from the browser.
  if (req.method === 'POST' && url.pathname === '/usage') {
    if (url.searchParams.get('token') !== token) return void res.writeHead(403).end();
    const lane = Number(url.searchParams.get('lane'));
    const pid = Number(url.searchParams.get('pid'));
    usage.get(lane)?.report(pid, Number(url.searchParams.get('cpu')), Date.now());
    return void res.writeHead(204).end();
  }
  // Each window's icon, from the source the run window draws its own from.
  const icon = /^\/icon-(run|page)\.svg$/.exec(url.pathname);
  if (icon) return void res.writeHead(200, { 'content-type': 'image/svg+xml' }).end(iconSvg(icon[1]));
  // The sample app's pages, each `sample/<name>.html`.
  const page = /^\/sample\/[\w-]+\.html$/.test(url.pathname) && url.pathname.slice(1);
  const file = FILES[url.pathname] ?? (page && existsSync(join(here, page)) ? [page, 'text/html'] : null);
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
    socket.held = new Map();
    // A page window names the lane and page it watches; the run window, none.
    const lane = url.searchParams.get('lane');
    socket.watch = lane === null ? null : { lane: Number(lane), target: url.searchParams.get('target') || null };
    viewers.add(socket);
    socket.send(
      JSON.stringify({
        type: 'hello',
        suite,
        memoryMeasure: MEMORY_MEASURE,
        settings,
        tests: state.tests,
        listError: state.listError,
        run: state.run?.shown ?? null,
        pages: [...lanes.values()].map((lane) => lane.pages()),
      }),
    );
    // Every page's last frame, to the new viewer among the others.
    for (const lane of lanes.values()) void lane.rewatch();
    socket.on('message', (raw) => onViewerMessage(socket, JSON.parse(String(raw))));
    socket.on('close', () => {
      viewers.delete(socket);
      if (socket.watch) void lanes.get(socket.watch.lane)?.rewatch();
    });
    return;
  }
  if (url.searchParams.get('token') !== token) return socket.close(1008, 'token');
  if (role === 'worker') {
    // A worker whose browser the run window cannot reach relays its pages: its lane shows them from now on.
    const lane = Number(url.searchParams.get('lane'));
    socket.once('message', (raw) => {
      const hello = JSON.parse(String(raw));
      if (!state.run || hello.type !== 'hello' || !Number.isInteger(lane)) return socket.close();
      lanes.get(lane)?.close();
      lanes.set(lane, relayLane(lane, socket, host, hello));
    });
    return;
  }
  if (role === 'reporter') {
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'begin') host.laneTests.set(message.lane, message.id);
      state.run?.shown.events.push(message);
      tell(message);
    });
  }
});

/**
 * Each second of a run, every lane's CPU and memory to the viewers: its browser's processes as the browser lists them,
 * its worker's process as the worker reports it, and the memory of each from the system in one go.
 */
async function sampleUsage() {
  const sampled = [...usage.entries()];
  const processes = await Promise.all(
    sampled.map(async ([lane, laneUsage]) => laneUsage.processes(await lanes.get(lane)?.processes())),
  );
  const pids = sampled.flatMap(([, lane], index) => [
    ...(lane.pid ? [lane.pid] : []),
    ...(processes[index] ?? []).map((process) => process.id),
  ]);
  const memory = await memoryOf(pids);
  const at = Date.now();
  sampled.forEach(([lane, laneUsage], index) => {
    if (usage.get(lane) === laneUsage)
      tell({ type: 'usage', lane, usage: laneUsage.sample(processes[index], memory, at) });
  });
}
let sampling = false;
setInterval(() => {
  if (sampling || !usage.size) return;
  sampling = true;
  void sampleUsage()
    .catch((error) => console.error('Measuring the workers failed:', error))
    .finally(() => (sampling = false));
}, 1000).unref();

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

function onViewerMessage(socket, message) {
  if (message.type === 'run') void startRun(message.ids ?? null);
  else if (message.type === 'stop') stopRun();
  else if (message.type === 'input' || message.type === 'show') lanes.get(message.lane)?.handle(message);
  else if (message.type === 'watch') {
    // A page window watches one page of a lane, or (target null) the one the lane's tile shows.
    const before = socket.watch?.lane;
    socket.watch = { lane: Number(message.lane), target: message.target ? String(message.target) : null };
    if (before !== undefined && before !== socket.watch.lane) void lanes.get(before)?.rewatch();
    void lanes.get(socket.watch.lane)?.rewatch();
  } else if (message.type === 'popout') {
    // Where the person put the lane's window: the next worker's windows in that lane open there too.
    if (message.back) host.popped.delete(message.lane);
    else host.popped.set(message.lane, message.bounds);
    lanes.get(message.lane)?.handle(message);
  } else if (message.type === 'settings') {
    const quality = settings.quality;
    Object.assign(settings, readSettings({ ...settings, ...message.settings }));
    tell({ type: 'settings', settings });
    for (const lane of lanes.values()) lane.applySettings(settings.quality !== quality);
  }
}

/** The `@playwright/test` command line the suite's config resolves, else the run window's. */
function suitePlaywright() {
  for (const from of [config, fileURLToPath(import.meta.url)]) {
    try {
      return join(dirname(createRequire(from).resolve('@playwright/test/package.json')), 'cli.js');
    } catch {
      // Not installed where the config is: the run window's own Playwright runs it.
    }
  }
  throw new Error('No @playwright/test found');
}

/**
 * Runs the suite's Playwright on the run window's copy of its config, Playwright's own output going to this terminal.
 * The copy goes beside the config, so that its paths resolve as they do for it, and is removed when the command ends.
 */
function runPlaywright(args, { env = {}, quiet = false } = {}) {
  const dir = dirname(config);
  const wrapper = join(dir, `.run-window-${port}-${randomBytes(3).toString('hex')}.config.mjs`);
  writeFileSync(
    wrapper,
    [
      `// The run window's copy of ${basename(config)} for one Playwright command, removed when it ends.`,
      `import loaded from ${JSON.stringify(`./${basename(config)}`)};`,
      `import { wrapConfig } from ${JSON.stringify(pathToFileURL(join(here, 'run-config.mjs')).href)};`,
      '',
      'export default await wrapConfig(loaded);',
      '',
    ].join('\n'),
  );
  wrappers.add(wrapper);
  const child = spawn(process.execPath, [playwrightCli, 'test', '-c', wrapper, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      POC_HOST: `ws://127.0.0.1:${port}`,
      POC_TOKEN: token,
      POC_PORT: String(port),
      POC_HEADED: settings.headed ? '1' : '0',
      POC_SCROLLBARS: settings.scrollbars ? '1' : '0',
      // The HTML report would wait on its own server at the end of the run.
      PLAYWRIGHT_HTML_OPEN: 'never',
      ...env,
    },
    stdio: ['ignore', quiet ? 'ignore' : 'inherit', 'inherit'],
  });
  child.on('close', () => {
    rmSync(wrapper, { force: true });
    wrappers.delete(wrapper);
  });
  return child;
}
const wrappers = new Set();
process.on('exit', () => wrappers.forEach((wrapper) => rmSync(wrapper, { force: true })));

/** The suite's tests, as `--list` reads them: each with the `--test-list` line that runs it alone. */
async function listTests() {
  const dir = mkdtempSync(join(tmpdir(), 'run-window-'));
  const file = join(dir, 'tests.json');
  const child = runPlaywright(['--list', '--reporter', join(here, 'reporter.mjs')], {
    env: { POC_LIST_FILE: file },
    quiet: true,
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  try {
    state.tests = JSON.parse(readFileSync(file, 'utf8'));
    state.listError = null;
  } catch {
    state.listError = `Playwright did not list the tests (exit code ${code}): see the terminal.`;
  }
  rmSync(dir, { recursive: true, force: true });
  tell({ type: 'list', tests: state.tests, listError: state.listError });
}

async function startRun(ids) {
  if (state.run) return;
  const args = ['--workers', String(settings.workers)];
  let listDir = null;
  if (ids?.length) {
    const lines = state.tests.filter((test) => ids.includes(test.id)).map((test) => test.testList);
    listDir = mkdtempSync(join(tmpdir(), 'run-window-'));
    writeFileSync(join(listDir, 'tests.txt'), `${lines.join('\n')}\n`);
    args.push('--test-list', join(listDir, 'tests.txt'));
  }
  host.headed = settings.headed;
  host.laneTests.clear();
  const shown = { startedAt: Date.now(), ids, events: [], settings: { ...settings } };
  state.run = { child: null, shown };
  const child = (state.run.child = runPlaywright(args));
  tell({ type: 'run-start', run: shown });
  child.on('close', (code) => {
    if (listDir) rmSync(listDir, { recursive: true, force: true });
    for (const lane of lanes.values()) lane.close();
    lanes.clear();
    usage.clear();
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
    // Chromium offers to translate a page in another language than its own: never in the run window.
    mkdirSync(join(profile, 'Default'));
    writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify({ translate: { enabled: false } }));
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
    `Run window on ${origin}/ for ${options.config ? config : `the ${suite}`}  (${settings.headed ? 'headed' : 'headless'}, ${settings.workers} workers, ${settings.fps} fps, quality ${settings.quality}: change them in the window's Settings)`,
  );
  await listTests();
  if (!options['no-window']) window = await openWindow();
});

import { test, expect, type APIRequestContext } from './fixtures';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import { join, resolve } from 'node:path';
import { formatRecordChannel, lineReader } from '@piwitests/core/ide-recorder';
import {
  LIVE_FRAME_TYPE,
  encodeLiveMessage,
  liveResourceHeader,
  liveSnapshotHeader,
  liveSnapshotRefusalHeader,
  liveThumbHeader,
  type LiveStop,
} from '@piwitests/core/live-view';
import type { LiveSnapshot } from '@piwitests/core/live-inspect';
import { liveTraceLinesHeader } from '@piwitests/core/live-trace';
import { parseRunToHub, type RunToHub } from '@piwitests/core/run-channel';
import { detectCi } from '../../../packages/reporter/src/internal/support/ci';
import { PROJECT } from '#shared/test-project-names';
import { resolveE2ETarget } from './desktop-target';
import { waitForHydration } from './utils';
import { holdWorkerStream } from './utils/live-view';

/**
 * The run page's live view against this server. A real CI run through the built reporter, in a project with the live
 * view on, shows **Watch** beside its running test; Watch shows the test's page, with the call each image was taken
 * at. In a project with the live view off, and for a run outside CI nobody shared, the run's workers send this server
 * nothing; a run outside CI its editor shares (Share live, played by this spec on the run channel) shows Watch, and
 * its view ends, saying why, as the sharing stops. A worker of the run's live view, played by this spec, shows
 * where it stopped on the row of the test it stopped, at its call, and Watch on the test it runs alone; both leave every row
 * as the project turns the live view off. **Watch all** shows a tile of each worker on one watch, and a click shows one
 * in full on it, each worker hearing what the page asks of its images; a worker that says no lane stays in full view on
 * the test it runs. The lane panel asks a worker for the layers it shows, and shows the page's events, its text,
 * masked and searchable, and the test's filmstrip, one image a call, as the worker posts them. Inspect asks the worker
 * for its page's snapshots and shows the page at the latest call, rendered by the instance with its stylesheet and
 * without its script, follows each new call until the reader chooses an older one, and picks a locator on it; it
 * starts afresh with each next test of the lane, saying why that test sends no page when the worker says so.
 */

const target = resolveE2ETarget();
/** The Tests toolbar's status while it says the run is not shared live. */
const NOT_SHARED = '[data-testid="live-view-readiness"][data-state="unshared"]';
const reporter = resolve(process.cwd(), '..', '..', 'packages', 'reporter', 'dist', 'index.js');
const playwrightCli = createRequire(import.meta.url).resolve('@playwright/test/cli');

/** A slow page: a spinner that never stops, a heading the test clicks, and a Pay button that stays disabled. */
const SLOW_PAGE = `<style>body { font: 16px sans-serif; padding: 24px } #spin { width: 96px; height: 96px; border: 12px solid #ddd; border-top-color: #7c3aed; border-radius: 50%; animation: s 1s linear infinite } @keyframes s { to { transform: rotate(360deg) } }</style><h1>Checkout</h1><p>Paying…</p><div id="spin"></div><button disabled>Pay</button>`;

/**
 * The suite the run executes: a test that waits on its slow page until told, trying meanwhile to click its disabled
 * Pay button, so the live view's call log says why the click waits.
 */
const SPEC = (folder: string) => `const fs = require('node:fs');
const { test, expect } = require('./fixture.cjs');
test('pays on a slow page', async ({ page }) => {
  await page.setContent(${JSON.stringify(SLOW_PAGE)});
  await page.getByRole('heading', { name: 'Checkout' }).click();
  const released = () => fs.existsSync(${JSON.stringify(join(folder, 'watched'))});
  const until = Date.now() + 90000;
  while (!released() && Date.now() < until) {
    await page.getByRole('button', { name: 'Pay' }).click({ timeout: 2500 }).catch(() => {});
  }
  expect(released()).toBe(true);
});
`;

interface Run {
  folder: string;
  child: ChildProcess;
  exited: Promise<number | null>;
  output: () => string;
  /** Let the test go on, past its slow page. */
  release: () => void;
}

/**
 * A test that fails on its first attempt and passes on its retry, each attempt waiting on its slow page until its file
 * (`attempt-0`, `attempt-1`) is written.
 */
const RETRY_SPEC = (folder: string) => `const fs = require('node:fs');
const { test, expect } = require('./fixture.cjs');
test('pays on its second try', async ({ page }, testInfo) => {
  await page.setContent(${JSON.stringify(SLOW_PAGE)});
  const released = () => fs.existsSync(require('node:path').join(${JSON.stringify(folder)}, 'attempt-' + testInfo.retry));
  const until = Date.now() + 90000;
  while (!released() && Date.now() < until) {
    await page.getByRole('button', { name: 'Pay' }).click({ timeout: 2500 }).catch(() => {});
  }
  expect(released()).toBe(true);
  expect(testInfo.retry, 'the first attempt fails').toBe(1);
});
`;

/**
 * Start a suite (`SPEC` unless `options.spec` names another, retried `options.retries` times) as a project's run
 * against this server, in a CI job or outside one, `extra` in its environment.
 */
async function startRun(
  projectName: string,
  ci: boolean,
  extra: NodeJS.ProcessEnv = {},
  options: { spec?: (folder: string) => string; retries?: number; project?: string } = {},
): Promise<Run> {
  fs.mkdirSync(join(process.cwd(), '.test-temp'), { recursive: true });
  const folder = fs.mkdtempSync(join(process.cwd(), '.test-temp', 'live-view-'));
  fs.writeFileSync(join(folder, 'live.spec.cjs'), (options.spec ?? SPEC)(folder));
  fs.writeFileSync(
    join(folder, 'fixture.cjs'),
    `const { test: base, expect } = require('@playwright/test');
const { extendPiwiFixtures } = require(${JSON.stringify(reporter)});
exports.test = extendPiwiFixtures(base);
exports.expect = expect;
`,
  );
  fs.writeFileSync(
    join(folder, 'playwright.config.cjs'),
    `const { defineConfig } = require('@playwright/test');
const { wrapConfig } = require(${JSON.stringify(reporter)});
module.exports = wrapConfig(defineConfig({
  testDir: '.',
  outputDir: './test-results',
  timeout: 120000,
  workers: 1,
  retries: ${options.retries ?? 0},
  reporter: 'line',
  use: { headless: true, viewport: { width: 1000, height: 625 } },${options.project ? `\n  projects: [{ name: ${JSON.stringify(options.project)}, use: { browserName: 'chromium' } }],` : ''}
}), { serverUrl: ${JSON.stringify(target.baseUrl)}, projectName: ${JSON.stringify(projectName)}, uploadTraces: false, uploadReport: false });
`,
  );
  // The run reports where the config says; it is a CI run, or no variable a CI provider sets is left.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    'PWDEBUG',
    'PIWI_DASHBOARD_URL',
    'PIWI_API_KEY',
    'PIWI_PROJECT_NAME',
    'PIWI_LIVE_VIEW',
    'PIWI_DESKTOP_APP',
    'PIWI_DESKTOP_CONFIG',
  ]) {
    delete env[name];
  }
  for (const name of Object.keys(env)) if (detectCi({ [name]: env[name] })) delete env[name];
  if (ci) env.CI = 'true';
  Object.assign(env, extra);
  let output = '';
  const child = spawn(process.execPath, [playwrightCli, 'test'], { cwd: folder, env });
  child.stdout?.on('data', (chunk) => (output += String(chunk)));
  child.stderr?.on('data', (chunk) => (output += String(chunk)));
  const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
  return {
    folder,
    child,
    exited,
    output: () => output,
    release: () => fs.writeFileSync(join(folder, 'watched'), ''),
  };
}

/** End a run: its Playwright stops, 10 s at most, before its folder goes, a write still finishing tried again. */
async function endRun(run: Run): Promise<void> {
  if (run.child.exitCode === null) {
    run.child.kill();
    await Promise.race([run.exited, new Promise((done) => setTimeout(done, 10_000))]);
  }
  fs.rmSync(run.folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** The id of a project, made by reporting an empty run when it does not exist yet. */
async function projectId(request: APIRequestContext, name: string): Promise<number> {
  const submitted = await request.post('/api/test-runs/submit', {
    data: {
      projectName: name,
      status: 'passed',
      startTime: new Date().toISOString(),
      duration: 1,
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      testCases: [],
    },
  });
  expect(submitted.ok()).toBeTruthy();
  const { runId } = (await submitted.json()) as { runId: number };
  const run = (await (await request.get(`/api/test-runs/${runId}`)).json()) as { projectId: number };
  return run.projectId;
}

/** The run of the project that is live now. */
async function liveRunId(request: APIRequestContext, project: number, after: number): Promise<number> {
  let id = 0;
  await expect
    .poll(
      async () => {
        const latest = (await (await request.get(`/api/projects/${project}/latest-run`)).json()) as {
          id: number;
          status: string;
        } | null;
        id = latest && latest.id > after && latest.status === 'running' ? latest.id : 0;
        return id;
      },
      { timeout: 60_000 },
    )
    .toBeGreaterThan(0);
  return id;
}

async function latestRunId(request: APIRequestContext, project: number): Promise<number> {
  return ((await (await request.get(`/api/projects/${project}/latest-run`)).json()) as { id: number }).id;
}

type Workers = {
  enabled: boolean;
  workers: Array<{ worker: number; paused?: unknown }>;
  viewers: number;
  received: Record<string, number>;
};

async function liveWorkers(request: APIRequestContext, runId: number): Promise<Workers> {
  return (await (await request.get(`/api/test-runs/${runId}/live-view/workers`)).json()) as Workers;
}

/**
 * A live run in the project with the live view on, its workers played by this spec: worker `i` runs `tests[i]`, in lane
 * `i` when the test says so, its row begun when it says so, and holds its stream, sending `shots[i]` twice a second
 * in JSON, as a reporter that predates live messages does. `key` is the run's live view key, for what else they post.
 */
async function playWorkers(
  request: APIRequestContext,
  tests: Array<{ title: string; lane: boolean; row: boolean }>,
  shot: Buffer,
): Promise<{
  runId: number;
  key: string;
  /** The run's stream token, for the events its reporter posts. */
  streamToken: string;
  workers: Array<ReturnType<typeof holdWorkerStream>>;
  shots: Buffer[];
  /** The workers send no frame from now on, as a test with no page, once the frames on their way came. */
  stopFrames: () => Promise<void>;
  /** The worker's lane goes on with its next test, `title`: its frames name it, sent again if they stopped. */
  nextTest: (worker: number, title: string) => void;
  end: () => Promise<void>;
}> {
  const project = await projectId(request, PROJECT.LIVE_VIEW_ON);
  expect((await request.patch(`/api/projects/${project}`, { data: { liveView: true } })).ok()).toBeTruthy();
  const setup = await request.post('/api/test-runs/setup', {
    data: { projectName: PROJECT.LIVE_VIEW_ON, startTime: new Date().toISOString(), liveView: true },
  });
  expect(setup.ok()).toBeTruthy();
  const { runId, setupToken, liveView } = (await setup.json()) as {
    runId: number;
    setupToken: string;
    liveView: { key: string };
  };
  const begun = await request.post(`/api/test-runs/${runId}/begin`, { data: { setupToken, totalTests: tests.length } });
  const { streamToken } = (await begun.json()) as { streamToken: string };
  const now = Date.now();
  await request.post(`/api/test-runs/${runId}/events`, {
    data: {
      streamToken,
      testCases: tests.flatMap(({ title, lane, row }, worker) =>
        row
          ? [
              {
                type: 'begin',
                title,
                location: `tests/live.spec.ts:${worker * 5 + 3}:1`,
                workerIndex: worker,
                ...(lane ? { parallelIndex: worker } : {}),
                startedAt: now - 1000,
              },
            ]
          : [],
      ),
    },
  });
  const workers = tests.map(({ lane }, worker) =>
    holdWorkerStream(target.baseUrl, runId, liveView.key, lane ? { worker, slot: worker } : { worker }),
  );
  const shots = tests.map(() => shot);
  const send = () =>
    Promise.all(
      tests.map(({ title, lane }, worker) =>
        request.post(`/api/test-runs/${runId}/live-view`, {
          headers: { Authorization: `Bearer ${liveView.key}` },
          data: {
            type: 'frame',
            shard: null,
            worker,
            ...(lane ? { slot: worker } : {}),
            data: shots[worker]!.toString('base64'),
            call: { title: 'Click', file: 'tests/live.spec.ts', line: worker * 5 + 4 },
            test: title,
          },
        }),
      ),
    );
  let sent: Promise<unknown> = Promise.resolve();
  const sendEvery = () => setInterval(() => void (sent = send().catch(() => undefined)), 500);
  let sending: ReturnType<typeof setInterval> | null = sendEvery();
  return {
    runId,
    key: liveView.key,
    streamToken,
    workers,
    shots,
    stopFrames: async () => {
      if (sending) clearInterval(sending);
      sending = null;
      await sent;
    },
    nextTest: (worker, title) => {
      tests[worker] = { ...tests[worker]!, title };
      sending ??= sendEvery();
    },
    end: async () => {
      if (sending) clearInterval(sending);
      sending = null;
      for (const worker of workers) worker.close();
      await request.post(`/api/test-runs/${runId}/finish`, { data: { streamToken, status: 'passed', totalTests: 0 } });
    },
  };
}

/**
 * The editor's side of a run channel, as Share live drives it: it shares the run as each worker attaches, and keeps
 * how each worker says the run stands on the instance (`live`).
 */
async function startShareHub(): Promise<{
  env: NodeJS.ProcessEnv;
  heard: () => Array<Extract<RunToHub, { type: 'live' }>>;
  share: (on: boolean) => void;
  close: () => Promise<void>;
}> {
  const folder = fs.mkdtempSync(join(os.tmpdir(), 'piwi-share-'));
  const path = join(folder, 'channel.sock');
  const sockets: net.Socket[] = [];
  const lives: Array<Extract<RunToHub, { type: 'live' }>> = [];
  const send = (socket: net.Socket, message: unknown) => socket.write(`${JSON.stringify(message)}\n`);
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.on(
      'data',
      lineReader(
        (line) => {
          const message = parseRunToHub(line);
          if (message?.type === 'run-attach') send(socket, { type: 'share', on: true });
          if (message?.type === 'live') lives.push(message);
        },
        () => socket.destroy(),
      ),
    );
  });
  await new Promise<void>((done) => server.listen(path, done));
  return {
    env: {
      PIWI_RUN_CHANNEL: formatRecordChannel({ path, token: 'share-live-token-0123456789' }),
      PIWI_RUN_REF: 'ed-share',
    },
    heard: () => lives,
    share: (on) => sockets.forEach((socket) => send(socket, { type: 'share', on })),
    close: async () => {
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((done) => server.close(() => done()));
      fs.rmSync(folder, { recursive: true, force: true });
    },
  };
}

/**
 * An editor on a run channel that pauses each test as it begins, and lets it go on when told (`resume`), as **Debug in
 * my editor** steers a run.
 */
async function startPauseHub(): Promise<{
  env: NodeJS.ProcessEnv;
  resume: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const folder = fs.mkdtempSync(join(os.tmpdir(), 'piwi-pause-'));
  const path = join(folder, 'channel.sock');
  const sockets: net.Socket[] = [];
  const stops: Array<{ socket: net.Socket; stop: number }> = [];
  const send = (socket: net.Socket, message: unknown) => socket.write(`${JSON.stringify(message)}\n`);
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.on(
      'data',
      lineReader(
        (line) => {
          const message = parseRunToHub(line);
          if (message?.type === 'test-begin') send(socket, { type: 'control', action: 'pause' });
          if (message?.type === 'stopped') stops.push({ socket, stop: message.stop });
        },
        () => socket.destroy(),
      ),
    );
  });
  await new Promise<void>((done) => server.listen(path, done));
  return {
    env: {
      PIWI_RUN_CHANNEL: formatRecordChannel({ path, token: 'pause-hub-token-0123456789abcdef' }),
      PIWI_ORIGIN: 'editor',
      PIWI_ORIGIN_REF: 'ed-pause-hub',
    },
    resume: async () => {
      await expect.poll(() => stops.length, { timeout: 60_000 }).toBeGreaterThan(0);
      const { socket, stop } = stops.shift()!;
      send(socket, { type: 'control', action: 'resume', stop });
    },
    close: async () => {
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((done) => server.close(() => done()));
      fs.rmSync(folder, { recursive: true, force: true });
    },
  };
}

test.describe('Live view of a run', () => {
  test.skip(target.desktop, 'the desktop app guards every route with its token, which a test worker does not hold');
  test.describe.configure({ mode: 'serial' });

  test('Watch shows the page of a running CI test with its call', async ({ page, request }, testInfo) => {
    test.setTimeout(240_000);
    const project = await projectId(request, PROJECT.LIVE_VIEW_ON);
    const patched = await request.patch(`/api/projects/${project}`, { data: { liveView: true } });
    expect(patched.ok()).toBeTruthy();
    const before = await latestRunId(request, project);

    const run = await startRun(PROJECT.LIVE_VIEW_ON, true);
    try {
      const runId = await liveRunId(request, project, before);
      await page.goto(`/test-runs/${runId}`);

      const watch = page.getByRole('button', { name: /^Watch worker \d+ live$/ });
      await expect(watch).toBeVisible({ timeout: 60_000 });
      // A CI run's workers join at once: nothing says it is not shared.
      await expect(page.locator(NOT_SHARED)).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('live-view-row.png') });
      await watch.click();
      const view = page.getByTestId('lane-panel');
      await expect(view).toContainText('pays on a slow page');
      await expect(view.getByRole('heading', { name: /^Worker \d+ · live$/ })).toBeVisible();
      const frame = view.getByTestId('live-frame');
      await expect(frame).toBeVisible({ timeout: 20_000 });
      // The image is the JPEG's bytes the watch carried, shown from memory.
      await expect(frame).toHaveAttribute('src', /^blob:/);
      // The call's place opens in the editor.
      await expect(view.getByTestId('live-call').getByText(/^live\.spec\.cjs:\d+$/)).toBeVisible();
      // A CI run's call log says why the click waits, and the element it waits on is outlined on the image.
      await expect(view.getByTestId('live-call')).toContainText("Click getByRole('button', { name: 'Pay' })", {
        timeout: 20_000,
      });
      await expect(view.getByTestId('live-call-log')).toContainText('element is not enabled', { timeout: 20_000 });
      await expect(view.getByTestId('live-call-target')).toContainText('Its element is not enabled', {
        timeout: 20_000,
      });
      await expect(view.getByTestId('live-call-state')).toContainText('Running for');
      await expect(view.getByTestId('live-target-box')).toBeAttached();
      // The page's address names the lane the view follows.
      await expect(page).toHaveURL(/[?&]watch=1(&|$)/);
      // Zoom to the element crops the image around the element the test waits on, and a click on it shows it whole.
      await view.getByRole('button', { name: 'Zoom to the element' }).click();
      await expect(view.getByTestId('live-stage')).toHaveAttribute('style', /scale\((?!1\))/);
      await page.screenshot({ path: testInfo.outputPath('live-view-zoomed.png') });
      await view.getByTestId('live-stage').click();
      await expect(view.getByTestId('live-stage')).not.toHaveAttribute('style', /scale/);
      // The status region stays in the page, empty while images show.
      await expect(view.getByRole('status')).toHaveText('');
      // The image is the page as it paints: a spinner turns, so the image changes.
      const first = await frame.getAttribute('src');
      await expect.poll(() => frame.getAttribute('src'), { timeout: 10_000 }).not.toBe(first);
      await page.screenshot({ path: testInfo.outputPath('live-view-watch.png') });
      const wide = page.viewportSize()!;
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: testInfo.outputPath('live-view-watch-narrow.png') });
      await page.setViewportSize(wide);

      const from = await liveWorkers(request, runId);
      const startedAt = Date.now();
      await page.waitForTimeout(3000);
      const live = await liveWorkers(request, runId);
      const seconds = (Date.now() - startedAt) / 1000;
      const frames = live.received.frames! - from.received.frames!;
      const bytes = live.received.bytes! - from.received.bytes!;
      console.log(
        `[live view] ${frames} frames in ${seconds.toFixed(1)} s: ${(frames / seconds).toFixed(1)} a second, ` +
          `${Math.round(bytes / Math.max(1, frames) / 1024)} KB a frame, ${Math.round(bytes / seconds / 1024)} KB a second`,
      );
      expect(live.enabled).toBe(true);
      expect(live.workers).toHaveLength(1);
      expect(frames).toBeGreaterThan(1);
      expect(frames / seconds).toBeLessThanOrEqual(4.5);

      // The test ends: the view says how, and follows the worker's lane until the run ends.
      run.release();
      await expect(view.getByTestId('live-outcome')).toContainText('passed', { timeout: 20_000 });
      // The run's end ends the view, which says the run's verdict and drops "live".
      await expect(view.getByTestId('live-status')).toHaveText('The run passed: 1 test.', { timeout: 40_000 });
      await expect(view.getByRole('heading', { name: /^Worker \d+$/ })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(view).toBeHidden();
      await expect(page).not.toHaveURL(/[?&]watch=/);

      expect(await run.exited, run.output()).toBe(0);
      expect(run.output()).toContain('Live view on');
    } finally {
      await endRun(run);
    }
  });

  test('a view follows its lane through a failing test and its retry, and the page’s address opens it', async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(240_000);
    const project = await projectId(request, PROJECT.LIVE_VIEW_ON);
    expect((await request.patch(`/api/projects/${project}`, { data: { liveView: true } })).ok()).toBeTruthy();
    const before = await latestRunId(request, project);

    const run = await startRun(PROJECT.LIVE_VIEW_ON, true, {}, { spec: RETRY_SPEC, retries: 1 });
    try {
      const runId = await liveRunId(request, project, before);
      // The address of a lane opens its view as its worker joins the run's live view.
      await page.goto(`/test-runs/${runId}?watch=1`);
      const view = page.getByTestId('lane-panel');
      await expect(view.getByRole('heading', { name: 'Worker 1 · live' })).toBeVisible({ timeout: 60_000 });
      await expect(view.getByTestId('live-frame')).toBeVisible({ timeout: 20_000 });
      await expect(view).toContainText('pays on its second try');

      // The first attempt fails: the view says so and waits for the lane's next test, which is its retry.
      fs.writeFileSync(join(run.folder, 'attempt-0'), '');
      await expect(view.getByTestId('live-outcome')).toContainText('pays on its second try failed', {
        timeout: 20_000,
      });
      await expect(view.getByTestId('live-outcome')).toContainText("waiting for the worker's next test");
      await page.screenshot({ path: testInfo.outputPath('live-view-failed.png') });
      // Playwright starts the lane's worker again for the retry: the view goes on with it, the failure kept below.
      await expect(view.getByTestId('live-outcome')).toHaveCount(0, { timeout: 40_000 });
      await expect(view.getByTestId('live-frame')).toBeVisible({ timeout: 20_000 });
      await expect(view.getByTestId('live-earlier')).toContainText('pays on its second try failed');

      fs.writeFileSync(join(run.folder, 'attempt-1'), '');
      await expect(view.getByTestId('live-outcome')).toContainText('pays on its second try passed', {
        timeout: 20_000,
      });
      await expect(view.getByTestId('live-status')).toHaveText('The run passed: 1 test.', { timeout: 40_000 });
      expect(await run.exited, run.output()).toBe(0);
    } finally {
      await endRun(run);
    }
  });

  test('a Project admin lists the elements each image masks: Playwright locators alone, kept trimmed', async ({
    page,
    request,
  }) => {
    const project = await projectId(request, PROJECT.LIVE_VIEW_ON);
    await page.goto(`/projects/${project}?tab=settings&section=live-view`);
    await waitForHydration(page);
    const masks = page.getByRole('textbox', { name: 'Masked elements' });
    const save = page.getByRole('button', { name: 'Save changes' });
    await masks.fill('#iban');
    await expect(page.getByText("`#iban` is not a Playwright locator, such as getByLabel('IBAN').")).toBeVisible();
    await expect(save).toBeDisabled();
    await masks.fill("  getByLabel('IBAN')  \n\ngetByTestId('balance')");
    await save.click();
    await expect(page.getByText('Live view settings saved').first()).toBeVisible();
    const stored = async () =>
      ((await (await request.get(`/api/projects/${project}`)).json()) as { liveViewMasks?: string[] | null })
        .liveViewMasks;
    expect(await stored()).toEqual(["getByLabel('IBAN')", "getByTestId('balance')"]);

    // The API refuses what is not a locator, and an empty list removes them.
    const refused = await request.patch(`/api/projects/${project}`, { data: { liveViewMasks: ['#iban'] } });
    expect(refused.status()).toBe(400);
    expect((await request.patch(`/api/projects/${project}`, { data: { liveViewMasks: [] } })).ok()).toBeTruthy();
    expect(await stored()).toBeNull();
  });

  test('a project with the live view off: no Watch, and its CI run sends nothing', async ({ page, request }) => {
    test.setTimeout(240_000);
    const project = await projectId(request, PROJECT.LIVE_VIEW_OFF);
    const before = await latestRunId(request, project);
    const run = await startRun(PROJECT.LIVE_VIEW_OFF, true);
    try {
      const runId = await liveRunId(request, project, before);
      await page.goto(`/test-runs/${runId}`);
      await expect(page.getByTestId('live-step').or(page.getByText('In progress…')).first()).toBeVisible({
        timeout: 60_000,
      });
      // While the test runs on its slow page, nothing offers to watch it, and nothing reached this server.
      await page.waitForTimeout(3000);
      await expect(page.getByRole('button', { name: /^Watch worker/ })).toHaveCount(0);
      await expect(page.locator(NOT_SHARED)).toHaveCount(0);
      expect(await liveWorkers(request, runId)).toEqual({
        enabled: false,
        workers: [],
        viewers: 0,
        maxViewers: 16,
        received: { requests: 0, frames: 0, bytes: 0 },
      });
      const refused = await request.get(`/api/test-runs/${runId}/live-view/watch?worker=0`);
      expect(refused.status()).toBe(404);

      run.release();
      expect(await run.exited, run.output()).toBe(0);
      expect(run.output()).not.toContain('Live view on');
      expect((await liveWorkers(request, runId)).received.requests).toBe(0);
    } finally {
      await endRun(run);
    }
  });

  test('a run outside CI nobody shares, in a project with the live view on, says how to share it and sends nothing', async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(240_000);
    const project = await projectId(request, PROJECT.LIVE_VIEW_ON);
    expect((await request.patch(`/api/projects/${project}`, { data: { liveView: true } })).ok()).toBeTruthy();
    const before = await latestRunId(request, project);
    const run = await startRun(PROJECT.LIVE_VIEW_ON, false);
    try {
      const runId = await liveRunId(request, project, before);
      await page.goto(`/test-runs/${runId}`);
      await expect(page.getByTestId('live-step').or(page.getByText('In progress…')).first()).toBeVisible({
        timeout: 60_000,
      });
      await page.waitForTimeout(3000);
      await expect(page.getByRole('button', { name: /^Watch worker/ })).toHaveCount(0);
      // The Tests toolbar says once that it is not shared, and how to share it; no row repeats it, and with sign-in
      // off nobody is offered to ask.
      const unshared = page.locator(NOT_SHARED);
      await expect(unshared).toContainText('Not shared live');
      await expect(page.getByTestId('ask-to-watch')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('live-view-unshared.png') });
      const wide = page.viewportSize()!;
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(unshared).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('live-view-unshared-narrow.png') });
      await page.setViewportSize(wide);
      await unshared.getByRole('button', { name: 'Help: Not shared live' }).click();
      const hint = page.getByRole('dialog');
      await expect(hint).toContainText('Tools → Piwi → Run control → Share the run live on the team instance');
      await expect(hint).toContainText('Piwi: Share the run live on the team instance');
      await page.screenshot({ path: testInfo.outputPath('live-view-unshared-hint.png') });
      await page.keyboard.press('Escape');
      expect(await liveWorkers(request, runId)).toMatchObject({
        enabled: true,
        workers: [],
        received: { requests: 0, frames: 0, bytes: 0 },
      });
      // Turned off, the project's live view no longer applies to the run: nothing says to share it.
      expect((await request.patch(`/api/projects/${project}`, { data: { liveView: false } })).ok()).toBeTruthy();
      await expect(unshared).toHaveCount(0, { timeout: 10_000 });

      run.release();
      expect(await run.exited, run.output()).toBe(0);
      expect(run.output()).not.toContain('Live view on');
      expect((await liveWorkers(request, runId)).received.requests).toBe(0);
    } finally {
      await request.patch(`/api/projects/${project}`, { data: { liveView: true } });
      await endRun(run);
    }
  });

  test('a run outside CI its editor shares shows Watch, and its view ends, saying why, as the sharing stops', async ({
    page,
    request,
  }) => {
    test.setTimeout(240_000);
    const project = await projectId(request, PROJECT.LIVE_VIEW_ON);
    expect((await request.patch(`/api/projects/${project}`, { data: { liveView: true } })).ok()).toBeTruthy();
    const before = await latestRunId(request, project);
    const hub = await startShareHub();
    const run = await startRun(PROJECT.LIVE_VIEW_ON, false, hub.env);
    try {
      const runId = await liveRunId(request, project, before);
      // Its worker says the run can be shared, with its page on this server, and shares it as the editor asks.
      await expect.poll(() => hub.heard().some((live) => live.on), { timeout: 60_000 }).toBe(true);
      expect(hub.heard().at(-1)).toMatchObject({
        can: true,
        page: expect.stringMatching(new RegExp(`/test-runs/${runId}$`)),
      });
      await page.goto(`/test-runs/${runId}`);
      const watch = page.getByRole('button', { name: /^Watch worker \d+ live$/ });
      await expect(watch).toBeVisible({ timeout: 60_000 });
      await expect(page.locator(NOT_SHARED)).toHaveCount(0);
      await watch.click();
      const view = page.getByTestId('lane-panel');
      await expect(view.getByTestId('live-frame')).toBeVisible({ timeout: 20_000 });
      // The editor hears someone watches.
      await expect.poll(() => hub.heard().at(-1)?.viewers, { timeout: 10_000 }).toBe(1);
      // A shared run's call log, read inside the worker, says why the click waits.
      await expect(view.getByTestId('live-call-log')).toContainText('element is not enabled', { timeout: 20_000 });

      hub.share(false);
      await expect(view.getByTestId('live-status')).toHaveText(
        'The developer stopped sharing this run from their machine.',
        { timeout: 20_000 },
      );
      await page.keyboard.press('Escape');
      await expect(watch).toHaveCount(0, { timeout: 10_000 });
      // No longer shared, the Tests toolbar says so again.
      await expect(page.locator(NOT_SHARED)).toContainText('Not shared live');
      await expect.poll(async () => (await liveWorkers(request, runId)).workers.length).toBe(0);

      run.release();
      expect(await run.exited, run.output()).toBe(0);
      expect(run.output()).toContain('Live view ready');
    } finally {
      await endRun(run);
      await hub.close();
    }
  });

  test('a run outside CI its editor shares hears its sharing stopped as the project turns its live view off, and may share again', async ({
    request,
  }) => {
    test.setTimeout(240_000);
    const project = await projectId(request, PROJECT.LIVE_VIEW_ON);
    expect((await request.patch(`/api/projects/${project}`, { data: { liveView: true } })).ok()).toBeTruthy();
    const before = await latestRunId(request, project);
    const hub = await startShareHub();
    const run = await startRun(PROJECT.LIVE_VIEW_ON, false, hub.env);
    try {
      const runId = await liveRunId(request, project, before);
      await expect.poll(() => hub.heard().some((live) => live.on), { timeout: 60_000 }).toBe(true);
      await expect.poll(async () => (await liveWorkers(request, runId)).workers.length, { timeout: 20_000 }).toBe(1);
      expect((await request.patch(`/api/projects/${project}`, { data: { liveView: false } })).ok()).toBeTruthy();
      // Its worker opens its stream again and hears the setting is off, not that its key is unknown: it may share again.
      await expect
        .poll(() => hub.heard().at(-1), { timeout: 20_000 })
        .toMatchObject({
          can: true,
          on: false,
          why: "Sharing stopped: the project's live view was turned off on the instance. Share the run again once it is back on.",
        });
      run.release();
      expect(await run.exited, run.output()).toBe(0);
    } finally {
      await request.patch(`/api/projects/${project}`, { data: { liveView: true } });
      await endRun(run);
      await hub.close();
    }
  });

  test('a run outside CI an editor steers, nobody sharing it, shows where its test stopped on the test’s row', async ({
    page,
    request,
  }) => {
    test.setTimeout(240_000);
    const project = await projectId(request, PROJECT.LIVE_VIEW_ON);
    const before = await latestRunId(request, project);
    const hub = await startPauseHub();
    // A named Playwright project: the stop names the attempt as its begin did, its project included.
    const run = await startRun(PROJECT.LIVE_VIEW_ON, false, hub.env, { project: 'chromium' });
    try {
      const runId = await liveRunId(request, project, before);
      await page.goto(`/test-runs/${runId}`);
      const paused = page.getByTestId('live-paused');
      await expect(paused).toBeVisible({ timeout: 60_000 });
      await expect(paused).toHaveAttribute('data-reason', 'pause');
      await expect(paused).toContainText('Paused');
      await expect(paused).toContainText('live.spec.cjs:');
      // Nothing of the run's pages was sent: the stop is text.
      expect((await liveWorkers(request, runId)).received.frames).toBe(0);

      await hub.resume();
      await expect(paused).toBeHidden({ timeout: 15_000 });
      run.release();
      expect(await run.exited, run.output()).toBe(0);
    } finally {
      await endRun(run);
      await hub.close();
    }
  });

  test('the stop shows on the stopped test’s row at its call, and leaves every row as the setting turns off', async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(120_000);
    const project = await projectId(request, PROJECT.LIVE_VIEW_ON);
    expect((await request.patch(`/api/projects/${project}`, { data: { liveView: true } })).ok()).toBeTruthy();

    // A CI run's setup, as the reporter's global setup asks for it, and its begin.
    const setup = await request.post('/api/test-runs/setup', {
      data: { projectName: PROJECT.LIVE_VIEW_ON, startTime: new Date().toISOString(), liveView: true },
    });
    expect(setup.ok()).toBeTruthy();
    const { runId, setupToken, liveView } = (await setup.json()) as {
      runId: number;
      setupToken: string;
      liveView: { key: string };
    };
    const begun = await request.post(`/api/test-runs/${runId}/begin`, { data: { setupToken, totalTests: 2 } });
    expect(begun.ok()).toBeTruthy();
    const { streamToken } = (await begun.json()) as { streamToken: string };
    // Worker 0 ran a test whose end has not streamed in yet, and runs the next one now.
    const now = Date.now();
    const events = await request.post(`/api/test-runs/${runId}/events`, {
      data: {
        streamToken,
        testCases: [
          {
            type: 'begin',
            title: 'pays on a slow page',
            location: 'tests/live.spec.ts:3:1',
            workerIndex: 0,
            startedAt: now - 2000,
          },
          {
            type: 'begin',
            title: 'stops to look',
            location: 'tests/live.spec.ts:8:1',
            workerIndex: 0,
            startedAt: now - 1000,
          },
        ],
      },
    });
    expect(events.ok()).toBeTruthy();

    const worker = holdWorkerStream(target.baseUrl, runId, liveView.key);
    const post = (message: Record<string, unknown>) =>
      request.post(`/api/test-runs/${runId}/live-view`, {
        headers: { Authorization: `Bearer ${liveView.key}` },
        data: { shard: null, worker: 0, ...message },
      });
    const stop: LiveStop = {
      reason: 'page-pause',
      call: { title: 'Pause', file: 'tests/live.spec.ts', line: 10 },
      test: 'stops to look',
    };
    try {
      await expect.poll(async () => (await liveWorkers(request, runId)).workers.length).toBe(1);
      expect((await post({ type: 'stop', stop })).ok()).toBeTruthy();
      await page.goto(`/test-runs/${runId}`);

      const paused = page.getByTestId('live-paused');
      await expect(paused).toBeVisible({ timeout: 30_000 });
      // On the stopped test's row, which alone offers Watch: the row of the test before is not the worker's now.
      const rowOf = (inner: ReturnType<typeof page.getByTestId>) =>
        inner.locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " border-b ")][1]');
      await expect(rowOf(paused)).toContainText('stops to look');
      const watch = page.getByRole('button', { name: 'Watch worker 0 live' });
      await expect(watch).toHaveCount(1);
      await expect(rowOf(page.getByTestId('live-watch'))).toContainText('stops to look');
      await expect(paused).toContainText('Stopped at page.pause()');
      // The call's place opens in the editor.
      await expect(paused.getByText('tests/live.spec.ts:10', { exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('live-view-paused.png') });
      const wide = page.viewportSize()!;
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: testInfo.outputPath('live-view-paused-narrow.png') });
      await page.setViewportSize(wide);

      // The test goes on.
      expect((await post({ type: 'stop', stop: null })).ok()).toBeTruthy();
      await expect(paused).toBeHidden({ timeout: 10_000 });
      expect((await post({ type: 'stop', stop })).ok()).toBeTruthy();
      await expect(paused).toBeVisible({ timeout: 10_000 });

      // The setting turns off: the stop and Watch leave the open page, and the worker's stream closes.
      expect((await request.patch(`/api/projects/${project}`, { data: { liveView: false } })).ok()).toBeTruthy();
      await expect(paused).toBeHidden({ timeout: 10_000 });
      await expect(watch).toHaveCount(0);
      await expect.poll(() => worker.open()).toBe(false);
    } finally {
      worker.close();
      await request.patch(`/api/projects/${project}`, { data: { liveView: true } });
      await request.post(`/api/test-runs/${runId}/finish`, { data: { streamToken, status: 'passed', totalTests: 0 } });
    }
  });

  test('the lane panel says its test’s stop in its row’s words, and the call’s running time once it goes on', async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(120_000);
    const title = 'pays on a slow page';
    const shot = await page.screenshot({ type: 'jpeg', quality: 40 });
    const run = await playWorkers(request, [{ title, lane: true, row: true }], shot);
    const id = { shard: null, worker: 0, slot: 0 };
    const post = async (message: Record<string, unknown>) => {
      const response = await request.post(`/api/test-runs/${run.runId}/live-view`, {
        headers: { Authorization: `Bearer ${run.key}` },
        data: { ...id, test: title, ...message },
      });
      expect(response.ok(), await response.text()).toBeTruthy();
    };
    const call = {
      title: "Check getByRole('checkbox', { name: 'I accept the terms' })",
      file: 'tests/live.spec.ts',
      line: 4,
    };
    const stop: LiveStop = { reason: 'pause', call, test: title };
    try {
      await expect.poll(async () => (await liveWorkers(request, run.runId)).workers.length).toBe(1);
      await page.goto(`/test-runs/${run.runId}`);
      await page.getByRole('button', { name: /^Watch worker \d+ live$/ }).click({ timeout: 30_000 });
      const panel = page.getByTestId('lane-panel');
      await expect(panel.getByTestId('live-frame')).toBeVisible({ timeout: 30_000 });
      await post({
        type: 'call-log',
        log: {
          id: 'call@4',
          call,
          status: 'running',
          lines: ["- waiting for getByRole('checkbox', { name: 'I accept the terms' })"],
          point: null,
          target: { count: 0, enabled: null },
          viewport: null,
          ms: 3_000,
          error: null,
        },
      });
      const state = panel.getByTestId('live-call-state');
      await expect(state).toContainText('Running for');
      await expect(panel.getByTestId('live-call-target')).toBeVisible();

      // Paused from the editor: the panel says it as the row does, with no running time for the call it waits at.
      await post({ type: 'stop', stop });
      const paused = page.getByTestId('live-paused');
      await expect(paused).toContainText('Paused');
      await expect(state).toHaveText('Paused');
      await expect(state).toHaveAttribute('data-stop', 'pause');
      await expect(panel.getByTestId('live-call-target')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('lane-panel-paused.png') });

      // It goes on: the call's running time again.
      await post({ type: 'stop', stop: null });
      await expect(paused).toBeHidden({ timeout: 10_000 });
      await expect(state).toContainText('Running for');
      await expect(state).not.toHaveAttribute('data-stop');

      // The reporter tells the same stop too, with when it began: the row and the panel say the same words and the
      // same time, whichever of the two comes first.
      const attempt = { title, location: 'tests/live.spec.ts:3:1', workerIndex: 0, parallelIndex: 0, retries: 0 };
      const report = async (event: Record<string, unknown>) => {
        const response = await request.post(`/api/test-runs/${run.runId}/events`, {
          data: { streamToken: run.streamToken, testCases: [{ ...attempt, ...event }] },
        });
        expect(response.ok(), await response.text()).toBeTruthy();
      };
      // Past two minutes by more than the stop clock's tick, so both read 2 minutes on any tick of it.
      const since = Date.now() - 2 * 60_000 - 15_000;
      const tell = () =>
        report({ type: 'test-stopped', stop: { ...call, reason: 'pause', bar: true, since, pausedMs: 0 } });
      const resume = () => report({ type: 'test-resumed', pausedMs: 1_000 });
      const both = async (what: string) => {
        await expect(paused, what).toContainText('Paused');
        await expect(paused, what).toContainText('for 2 minutes');
        await expect(state, what).toHaveText('Paused · for 2 minutes');
      };
      const goneOn = async () => {
        await expect(paused).toBeHidden({ timeout: 10_000 });
        await expect(state).toContainText('Running for');
      };

      await post({ type: 'stop', stop });
      await tell();
      await both('the live view’s stop, then the told one');
      await post({ type: 'stop', stop: null });
      await resume();
      await goneOn();

      await tell();
      await post({ type: 'stop', stop });
      await both('the told stop, then the live view’s');
      // The live view’s stop ends before the reporter tells the test went on: the told stop still stands.
      await post({ type: 'stop', stop: null });
      await expect.poll(async () => (await liveWorkers(request, run.runId)).workers[0]?.paused ?? null).toBeNull();
      // The page hears it within a moment; nothing shows that it did, as the told stop still stands.
      await page.waitForTimeout(2_000);
      await both('the told stop, once the live view’s ended');
      await resume();
      await goneOn();
    } finally {
      await run.end();
    }
  });

  test('Watch all shows a tile of each worker, a click shows one in full, and each worker hears what the page asks', async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(120_000);
    const shot = await page.screenshot({ type: 'jpeg', quality: 40 });
    const run = await playWorkers(
      request,
      [
        { title: 'pays on a slow page', lane: true, row: true },
        { title: 'searches the catalog', lane: true, row: true },
      ],
      shot,
    );
    const last = (worker: number, type: string) =>
      run.workers[worker]!.heard()
        .filter((message) => message.type === type)
        .at(-1) ?? null;
    try {
      await expect.poll(async () => (await liveWorkers(request, run.runId)).workers.length).toBe(2);
      await page.goto(`/test-runs/${run.runId}`);
      await page.getByTestId('watch-all-toggle').click({ timeout: 30_000 });
      // A tile of each worker, its image, its test: the workers send tiles, one a second.
      const images = page.getByTestId('watch-all-image');
      await expect(images).toHaveCount(2, { timeout: 30_000 });
      await expect(page.getByTestId('watch-all-tile').nth(1)).toContainText('searches the catalog');
      await expect.poll(() => last(0, 'view')).toMatchObject({ type: 'view', width: 320, height: 200, fps: 1 });
      expect(last(1, 'view')).toMatchObject({ type: 'view', width: 320, height: 200, fps: 1 });
      await page.screenshot({ path: testInfo.outputPath('watch-all.png') });

      // A click shows worker 2 in full, on the same watch: that worker is asked for full images.
      await page.getByRole('button', { name: /^Show worker 2 in full/ }).click();
      const panel = page.getByTestId('lane-panel');
      const frame = panel.getByTestId('live-frame');
      await expect(frame).toBeVisible({ timeout: 30_000 });
      await expect(panel).toContainText('searches the catalog');
      await expect.poll(() => (last(1, 'view') as { fps?: number } | null)?.fps).toBe(4);
      expect(last(0, 'view')).toMatchObject({ type: 'view', width: 320, height: 200, fps: 1 });
      expect((await liveWorkers(request, run.runId)).viewers).toBe(1);
      // Worker 2's next image, another JPEG, is the one the full view shows.
      const before = await frame.getAttribute('src');
      const next = await page.screenshot({ type: 'jpeg', quality: 40, clip: { x: 0, y: 0, width: 160, height: 100 } });
      run.shots[1] = next;
      await expect
        .poll(() =>
          frame.evaluate(async (image: HTMLImageElement) => {
            const response = await fetch(image.src).catch(() => null);
            return response ? (await response.arrayBuffer()).byteLength : 0;
          }),
        )
        .toBe(next.length);
      expect(await frame.getAttribute('src')).not.toBe(before);

      // Watch all off: worker 1 is watched by nobody, and worker 2's full view stays, at its size and pace.
      await page.getByTestId('watch-all-toggle').click();
      await expect(images).toHaveCount(0);
      await expect.poll(() => last(0, 'viewers')).toEqual({ type: 'viewers', count: 0 });
      expect(last(1, 'viewers')).toEqual({ type: 'viewers', count: 1 });
      expect(last(1, 'view')).toMatchObject({ type: 'view', fps: 4 });
      expect(last(1, 'view')).not.toMatchObject({ width: 320, height: 200 });
      await expect(frame).toBeVisible();
      await expect(panel.getByRole('heading', { name: 'Worker 2 · live' })).toBeVisible();
    } finally {
      await run.end();
    }
  });

  test('a lane’s tabs show the page picked, the shown page’s from the lane’s frames, and its tile goes on meanwhile', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const clip = (width: number) =>
      page.screenshot({ type: 'jpeg', quality: 40, clip: { x: 0, y: 0, width, height: 100 } });
    const run = await playWorkers(request, [{ title: 'pays on a slow page', lane: true, row: true }], await clip(200));
    const issuer = await clip(120);
    const id = { shard: null, worker: 0, slot: 0 };
    const pages = [
      { page: 'p1', url: 'https://shop.example.test/checkout', width: 1280, height: 800, shown: true },
      { page: 'p2', url: 'https://bank.example.test/verify', width: 480, height: 640, shown: false },
    ];
    const post = (data: unknown, type?: string) =>
      request
        .post(`/api/test-runs/${run.runId}/live-view`, {
          headers: { Authorization: `Bearer ${run.key}`, ...(type ? { 'Content-Type': type } : {}) },
          data,
        })
        .catch(() => undefined);
    const header = { type: 'frame', ...id, call: null, test: 'pays on a slow page', at: Date.now(), page: 'p2' };
    const sending = setInterval(() => {
      void post({ type: 'pages', ...id, pages, test: 'pays on a slow page' });
      void post(Buffer.from(encodeLiveMessage(header, issuer)), LIVE_FRAME_TYPE);
    }, 400);
    const bytes = (image: ReturnType<typeof page.getByTestId>) =>
      image.evaluate(async (element: HTMLImageElement) => {
        const response = await fetch(element.src).catch(() => null);
        return response ? (await response.arrayBuffer()).byteLength : 0;
      });
    try {
      await expect.poll(async () => (await liveWorkers(request, run.runId)).workers.length).toBe(1);
      await page.goto(`/test-runs/${run.runId}`);
      await page.getByTestId('watch-all-toggle').click({ timeout: 30_000 });
      const tile = page.getByTestId('watch-all-image');
      await expect.poll(() => bytes(tile), { timeout: 30_000 }).toBe(run.shots[0]!.length);
      await page.getByRole('button', { name: /^Show worker 1 in full/ }).click();
      const panel = page.getByTestId('lane-panel');
      const frame = panel.getByTestId('live-frame');
      const tabs = panel.getByTestId('desktop-lane-pages');

      // The issuer's page picked: the full view shows its frames, and the tile still follows the lane's page.
      await tabs.getByRole('button', { name: /bank\.example\.test/ }).click({ timeout: 30_000 });
      await expect.poll(() => bytes(frame), { timeout: 30_000 }).toBe(issuer.length);
      run.shots[0] = await clip(160);
      await expect.poll(() => bytes(tile), { timeout: 30_000 }).toBe(run.shots[0]!.length);
      expect(await bytes(frame)).toBe(issuer.length);

      // The page the test shows picked: its frames are the lane's.
      await tabs.getByRole('button', { name: /shop\.example\.test/ }).click();
      await expect(tabs.getByRole('button', { name: /shop\.example\.test/, pressed: true })).toBeVisible();
      await expect.poll(() => bytes(frame), { timeout: 30_000 }).toBe(run.shots[0]!.length);
    } finally {
      clearInterval(sending);
      await run.end();
    }
  });

  test('Watch all shows a worker that says no lane in full from its tile, on the test it runs', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const shot = await page.screenshot({ type: 'jpeg', quality: 40 });
    // Two workers of a reporter that says no lane: the first's test has its row, the second's has none yet.
    const run = await playWorkers(
      request,
      [
        { title: 'pays on a slow page', lane: false, row: true },
        { title: 'searches the catalog', lane: false, row: false },
      ],
      shot,
    );
    try {
      await expect.poll(async () => (await liveWorkers(request, run.runId)).workers.length).toBe(2);
      await page.goto(`/test-runs/${run.runId}`);
      await page.getByTestId('watch-all-toggle').click({ timeout: 30_000 });
      await expect(page.getByTestId('watch-all-image')).toHaveCount(2, { timeout: 30_000 });
      const panel = page.getByTestId('lane-panel');
      const frame = panel.getByTestId('live-frame');
      for (const [worker, title] of [
        [0, 'pays on a slow page'],
        [1, 'searches the catalog'],
      ] as const) {
        await page.getByRole('button', { name: new RegExp(`^Show worker ${worker} in full`) }).click();
        const live = panel.getByRole('heading', { name: `Worker ${worker} · live` });
        await expect(live).toBeVisible({ timeout: 30_000 });
        await expect(panel).toContainText(title);
        await expect(frame).toBeVisible({ timeout: 30_000 });
        // The worker's next images show, and the view stays live on its test.
        const before = await frame.getAttribute('src');
        await expect.poll(() => frame.getAttribute('src'), { timeout: 10_000 }).not.toBe(before);
        await expect(live).toBeVisible();
        await expect(panel.getByTestId('live-status')).toHaveText('');
      }
    } finally {
      await run.end();
    }
  });

  test('the lane panel asks a worker for the layers it shows, and shows its page’s events, text and filmstrip', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const title = 'pays on a slow page';
    const shot = await page.screenshot({ type: 'jpeg', quality: 40 });
    const run = await playWorkers(request, [{ title, lane: true, row: true }], shot);
    const worker = run.workers[0]!;
    const asked = () =>
      (worker
        .heard()
        .filter((message) => message.type === 'view')
        .at(-1)?.layers as string[] | undefined) ?? null;
    const id = { shard: null, worker: 0, slot: 0 };
    const post = async (message: Record<string, unknown>) => {
      const response = await request.post(`/api/test-runs/${run.runId}/live-view`, {
        headers: { Authorization: `Bearer ${run.key}` },
        data: { ...id, test: title, ...message },
      });
      expect(response.ok(), await response.text()).toBeTruthy();
    };
    const postThumb = async (call: string, index: number, image: Buffer) => {
      const thumb = {
        call,
        title: `Click getByRole('link', { name: 'Step ${index}' })`,
        index,
        width: 160,
        height: 100,
        at: Date.now(),
      };
      const response = await request.post(`/api/test-runs/${run.runId}/live-view`, {
        headers: { Authorization: `Bearer ${run.key}`, 'Content-Type': LIVE_FRAME_TYPE },
        data: Buffer.from(encodeLiveMessage(liveThumbHeader(id, thumb, title), image)),
      });
      expect(response.ok(), await response.text()).toBeTruthy();
    };
    try {
      await expect.poll(async () => (await liveWorkers(request, run.runId)).workers.length).toBe(1);
      await page.goto(`/test-runs/${run.runId}`);
      await page.getByRole('button', { name: /^Watch worker \d+ live$/ }).click({ timeout: 30_000 });
      const panel = page.getByTestId('lane-panel');
      await expect(panel.getByTestId('live-frame')).toBeVisible({ timeout: 30_000 });
      // The events show by default and the filmstrip always: the worker is asked for both, and not for the text.
      await expect.poll(asked, { timeout: 10_000 }).toEqual(['events', 'filmstrip']);
      await post({
        type: 'call-log',
        log: {
          id: 'call@4',
          call: { title: "Click getByRole('button', { name: 'Pay' })", file: 'tests/live.spec.ts', line: 4 },
          status: 'running',
          lines: ["- waiting for getByRole('button', { name: 'Pay' })"],
          point: null,
          target: null,
          viewport: null,
          ms: 3_000,
          error: null,
        },
      });

      // The page's events, newest first: a request pending long on one line, a backend's log under its request.
      const at = Date.now();
      const orders = { method: 'POST', url: 'https://shop.test/api/orders' };
      for (const event of [
        { kind: 'console', text: 'TypeError: price is undefined' },
        { kind: 'request-pending', id: 7, ...orders, ms: 5_000, done: false },
        { kind: 'request-pending', id: 7, ...orders, ms: 17_000, done: false },
        { kind: 'request-failed', ...orders, status: 500, failure: null },
        { kind: 'backend', ...orders, status: 500, level: 'error', text: 'NullReferenceException in OrderService' },
      ]) {
        await post({ type: 'page-event', event, at });
      }
      const events = panel.getByTestId('live-event');
      await expect(events).toHaveCount(3);
      await expect(events.nth(0)).toContainText('Failed request');
      await expect(events.nth(0).getByTestId('live-event-backend')).toContainText(
        'Backend error: NullReferenceException in OrderService',
      );
      await expect(events.nth(1)).toContainText('Pending request');
      await expect(events.nth(1)).toContainText('POST https://shop.test/api/orders pending for 17s');
      await expect(events.nth(2)).toContainText('TypeError: price is undefined');

      // The filmstrip: one image a call, in the order of its calls, whatever the worker sends again.
      const small = await page.screenshot({ type: 'jpeg', quality: 40, clip: { x: 0, y: 0, width: 160, height: 100 } });
      await postThumb('call@3', 2, small);
      await postThumb('call@1', 1, small);
      await postThumb('call@3', 2, small);
      const shots = panel.getByTestId('lane-film-shot');
      await expect(shots).toHaveCount(2);
      await expect(shots.nth(0)).toHaveAttribute('title', "Click getByRole('link', { name: 'Step 1' })");
      await shots.nth(1).click();
      await expect(panel.getByTestId('lane-film-large')).toContainText("Click getByRole('link', { name: 'Step 2' })");

      // The text opened: the worker is asked for it and for its text now.
      await panel.getByRole('button', { name: 'Page text' }).click();
      await expect.poll(asked, { timeout: 10_000 }).toEqual(['events', 'text', 'filmstrip']);
      await expect
        .poll(() => worker.heard().some((message) => message.type === 'text'), { timeout: 10_000 })
        .toBe(true);
      await expect(panel.getByTestId('live-text-waiting')).toHaveText('Reading the page’s text…');
      await post({
        type: 'text',
        text: {
          call: null,
          source: 'snapshot',
          cut: false,
          at: Date.now(),
          text: [
            '- heading "Checkout" [level=1] [ref=e2]',
            '- textbox "Password" [ref=e3]: S3cr3t-pass',
            '- paragraph [ref=e4]: Résumé of your order',
            '- button "Pay €84.90" [disabled] [ref=e5]',
          ].join('\n'),
        },
      });
      const text = panel.getByTestId('live-text');
      await expect(text).toContainText('- textbox "Password" [ref=e3]: <hidden>');
      await expect(text).not.toContainText('S3cr3t');
      // The call's element is marked; the search ignores case and accents.
      await expect(text.locator('[data-target]')).toHaveText('- button "Pay €84.90" [disabled] [ref=e5]');
      await panel.getByTestId('live-text-search').fill('resume');
      await expect(panel.getByTestId('live-text-count')).toHaveText('1 match');
      await expect(text.locator('mark')).toHaveText('Résumé');

      // The lane's next test calls its backend with no page: its first event moves the view on to it.
      await run.stopFrames();
      await post({ type: 'ended', outcome: { test: title, status: 'passed', ms: 4_000 } });
      await expect(panel.getByTestId('live-outcome')).toBeVisible();
      await post({
        type: 'page-event',
        test: 'refunds by API',
        event: {
          kind: 'api',
          method: 'POST',
          url: 'https://shop.test/api/refunds',
          status: 201,
          ms: 40,
          failure: null,
        },
        at: Date.now(),
      });
      await expect(events).toHaveCount(1);
      await expect(events.nth(0)).toContainText('POST https://shop.test/api/refunds');
      await expect(panel.getByTestId('live-outcome')).toHaveCount(0);

      // The events folded: the worker is no longer asked for them.
      await panel.getByRole('button', { name: /^Page events/ }).click();
      await expect.poll(asked, { timeout: 10_000 }).toEqual(['text', 'filmstrip']);
      await expect(events).toHaveCount(0);
    } finally {
      await run.end();
    }
  });
  test('Inspect shows the page at the latest call, follows each new one, keeps the call chosen, and picks a locator', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const title = 'pays on a slow page';
    const shot = await page.screenshot({ type: 'jpeg', quality: 40 });
    const run = await playWorkers(request, [{ title, lane: true, row: true }], shot);
    const worker = run.workers[0]!;
    const inspects = () =>
      (worker
        .heard()
        .filter((message) => message.type === 'view')
        .at(-1)?.inspect as boolean | undefined) ?? null;
    const id = { shard: null, worker: 0, slot: 0 };
    const CSS = `${'c'.repeat(40)}.css`;
    const send = async (header: Record<string, unknown>, data: Uint8Array) => {
      const response = await request.post(`/api/test-runs/${run.runId}/live-view`, {
        headers: { Authorization: `Bearer ${run.key}`, 'Content-Type': LIVE_FRAME_TYPE },
        data: Buffer.from(encodeLiveMessage(header, data)),
      });
      expect(response.ok(), await response.text()).toBeTruthy();
    };
    let index = 0;
    /** A full snapshot of the checkout page, its heading saying where the test is, after `call`'s `phase`. */
    const snapshot = async (call: string, phase: LiveSnapshot['phase'], heading: string) => {
      const header: LiveSnapshot = {
        call,
        title: `Click getByRole('button', { name: 'Step ${call}' })`,
        phase,
        page: 'page@1',
        frame: 'frame@1',
        main: true,
        full: true,
        index: index++,
        at: Date.now(),
        resources: [{ url: 'https://shop.test/app.css', sha1: CSS }],
      };
      const html = [
        'HTML',
        {},
        ['HEAD', {}, ['LINK', { rel: 'stylesheet', href: '/app.css' }]],
        [
          'BODY',
          {},
          ['H1', {}, heading],
          ['SCRIPT', {}, 'document.body.dataset.ran = "yes"'],
          ['LABEL', {}, 'Password', ['INPUT', { type: 'password', __playwright_value_: 'hunter2' }]],
          [
            'DIV',
            { style: 'margin-top: 240px' },
            ['BUTTON', { 'data-testid': 'pay', onclick: 'document.body.dataset.ran = "yes"' }, 'Pay'],
          ],
        ],
      ];
      const json = { html, frameUrl: 'https://shop.test/checkout', viewport: { width: 800, height: 500 } };
      await send(liveSnapshotHeader(id, header, title), new TextEncoder().encode(JSON.stringify(json)));
    };
    try {
      await expect.poll(async () => (await liveWorkers(request, run.runId)).workers.length).toBe(1);
      await page.goto(`/test-runs/${run.runId}`);
      await page.getByRole('button', { name: /^Watch worker \d+ live$/ }).click({ timeout: 30_000 });
      const panel = page.getByTestId('lane-panel');
      await expect(panel.getByTestId('live-frame')).toBeVisible({ timeout: 30_000 });
      // Inspect opened: the worker is asked for its page's snapshots, and says there are none yet.
      await expect.poll(inspects, { timeout: 10_000 }).toBe(false);
      await panel.getByRole('button', { name: 'Inspect', exact: true }).click();
      await expect.poll(inspects, { timeout: 10_000 }).toBe(true);
      const inspect = panel.getByTestId('live-inspect');
      await expect(inspect.getByTestId('live-inspect-waiting')).toContainText('Waiting for the page');

      // The stylesheet, then the page at two calls: the view shows the latest, styled, its script and secret gone.
      await send(
        liveResourceHeader(id, { sha1: CSS, contentType: 'text/css' }),
        Buffer.from('h1 { color: rgb(124, 58, 237) }'),
      );
      await snapshot('call@1', 'before', 'Cart');
      await snapshot('call@2', 'before', 'Checkout');
      const frame = inspect.getByTestId('live-inspect-frame').locator('iframe').contentFrame();
      await expect(frame.getByRole('heading', { name: 'Checkout' })).toBeVisible({ timeout: 15_000 });
      await expect(frame.getByRole('heading', { name: 'Checkout' })).toHaveCSS('color', 'rgb(124, 58, 237)');
      // The secret field's value never reaches the page: the instance hides it again, whatever the worker sent.
      await expect(frame.locator('input[type="password"]')).toHaveValue('');
      expect(await frame.locator('html').innerHTML()).not.toContain('hunter2');
      expect(await frame.locator('body').getAttribute('data-ran')).toBeNull();
      await frame.getByTestId('pay').click();
      expect(await frame.locator('body').getAttribute('data-ran')).toBeNull();
      const calls = inspect.getByTestId('live-inspect-call');
      await expect(calls).toHaveCount(2);
      await expect(inspect.getByTestId('live-inspect-at')).toContainText('Step call@2');

      // Following: the next call shows as it comes.
      await snapshot('call@3', 'before', 'Paying');
      await snapshot('call@3', 'after', 'Paid');
      await expect(frame.getByRole('heading', { name: 'Paid' })).toBeVisible({ timeout: 15_000 });
      await inspect.getByTestId('live-inspect-before').click();
      await expect(frame.getByRole('heading', { name: 'Paying' })).toBeVisible({ timeout: 15_000 });

      // An older call chosen: the view no longer follows, and stays on it as the next call comes.
      await calls.nth(0).click();
      await expect(inspect.getByRole('checkbox', { name: 'Follow the latest call' })).not.toBeChecked();
      await expect(frame.getByRole('heading', { name: 'Cart' })).toBeVisible({ timeout: 15_000 });
      await snapshot('call@4', 'before', 'Receipt');
      await expect(calls).toHaveCount(4);
      await expect(frame.getByRole('heading', { name: 'Cart' })).toBeVisible();

      // A locator picked on the page shown.
      await inspect.getByTestId('live-inspect-pick').click();
      const picker = page.getByRole('dialog').filter({ hasText: 'Find a locator on the page at this call' });
      await expect(picker).toBeVisible();
      const pickFrame = picker.locator('iframe').contentFrame();
      await pickFrame.getByRole('button', { name: 'Pay' }).click();
      await expect(picker.getByRole('radiogroup', { name: 'Locator alternatives' })).toContainText(
        "getByRole('button', { name: 'Pay' })",
        { timeout: 15_000 },
      );
      await picker.getByRole('button', { name: 'Cancel' }).click();

      // Inspect closed: the worker is no longer asked for snapshots.
      await panel.getByRole('button', { name: 'Inspect', exact: true }).click();
      await expect.poll(inspects, { timeout: 10_000 }).toBe(false);

      // The trace view of the test so far, Inspect open again: built from the trace lines the worker sends while it is
      // open, each call's page Inspect's.
      await panel.getByRole('button', { name: 'Inspect', exact: true }).click();
      await expect.poll(inspects, { timeout: 10_000 }).toBe(true);
      expect(
        worker
          .heard()
          .filter((message) => message.type === 'view')
          .at(-1)?.trace,
      ).toBe(true);
      const lines = [
        { version: 8, type: 'context-options', wallTime: Date.now() - 5000, monotonicTime: 0, options: {} },
        ...[1, 2, 3, 4].flatMap((n) => [
          {
            type: 'before',
            callId: `call@${n}`,
            startTime: n * 100,
            class: 'Frame',
            method: 'click',
            apiName: 'locator.click',
            title: `Click getByRole('button', { name: 'Step call@${n}' })`,
            pageId: 'page@1',
          },
          ...(n === 3 ? ['before', 'after'] : ['before']).map((phase) => ({
            type: 'frame-snapshot',
            snapshot: { callId: `call@${n}`, phase, pageId: 'page@1', frameId: 'frame@1', timestamp: n * 100 },
          })),
          ...(n < 4 ? [{ type: 'after', callId: `call@${n}`, endTime: n * 100 + 50 }] : []),
        ]),
      ];
      await panel.getByTestId('live-trace-open').click();
      await expect(page).toHaveURL(/\/test-runs\/\d+\/live-trace\?worker=0/);
      // The page's own watch has Inspect open: the worker sends its lines to it.
      await expect(page.getByTestId('live-trace-none')).toContainText('No action of this worker', { timeout: 30_000 });
      await expect.poll(inspects, { timeout: 10_000 }).toBe(true);
      await send(
        liveTraceLinesHeader(id, { stream: 1, file: 'trace', from: 0 }, title),
        Buffer.from(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`),
      );
      await expect(page.getByText("Click getByRole('button', { name: 'Step call@4' })").first()).toBeVisible({
        timeout: 30_000,
      });
      await page.getByText("Click getByRole('button', { name: 'Step call@3' })").first().click();
      await expect(
        page
          .locator('iframe')
          .first()
          .contentFrame()
          .getByRole('heading', { name: /^(Paying|Paid)$/ }),
      ).toBeVisible({ timeout: 15_000 });
    } finally {
      await run.end();
    }
  });

  test('Inspect follows calls that keep coming, starts afresh with each next test of the lane, and says why one sends no page', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const first = 'pays on a slow page';
    const second = 'shows the receipt';
    const MASKED = 'This project masks elements: Inspect sends no page of it.';
    const shot = await page.screenshot({ type: 'jpeg', quality: 40 });
    const run = await playWorkers(request, [{ title: first, lane: true, row: true }], shot);
    const id = { shard: null, worker: 0, slot: 0 };
    const send = async (header: Record<string, unknown>, data: Uint8Array) => {
      const response = await request.post(`/api/test-runs/${run.runId}/live-view`, {
        headers: { Authorization: `Bearer ${run.key}`, 'Content-Type': LIVE_FRAME_TYPE },
        data: Buffer.from(encodeLiveMessage(header, data)),
      });
      expect(response.ok(), await response.text()).toBeTruthy();
    };
    const post = async (data: Record<string, unknown>) => {
      const response = await request.post(`/api/test-runs/${run.runId}/live-view`, {
        headers: { Authorization: `Bearer ${run.key}` },
        data: { ...id, ...data },
      });
      expect(response.ok(), await response.text()).toBeTruthy();
    };
    let index = 0;
    /** A full snapshot of the page of `test` at `call`, its heading naming it. */
    const snapshot = async (test: string, call: string, heading: string) => {
      const header: LiveSnapshot = {
        call,
        title: `Click getByRole('button', { name: '${heading}' })`,
        phase: 'before',
        page: 'page@1',
        frame: 'frame@1',
        main: true,
        full: true,
        index: index++,
        at: Date.now(),
        resources: [],
      };
      const json = {
        html: ['HTML', {}, ['BODY', {}, ['H1', {}, heading], ['BUTTON', {}, 'Pay']]],
        frameUrl: 'https://shop.test/checkout',
        viewport: { width: 800, height: 500 },
      };
      await send(liveSnapshotHeader(id, header, test), new TextEncoder().encode(JSON.stringify(json)));
    };
    /** The lane's test `title` ended, its frames stopped: the view says how, and waits for the next. */
    const endTest = async (title: string) => {
      await run.stopFrames();
      await post({ type: 'ended', outcome: { test: title, status: 'passed', ms: 2_000 } });
      await expect(panel.getByTestId('live-outcome')).toBeVisible();
    };
    /** The lane's next test, `title`, runs: its first frame moves the view on to it. */
    const startTest = async (title: string) => {
      run.nextTest(0, title);
      await expect(panel.getByTestId('live-outcome')).toHaveCount(0, { timeout: 10_000 });
    };
    const panel = page.getByTestId('lane-panel');
    try {
      await expect.poll(async () => (await liveWorkers(request, run.runId)).workers.length).toBe(1);
      await page.goto(`/test-runs/${run.runId}`);
      await page.getByRole('button', { name: /^Watch worker \d+ live$/ }).click({ timeout: 30_000 });
      await expect(panel.getByTestId('live-frame')).toBeVisible({ timeout: 30_000 });
      await panel.getByRole('button', { name: 'Inspect', exact: true }).click();
      const inspect = panel.getByTestId('live-inspect');
      await expect(inspect.getByTestId('live-inspect-waiting')).toContainText('Waiting for the page');
      const frame = inspect.getByTestId('live-inspect-frame').locator('iframe').contentFrame();
      const heading = () =>
        frame
          .locator('h1')
          .textContent({ timeout: 500 })
          .catch(() => null);
      const calls = inspect.getByTestId('live-inspect-call');
      const follow = inspect.getByRole('checkbox', { name: 'Follow the latest call' });
      const pick = inspect.getByTestId('live-inspect-pick');
      await snapshot(first, 'call@1', 'Cart');
      await snapshot(first, 'call@2', 'Checkout');
      await expect(frame.getByRole('heading', { name: 'Checkout' })).toBeVisible({ timeout: 15_000 });

      // Calls that keep coming: the page moves on while they come, not once they stop.
      let coming = true;
      const keepComing = (async () => {
        for (let step = 3; step <= 24; step++) {
          await snapshot(first, `call@${step}`, `Step ${step}`);
          await new Promise((done) => setTimeout(done, 150));
        }
        coming = false;
      })();
      await expect
        .poll(async () => coming && /^Step \d+$/.test((await heading()) ?? ''), { timeout: 10_000 })
        .toBe(true);
      await keepComing;
      await expect(frame.getByRole('heading', { name: 'Step 24' })).toBeVisible({ timeout: 15_000 });

      // An older call pinned, then the lane's next test: the view follows its calls, the page before it gone.
      await calls.nth(0).click();
      await expect(frame.getByRole('heading', { name: 'Cart' })).toBeVisible({ timeout: 15_000 });
      await expect(follow).not.toBeChecked();
      await endTest(first);
      // The test ended: the instance let its pages go, and Pick a locator is off until the next test's come.
      await expect(inspect.getByTestId('live-inspect-test-ended')).toBeVisible();
      await expect(pick).toBeDisabled();
      await expect(pick).toHaveAttribute('title', /The test ended/);
      await startTest(second);
      await expect(follow).toBeChecked();
      await expect(inspect.getByTestId('live-inspect-frame')).toHaveCount(0);
      await expect(pick).toBeDisabled();
      await snapshot(second, 'call@30', 'Receipt');
      await expect(frame.getByRole('heading', { name: 'Receipt' })).toBeVisible({ timeout: 15_000 });
      await expect(calls).toHaveCount(1);
      await expect(pick).toBeEnabled();

      // The watch's changes fail until it drops its stream and opens again: meanwhile Pick a locator is off, saying why.
      const watchPath = (url: URL) => url.pathname.endsWith('/live-view/watch');
      await page.route(watchPath, (route) => route.abort());
      await panel.getByRole('button', { name: 'Page text' }).click();
      await expect(pick).toBeDisabled({ timeout: 15_000 });
      await expect(pick).toHaveAttribute('title', /connection is opening again/);
      await page.unroute(watchPath);
      await expect(pick).toBeEnabled({ timeout: 20_000 });
      await expect(frame.getByRole('heading', { name: 'Receipt' })).toBeVisible({ timeout: 15_000 });

      // The worker says why it sends no more page of the test: said beside the calls listed.
      await send(liveSnapshotRefusalHeader(id, MASKED, second), new Uint8Array());
      await expect(inspect.getByTestId('live-inspect-refused')).toHaveText(MASKED);

      // The lane's next test has the same title: the test before's calls do not come back, Inspect opened again.
      await endTest(second);
      await startTest(second);
      await expect(inspect.getByTestId('live-inspect-waiting')).toContainText('Waiting for the page');
      await snapshot(second, 'call@40', 'Receipt again');
      await expect(frame.getByRole('heading', { name: 'Receipt again' })).toBeVisible({ timeout: 15_000 });
      await panel.getByRole('button', { name: 'Inspect', exact: true }).click();
      await expect(inspect).toHaveCount(0);
      await panel.getByRole('button', { name: 'Inspect', exact: true }).click();
      await expect(frame.getByRole('heading', { name: 'Receipt again' })).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(1_000);
      await expect(calls).toHaveText(["Click getByRole('button', { name: 'Receipt again' })"]);

      // The next test's refusal comes before its first image: said once the view shows that test.
      await endTest(second);
      await send(liveSnapshotRefusalHeader(id, MASKED, 'refunds the order'), new Uint8Array());
      await startTest('refunds the order');
      await expect(inspect.getByTestId('live-inspect-waiting')).toHaveText(MASKED);

      // The run ended: Inspect says so, and offers nothing it cannot do.
      await run.end();
      await expect(inspect.getByTestId('live-inspect-waiting')).toHaveText(
        'The run ended: the instance let its pages go.',
        { timeout: 15_000 },
      );
      await expect(pick).toBeDisabled();
    } finally {
      await run.end();
    }
  });
});

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LIVE_FRAME_TYPE,
  MAX_LIVE_FRAME,
  decodeLiveMessage,
  readLiveWorkerFrame,
  readWorkerToInstance,
  type LiveWorkerFrame,
  type WorkerToInstance,
} from '@piwitests/core/live-view';
import { detectCi } from '../src/internal/support/ci.js';
import { jsonRes, startServer, type FakeServer } from './_helpers.js';

/**
 * A lane's pages as tabs on the team instance, in a real Playwright run through the built package against a fake
 * instance. A test opens a second page; the instance first asks for the full view without `pins`, as an instance that
 * shows no tabs, and hears no pages; then with `pins: []`, and hears the lane's two pages (`pages`); then pins the page
 * the lane does not show, and takes its frames named for it (`page`) beside the lane's; then pins none again, and its
 * frames stop; then pins the page the lane shows, which streams as the lane's alone.
 */

const pkgRoot = path.join(import.meta.dirname, '..');
const dist = path.join(pkgRoot, 'dist', 'index.js');
const project = path.join(pkgRoot, 'tests', `.live-view-pinned-pages-${process.pid}`);
const RUN = 44;
const KEY = `pdl_${'c'.repeat(43)}`;
const requireHere = createRequire(import.meta.url);

/** A page that paints all the time, in its own color, so the screencast sends frames all the time. */
const PAGE = (color: string) => `<!doctype html><meta charset="utf-8"><title>${color}</title>
<style>body { margin: 0; padding: 20px } #spin { width: 120px; height: 120px; background: linear-gradient(${color}, white);
animation: s 1s linear infinite } @keyframes s { to { transform: rotate(360deg) } }</style><div id="spin"></div>`;

const SPEC = (base: string) => `const { test: base, expect } = require('@playwright/test');
const { extendPiwiFixtures } = require(${JSON.stringify(dist)});
const test = extendPiwiFixtures(base);
test('opens a second page', async ({ page }) => {
  await page.goto('${base}/first');
  const second = await page.context().newPage();
  await second.goto('${base}/second');
  await fetch('${base}/ready');
  await page.locator('#missing').click({ timeout: 2000 }).catch(() => {});
  await expect.poll(async () => (await (await fetch('${base}/done')).json()).done, { timeout: 40000 }).toBe(true);
});
`;

interface Posted {
  at: number;
  /** A frame posted as bytes, as the instance reads it; any other message as JSON, read as the instance reads it. */
  message: LiveWorkerFrame | WorkerToInstance | string;
}

const posts: Posted[] = [];
const streams: http.ServerResponse[] = [];
/**
 * When the instance asked without pins, with none, pinned a page, pinned none again, and pinned the page the lane
 * shows; then the page it pinned, and the one the lane shows.
 */
const phases: {
  bare?: number;
  listed?: number;
  pinned?: number;
  unpinned?: number;
  shownPinned?: number;
  end?: number;
  pin?: string;
  shown?: string;
} = {};
let done = false;
let server: FakeServer;
let exitCode: number | null = null;
let output = '';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const VIEW = { type: 'view', width: 640, height: 400, fps: 4, full: true, layers: [], inspect: false };

/** Say a message on every worker's stream. */
function say(message: Record<string, unknown>): void {
  for (const res of streams) if (!res.writableEnded) res.write(`data: ${JSON.stringify(message)}\n\n`);
}

/** The `pages` messages posted from `from` to `to`. */
function pagesPosted(from: number, to: number): Array<Extract<WorkerToInstance, { type: 'pages' }>> {
  return posts.flatMap((p) =>
    p.at >= from && p.at < to && typeof p.message !== 'string' && p.message.type === 'pages' ? [p.message] : [],
  );
}

/** The frames posted as bytes from `from` to `to`. */
function frames(from: number, to: number): LiveWorkerFrame[] {
  return posts.flatMap((p) =>
    p.at >= from && p.at < to && typeof p.message !== 'string' && 'image' in p.message ? [p.message] : [],
  );
}

async function onReady(): Promise<void> {
  say(VIEW);
  say({ type: 'viewers', count: 1 });
  phases.bare = Date.now();
  await sleep(1500);
  say({ ...VIEW, pins: [] });
  phases.listed = Date.now();
  for (let waited = 0; waited < 5000 && !pagesPosted(phases.listed, Infinity).length; waited += 100) await sleep(100);
  const listed = pagesPosted(phases.listed, Infinity).slice(-1)[0];
  phases.pin = listed?.pages.find((page) => !page.shown)?.page;
  phases.shown = listed?.pages.find((page) => page.shown)?.page;
  say({ ...VIEW, pins: phases.pin ? [phases.pin] : [] });
  phases.pinned = Date.now();
  await sleep(2500);
  say({ ...VIEW, pins: [] });
  phases.unpinned = Date.now();
  await sleep(2000);
  say({ ...VIEW, pins: phases.shown ? [phases.shown] : [] });
  phases.shownPinned = Date.now();
  await sleep(1500);
  phases.end = Date.now();
  done = true;
}

beforeAll(async () => {
  if (!fs.existsSync(dist)) throw new Error(`${dist} is missing: run \`npm run reporter:build\` before this spec`);
  server = await startServer((req, res) => {
    const route = new URL(req.url, 'http://x').pathname;
    if (route === '/ready') {
      void onReady();
      return res.end();
    }
    if (route === '/done') return jsonRes(res, 200, { done });
    if (route === '/first' || route === '/second') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(PAGE(route === '/first' ? 'red' : 'blue'));
    }
    if (route === '/api/test-runs/setup') {
      return jsonRes(res, 200, {
        success: true,
        runId: RUN,
        projectId: 1,
        setupToken: 'setup-token',
        liveView: { key: KEY },
      });
    }
    if (route === `/api/test-runs/${RUN}/begin`) {
      return jsonRes(res, 200, { success: true, runId: RUN, streamToken: 'stream-token' });
    }
    if (route === `/api/test-runs/${RUN}/live-view`) {
      if (req.headers.authorization !== `Bearer ${KEY}`) return jsonRes(res, 401, { message: 'no key' });
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ ...VIEW, full: false })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'viewers', count: 0 })}\n\n`);
        streams.push(res);
        return;
      }
      if (req.headers['content-type'] === LIVE_FRAME_TYPE) {
        const decoded = decodeLiveMessage(req.bytes, { maxData: MAX_LIVE_FRAME });
        const frame = typeof decoded === 'string' ? decoded : readLiveWorkerFrame(decoded);
        posts.push({ at: Date.now(), message: frame });
        return typeof frame === 'string' ? jsonRes(res, 400, { message: frame }) : jsonRes(res, 200, {});
      }
      posts.push({ at: Date.now(), message: readWorkerToInstance(JSON.parse(req.body)) });
      return jsonRes(res, 200, { success: true });
    }
    if (route.startsWith('/api/')) return jsonRes(res, 200, { success: true });
    res.writeHead(404);
    res.end();
  });
  fs.mkdirSync(path.join(project, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(project, 'tests', 'pages.spec.cjs'), SPEC(server.url));
  fs.writeFileSync(
    path.join(project, 'playwright.config.cjs'),
    `const { defineConfig } = require('@playwright/test');
const { wrapConfig } = require(${JSON.stringify(dist)});
module.exports = wrapConfig(defineConfig({
  testDir: './tests',
  outputDir: './test-results',
  timeout: 60000,
  workers: 1,
  reporter: 'line',
  use: { headless: true, viewport: { width: 1280, height: 720 }, trace: 'off' },
}), { serverUrl: ${JSON.stringify(server.url)}, projectName: 'live-view-pinned-pages-spec', streamingBatchDelay: 50 });
`,
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ['PWDEBUG', 'PIWI_DASHBOARD_URL', 'PIWI_API_KEY', 'PIWI_PROJECT_NAME', 'PIWI_LIVE_VIEW']) {
    delete env[name];
  }
  for (const name of Object.keys(env)) if (detectCi({ [name]: env[name] })) delete env[name];
  env.CI = 'true';
  await new Promise<void>((resolve) => {
    execFile(
      process.execPath,
      [requireHere.resolve('@playwright/test/cli'), 'test'],
      { cwd: project, env, timeout: 120_000 },
      (error, stdout, stderr) => {
        exitCode = error ? ((error as { code?: number }).code ?? 1) : 0;
        output = `${stdout}\n${stderr}`;
        resolve();
      },
    );
  });
  for (const res of streams) res.end();
}, 180_000);

afterAll(async () => {
  await server?.close();
  fs.rmSync(project, { recursive: true, force: true });
});

describe('a lane’s pages on the team instance', () => {
  it('lists no pages to an instance that pins none', () => {
    expect(exitCode, output).toBe(0);
    expect(posts.filter((p) => typeof p.message === 'string')).toEqual([]);
    expect(pagesPosted(0, phases.listed!)).toEqual([]);
  });

  it('lists the lane’s two pages, the one it shows among them, once the instance says pins', () => {
    const listed = pagesPosted(phases.listed!, phases.end!);
    expect(listed.length).toBeGreaterThan(0);
    const { pages, test } = listed[0]!;
    expect(test).toBe('opens a second page');
    expect(pages.map((page) => new URL(page.url).pathname).sort()).toEqual(['/first', '/second']);
    expect(pages.filter((page) => page.shown)).toHaveLength(1);
    expect(pages.every((page) => page.width === 1280 && page.height === 720)).toBe(true);
  });

  it('streams the pinned page beside the lane’s, each frame naming it, until it is pinned no more', () => {
    expect(phases.pin).toMatch(/^p\d+$/);
    const pinned = frames(phases.pinned!, phases.unpinned!);
    expect(pinned.filter((frame) => frame.page === phases.pin).length).toBeGreaterThan(1);
    expect(pinned.filter((frame) => frame.page === undefined).length).toBeGreaterThan(1);
    expect(pinned.every((frame) => frame.page === undefined || frame.page === phases.pin)).toBe(true);
    // A frame already on its way as the pin went may still come; none after that.
    expect(frames(phases.unpinned! + 750, phases.shownPinned!).filter((frame) => frame.page)).toEqual([]);
    expect(frames(0, phases.pinned!).filter((frame) => frame.page)).toEqual([]);
  });

  it('streams a pin of the page the lane shows as the lane’s frames alone', () => {
    expect(phases.shown).toMatch(/^p\d+$/);
    const shown = frames(phases.shownPinned!, phases.end!);
    expect(shown.length).toBeGreaterThan(1);
    expect(shown.filter((frame) => frame.page)).toEqual([]);
  });
});

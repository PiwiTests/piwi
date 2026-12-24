#!/usr/bin/env node
/**
 * Captures screenshots of user-facing features against a real dev server — the
 * standard closing step for UI work: every change that adds or visibly reworks
 * a screen gets a scene here, and the captured images go into the final report
 * (see the "Feature screenshots" rule in app/AGENTS.md).
 *
 * Usage (from application/):
 *   node scripts/take-feature-screenshots.mjs                 # all scenes
 *   node scripts/take-feature-screenshots.mjs <scene> …       # just these
 *   node scripts/take-feature-screenshots.mjs --tag docs      # every docs illustration
 *   node scripts/take-feature-screenshots.mjs --list          # scenes, tags and output files
 *   node scripts/take-feature-screenshots.mjs --check         # docs images vs. scenes, no capture
 *   node scripts/take-feature-screenshots.mjs --url http://localhost:3002
 *   node scripts/take-feature-screenshots.mjs --freeze-now 2026-08-02T09:00:00Z
 *   node scripts/take-feature-screenshots.mjs <scene> --out ../docs/public/screenshots
 *   node scripts/take-feature-screenshots.mjs --route /test-run-cases/1140 --expand --height 2400
 *
 * Without --url the script boots its own dev server on port 3050 and tears it
 * down at the end; a missing dev DB is created and seeded first. With --url it
 * drives the server you point it at.
 *
 * `--route <path>` captures one page without registering a scene — the way to
 * look at any screen while verifying a change. It gets the same server, the
 * same hydration and settle waits, and writes `.screens/route-<slug>.png`.
 * `--expand` unfolds every collapsed section first; `--width` and `--height`
 * size the viewport (the dashboard scrolls inside a panel, so a taller viewport
 * is how more of a page gets into one image); `--name` picks the file stem.
 *
 * Every scene declares a `mode`: `web` (the default) captures the dashboard as
 * a browser serves it, `tour` the same with the demo's guided tour switched on
 * (`NUXT_PUBLIC_DEMO_TOUR=true`), for scenes of the tour itself, and `desktop`
 * captures the Tauri shell — the server runs with `NUXT_PUBLIC_DESKTOP=true`
 * and a mocked Tauri IPC bridge is injected into the page, so no shell build is
 * needed. A desktop scene can shape what the mock answers (linked folder,
 * inspection result). `demo` captures the built demo SPA (run
 * `npm run app:generate:demo` first), served from its `/demo/` sub-path with
 * its service worker answering from the in-browser seed, for what only the
 * demo build does, such as its assistant's prepared answers. A run covering
 * several modes boots one server per mode, web first. With `--url`, every
 * scene drives that one server, so point a tour scene at a server started with
 * `NUXT_PUBLIC_DEMO_TOUR=true`, and a demo scene at a served demo's base
 * (`http://localhost:4173/demo`).
 *
 * Output goes where the scene's `out` says: `screens` → `.screens/` (gitignored
 * report artifacts) and `docs` → `apps/docs/public/screenshots/` (committed
 * illustrations). `--out <dir>` overrides both.
 */

import { createRequire } from 'module';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { zipSync } from 'fflate';

import { drawAnnotations, clearAnnotations } from './screenshot-annotations.mjs';
import { resolveChromium, startServer, waitForPortFree } from './lib/dev-server.mjs';
import { waitForHydration, settlePage } from './lib/page-waits.mjs';
import { SUSPECT_SCENE_CLUSTER, SUSPECT_SCENE_EXECUTION, withSceneChanges } from './lib/suspect-lines-scene.mjs';
import {
  COVERAGE_SCENE_EXECUTION,
  COVERAGE_SCENE_PROJECT,
  COVERAGE_SCENE_SUSPECT_LINES,
  SERVER_COVERAGE_SCENE_EXECUTION,
  coverageSceneSource,
} from './lib/coverage-scene.mjs';
import { ORDER_SCENE, orderSceneSource } from './lib/coverage-insights-scene.mjs';
import { READY_INSPECTION, bridgeScript } from './lib/desktop-bridge.mjs';
import { BUILT_DEMO_BASE, BUILT_DEMO_ROOT, serveBuiltDemo } from './lib/built-demo.mjs';
import { DEMO_BUG_REPORTS, DEMO_CLUSTERS, DEMO_EXECUTIONS, DEMO_RUNS, DEMO_TESTS } from '../shared/demo/demo-refs.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const sharp = require('sharp');

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_DIR = join(__dirname, '..');
const DOCS_SHOTS_DIR = join(APP_DIR, '..', 'docs', 'public', 'screenshots');

/** Where a scene's images land. `screens` is gitignored; `docs` is committed. */
const OUT_TARGETS = {
  screens: join(APP_DIR, '.screens'),
  docs: DOCS_SHOTS_DIR,
};

const DEFAULT_VIEWPORT = { width: 1280, height: 860 };

/** The folders the link dialog finds for a project in the desktop scenes: one a run came from, one clone. */
const LINK_FOLDER_SUGGESTIONS = [
  { path: '/home/dev/code/acme-shop/e2e', playwrightConfig: 'playwright.config.ts', specsFound: 12, source: 'run' },
  {
    path: '/home/dev/code/acme-shop-review/e2e',
    playwrightConfig: 'playwright.config.ts',
    specsFound: 12,
    source: 'clone',
  },
];

/** A monorepo's root picked by hand: no config at its root, none of the tests, the config folder below it. */
const MONOREPO_ROOT_CHECK = {
  path: '/home/dev/code/acme-shop',
  exists: true,
  playwrightConfig: null,
  specsChecked: 12,
  specsFound: 0,
  missingSpecs: ['tests/checkout.spec.ts'],
  repository: null,
  sameRepository: null,
  fits: false,
  alternatives: [
    { path: '/home/dev/code/acme-shop/e2e', playwrightConfig: 'playwright.config.ts', specsFound: 12, source: 'below' },
  ],
};

/**
 * A real Playwright 1.63 trace recorded with `snapshots: { dom, aria, screen }`,
 * ingested by the failing-step-evidence scene so the timeline can show the page
 * captured at the failing step. The seeded demo traces predate 1.63, so this
 * feature can only be driven from a genuine snapshot-bearing trace.
 */
const TRACE_SNAPSHOT_FIXTURE = join(APP_DIR, 'tests', 'fixtures', 'trace-aria-screen-1.63.zip');
const TRACE_SNAPSHOT_CASE = {
  title: 'checkout — cancel is gone after paying',
  location: 'tests/checkout.spec.ts:12:3',
  retries: 0,
};

/** POST to the server, retrying while the dev server compiles the API route on its first hit. */
async function postRetrying(request, base, path, options) {
  let last;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 3000));
    try {
      const res = await request.post(`${base}${path}`, options);
      if (res.ok()) return res;
      last = new Error(`${path} → ${res.status()}`);
    } catch (error) {
      last = error;
    }
  }
  throw last ?? new Error(`could not POST ${path}`);
}

/**
 * Start a run, push one failing case with a marked failing step, and upload the
 * 1.63 trace fixture for it. Returns its executionId. Retries the pushes while
 * the dev server compiles the API routes on first hit.
 */
async function ingestTraceSnapshotCase(request, base) {
  const trace = readFileSync(TRACE_SNAPSHOT_FIXTURE);
  const traceHash = createHash('sha256').update(trace).digest('hex');
  const post = (path, options) => postRetrying(request, base, path, options);

  const started = await (
    await post('/api/test-runs/start', {
      data: { projectName: 'trace-snapshots', startTime: new Date().toISOString() },
    })
  ).json();
  const { runId, streamToken } = started;

  await post(`/api/test-runs/${runId}/events`, {
    data: {
      streamToken,
      testCases: [
        {
          type: 'complete',
          ...TRACE_SNAPSHOT_CASE,
          status: 'failed',
          duration: 2000,
          error:
            "TimeoutError: locator.click: Timeout 1500ms exceeded.\n  - waiting for getByRole('button', { name: 'Cancel' })",
          steps: [
            { title: 'Navigate to "data:text/html"', category: 'navigation', duration: 40, startTime: 0 },
            { title: 'Fill "a@b.test"', category: 'input', duration: 20, startTime: 50 },
            { title: 'Click "Pay now"', category: 'click', duration: 30, startTime: 80 },
            { title: 'Click "Cancel"', category: 'click', duration: 1500, startTime: 300, failed: true },
          ],
        },
      ],
    },
  });

  const upload = await post(`/api/test-runs/${runId}/case-files`, {
    multipart: {
      streamToken,
      testCase: JSON.stringify(TRACE_SNAPSHOT_CASE),
      trace_hash: traceHash,
      trace: { name: 'trace.zip', mimeType: 'application/zip', buffer: trace },
    },
  });
  return (await upload.json()).executionId;
}

/**
 * Upload a run whose test failed its first attempt on a click and passed its retry, each attempt with its trace
 * (`tests/fixtures/attempt-call-log/`), so the Attempts tab compares the click's call logs. Returns the passing
 * attempt's executionId.
 */
async function ingestAttemptCallLogRun(request, base) {
  const traceZip = (name) =>
    Buffer.from(
      zipSync({
        'trace.trace': new Uint8Array(
          readFileSync(join(APP_DIR, 'tests', 'fixtures', 'attempt-call-log', `${name}.trace`)),
        ),
      }),
    );
  const startTime = Date.now();
  const attempts = [
    { retry: 0, status: 'failed', duration: 8400, startedAt: startTime },
    { retry: 1, status: 'passed', duration: 700, startedAt: startTime + 9000 },
  ];
  const pay = { title: 'pays with a saved card', location: 'tests/checkout.spec.ts:42:18' };
  const res = await postRetrying(request, base, '/api/test-runs/upload', {
    multipart: {
      projectName: 'attempt-call-log',
      testRun: JSON.stringify({
        status: 'passed',
        startTime: new Date(startTime).toISOString(),
        duration: 10_000,
        totalTests: 1,
        passedTests: 1,
        failedTests: 0,
        skippedTests: 0,
      }),
      testCases: JSON.stringify([
        {
          ...pay,
          status: 'failed',
          duration: 8400,
          retries: 0,
          attempts: attempts.slice(0, 1),
          error:
            "TimeoutError: locator.click: Timeout 8000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Pay' })",
        },
        { ...pay, status: 'passed', duration: 700, retries: 1, attempts },
      ]),
      trace_0: { name: 'trace.zip', mimeType: 'application/zip', buffer: traceZip('failing') },
      trace_1: { name: 'trace.zip', mimeType: 'application/zip', buffer: traceZip('passing') },
    },
  });
  const { runId } = await res.json();
  const run = await (await request.get(`${base}/api/test-runs/${runId}`)).json();
  return run.testCases.find((c) => c.status === 'passed').executionId;
}

/**
 * A test whose beforeEach hook failed, as the reporter records it from
 * Playwright 1.63 (taken from a real run): the hook and its fixtures under
 * `Before Hooks`, the failing click inside the hook, the capture's own
 * attachments and the teardown under `After Hooks`. Start times are offsets
 * from the test's start, in ms.
 */
const HOOK_FAILURE_CASE = { title: 'renames the profile', location: 'tests/profile.spec.ts:9:3', retries: 0 };
const HOOK_FAILURE_ERROR =
  "TimeoutError: locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Edit profile' })\n\n    at tests/profile.spec.ts:6:62";
const HOOK_FAILURE_TIMEOUT = { message: 'TimeoutError: locator.click: Timeout 1500ms exceeded.' };
const HOOK_FAILURE_STEPS = [
  {
    title: 'Before Hooks',
    category: 'hook',
    depth: 0,
    at: 0,
    duration: 1637,
    failed: true,
    error: HOOK_FAILURE_TIMEOUT,
  },
  {
    title: 'beforeEach hook',
    category: 'hook',
    depth: 1,
    at: 0,
    duration: 1637,
    failed: true,
    error: HOOK_FAILURE_TIMEOUT,
    location: 'tests/profile.spec.ts:4:8',
  },
  { title: 'Fixture "piwiCapture"', category: 'fixture', depth: 2, at: 6, duration: 0 },
  { title: 'Fixture "context"', category: 'fixture', depth: 2, at: 6, duration: 13 },
  { title: 'Create context', category: 'other', depth: 3, at: 7, duration: 6 },
  { title: 'Fixture "page"', category: 'fixture', depth: 2, at: 20, duration: 59 },
  { title: 'Create page', category: 'other', depth: 3, at: 20, duration: 59 },
  {
    title: 'Navigate',
    subtitle: '/account',
    category: 'navigation',
    depth: 2,
    at: 80,
    duration: 51,
    location: 'tests/profile.spec.ts:5:16',
  },
  {
    title: 'Click',
    subtitle: "getByRole('button', { name: 'Edit profile' })",
    category: 'action',
    depth: 2,
    at: 132,
    duration: 1505,
    failed: true,
    error: HOOK_FAILURE_TIMEOUT,
    params: { locator: "getByRole('button', { name: 'Edit profile' })" },
    location: 'tests/profile.spec.ts:6:62',
  },
  { title: 'After Hooks', category: 'hook', depth: 0, at: 1638, duration: 138 },
  { title: 'Fixture "page"', category: 'fixture', depth: 1, at: 1678, duration: 0 },
  { title: 'Fixture "context"', category: 'fixture', depth: 1, at: 1678, duration: 88 },
  { title: 'Close context', category: 'other', depth: 2, at: 1748, duration: 18 },
  { title: 'Fixture "piwiCapture"', category: 'fixture', depth: 1, at: 1766, duration: 4 },
  { title: 'Attach "piwi-locators"', category: 'attach', depth: 2, at: 1767, duration: 0 },
  { title: 'Attach "piwi-network"', category: 'attach', depth: 2, at: 1769, duration: 0 },
  { title: 'Worker Cleanup', category: 'hook', depth: 0, at: 1776, duration: 59 },
  { title: 'Fixture "browser"', category: 'fixture', depth: 1, at: 1777, duration: 56 },
];

/**
 * Report one run through the streaming API — start, one completed case, finish
 * — and return its id and the case's executionId. `metadata` is the run's
 * (its `scm` block is what the cluster page's "What changed" line reads).
 */
async function ingestRun(request, base, { projectName, metadata, testCase, startTime }) {
  const post = (path, options) => postRetrying(request, base, path, options);
  const started = await (
    await post('/api/test-runs/start', {
      data: { projectName, startTime: new Date(startTime).toISOString(), totalTests: 1, metadata },
    })
  ).json();
  const { runId, streamToken } = started;
  await post(`/api/test-runs/${runId}/events`, {
    data: { streamToken, testCases: [{ type: 'complete', ...testCase }] },
  });
  const failed = testCase.status !== 'passed';
  await post(`/api/test-runs/${runId}/finish`, {
    data: {
      streamToken,
      status: failed ? 'failed' : 'passed',
      duration: testCase.duration,
      totalTests: 1,
      passedTests: failed ? 0 : 1,
      failedTests: failed ? 1 : 0,
    },
  });
  const run = await (await request.get(`${base}/api/test-runs/${runId}`)).json();
  return { runId, executionId: run.testCases?.[0]?.executionId ?? null };
}

/** The hook-failure case, its steps placed at `startTime`. */
function hookFailureCase(startTime) {
  return {
    ...HOOK_FAILURE_CASE,
    status: 'failed',
    duration: 1835,
    error: HOOK_FAILURE_ERROR,
    steps: HOOK_FAILURE_STEPS.map(({ at, ...step }) => ({ ...step, startTime: startTime + at })),
  };
}

/** The hook-failure execution both widths of its scene open, reported once per session. */
let hookFailureExecution;

function reportHookFailure(request, base) {
  hookFailureExecution ??= (async () => {
    const startTime = Date.now() - 5_000;
    const { executionId } = await ingestRun(request, base, {
      projectName: 'profile-e2e',
      testCase: hookFailureCase(startTime),
      startTime,
    });
    if (!executionId) throw new Error('the hook-failure run has no execution');
    return executionId;
  })();
  return hookFailureExecution;
}

/**
 * A test that probes an optional dialog inside a `try`/`catch`, then fails on a
 * strict mode violation inside a `test.step`, as the reporter records it from
 * Playwright 1.63 (taken from a real run): the caught probe carries its error
 * and the reporter's `recovered` mark. Start times are offsets from the test's
 * start, in ms.
 */
const CAUGHT_ERROR_CASE = {
  title: 'saves the report and checks the download link',
  location: 'tests/downloads.spec.ts:3:5',
  retries: 0,
};
const CAUGHT_ERROR_PROBE = {
  message:
    "Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole('dialog').getByRole('button', { name: 'Confirm' })\nExpected: visible\nTimeout: 500ms\nError: element(s) not found",
  location: '/work/shop/tests/downloads.spec.ts:15:27',
};
const CAUGHT_ERROR_FATAL = {
  message:
    "Error: expect(locator).toBeEnabled() failed\n\nLocator: locator('.carousel').getByRole('link', { name: '' })\nExpected: enabled\nError: strict mode violation: locator('.carousel').getByRole('link', { name: '' }) resolved to 2 elements:\n    1) <a href=\"/files/1\"></a> aka getByRole('link').first()\n    2) <a href=\"/files/2\"></a> aka getByRole('link').nth(1)",
  location: '/work/shop/tests/downloads.spec.ts:26:77',
};
const CAUGHT_ERROR_STEPS = [
  {
    title: 'Set content',
    category: 'other',
    depth: 0,
    at: 0,
    duration: 23,
    location: '/work/shop/tests/downloads.spec.ts:4:14',
  },
  {
    title: 'Expect "toBeVisible"',
    subtitle: "getByRole('dialog').getByRole('button', { name: 'Confirm' })",
    category: 'assertion',
    depth: 0,
    at: 29,
    duration: 509,
    failed: true,
    recovered: true,
    error: CAUGHT_ERROR_PROBE,
    location: '/work/shop/tests/downloads.spec.ts:15:27',
  },
  {
    title: 'Click',
    subtitle: "getByRole('button', { name: 'Save' })",
    category: 'action',
    depth: 0,
    at: 539,
    duration: 32,
    location: '/work/shop/tests/downloads.spec.ts:22:52',
  },
  {
    title: 'Check the download link',
    category: 'test.step',
    depth: 0,
    at: 572,
    duration: 19,
    failed: true,
    error: CAUGHT_ERROR_FATAL,
    location: '/work/shop/tests/downloads.spec.ts:24:3',
  },
  {
    title: 'Expect "toBeEnabled"',
    subtitle: "locator('.carousel').getByRole('link', { name: '' })",
    category: 'assertion',
    depth: 1,
    at: 574,
    duration: 17,
    failed: true,
    error: CAUGHT_ERROR_FATAL,
    location: '/work/shop/tests/downloads.spec.ts:26:77',
  },
];

/** The caught-error execution both widths of its scene open, reported once per session. */
let caughtErrorExecution;

function reportCaughtError(request, base) {
  caughtErrorExecution ??= (async () => {
    const startTime = Date.now() - 5_000;
    const { executionId } = await ingestRun(request, base, {
      projectName: 'downloads-e2e',
      testCase: {
        ...CAUGHT_ERROR_CASE,
        status: 'failed',
        duration: 640,
        error: `${CAUGHT_ERROR_FATAL.message}\n\n    at tests/downloads.spec.ts:26:77`,
        steps: CAUGHT_ERROR_STEPS.map(({ at, ...step }) => ({ ...step, startTime: startTime + at })),
      },
      startTime,
    });
    if (!executionId) throw new Error('the caught-error run has no execution');
    return executionId;
  })();
  return caughtErrorExecution;
}

/**
 * A report test whose two last passing runs click *Load report* in 600 ms and
 * fetch the report in 300 ms, then a failure where both take several times as
 * long, though neither takes a third of the 9 s test: the timeline colors them
 * against their usual time. Start times are offsets from the test's start.
 */
const USUAL_DURATION_CASE = { title: 'opens the monthly report', location: 'tests/reports.spec.ts:8:3', retries: 0 };
const USUAL_DURATION_ERROR =
  'Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: "12 rows"\nReceived: "0 rows"\n\n    at tests/reports.spec.ts:14:52';

function usualDurationCase(startTime, { failed, duration, clickMs, reportId, reportMs }) {
  const steps = [
    { title: "page.goto('/reports')", category: 'navigation', at: 0, duration: 1200 },
    { title: "page.waitForLoadState('networkidle')", category: 'wait', at: 1300, duration: 2600 },
    { title: "getByRole('button', { name: 'Load report' }).click()", category: 'action', at: 4000, duration: clickMs },
    {
      title: 'Expect "toBe"',
      category: 'assertion',
      at: 4100 + clickMs,
      duration: 3,
      ...(failed ? { failed: true } : {}),
    },
  ];
  const requests = [
    { method: 'GET', url: 'https://reports.example.com/reports', duration: 180, at: 100, resourceType: 'document' },
    {
      method: 'GET',
      url: `https://reports.example.com/api/report/${reportId}`,
      duration: reportMs,
      at: 4100,
      resourceType: 'fetch',
    },
  ];
  return {
    ...USUAL_DURATION_CASE,
    status: failed ? 'failed' : 'passed',
    duration,
    startedAt: startTime,
    ...(failed ? { error: USUAL_DURATION_ERROR } : {}),
    steps: steps.map(({ at, ...step }) => ({ ...step, startTime: startTime + at })),
    networkRequests: requests.map(({ at, ...req }) => ({ ...req, status: 200, startTime: startTime + at })),
  };
}

/** The usual-duration execution its scene opens, reported once per session. */
let usualDurationExecution;

function reportUsualDuration(request, base) {
  usualDurationExecution ??= (async () => {
    const projectName = 'reports-e2e';
    for (const hoursAgo of [2, 1]) {
      const startTime = Date.now() - hoursAgo * 60 * 60_000;
      const passing = { failed: false, duration: 5000, clickMs: 600, reportId: hoursAgo, reportMs: 300 };
      await ingestRun(request, base, { projectName, testCase: usualDurationCase(startTime, passing), startTime });
    }
    const startTime = Date.now() - 15_000;
    const failing = { failed: true, duration: 9000, clickMs: 2500, reportId: 3, reportMs: 1600 };
    const { executionId } = await ingestRun(request, base, {
      projectName,
      testCase: usualDurationCase(startTime, failing),
      startTime,
    });
    if (!executionId) throw new Error('the usual-duration run has no execution');
    return executionId;
  })();
  return usualDurationExecution;
}

/**
 * A run on three workers with `retries: 2`, as Playwright schedules it: a
 * failed attempt ends its worker process, and the retry runs in the next free
 * worker. "applies a discount code" fails, then passes on a retry in the new
 * process of its lane; "pays with a saved card" fails all three attempts, the
 * last one picked up by worker 2's process, free by then. Offsets are ms from
 * the run's start; `retry` is the attempt's retry index.
 */
const RETRIED_RUN_CASES = [
  { title: 'shows the product list', worker: 0, at: 0, duration: 3200 },
  { title: 'applies a discount code', worker: 0, at: 3300, duration: 5500, failed: true },
  { title: 'updates the shipping address', worker: 3, at: 9800, duration: 3700 },
  { title: 'pays with a saved card', worker: 3, at: 13600, duration: 6200, failed: true, retry: 1 },
  { title: 'pays with a saved card', worker: 2, at: 20900, duration: 6200, failed: true, retry: 2 },
  { title: 'signs in with a password', worker: 1, at: 0, duration: 2500 },
  { title: 'pays with a saved card', worker: 1, at: 2600, duration: 5800, failed: true },
  { title: 'applies a discount code', worker: 4, at: 9300, duration: 4500, retry: 1 },
  { title: 'exports the invoice', worker: 4, at: 13900, duration: 2600 },
  { title: 'searches by SKU', worker: 4, at: 16600, duration: 2400 },
  { title: 'shows the order history', worker: 4, at: 19100, duration: 3100 },
  { title: 'filters by category', worker: 2, at: 0, duration: 4500 },
  { title: 'sorts by price', worker: 2, at: 4600, duration: 2400 },
  { title: 'adds a review', worker: 2, at: 7100, duration: 3900 },
  { title: 'removes an item', worker: 2, at: 11100, duration: 2900 },
  { title: 'checks out as a guest', worker: 2, at: 14100, duration: 3400 },
  { title: 'prints the receipt', worker: 2, at: 17600, duration: 3200 },
];

/** The retried run's id, reported once per session. */
let retriedRun;

function reportRetriedRun(request, base) {
  retriedRun ??= (async () => {
    const post = (path, options) => postRetrying(request, base, path, options);
    const startTime = Date.now() - 60_000;
    const titles = [...new Set(RETRIED_RUN_CASES.map((c) => c.title))];
    const { runId, streamToken } = await (
      await post('/api/test-runs/start', {
        data: {
          projectName: 'checkout-retries',
          startTime: new Date(startTime).toISOString(),
          totalTests: titles.length,
        },
      })
    ).json();
    const attempt = (c) => ({
      retry: c.retry ?? 0,
      status: c.failed ? 'failed' : 'passed',
      duration: c.duration,
      startedAt: startTime + c.at,
    });
    const testCases = RETRIED_RUN_CASES.map((c) => ({
      type: 'complete',
      title: c.title,
      location: `tests/checkout.spec.ts:${titles.indexOf(c.title) * 8 + 3}:5`,
      status: c.failed ? 'failed' : 'passed',
      duration: c.duration,
      error: c.failed ? "Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole('alert')" : null,
      retries: c.retry ?? 0,
      attempts: RETRIED_RUN_CASES.filter((o) => o.title === c.title && (o.retry ?? 0) <= (c.retry ?? 0))
        .map(attempt)
        .sort((a, b) => a.retry - b.retry),
      workerIndex: c.worker,
      startedAt: startTime + c.at,
      browser: { projectName: 'chromium', browserName: 'chromium' },
    }));
    await post(`/api/test-runs/${runId}/events`, { data: { streamToken, testCases } });
    await post(`/api/test-runs/${runId}/finish`, {
      data: {
        streamToken,
        status: 'failed',
        duration: 27100,
        totalTests: titles.length,
        passedTests: titles.length - 1,
        failedTests: 1,
        flakyTests: 1,
      },
    });
    return runId;
  })();
  return retriedRun;
}

/**
 * The checkout a CI test of `run-live-view` is on: its Pay button stays disabled while the card is checked, so the
 * test's click on it waits.
 */
const LIVE_VIEW_CHECKOUT = `<!doctype html><meta charset="utf-8"><style>
body { margin: 0; font: 16px system-ui, sans-serif; background: #f6f7f9; color: #1f2933 }
header { background: #1f2933; color: #fff; padding: 16px 32px; font-weight: 600 }
main { display: grid; grid-template-columns: 1fr 360px; gap: 32px; padding: 32px }
section { background: #fff; border-radius: 8px; padding: 8px 24px 24px; box-shadow: 0 1px 2px rgb(0 0 0 / 8%) }
label { display: block; margin: 14px 0 4px; font-size: 14px }
input { display: block; width: 100%; box-sizing: border-box; margin-top: 4px; padding: 10px; border: 1px solid #cbd2d9; border-radius: 6px; font: inherit }
button { margin-top: 24px; width: 100%; padding: 12px; border: 0; border-radius: 6px; background: #9aa5b1; color: #fff; font: 600 16px system-ui, sans-serif }
.row { display: flex; justify-content: space-between; margin: 10px 0 }
.note { color: #52606d; font-size: 14px }
</style>
<header>Checkout</header>
<main>
  <section>
    <h2>Payment</h2>
    <label>Email <input value="jo@example.test"></label>
    <label>Card number <input value="4242 4242 4242 4242"></label>
    <label>Password <input type="password" value="correct horse"></label>
    <p class="note">Checking your card…</p>
    <button disabled>Pay €84.90</button>
  </section>
  <section>
    <h2>Order</h2>
    <div class="row"><span>Running shoes</span><span>€79.90</span></div>
    <div class="row"><span>Delivery</span><span>€5.00</span></div>
    <hr>
    <div class="row"><b>Total</b><b>€84.90</b></div>
  </section>
</main>`;

/** The card issuer's check the test of `run-live-view-pages` opened as a popup beside the checkout. */
const LIVE_VIEW_ISSUER_CHECK = `<!doctype html><meta charset="utf-8"><style>
body { margin: 0; font: 16px system-ui, sans-serif; background: #fff; color: #1f2933 }
header { background: #0b4f6c; color: #fff; padding: 14px 24px; font-weight: 600 }
main { padding: 24px }
input { display: block; width: 100%; box-sizing: border-box; margin-top: 8px; padding: 10px; border: 1px solid #cbd2d9; border-radius: 6px; font: 20px ui-monospace, monospace; letter-spacing: 6px }
button { margin-top: 20px; width: 100%; padding: 12px; border: 0; border-radius: 6px; background: #0b4f6c; color: #fff; font: 600 16px system-ui, sans-serif }
.note { color: #52606d; font-size: 14px }
</style>
<header>Example Bank · Secure check</header>
<main>
  <h2>Confirm your payment</h2>
  <p>Shop Example asks for <b>€84.90</b> from the card ending 4242.</p>
  <p class="note">Enter the code we sent to your phone ending 17.</p>
  <label>Code <input value="" placeholder="······"></label>
  <button>Confirm</button>
</main>`;

/** The other pages the workers of `run-watch-all` are on: a search, a cart and a sign-in. */
const WATCH_ALL_PAGES = {
  search: `<!doctype html><meta charset="utf-8"><style>
body { margin: 0; font: 16px system-ui, sans-serif; background: #f6f7f9; color: #1f2933 }
header { background: #1f2933; color: #fff; padding: 16px 32px; font-weight: 600 }
main { padding: 32px } input { width: 420px; padding: 10px; border: 1px solid #cbd2d9; border-radius: 6px; font: inherit }
.grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 20px; margin-top: 24px }
.card { background: #fff; border-radius: 8px; padding: 16px; box-shadow: 0 1px 2px rgb(0 0 0 / 8%) }
.img { height: 120px; border-radius: 6px; background: linear-gradient(135deg, #c3dafe, #e9d8fd) }
</style>
<header>Shop</header>
<main>
  <input placeholder="Search" value="Nordwind">
  <div class="grid">
    <div class="card"><div class="img"></div><p>Nordwind trail runner</p><b>€89.00</b></div>
    <div class="card"><div class="img"></div><p>Nordwind rain jacket</p><b>€129.00</b></div>
    <div class="card"><div class="img"></div><p>Nordwind day pack</p><b>€59.00</b></div>
    <div class="card"><div class="img"></div><p>Nordwind cap</p><b>€19.00</b></div>
  </div>
</main>`,
  cart: `<!doctype html><meta charset="utf-8"><style>
body { margin: 0; font: 16px system-ui, sans-serif; background: #f6f7f9; color: #1f2933 }
header { background: #1f2933; color: #fff; padding: 16px 32px; font-weight: 600; display: flex; justify-content: space-between }
main { padding: 32px; max-width: 720px } section { background: #fff; border-radius: 8px; padding: 8px 24px 24px }
.row { display: flex; justify-content: space-between; margin: 12px 0 }
</style>
<header><span>Shop</span><span>Signed in as jo@example.test · Cart (2)</span></header>
<main><section>
  <h2>Your cart</h2>
  <div class="row"><span>Running shoes</span><span>€79.90</span></div>
  <div class="row"><span>Socks, 3 pairs</span><span>€12.00</span></div>
  <hr><div class="row"><b>Total</b><b>€91.90</b></div>
</section></main>`,
  signIn: `<!doctype html><meta charset="utf-8"><style>
body { margin: 0; font: 16px system-ui, sans-serif; background: #f6f7f9; color: #1f2933; display: grid; place-items: center; height: 100vh }
section { background: #fff; border-radius: 8px; padding: 32px; width: 380px; box-shadow: 0 1px 2px rgb(0 0 0 / 8%); text-align: center }
</style>
<section>
  <h2>Check your inbox</h2>
  <p>We sent a sign-in link to jo@example.test.</p>
  <p style="color: #52606d; font-size: 14px">It expires in 15 minutes.</p>
</section>`,
};

/**
 * The call log of the click `run-live-view` shows, as its worker posts it 6.4 s into the wait: Playwright 1.64's log
 * of a click on a disabled button, folded as the worker folds it.
 */
const LIVE_VIEW_CALL_LINES = [
  "- waiting for getByRole('button', { name: 'Pay' })",
  '  - locator resolved to <button disabled>Pay €84.90</button>',
  '- attempting click action',
  '  2 × waiting for element to be visible, enabled and stable',
  '    - element is not enabled',
  '  - retrying click action',
  '  - waiting 20ms',
  '  2 × waiting for element to be visible, enabled and stable',
  '    - element is not enabled',
  '  - retrying click action',
  '    - waiting 100ms',
  '  11 × waiting for element to be visible, enabled and stable',
  '     - element is not enabled',
  '   - retrying click action',
  '     - waiting 500ms',
];

/**
 * A worker's stream to the run's live view, held as a CI worker holds it: while it is open, the run page offers Watch
 * on the test the worker runs. `after` names the run it continues, as a run its editor window shares after another;
 * `slot` the worker's lane, from a reporter that says it, and `features` what the worker can do (`hold`: it holds a
 * failing CI test for its controllers).
 */
function holdLiveWorkerStream(base, runId, key, after = null, slot = null, features = null) {
  const client = base.startsWith('https:') ? https : http;
  const continues = after === null ? '' : `&after=${after}`;
  const lane = slot === null ? '' : `&slot=${slot}`;
  const can = features === null ? '' : `&features=${features}`;
  const request = client.request(`${base}/api/test-runs/${runId}/live-view?worker=0${continues}${lane}${can}`, {
    headers: { Accept: 'text/event-stream', Authorization: `Bearer ${key}` },
  });
  request.on('response', (response) => response.resume());
  request.on('error', () => {});
  request.end();
  return () => request.destroy();
}

/**
 * The page events the worker of `run-live-view-layers` posts, oldest first: the API call that seeded its cart, a
 * console error, a save that waits, then fails with the exception the backend logged for it.
 */
const LIVE_LAYERS_EVENTS = [
  {
    kind: 'api',
    method: 'POST',
    url: 'https://shop.example.test/api/test/carts',
    status: 201,
    ms: 84,
    failure: null,
  },
  {
    kind: 'console',
    text: "TypeError: Cannot read properties of undefined (reading 'brand')\n    at cardBrand (checkout.js:41:18)",
  },
  {
    kind: 'request-pending',
    id: 12,
    method: 'POST',
    url: 'https://shop.example.test/api/payments/verify',
    ms: 5_000,
    done: false,
  },
  {
    kind: 'request-pending',
    id: 12,
    method: 'POST',
    url: 'https://shop.example.test/api/payments/verify',
    ms: 15_000,
    done: false,
  },
  {
    kind: 'request-failed',
    method: 'POST',
    url: 'https://shop.example.test/api/payments/verify',
    status: 502,
    failure: null,
  },
  {
    kind: 'backend',
    method: 'POST',
    url: 'https://shop.example.test/api/payments/verify',
    status: 502,
    level: 'error',
    text: 'PaymentGatewayTimeoutException: the card issuer did not answer within 15 s',
  },
];

/** The calls of `run-live-view-layers`' test that ended, each with the page as its filmstrip shows it after the call. */
const LIVE_LAYERS_CALLS = [
  { call: 'call@41', title: 'Navigate to "/checkout"', fill: {} },
  { call: 'call@47', title: 'Fill "jo@example.test" getByLabel(\'Email\')', fill: { email: 'jo@example.test' } },
  {
    call: 'call@52',
    title: "Fill getByLabel('Card number')",
    fill: { email: 'jo@example.test', card: '4242 4242 4242 4242' },
  },
  {
    call: 'call@55',
    title: "Fill getByLabel('Password')",
    fill: { email: 'jo@example.test', card: '4242 4242 4242 4242', password: 'correct horse' },
  },
];

/** One live message, as a worker posts an image of its filmstrip: the header's length, the header, the data's, the data. */
function liveMessage(header, data) {
  const json = Buffer.from(JSON.stringify(header));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(json.length);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  return Buffer.concat([head, json, size, data]);
}

/**
 * A run still going on three workers, 48 s in: each worker finished a few tests
 * and runs one more, and the reporter posted what it measured so far (the
 * machine's CPU every second, the run's memory and each worker's CPU and memory
 * every five, and the pages each worker holds open, one more after every test
 * on worker 1). Nothing finishes it, so the run page draws it live.
 */
async function reportLiveRunWithResources(request, base) {
  const post = (path, options) => postRetrying(request, base, path, options);
  const startTime = Date.now() - 48_000;
  const tests = [];
  for (let worker = 0; worker < 3; worker++) {
    let at = 1500 + worker * 400;
    for (let i = 0; i < 4; i++) {
      const duration = 7000 + ((worker * 5 + i * 3) % 7) * 900;
      tests.push({ worker, at, duration, title: `checkout step ${worker * 4 + i + 1}`, running: i === 3 });
      at += duration + 400;
    }
  }
  const { runId, streamToken } = await (
    await post('/api/test-runs/start', {
      data: { projectName: 'checkout-live', startTime: new Date(startTime).toISOString(), totalTests: 16 },
    })
  ).json();
  const browser = { projectName: 'chromium', browserName: 'chromium' };
  const testCases = tests.map((t, i) => ({
    type: t.running ? 'begin' : 'complete',
    title: t.title,
    location: `tests/checkout.spec.ts:${i * 8 + 3}:5`,
    ...(t.running ? {} : { status: 'passed', duration: t.duration, retries: 0 }),
    workerIndex: t.worker,
    startedAt: startTime + t.at,
    browser,
  }));
  await post(`/api/test-runs/${runId}/events`, { data: { streamToken, testCases } });

  const wave = (n) => (Math.sin(n * 1.7) + Math.sin(n * 0.45)) / 2;
  const cpuPct = Array.from({ length: 47 }, (_, i) => [(i + 1) * 1000, Math.round(58 + 14 * wave(i) + i * 0.5)]);
  const memoryBytes = Array.from({ length: 10 }, (_, i) => [i * 5000, Math.round((2.1 + i * 0.28) * 1024 ** 3)]);
  const pages = [0, 1, 2].map((worker) => {
    const done = tests.filter((t) => t.worker === worker && !t.running);
    // Worker 1 leaves each test's page open; the others close it.
    const points =
      worker === 1
        ? done.map((t, i) => [t.at, i + 1])
        : done.flatMap((t) => [
            [t.at, 1],
            [t.at + t.duration, 0],
          ]);
    return {
      worker,
      points: [...points, [tests.find((t) => t.worker === worker && t.running).at, worker === 1 ? 4 : 1]],
    };
  });
  const workers = [0, 1, 2].map((worker) => ({
    worker,
    cpuCores: Array.from({ length: 9 }, (_, i) => [
      (i + 1) * 5000,
      Math.round((0.6 + 0.3 * wave(i + worker) + (worker === 1 ? i * 0.12 : 0)) * 100) / 100,
    ]),
    memoryBytes: Array.from({ length: 9 }, (_, i) => [
      (i + 1) * 5000,
      Math.round((0.45 + (worker === 1 ? i * 0.11 : 0.02 * wave(i))) * 1024 ** 3),
    ]),
  }));
  await post(`/api/test-runs/${runId}/live-resources`, {
    data: {
      streamToken,
      shardIndex: null,
      reset: true,
      timeline: { startedAt: startTime, cpuPct, memoryBytes, pages, workers },
      memoryCapacityBytes: 16 * 1024 ** 3,
      memoryKind: 'pss',
    },
  });
  return runId;
}

/** The project of `live-run-lists`: two finished runs, then one still going. */
const LIVE_LISTS_PROJECT = 'storefront-live';
/** The tests the running run of `live-run-lists` plans. */
const LIVE_LISTS_TOTAL = 40;

/**
 * `count` results of the running run of `live-run-lists`, from its `from`-th test on: every fourth one fails.
 */
function liveListsResults(from, count) {
  return Array.from({ length: count }, (_, i) => {
    const n = from + i;
    const failed = n % 4 === 3;
    return {
      type: 'complete',
      title: `storefront step ${n + 1}`,
      location: `tests/storefront.spec.ts:${n * 8 + 3}:5`,
      status: failed ? 'failed' : 'passed',
      duration: 1200 + (n % 5) * 300,
      error: failed ? "Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole('alert')" : null,
      retries: 0,
      workerIndex: n % 3,
      browser: { projectName: 'chromium', browserName: 'chromium' },
    };
  });
}

/** The running run of `live-run-lists`, reported once per session: its id and stream token. */
let liveListsRun;

/**
 * Two finished runs of `storefront-live`, then a third still going with 40 tests planned and its first 8 results in,
 * 2 of them failed. Nothing finishes it, so Home and the project's runs list show it running. The project an earlier
 * session reported is deleted first, so the list holds these three runs alone.
 */
function reportLiveListsRun(request, base) {
  liveListsRun ??= (async () => {
    const post = (path, options) => postRetrying(request, base, path, options);
    const { items } = await (await request.get(`${base}/api/projects`)).json();
    const earlier = items.find((project) => project.name === LIVE_LISTS_PROJECT);
    if (earlier) await request.delete(`${base}/api/projects/${earlier.id}`);
    for (const [hoursAgo, failed] of [
      [26, 0],
      [3, 2],
    ]) {
      const startTime = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
      const results = liveListsResults(0, LIVE_LISTS_TOTAL).map(({ type: _type, ...result }, i) => ({
        ...result,
        status: i < failed ? 'failed' : 'passed',
        error: i < failed ? "Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole('alert')" : null,
      }));
      await post('/api/test-runs/submit', {
        data: {
          projectName: LIVE_LISTS_PROJECT,
          status: failed ? 'failed' : 'passed',
          startTime,
          duration: 94_000,
          totalTests: LIVE_LISTS_TOTAL,
          passedTests: LIVE_LISTS_TOTAL - failed,
          failedTests: failed,
          skippedTests: 0,
          testCases: results,
        },
      });
    }
    const { runId, streamToken } = await (
      await post('/api/test-runs/start', {
        data: {
          projectName: LIVE_LISTS_PROJECT,
          startTime: new Date(Date.now() - 40_000).toISOString(),
          totalTests: LIVE_LISTS_TOTAL,
        },
      })
    ).json();
    await post(`/api/test-runs/${runId}/events`, { data: { streamToken, testCases: liveListsResults(0, 8) } });
    return { runId, streamToken, reported: 8 };
  })();
  return liveListsRun;
}

/** Report the next `count` results of the running run of `live-run-lists`, as its reporter streams them. */
async function streamLiveListsResults(request, base, count) {
  const run = await liveListsRun;
  const testCases = liveListsResults(run.reported, count);
  run.reported += count;
  await postRetrying(request, base, `/api/test-runs/${run.runId}/events`, {
    data: { streamToken: run.streamToken, testCases },
  });
}

/**
 * A sharded run still going, 3 min 20 s in, with two of its three shards started: shard 1 on three workers, shard 2
 * on two. Each worker finished a few tests and runs one more, whose test passed in two earlier runs, so the Timeline
 * draws its usual time behind it. The one on shard 1's worker 2 has run over 3 minutes, far past its passes (the
 * server's stuck check marks it within 15 s), and on shard 1's worker 3 a test that failed runs its second attempt,
 * past its usual time but not stuck. Nothing finishes it, so the run page draws it live, while the caller keeps it
 * from going quiet with each shard's stream token (`tokens`): two minutes without a word interrupt it.
 */
async function reportLiveShardedRun(request, base) {
  const post = (path, options) => postRetrying(request, base, path, options);
  const projectName = 'checkout-lanes';
  const browser = { projectName: 'chromium', browserName: 'chromium' };
  const now = Date.now();
  // Each test: its shard and lane, its title and line, how long it usually passes in, and this run's attempts as
  // [start, duration] from the run's start (a null duration still runs), the earlier ones failed.
  const TESTS = [
    { shard: 1, lane: 0, title: 'adds an item to the cart', line: 8, usual: 14_000, attempts: [[2_000, 13_500]] },
    { shard: 1, lane: 0, title: 'applies a discount code', line: 22, usual: 18_000, attempts: [[16_000, 17_000]] },
    { shard: 1, lane: 0, title: 'checks out as a guest', line: 36, usual: 130_000, attempts: [[34_000, 126_000]] },
    { shard: 1, lane: 0, title: 'shows the order summary', line: 50, usual: 60_000, attempts: [[163_000, null]] },
    { shard: 1, lane: 1, title: 'saves the shipping address', line: 64, usual: 9_000, attempts: [[2_400, 8_200]] },
    { shard: 1, lane: 1, title: 'pays with PayPal', line: 78, usual: 8_000, attempts: [[12_000, null]] },
    { shard: 1, lane: 2, title: 'removes an item', line: 92, usual: 25_000, attempts: [[2_800, 24_000]] },
    { shard: 1, lane: 2, title: 'updates the quantities', line: 106, usual: 120_000, attempts: [[28_000, 118_000]] },
    {
      shard: 1,
      lane: 2,
      title: 'pays by card',
      line: 120,
      usual: 16_000,
      attempts: [
        [148_000, 15_000],
        [165_000, null],
      ],
    },
    { shard: 2, lane: 0, title: 'lists past orders', line: 134, usual: 45_000, attempts: [[9_000, 41_000]] },
    { shard: 2, lane: 0, title: 'filters orders by date', line: 148, usual: 100_000, attempts: [[51_000, 95_000]] },
    { shard: 2, lane: 0, title: 'cancels an order', line: 162, usual: 70_000, attempts: [[148_000, null]] },
    { shard: 2, lane: 1, title: 'downloads an invoice', line: 176, usual: 40_000, attempts: [[9_500, 37_000]] },
    { shard: 2, lane: 1, title: 'emails the receipt', line: 190, usual: 66_000, attempts: [[48_000, 64_000]] },
    { shard: 2, lane: 1, title: 'reorders a past order', line: 204, usual: 90_000, attempts: [[114_000, null]] },
  ];
  const location = (t) => `tests/checkout.spec.ts:${t.line}:3`;
  // Two earlier runs where every test passed: its usual time, and a little less.
  for (const [i, factor] of [0.92, 1].entries()) {
    await post('/api/test-runs/submit', {
      data: {
        projectName,
        status: 'passed',
        startTime: new Date(now - (i + 1) * 86_400_000).toISOString(),
        duration: 240_000,
        totalTests: TESTS.length,
        passedTests: TESTS.length,
        failedTests: 0,
        skippedTests: 0,
        testCases: TESTS.map((t) => ({
          title: t.title,
          status: 'passed',
          duration: Math.round(t.usual * factor),
          location: location(t),
          browser,
        })),
      },
    });
  }

  const startTime = now - 200_000;
  const instanceId = `lanes-scene-${now}`;
  let runId = null;
  const tokens = [];
  for (const shard of [1, 2]) {
    const ofShard = TESTS.filter((t) => t.shard === shard);
    const started = await (
      await post('/api/test-runs/start', {
        data: {
          projectName,
          startTime: new Date(startTime).toISOString(),
          totalTests: ofShard.length + 2,
          instanceId,
          shardIndex: shard,
          shardTotal: 3,
        },
      })
    ).json();
    runId = started.runId;
    tokens.push(started.streamToken);
    const testCases = ofShard.flatMap((t) =>
      t.attempts.map(([at, duration], retries) => ({
        type: duration === null ? 'begin' : 'complete',
        title: t.title,
        location: location(t),
        retries,
        ...(duration === null
          ? {}
          : retries < t.attempts.length - 1
            ? { status: 'failed', duration, error: 'Error: expect(locator).toBeVisible() failed' }
            : { status: 'passed', duration }),
        workerIndex: t.lane + (retries > 0 ? 3 : 0),
        parallelIndex: t.lane,
        shardIndex: shard,
        startedAt: startTime + at,
        browser,
      })),
    );
    await post(`/api/test-runs/${runId}/events`, { data: { streamToken: started.streamToken, testCases } });
  }
  return { runId, tokens };
}

/**
 * A cluster whose runs record their commits but no repository URL: a passing
 * run at one commit, then the hook failure at the next. Reported once per
 * session, so both widths of its scene show the same cluster in the same state.
 */
let noRepositoryCluster;

function reportNoRepositoryCluster(request, base) {
  noRepositoryCluster ??= (async () => {
    const scm = (commit, commitMessage) => ({
      scm: { commit, branch: 'main', author: 'Ada Lovelace', commitMessage },
    });
    const passedAt = Date.now() - 60 * 60_000;
    await ingestRun(request, base, {
      projectName: 'storefront-no-remote',
      metadata: scm('3f9c2e1a7b4d5c6e8f0a1b2c3d4e5f6a7b8c9d0e', 'feat: checkout with saved cards'),
      testCase: { ...HOOK_FAILURE_CASE, status: 'passed', duration: 1400, steps: [] },
      startTime: passedAt,
    });
    const failedAt = Date.now() - 5_000;
    const { runId } = await ingestRun(request, base, {
      projectName: 'storefront-no-remote',
      metadata: scm('b7e41d09c2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7', 'refactor(profile): rename the edit button'),
      testCase: hookFailureCase(failedAt),
      startTime: failedAt,
    });
    // The run's cluster is written when the run finishes; give it a moment.
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1000));
      const groups = await (await request.get(`${base}/api/test-runs/${runId}/failure-groups`)).json();
      const clusterId = groups.items?.[0]?.clusterId;
      if (clusterId) return clusterId;
    }
    throw new Error(`run ${runId} has no failure cluster`);
  })();
  return noRepositoryCluster;
}

/**
 * Two pushes of a branch with unit-test reports: the first uploads the back
 * end's and the front end's suites, the second the back end's only. Once the
 * second push's totals are stored, the first keeps only its totals and the
 * second carries the front end's suite from it. Reported once per session;
 * returns the project, both commits and the first push's run.
 */
let supersededBranch;

function reportSupersededBranch(request, base) {
  supersededBranch ??= (async () => {
    const post = (path, options) => postRetrying(request, base, path, options);
    const branch = 'feature/saved-cards';
    const first = '5ad1c0de9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b';
    const second = '7c3e9b1a2d4f6e8a0c2b4d6f8e0a2c4b6d8f0e2a';
    const blob = (path) => createHash('sha1').update(`branch-scene:${path}`).digest('hex');
    const files = {
      back: ['api/Cards/CardEndpoints.cs', 'api/Cards/CardStore.cs'],
      front: ['src/pages/cards/index.vue', 'src/components/CardForm.vue'],
    };
    const inventory = [...files.back, ...files.front, 'api/Cards/CardAudit.cs'].map((path) => [path, blob(path)]);
    const { runId } = await ingestRun(request, base, {
      projectName: 'shop-saved-cards',
      metadata: { scm: { commit: first, branch, author: 'Ada Lovelace', commitMessage: 'feat: save a card' } },
      testCase: { title: 'saves a card', location: 'tests/cards.spec.ts:4:5', status: 'passed', duration: 1200 },
      startTime: Date.now() - 10 * 60_000,
    });
    const run = await (await request.get(`${base}/api/test-runs/${runId}`)).json();
    const projectId = run.projectId;
    // The project's only runs are on the branch: name its default branch.
    await request.patch(`${base}/api/projects/${projectId}`, { data: { defaultBranch: 'main' } });
    const upload = (commit, suite, paths, lines) =>
      post(`/api/projects/${projectId}/coverage-reports`, {
        data: {
          v: 1,
          commit,
          branch,
          suite,
          inventory,
          files: paths.map((path) => ({ path, blob: blob(path), executable: [[1, 40]], lines })),
        },
      });
    await upload(first, 'unit-back', files.back, [[1, 24]]);
    await upload(first, 'unit-front', files.front, [[1, 18]]);
    // A report's time is kept to the second: the second push arrives later.
    await new Promise((r) => setTimeout(r, 1100));
    await upload(second, 'unit-back', files.back, [[1, 30]]);
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((r) => setTimeout(r, 1000));
      const summary = await (
        await request.get(`${base}/api/projects/${projectId}/coverage-summary?commit=${first}`)
      ).json();
      if (summary.detailRemoved) return { projectId, branch, first, second, runId };
    }
    throw new Error(`${first} kept its coverage reports`);
  })();
  return supersededBranch;
}

/** Surfaces a scene can be captured against, in the order a run boots their servers. */
const MODES = ['web', 'tour', 'desktop', 'demo'];

/** Where the `demo` mode serves the built demo: off the ports where dev servers and the desktop app run. */
const DEMO_PORT = 4175;

/** Serves the built demo for the `demo` mode; its base is the demo's sub-path, which every scene route follows. */
async function startBuiltDemo() {
  if (!existsSync(join(BUILT_DEMO_ROOT, 'index.html'))) {
    throw new Error(
      `the demo mode serves the built demo, and ${BUILT_DEMO_ROOT} holds none: run "npm run app:generate:demo"`,
    );
  }
  const server = await serveBuiltDemo({ port: DEMO_PORT });
  const base = `http://localhost:${DEMO_PORT}${BUILT_DEMO_BASE.replace(/\/$/, '')}`;
  console.error(`Serving the built demo at ${base}/…`);
  return { base, stop: () => server.close() };
}

/** Cookie `@nuxtjs/color-mode` reads the stored light/dark preference from (`colorMode` in nuxt.config.ts). */
const COLOR_MODE_COOKIE = 'piwi-color-mode';

/** Stroke widths of the split seam, authored against a 1280px-wide capture. */
const SEAM_REFERENCE_WIDTH = 1280;
const SEAM_SHADOW_WIDTH = 4;
const SEAM_HIGHLIGHT_WIDTH = 1.5;

/**
 * Lay the dark capture over the light one, clipped to the triangle below the
 * top-right → bottom-left diagonal, and draw the seam along it. Both captures
 * must come from the same viewport and scroll position so they align exactly.
 */
async function compositeSplit(lightBuffer, darkBuffer) {
  const { width, height } = await sharp(lightBuffer).metadata();
  const scale = width / SEAM_REFERENCE_WIDTH;

  const clip = Buffer.from(
    `<svg width="${width}" height="${height}">` +
      `<polygon points="${width},0 ${width},${height} 0,${height}" fill="#fff"/>` +
      `</svg>`,
  );
  const darkTriangle = await sharp(darkBuffer)
    .ensureAlpha()
    .composite([{ input: clip, blend: 'dest-in' }])
    .png()
    .toBuffer();

  const seam = Buffer.from(
    `<svg width="${width}" height="${height}">` +
      `<line x1="${width}" y1="0" x2="0" y2="${height}" stroke="rgba(0,0,0,0.35)" stroke-width="${SEAM_SHADOW_WIDTH * scale}"/>` +
      `<line x1="${width}" y1="0" x2="0" y2="${height}" stroke="rgba(255,255,255,0.85)" stroke-width="${SEAM_HIGHLIGHT_WIDTH * scale}"/>` +
      `</svg>`,
  );

  return sharp(lightBuffer)
    .composite([{ input: darkTriangle }, { input: seam }])
    .png()
    .toBuffer();
}

/** A scene's mode, defaulting to the web dashboard. */
function sceneMode(scene) {
  return scene.mode ?? 'web';
}

/**
 * Images in the docs screenshot directory that this harness does not produce,
 * so `--check` does not report them as orphans. Everything else in there must
 * have a scene.
 *
 *   - `demo-live-run-poster.png` is written by `record-demo-video.mjs`, with
 *     the video it stands in for;
 *   - `tested-elements-overlay.png` and the `picker-*.png` images are the
 *     browser extension's, written by its `tests/e2e/docs-screenshots.spec.ts`
 *     with `PIWI_DOCS_SHOTS=1`;
 *   - the `vscode-*.png` images are the VS Code extension's, written by
 *     `apps/vscode/scripts/take-screenshots.mjs`;
 *   - the `jetbrains-*.png` images are the JetBrains plugin's, written by
 *     `apps/jetbrains/scripts/take-screenshots.mjs`;
 *   - the `runner-*.png` images are Piwi Runner's window, written by
 *     `apps/runner/tests/e2e/docs-screenshots.spec.ts` with `PIWI_DOCS_SHOTS=1`.
 */
const EXTERNAL_DOCS_IMAGES = new Set(['demo-live-run-poster.png', 'tested-elements-overlay.png']);
const EXTERNAL_DOCS_IMAGE_PREFIXES = ['picker-', 'vscode-', 'jetbrains-', 'runner-', 'showcase-'];

/** The steps of the coupon report the repro-request scene shows. */
const REPRO_SCENE_STEPS = (() => {
  const origin = 'https://staging.shop.test';
  const byTestId = (id) => ({
    tagName: 'button',
    role: null,
    accessibleName: null,
    testId: id,
    text: null,
    alternatives: [{ locator: `getByTestId('${id}')`, method: 'getByTestId', score: 95 }],
  });
  const step = (action, extra) => ({
    action,
    target: null,
    value: null,
    redacted: false,
    pageUrl: `${origin}/cart`,
    timestamp: 1,
    ...extra,
  });
  return {
    v: 1,
    title: 'Coupon not applied to the total',
    origin,
    recordedAt: 1,
    note: null,
    steps: [
      step('goto', { value: `${origin}/cart` }),
      step('fill', {
        target: { ...byTestId('coupon'), tagName: 'input', role: 'textbox', accessibleName: 'Coupon' },
        value: 'SPRING10',
      }),
      step('click', { target: { ...byTestId('apply'), role: 'button', accessibleName: 'Apply' } }),
      step('assert', {
        target: { ...byTestId('cart-total'), tagName: 'p' },
        assertion: {
          matcher: 'toHaveText',
          expected: 'Total: 42',
          actual: 'Total: 40',
          negated: false,
          note: 'the coupon is ignored',
        },
      }),
    ],
  };
})();

/**
 * Scenes: one entry per user-facing feature (or state of it) worth showing.
 *
 * The common case is declarative — a route, an element to capture, done:
 *
 *   { name: 'locator-healing', tags: ['docs'], out: 'docs',
 *     route: `/test-run-cases/${DEMO_EXECUTIONS.buttonStrictMode}`,
 *     expand: ['[data-shot="alternative-locators"]'],
 *     of: '[data-shot="alternative-locators"]', pad: 12 }
 *
 * `run` takes over for anything irregular and calls `shoot(label?)` per capture.
 *
 * Context passed to `run`:
 *   page     — Playwright page, already at `route` with hydration settled
 *   base     — server origin, e.g. http://localhost:3050
 *   shoot    — (label?, opts?) => save `<file>[-<label>].png`; opts.of / opts.pad
 *              override the scene's, opts.clip / opts.fullPage / opts.mask pass
 *              through to Playwright, opts.page captures another page (a popup)
 *   goto     — (path) => navigate, wait for hydration, settle
 *   settle   — (opts?) => fonts loaded, network quiet, nothing still loading
 *   openTab  — (name, opts?) => click a tab and assert it actually opened
 *   expand   — (selector) => unfold a collapsible section, assert it unfolded
 *   annotate — (shapes) => draw the annotation overlay (see screenshot-annotations.mjs)
 *   clear    — () => remove the overlay, for a clean capture of the same page
 *
 * Scene options:
 *   description — one line, shown by --list
 *   mode        — 'web' (default), 'tour', 'desktop' or 'demo'; picks the server
 *                 the scene runs against ('tour': the guided tour switched on;
 *                 'demo': the built demo SPA under /demo/), and whether the
 *                 mocked Tauri bridge is injected ('desktop')
 *   tags        — ['docs'] / ['desktop']; --tag selects on these
 *   out         — 'screens' (default) or 'docs'
 *   file        — output basename, default `<name>.png`
 *   outputs     — every file the scene writes; defaults to `file` plus the
 *                 `-annotated` variant when the scene annotates. --check reads it.
 *                 A docs scene writes a shot it does not list to .screens/, so
 *                 it can publish one shot of several
 *   route       — initial path (default '/')
 *   prepare     — ({ base, request }) => put the server in the state the shot
 *                 needs, before the page loads; `request` is Playwright's API
 *                 client, so a scene can call an endpoint the UI does not
 *   viewport    — default 1280×860
 *   colorScheme — 'light' | 'dark'
 *   split       — capture the scene twice and composite a light/dark diagonal,
 *                 light above the top-right → bottom-left seam, dark below
 *   deviceScaleFactor — capture at N× (pair with `outputWidth` for crisp text)
 *   outputWidth — resize the written PNG to this width
 *   expand      — selectors of collapsible sections to unfold before capturing
 *   of          — selector (or array of them) to capture instead of the viewport
 *   pad         — padding in CSS px around `of`
 *   annotate    — annotation shapes; the scene then writes a `-annotated` image too
 *   charts      — wait for chart geometry to render before capturing
 *   link        — desktop mode: mocked linked folder for `desktop_get_project_link` (or null)
 *   inspection  — desktop mode: mocked `desktop_inspect_folder` answer (default READY_INSPECTION)
 *   importableRuns — desktop mode: archives `desktop_find_importable_runs` reports (default [])
 *   pickedFiles — desktop mode: archives the native import picker returns (default [])
 *   folderSuggestions — desktop mode: the folders `desktop_suggest_project_folders` finds for a project (default [])
 *   folderCheck — desktop mode: what `desktop_check_project_folder` answers (default: the folder picked fits)
 *   requestFindings, requestRepository — desktop mode: the folders `desktop_find_request_folders` finds for a request
 *                 and the repository it names (default none)
 *   localRunId  — desktop mode: the shell's id of the local run `desktop_run_local_tests` starts, or a list of the
 *                 ids of the runs it starts in turn (default none)
 *   serverPort, activePort — desktop mode: the port the settings name and the one the server listens on (default 3000)
 *   update      — desktop mode: `{ check, releaseNotes }`, an update on offer and its release notes (default none)
 *   pickerHint  — show the hint to install Piwi Picker (`PickerInstallHint`); every
 *                 other scene captures as if Don't show again had been chosen,
 *                 so the hint never lands in an illustration by chance
 */
/**
 * Answers the Runs window's Tests panel for a scene: one linked project, `acme-checkout`, its tests as Playwright lists
 * them, one watched test, and what the team instance says of two of them (`/api/desktop/tests/*`, which the desktop
 * server alone serves).
 */
async function routeDesktopTests(page) {
  const projectId = 1;
  const test = (file, line, title, suites = [], tags = []) => ({
    file,
    line,
    column: 3,
    title,
    suites,
    projects: ['chromium'],
    tags,
  });
  const tests = [
    test('tests/account.spec.ts', 4, 'signs in with a password', [], ['@smoke']),
    test('tests/account.spec.ts', 18, 'resets a forgotten password'),
    test('tests/account.spec.ts', 31, 'signs out'),
    test('tests/account.spec.ts', 40, 'edits the profile'),
    test('tests/cart.spec.ts', 5, 'adds an item', [], ['@smoke']),
    test('tests/cart.spec.ts', 16, 'keeps items after a reload'),
    test('tests/cart.spec.ts', 27, 'removes an item'),
    test('tests/cart.spec.ts', 36, 'empties the cart'),
    test('tests/checkout.spec.ts', 10, 'pays with a saved card', [{ title: 'checkout', line: 8 }]),
    test('tests/checkout.spec.ts', 22, 'applies a coupon', [{ title: 'checkout', line: 8 }]),
    test('tests/checkout.spec.ts', 34, 'shows the total', [{ title: 'checkout', line: 8 }]),
    test('tests/search.spec.ts', 6, 'finds a mug'),
  ];
  const watched = [
    { file: 'tests/checkout.spec.ts', line: 10, titles: ['checkout', 'pays with a saved card'], project: null },
  ];
  const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/desktop/tests/projects', (route) =>
    route.fulfill(json({ projects: [{ projectId, name: 'checkout-web', folderName: 'acme-checkout' }] })),
  );
  await page.route('**/api/desktop/tests/watch**', (route) =>
    route.fulfill(json({ projectId, cases: watched, busy: 'queue', error: null })),
  );
  await page.route('**/api/desktop/tests/team**', (route) =>
    route.fulfill(
      json({
        status: 'ok',
        instance: 'https://piwi.acme.test',
        teamProjectId: 4,
        history: {
          tests: [
            { filePath: 'e2e/tests/cart.spec.ts', titles: ['removes an item'], status: 'failed' },
            { filePath: 'e2e/tests/checkout.spec.ts', titles: ['checkout', 'applies a coupon'], status: 'flaky' },
          ],
          files: ['e2e/tests/cart.spec.ts', 'e2e/tests/checkout.spec.ts'],
          truncated: false,
        },
      }),
    ),
  );
  await page.route('**/api/desktop/tests?**', (route) =>
    route.fulfill(
      json({
        projectId,
        folder: '/home/dev/code/acme-checkout',
        tests,
        errors: [],
        error: null,
        listedAt: new Date().toISOString(),
      }),
    ),
  );
  await page.addInitScript(() => {
    localStorage.setItem('piwi-runs-window-tests-project', '1');
  });
}

/**
 * The bundled server's hub of the runs the desktop shell starts, played in the page for a desktop scene: its stream
 * (the socket `/api/desktop/runs/socket` a window of the shell reads, or the body `/api/desktop/runs/events` a page
 * outside it fetches) is the scene's, which `window.__hub.send` speaks on, each message a line or a run record of its
 * message and the bytes of its base64 `data`, as the server sends them; every other socket and request is the
 * browser's own. Its commands (`/api/desktop/runs/commands`) are answered by `answer`. Installed before
 * the page loads.
 */
async function playDesktopRunHub(page, answer) {
  await page.addInitScript(() => {
    const encoder = new TextEncoder();
    const open = [];
    const record = (head, data) => {
      const json = encoder.encode(JSON.stringify(head));
      const bytes = new Uint8Array(9 + json.length + data.length);
      const view = new DataView(bytes.buffer);
      view.setUint32(1, json.length);
      bytes.set(json, 5);
      view.setUint32(5 + json.length, data.length);
      bytes.set(data, 9 + json.length);
      return bytes;
    };
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.includes('/api/desktop/runs/events')) return realFetch(input, init);
      let controller;
      const stream = { closed: false };
      const body = new ReadableStream({
        start: (c) => void (controller = c),
        cancel: () => void (stream.closed = true),
      });
      stream.push = (bytes) => controller.enqueue(bytes);
      init?.signal?.addEventListener('abort', () => {
        stream.closed = true;
        controller.error(new DOMException('The stream was closed.', 'AbortError'));
      });
      open.push(stream);
      return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'application/octet-stream' } }));
    };
    const RealSocket = window.WebSocket;
    const HubSocket = function (url, protocols) {
      if (!String(url).includes('/api/desktop/runs/socket')) return new RealSocket(url, protocols);
      const stream = { closed: false };
      const socket = {
        binaryType: 'blob',
        readyState: RealSocket.CONNECTING,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close() {
          if (stream.closed) return;
          stream.closed = true;
          socket.readyState = RealSocket.CLOSED;
          setTimeout(() => socket.onclose?.(new CloseEvent('close', { code: 1000 })));
        },
      };
      stream.push = (bytes) => socket.onmessage?.(new MessageEvent('message', { data: bytes.slice().buffer }));
      open.push(stream);
      setTimeout(() => {
        if (stream.closed) return;
        socket.readyState = RealSocket.OPEN;
        socket.onopen?.(new Event('open'));
      });
      return socket;
    };
    Object.assign(HubSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    window.WebSocket = HubSocket;
    window.__hub = {
      send: (event) => {
        const { data, ...head } = event;
        const image = (head.type === 'frame' || head.type === 'lane-frame') && typeof data === 'string';
        const bytes = image
          ? record(
              head,
              Uint8Array.from(atob(data), (c) => c.charCodeAt(0)),
            )
          : encoder.encode(`${JSON.stringify(event)}\n`);
        for (const stream of open) if (!stream.closed) stream.push(bytes);
      },
      open: () => open.filter((stream) => !stream.closed).length,
    };
  });
  await page.route('**/api/desktop/runs/commands', async (route) => {
    const command = route.request().postDataJSON();
    await route.fulfill({ json: { type: 'answer', id: command.id, ok: true, message: '', ...answer(command) } });
  });
}

/** A JPEG of the shop page a desktop scene's run stops on, as a worker sends the image of a stop or a frame. */
async function shopPageJpeg(context) {
  const shot = await context.newPage();
  await shot.setViewportSize({ width: 1280, height: 800 });
  await shot.setContent(`<!doctype html><style>
    body { margin: 0; font: 22px system-ui, sans-serif; color: #1f2937; background: #f9fafb }
    header { background: #4c1d95; color: #fff; padding: 22px 40px; font-weight: 700; font-size: 28px; text-align: center }
    main { padding: 40px; display: grid; grid-template-columns: 1fr 380px; gap: 40px }
    .item { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px; margin-bottom: 18px; display: flex; justify-content: space-between }
    aside { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 28px }
    button { margin-top: 24px; width: 100%; padding: 18px; font: inherit; font-weight: 600; color: #fff; background: #6d28d9; border: 0; border-radius: 10px }
  </style><header>Acme shop</header><main><section><h1>Your cart</h1>
    <div class="item"><span>Blue mug</span><span>€12.00</span></div>
    <div class="item"><span>Coffee beans, 1 kg</span><span>€24.00</span></div></section>
    <aside><h2>Total</h2><p>€36.00</p><button>Pay now</button></aside></main>`);
  const data = (await shot.screenshot({ type: 'jpeg', quality: 70 })).toString('base64');
  await shot.close();
  return data;
}

/**
 * A desktop scene's local run, live on the run page: the run page's Re-run starts it, the played hub names its one
 * worker running `intents` (`playDesktopRunHub` first), the run reports to the app with the reference the app gave it,
 * its test begun on that worker, and **Open run #N** opens its page. Answers the tray, the spec's URI, the running
 * worker, a session message of a worker, and `finish`, which ends the live run.
 */
async function openDesktopLiveRun({ page, base, goto, intents }) {
  await goto(`/test-runs/${DEMO_RUNS.checkoutFailing}`);
  await page
    .getByRole('button', { name: /^Re-run \d+ failed tests?/ })
    .first()
    .click();
  const tray = page.getByRole('region', { name: 'Local runs' });
  await tray.waitFor();
  await page.waitForFunction(() => window.__hub?.open() === 1);
  const root = '/home/dev/code/acme-checkout';
  const uri = `file://${root}/tests/checkout.spec.ts`;
  const running = {
    worker: 0,
    parallelIndex: 0,
    state: 'running',
    pausing: false,
    intents,
    stop: null,
    test: {
      id: 't1',
      title: ['checkout', 'pays with a saved card'],
      uri,
      line: 10,
      project: 'chromium',
      retry: 0,
      cannotPause: null,
    },
  };
  const session = (worker) => ({
    type: 'session',
    session: {
      ref: 'desktop-41',
      root,
      label: 'acme-checkout',
      command: null,
      project: 'checkout-web',
      workers: [worker],
      ended: false,
    },
  });
  await page.evaluate(() => window.__hub.send({ type: 'hello', viewer: 'f'.repeat(32) }));
  await page.evaluate((event) => window.__hub.send(event), session(running));

  const source = await (await page.request.get(`${base}/api/test-runs/${DEMO_RUNS.checkoutFailing}`)).json();
  await page.waitForFunction(() => window.__runArgs?.originRef);
  const originRef = await page.evaluate(() => window.__runArgs?.originRef);
  const post = async (path, data) => {
    const res = await page.request.post(`${base}${path}`, { data });
    if (!res.ok()) throw new Error(`POST ${path} answered ${res.status()}`);
    return res.json();
  };
  const started = await post('/api/test-runs/start', {
    projectName: source.project.name,
    startTime: new Date().toISOString(),
    metadata: { piwiOrigin: { kind: 'desktop', ref: originRef } },
  });
  const finish = () =>
    page.request.post(`${base}/api/test-runs/${started.runId}/finish`, {
      data: { streamToken: started.streamToken, status: 'passed', totalTests: 1 },
    });
  try {
    const begin = {
      type: 'begin',
      title: 'pays with a saved card',
      location: 'tests/checkout.spec.ts:11:3',
      workerIndex: 0,
      startedAt: Date.now(),
      browser: { projectName: 'chromium' },
    };
    await post(`/api/test-runs/${started.runId}/events`, { streamToken: started.streamToken, testCases: [begin] });
    await tray.getByRole('link', { name: `Open run #${started.runId}` }).click({ timeout: 60_000 });
  } catch (error) {
    await finish();
    throw error;
  }
  return { tray, uri, running, session, started, post, finish };
}

const ESC = '\u001b';

/** Playwright's list reporter output with `FORCE_COLOR=1`, one line per entry, as the desktop shell streams a run. */
const COLORED_RUN_OUTPUT = [
  `${ESC}[2mRunning ${ESC}[22m3${ESC}[2m tests using ${ESC}[22m2${ESC}[2m workers${ESC}[22m`,
  '',
  `  ${ESC}[32m✓${ESC}[39m  ${ESC}[2m1 [chromium] › ${ESC}[22mtests/cart.spec.ts:8:3 › cart › adds an item${ESC}[2m (1.4s)${ESC}[22m`,
  `  ${ESC}[31m✘${ESC}[39m  ${ESC}[2m2 [chromium] › ${ESC}[22m${ESC}[31mtests/checkout.spec.ts:11:3 › checkout › pays with a saved card${ESC}[39m${ESC}[2m (5.2s)${ESC}[22m`,
  `  ${ESC}[32m✓${ESC}[39m  ${ESC}[2m3 [chromium] › ${ESC}[22mtests/home.spec.ts:5:1 › homepage loads${ESC}[2m (812ms)${ESC}[22m`,
  '',
  `${ESC}[31m  1) [chromium] › tests/checkout.spec.ts:11:3 › checkout › pays with a saved card ${ESC}[2m${'─'.repeat(24)}${ESC}[22m${ESC}[39m`,
  '',
  `    Error: ${ESC}[2mexpect(${ESC}[22m${ESC}[31mlocator${ESC}[39m${ESC}[2m).${ESC}[22mtoHaveText${ESC}[2m(${ESC}[22m${ESC}[32mexpected${ESC}[39m${ESC}[2m)${ESC}[22m failed`,
  '',
  `    Locator: getByRole('heading', { level: 1 })`,
  `    Expected: ${ESC}[32m"Order confirmed"${ESC}[39m`,
  `    Received: ${ESC}[31m"Payment declined"${ESC}[39m`,
  '',
  `     ${ESC}[90m 17 |${ESC}[39m   ${ESC}[36mawait${ESC}[39m page${ESC}[33m.${ESC}[39mgetByRole(${ESC}[32m'button'${ESC}[39m${ESC}[33m,${ESC}[39m { name${ESC}[33m:${ESC}[39m ${ESC}[32m'Pay now'${ESC}[39m })${ESC}[33m.${ESC}[39mclick()${ESC}[33m;${ESC}[39m`,
  `    ${ESC}[31m${ESC}[1m>${ESC}[22m${ESC}[39m${ESC}[90m 18 |${ESC}[39m   ${ESC}[36mawait${ESC}[39m expect(page${ESC}[33m.${ESC}[39mgetByRole(${ESC}[32m'heading'${ESC}[39m))${ESC}[33m.${ESC}[39mtoHaveText(${ESC}[32m'Order confirmed'${ESC}[39m)${ESC}[33m;${ESC}[39m`,
  `     ${ESC}[90m    |${ESC}[39m                                            ${ESC}[31m${ESC}[1m^${ESC}[22m${ESC}[39m`,
  `    ${ESC}[2m    at /home/dev/code/acme-checkout/tests/checkout.spec.ts:18:44${ESC}[22m`,
  '',
  `${ESC}[31m  1 failed${ESC}[39m`,
  `${ESC}[31m    [chromium] › tests/checkout.spec.ts:11:3 › checkout › pays with a saved card ${ESC}[2m${'─'.repeat(8)}${ESC}[22m${ESC}[39m`,
  `${ESC}[32m  2 passed${ESC}[39m${ESC}[2m (6.9s)${ESC}[22m`,
];

/**
 * Opens a section of More ways to fix in its side panel by clicking its button,
 * unless the section leads as a card of its own or is open already.
 */
async function openFixSection(page, key) {
  const closed = page.locator(`[data-shot="fix"] [data-tour="fix-section-${key}"][aria-expanded="false"]`);
  if (await closed.count()) await closed.first().click();
}

/**
 * Opens a cluster page's Diagnosis: it is the card under the situation block when
 * the next step comes from the diagnosis, and otherwise a section of More ways to
 * fix, which this opens in the side panel.
 */
async function openDiagnosisSection(page) {
  await openFixSection(page, 'diagnosis');
  await page.locator('[data-shot="cluster-diagnosis"]').waitFor({ timeout: 90000 });
}

/** `run` for a scene of a cluster's Diagnosis: open it, then capture the scene's `of`. */
async function openClusterDiagnosis({ page, shoot, settle }) {
  await openDiagnosisSection(page);
  await settle();
  await shoot();
}

/**
 * `prepare` for a scene that needs a signed-in viewer, such as a project's
 * Members, which exist with authentication on only: signs in with
 * PIWI_SCREENS_LOGIN (`<username>:<password>`) through the context's request
 * client, whose cookies the page shares. Refuses with the way to run the scene
 * when the server has authentication off or no login is given.
 */
async function signInForScene({ base, request }) {
  const hint =
    'this scene needs a signed-in viewer: pass --url of a server with PIWI_AUTH_ENABLED=true and set PIWI_SCREENS_LOGIN=<username>:<password>';
  const login = process.env.PIWI_SCREENS_LOGIN ?? '';
  const separator = login.indexOf(':');
  if (separator < 1) throw new Error(hint);
  const res = await request.post(`${base}/api/auth/login`, {
    data: { username: login.slice(0, separator), password: login.slice(separator + 1) },
  });
  // With authentication off the server refuses any login.
  if (!res.ok()) throw new Error(`signing in as ${login.slice(0, separator)} failed (${res.status()}): ${hint}`);
}

/**
 * `prepare` step after `signInForScene`: uploads a plain square as the signed-in
 * user's profile picture, which `removeScenePicture` removes after the shot.
 * Refuses an account that already has an uploaded picture, since replacing it
 * deletes it.
 */
async function uploadScenePicture({ base, request }) {
  const me = await (await request.get(`${base}/api/auth/me`)).json();
  if (me.user?.avatarUploaded) {
    throw new Error(
      `${me.user.username} already has an uploaded profile picture, which this scene would delete: set PIWI_SCREENS_LOGIN to an account without one`,
    );
  }
  const png = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#7c3aed' } })
    .png()
    .toBuffer();
  const res = await request.put(`${base}/api/auth/avatar`, { headers: { 'Content-Type': 'image/png' }, data: png });
  if (!res.ok()) throw new Error(`uploading the profile picture failed (${res.status()}): ${await res.text()}`);
}

/** Removes the picture `uploadScenePicture` uploaded for the signed-in user. */
async function removeScenePicture(page) {
  await page.request.delete(new URL('/api/auth/avatar', page.url()).href);
}

/** Ticks the row checkboxes of the `count` newest runs in project 1's runs list that are not kept. */
async function selectNewestRuns(page, count) {
  const kept = await (await page.request.get(new URL('/api/projects/1/kept-runs', page.url()).href)).json();
  const keptIds = new Set((kept.items ?? []).map((r) => r.id));
  const boxes = page.locator('[data-shot="runs-table"] input[aria-label^="Select run #"]:visible');
  let ticked = 0;
  for (const box of await boxes.all()) {
    if (ticked === count) break;
    const id = Number((await box.getAttribute('aria-label'))?.replace('Select run #', ''));
    if (keptIds.has(id)) continue;
    await box.check();
    ticked++;
  }
}

/**
 * Selects project 1's three newest runs, deletes the selection and runs
 * `capture` while the second run is still being deleted. Every DELETE is
 * answered in the browser and none reaches the server: the second is held
 * until the capture is done, and the scene waits for the modal to close so no
 * request is left in flight when the context closes.
 */
async function captureRunsDeleteProgress(page, capture) {
  let deletes = 0;
  let releaseHeld = () => {};
  await page.route('**/api/test-runs/*', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    deletes += 1;
    if (deletes === 2) await new Promise((resolve) => (releaseHeld = resolve));
    await route.fulfill({ json: { success: true } });
  });
  const dialog = page.getByRole('dialog');
  try {
    await selectNewestRuns(page, 3);
    await page.locator('[data-shot="runs-table"]').getByRole('button', { name: 'Delete', exact: true }).click();
    await dialog.getByRole('button', { name: 'Delete 3 runs' }).click();
    await dialog.getByText('1 of 3 done', { exact: false }).waitFor();
    // The elapsed clock shows once a second has passed; a frozen clock never gets there.
    await dialog
      .getByText('running for', { exact: false })
      .waitFor({ timeout: 3000 })
      .catch(() => {});
    await capture();
  } finally {
    releaseHeld();
    await dialog.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});
  }
}

/**
 * Confirms the deletion of project 1 in its Delete modal, holds it mid-way and
 * runs `capture`: the progress poll answers with a deletion a third of the way
 * through its runs, and the DELETE request is held, then aborted before the
 * scene ends — a request still held when the context closes reaches the server.
 * Waits on the rendered steps, not on `settle()`, which the held request would
 * never let finish.
 */
async function captureProjectDeleteProgress(page, capture) {
  let abortHeld = async () => {};
  await page.route('**/api/projects/1', (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    return new Promise((resolve) => {
      abortHeld = () => route.abort().then(resolve);
    });
  });
  await page.route('**/api/projects/1/deletion', (route) =>
    route.fulfill({ json: { progress: { phase: 'runs', totalRuns: 1280, runsDeleted: 412 } } }),
  );
  try {
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const dialog = page.getByRole('dialog');
    const input = dialog.getByRole('textbox');
    await input.fill((await input.getAttribute('placeholder')) ?? '');
    await dialog.getByRole('button', { name: 'Delete project' }).click();
    await dialog.getByText('412 of 1,280 deleted').waitFor();
    // The elapsed clock reads "Starting…" for its first second; a frozen clock keeps it there.
    await dialog
      .getByText('Running for', { exact: false })
      .waitFor({ timeout: 3000 })
      .catch(() => {});
    await capture();
  } finally {
    await abortHeld();
  }
}

/**
 * Classifies project 1's flaky tests from their recorded failures, so every row
 * shows the root cause the classifier derives rather than the seeded label.
 */
async function classifyFlakyTests({ base, request }) {
  const flaky = await (await request.get(`${base}/api/projects/1/flaky-tests`)).json();
  for (const test of flaky.items ?? []) {
    await request.post(`${base}/api/projects/1/flaky-classify`, { data: { testCaseId: test.testCaseId } });
  }
}

/** Tag key patterns whose test case pattern also reads the story key SHOP-1234. */
const TAG_KEYS_THAT_OVERLAP = { issue: '^[A-Z][A-Z0-9]+-[0-9]+$', testCase: '^SHOP-[A-Z]?[0-9]+$' };

/** Saves `tagKeys` on project 1; null turns both patterns off. */
async function setSceneTagKeys(request, base, tagKeys) {
  const res = await request.patch(`${base}/api/projects/1`, { data: { tagKeys } });
  if (!res.ok()) throw new Error(`setting the tag key patterns failed (${res.status()}): ${await res.text()}`);
}

/** An agent's diagnosis and two fix attempts on cluster 2, once per server. */
async function prepareClusterActivity({ base, request }) {
  const activity = await (
    await request.get(`${base}/api/failure-clusters/${DEMO_CLUSTERS['checkout-email-renamed']}/activity`)
  ).json();
  if (activity.items?.length) return;
  await request.post(`${base}/api/failure-clusters/${DEMO_CLUSTERS['checkout-email-renamed']}/agent-diagnosis`, {
    data: {
      model: 'claude-opus-5-5',
      diagnosis: {
        summary: 'The checkout total is computed before the coupon applies',
        confidenceScore: 78,
        severity: 'high',
        affectedArea: 'checkout',
        hypotheses: [
          {
            category: 'app-bug',
            rootCause: 'applyCoupon() runs after computeTotal(), so the total shown is the pre-discount one',
            likelihood: 78,
            evidence: ['expected 90.00, received 100.00'],
          },
        ],
        suggestedFix: {
          description: 'Compute the total once the coupon resolves',
          file: 'src/checkout.ts',
          code: null,
          patch: null,
        },
        investigationSteps: [],
        preventionTips: [],
      },
    },
  });
  await request.post(`${base}/api/failure-clusters/${DEMO_CLUSTERS['checkout-email-renamed']}/fix-attempts`, {
    data: { kind: 'patch', commit: '4f2a9c1', channel: 'editor' },
  });
  await request.post(`${base}/api/failure-clusters/${DEMO_CLUSTERS['checkout-email-renamed']}/fix-attempts`, {
    data: {
      kind: 'locator-edit',
      branch: 'fix/checkout',
      edit: { filePath: 'tests/checkout.spec.ts', line: 42, from: '#pay', to: "getByRole('button', { name: 'Pay' })" },
    },
  });
}

/** A global email channel, a weekly schedule on it and one *Run now*, once per server. */
async function prepareReportSchedule({ base, request }) {
  const schedules = await (await request.get(`${base}/api/reports/schedules`)).json();
  if (schedules.items?.length) return;
  const channels = await (await request.get(`${base}/api/channels`)).json();
  let channel = channels.items?.find((c) => c.type === 'email');
  if (!channel) {
    const created = await request.post(`${base}/api/channels`, {
      data: { name: 'Team mail', type: 'email', config: { address: 'team@example.com' } },
    });
    channel = (await created.json()).channel;
  }
  const schedule = await (
    await request.post(`${base}/api/reports/schedules`, {
      data: {
        name: 'Weekly executive report',
        dashboard: 'executive',
        cadence: 'weekly',
        anchor: 1,
        at: '08:00',
        channelIds: [channel.id],
      },
    })
  ).json();
  await request.post(`${base}/api/reports/schedules/${schedule.id}/run`);
}

/**
 * A Bug type's create screen as the fields endpoint returns it: Severity and a
 * Team are required, Found in is required with a Jira default, Components and
 * Fix versions are optional, Priority has a Jira default.
 */
const JIRA_SCREEN_FIELDS = [
  {
    id: 'parent',
    name: 'Parent',
    required: false,
    hasDefault: false,
    kind: 'issue',
    options: null,
    typeName: 'parent',
  },
  {
    id: 'customfield_10050',
    name: 'Severity',
    required: true,
    hasDefault: false,
    kind: 'option',
    options: [
      { id: '10100', label: 'Critical' },
      { id: '10101', label: 'Major' },
      { id: '10102', label: 'Minor' },
    ],
    typeName: 'select',
  },
  {
    id: 'customfield_10001',
    name: 'Team',
    required: true,
    hasDefault: false,
    kind: 'raw',
    options: null,
    typeName: 'atlassian-team',
  },
  {
    id: 'customfield_10080',
    name: 'Found in',
    required: true,
    hasDefault: true,
    kind: 'option',
    options: [
      { id: '10400', label: 'Production' },
      { id: '10401', label: 'Staging' },
    ],
    typeName: 'select',
  },
  {
    id: 'components',
    name: 'Components',
    required: false,
    hasDefault: false,
    kind: 'option-array',
    options: [
      { id: '10200', label: 'Checkout' },
      { id: '10201', label: 'Payments' },
    ],
    typeName: 'components',
  },
  {
    id: 'fixVersions',
    name: 'Fix versions',
    required: false,
    hasDefault: false,
    kind: 'option-array',
    options: [{ id: '10300', label: '2.5.0' }],
    typeName: 'fixVersions',
  },
  {
    id: 'priority',
    name: 'Priority',
    required: false,
    hasDefault: true,
    kind: 'option',
    options: [{ id: '3', label: 'Medium' }],
    typeName: 'priority',
  },
];

/** An open sample issue's transitions: Resolve leads to Done through a screen requiring a Resolution. */
const JIRA_OPEN_SAMPLE = {
  issue: { key: 'CHK-128', status: 'To Do' },
  transitions: [
    { id: '21', name: 'Start progress', toStatus: 'In Progress', toStatusCategory: 'indeterminate', fields: [] },
    {
      id: '31',
      name: 'Resolve',
      toStatus: 'Done',
      toStatusCategory: 'done',
      fields: [
        {
          id: 'resolution',
          name: 'Resolution',
          required: true,
          hasDefault: false,
          kind: 'option',
          options: [
            { id: '1', label: 'Fixed' },
            { id: '2', label: "Won't fix" },
            { id: '3', label: 'Duplicate' },
          ],
          typeName: 'resolution',
        },
        {
          id: 'fixVersions',
          name: 'Fix versions',
          required: false,
          hasDefault: false,
          kind: 'option-array',
          options: [{ id: '10300', label: '2.5.0' }],
          typeName: 'fixVersions',
        },
      ],
    },
  ],
};

/** A done sample issue's transitions: Reopen has no screen. */
const JIRA_DONE_SAMPLE = {
  issue: { key: 'CHK-97', status: 'Done' },
  transitions: [{ id: '11', name: 'Reopen', toStatus: 'To Do', toStatusCategory: 'new', fields: [] }],
};

/** The project defaults the required-fields scenes show: a Severity and a component. */
const JIRA_FIELD_DEFAULTS = {
  customfield_10050: { value: { id: '10101' }, label: 'Major' },
  components: { value: [{ id: '10200' }], label: 'Checkout' },
};

/** A variable's value in `apps/application/.env`, the file `nuxt dev` reads, or undefined when the file sets none. */
function appEnvFileValue(name) {
  const file = join(APP_DIR, '.env');
  if (!existsSync(file)) return undefined;
  const line = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*?)\\s*$`, 'm').exec(readFileSync(file, 'utf8'));
  return line ? line[1].replace(/^(['"])(.*)\1$/, '$2') : undefined;
}

/**
 * The server the harness boots runs as a configured instance, on the local dev
 * database: a public address, so no screen shows the missing-PIWI_SITE_URL
 * warnings, share links on, so the pages show their Share button (the caller's
 * own value wins for both), never the caller's own Jira (the scenes connect
 * their own), and a secret key, so a scene can store a connection's
 * credentials. The key is the one the dev server would use: the environment's,
 * else the one `apps/application/.env` sets, so the secrets the dev database
 * holds still open; else one fixed string, the same on every run.
 */
const SCENE_SERVER_ENV = {
  PIWI_SITE_URL: process.env.PIWI_SITE_URL ?? 'https://piwi.example.com',
  PIWI_SECRET_KEY:
    process.env.PIWI_SECRET_KEY ||
    appEnvFileValue('PIWI_SECRET_KEY') ||
    createHash('sha256').update('piwi feature screenshots').digest('hex'),
  PIWI_SHARE_LINKS_ENABLED: process.env.PIWI_SHARE_LINKS_ENABLED ?? 'true',
  PIWI_JIRA_BASE_URL: '',
  PIWI_JIRA_EMAIL: '',
  PIWI_JIRA_API_TOKEN: '',
  // Opens the operator routes, through which the operator-notice scene sets its banner.
  PIWI_OPERATOR_TOKEN:
    process.env.PIWI_OPERATOR_TOKEN || createHash('sha256').update('piwi feature screenshots operator').digest('hex'),
};
const OPERATOR_HEADERS = { Authorization: `Bearer ${SCENE_SERVER_ENV.PIWI_OPERATOR_TOKEN}` };

/** The db-managed connection the required-fields scenes bind; its dead port means no Jira is contacted. */
let jiraSceneConnectionId = 0;

async function prepareJiraSceneConnection({ base, request }) {
  const list = await (await request.get(`${base}/api/integrations/connections`)).json();
  const existing = list.connections?.find((c) => c.provider === 'jira' && c.managedBy === 'db' && c.name === 'Jira');
  if (existing) {
    jiraSceneConnectionId = existing.id;
    return;
  }
  const created = await request.post(`${base}/api/integrations/connections`, {
    data: {
      provider: 'jira',
      name: 'Jira',
      baseUrl: 'http://127.0.0.1:9',
      credentials: { email: 'you@example.com', apiToken: 'screenshot-token' },
    },
  });
  if (!created.ok()) {
    throw new Error(`the scene Jira connection was refused (${created.status()}): ${await created.text()}`);
  }
  jiraSceneConnectionId = (await created.json()).connection.id;
}

/**
 * Link a scene Jira issue to a cluster when it is missing, so the cluster is
 * tracked. A link is matched only against the connection its project is bound
 * to, so the project is bound to the scene connection while the link is made,
 * then given back the binding it had.
 */
async function pinSceneIssue({ base, request }, { clusterId, key, title }) {
  await prepareJiraSceneConnection({ base, request });
  const links = await (await request.get(`${base}/api/links?entityType=failure_cluster&entityId=${clusterId}`)).json();
  if (links.items?.some((l) => l.key === key)) return;
  const projectId = (await (await request.get(`${base}/api/failure-clusters/${clusterId}`)).json()).project.id;
  const binding = `${base}/api/projects/${projectId}/integrations`;
  const before = await (await request.get(binding)).json();
  await request.put(binding, { data: { connectionId: jiraSceneConnectionId } });
  await request.post(`${base}/api/links`, {
    data: { entityType: 'failure_cluster', entityId: clusterId, url: `http://127.0.0.1:9/browse/${key}`, title },
  });
  await request.put(binding, { data: before });
}

/** The scene Jira connection, and PROJ-131 linked to cluster 1, so the cluster is tracked. */
async function prepareClusterOneTracked({ base, request }) {
  await pinSceneIssue(
    { base, request },
    { clusterId: DEMO_CLUSTERS['checkout-pay-timeout'], key: 'PROJ-131', title: 'Pay button click times out' },
  );
}

/**
 * Answers the Jira pickers and the create screen in the page, so a scene shows
 * the required-fields UI for project CHK and its Bug type without a Jira.
 */
/** Jira-like icons for the scenes' fake site, by the path the pickers name them with. */
const JIRA_SCENE_ICONS = {
  '/icons/bug': '<rect width="16" height="16" rx="3" fill="#e5493a"/><circle cx="8" cy="8" r="3.5" fill="#fff"/>',
  '/icons/task':
    '<rect width="16" height="16" rx="3" fill="#4bade8"/><path d="M4.5 8.2l2.3 2.3 4.7-5" stroke="#fff" stroke-width="2" fill="none"/>',
  '/icons/epic':
    '<rect width="16" height="16" rx="3" fill="#904ee2"/><path d="M9.5 3L5 9h3l-1.5 4L11 7H8z" fill="#fff"/>',
  '/icons/person':
    '<circle cx="8" cy="8" r="8" fill="#ff8b00"/><circle cx="8" cy="6.2" r="2.6" fill="#fff"/><path d="M3.5 13.5a4.5 4.5 0 019 0z" fill="#fff"/>',
  '/icons/project':
    '<rect width="16" height="16" rx="3" fill="#36b37e"/><path d="M4 11l3-6 2 4 1.5-2L12 11z" fill="#fff"/>',
};
const jiraSceneIcon = (name) => `/rest/api/3/universal_avatar/view/type/scene/avatar/${name}`;
/** The sample people the scenes' fake site lets the connection assign. */
const JIRA_SCENE_PEOPLE = [
  { id: 'acct-1', displayName: 'Dana Reyes', icon: jiraSceneIcon('person') },
  { id: 'acct-2', displayName: 'Sam Ortiz', icon: jiraSceneIcon('person') },
  { id: 'acct-3', displayName: 'Lee Park', icon: jiraSceneIcon('person') },
];

/** What a GitHub repository's workflows declare, as the CI action editor's listing answers it in its scenes. */
const CI_PICKER_JOBS = {
  jobs: [
    { id: 'e2e.yml', label: 'E2E', description: 'e2e.yml' },
    { id: 'nightly.yml', label: 'Nightly regression', description: 'nightly.yml' },
    { id: 'release-smoke.yml', label: 'release-smoke.yml' },
  ],
  truncated: false,
  message: null,
};
const CI_PICKER_FIELDS = {
  fields: [
    { name: 'args', type: 'string', required: false, default: '', description: 'Playwright arguments' },
    { name: 'dispatch_id', type: 'string', required: false, description: 'The dispatch Piwi matches the run to' },
    {
      name: 'TARGET_ENV',
      type: 'choice',
      required: true,
      description: 'Environment under test',
      options: ['staging', 'production'],
    },
    {
      name: 'BROWSER',
      type: 'choice',
      required: false,
      default: 'chromium',
      options: ['chromium', 'firefox', 'webkit'],
    },
    { name: 'HEADED', type: 'boolean', required: false, default: 'false', options: ['true', 'false'] },
  ],
  message: null,
};

/** Answer the CI action editor's listings in the page: the scene has no repository to read. */
async function routeCiPickers(page) {
  await page.route('**/api/projects/*/ci-actions/jobs', (route) => route.fulfill({ json: CI_PICKER_JOBS }));
  await page.route('**/api/projects/*/ci-actions/fields', (route) => route.fulfill({ json: CI_PICKER_FIELDS }));
}

async function routeJiraScreen(page) {
  await page.route('**/api/integrations/connections/*/icon*', (route) => {
    const path = new URL(route.request().url()).searchParams.get('path') ?? '';
    const name = Object.keys(JIRA_SCENE_ICONS).find((key) => path.endsWith(key.slice('/icons/'.length)));
    if (!name) return route.fulfill({ status: 404 });
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">${JIRA_SCENE_ICONS[name]}</svg>`,
    });
  });
  await page.route('**/api/integrations/connections/*/projects', (route) =>
    route.fulfill({ json: { projects: [{ id: '1', key: 'CHK', name: 'Checkout', icon: jiraSceneIcon('project') }] } }),
  );
  await page.route('**/api/integrations/connections/*/projects/*/issue-types', (route) =>
    route.fulfill({
      json: {
        issueTypes: [
          { id: '10004', name: 'Bug', icon: jiraSceneIcon('bug') },
          { id: '10006', name: 'Task', icon: jiraSceneIcon('task') },
        ],
      },
    }),
  );
  await page.route('**/api/integrations/connections/*/projects/*/issue-types/*/fields', (route) =>
    route.fulfill({ json: { fields: JIRA_SCREEN_FIELDS } }),
  );
  await page.route('**/api/integrations/connections/*/assignable*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const accountId = params.get('accountId');
    const words = (params.get('q') ?? '').trim().toLowerCase();
    const users = JIRA_SCENE_PEOPLE.filter((u) =>
      accountId ? u.id === accountId : !words || u.displayName.toLowerCase().includes(words),
    );
    return route.fulfill({ json: { users } });
  });
  await page.route('**/api/integrations/connections/*/issue-picker*', (route) =>
    route.fulfill({
      json: {
        issues: [
          { key: 'CHK-12', summary: 'Checkout reliability', icon: jiraSceneIcon('epic') },
          { key: 'CHK-31', summary: 'Checkout payment providers', icon: jiraSceneIcon('epic') },
        ],
      },
    }),
  );
}

// The evidence-footer scene seeds its own fixtures-free project; `prepare`
// records the execution id it submits so `run` can open that page.
let footerExecId = 0;

// The run-changes-fallback scenes share one project that never passed: an
// interrupted run, then two failed runs. Seeded once per server.
let neverGreenRuns = null;
async function prepareNeverGreenRuns({ base, request }) {
  if (neverGreenRuns) return;
  const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const testCase = (title, status, line, duration) => ({
    title,
    status,
    duration,
    location: `tests/checkout.spec.ts:${line}:3`,
    retries: 0,
    ...(status === 'failed' ? { error: 'Error: expect(locator).toBeVisible() failed' } : {}),
  });
  const submit = async (status, minutes, branch, environment, cases) => {
    const failed = cases.filter((c) => c.status === 'failed').length;
    const res = await request.post(`${base}/api/test-runs/submit`, {
      data: {
        projectName: 'checkout-never-green',
        status,
        startTime: minutesAgo(minutes),
        duration: 42_000,
        totalTests: cases.length,
        passedTests: cases.length - failed,
        failedTests: failed,
        skippedTests: 0,
        environment,
        metadata: { scm: { branch } },
        testCases: cases,
      },
    });
    return (await res.json()).runId;
  };
  const interrupted = await submit('interrupted', 600, 'main', 'staging', [
    testCase('cart keeps items', 'passed', 8, 900),
  ]);
  const firstFailed = await submit('failed', 300, 'main', 'staging', [
    testCase('cart keeps items', 'passed', 8, 900),
    testCase('coupon applies discount', 'failed', 21, 3200),
    testCase('guest checkout', 'passed', 34, 2100),
  ]);
  const latest = await submit('failed', 30, 'feature/coupons', 'staging', [
    testCase('cart keeps items', 'failed', 8, 5400),
    testCase('coupon applies discount', 'passed', 21, 2900),
    testCase('guest checkout', 'passed', 34, 2600),
  ]);
  neverGreenRuns = { interrupted, firstFailed, latest };
}

/** The project a costly flaky test makes a quarantine candidate in, once per server. */
let quarantineProposalsProjectId = null;
async function prepareQuarantineProposals({ base, request }) {
  if (quarantineProposalsProjectId) return;
  const projects = await (await request.get(`${base}/api/projects`)).json();
  const existing = (projects.items ?? projects).find((p) => p.name === 'quarantine-proposals');
  if (existing) {
    quarantineProposalsProjectId = existing.id;
    return;
  }
  // Six runs: the card payment times out then passes on retry in each one (a costly flake, so a candidate);
  // the coupon test flakes on half of them in 50 ms (cheap, so not proposed).
  for (let i = 0; i < 6; i++) {
    const testCases = [
      {
        title: 'pays with a saved card',
        status: 'failed',
        duration: 95_000,
        retries: 0,
        location: 'tests/checkout.spec.ts:12:3',
        error: 'TimeoutError: locator.click: Timeout 90000ms exceeded.',
      },
      {
        title: 'pays with a saved card',
        status: 'passed',
        duration: 4200,
        retries: 1,
        location: 'tests/checkout.spec.ts:12:3',
      },
      {
        title: 'applies a coupon',
        status: 'passed',
        duration: 900,
        retries: 0,
        location: 'tests/checkout.spec.ts:30:3',
      },
    ];
    if (i % 2 === 0) {
      testCases.push({
        title: 'applies a coupon',
        status: 'failed',
        duration: 50,
        retries: 1,
        location: 'tests/checkout.spec.ts:30:3',
        error: 'Error: expect(locator).toHaveText() failed',
      });
    }
    const res = await request.post(`${base}/api/test-runs/submit`, {
      data: {
        projectName: 'quarantine-proposals',
        status: 'passed',
        startTime: new Date(Date.now() - (6 - i) * 3_600_000).toISOString(),
        duration: 120_000,
        totalTests: 2,
        passedTests: 2,
        failedTests: 0,
        skippedTests: 0,
        testCases,
      },
    });
    quarantineProposalsProjectId = (await res.json()).projectId;
  }
}

/**
 * The Dismiss action on both quarantine proposals: a candidate in the flaky
 * list with its reason popover open, then project 3's proposed release in the
 * quarantine view. Opens the popover without submitting, so the scene repeats.
 */
function screenshotLightboxScene(width, suffix) {
  return {
    name: `screenshot-lightbox${suffix}`,
    description: `An enlarged failure screenshot beside its details — the test, the failing step and the error raised on the page — at ${width} px`,
    tags: ['desktop'],
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width, height: width < 640 ? 844 : 900 },
    async run({ page, settle, shoot }) {
      const enlarge = page.getByRole('button', { name: 'Enlarge At the failure' }).first();
      await enlarge.waitFor({ timeout: 60_000 });
      await settle();
      await enlarge.click();
      await page.getByRole('complementary', { name: 'Screenshot details' }).waitFor();
      await settle();
      await shoot();
    },
  };
}

/**
 * The trace view of the checkout Pay timeout: the Timeline's axis over the whole test, the action list with the
 * failing click selected, the page after it and its details, open on its call. Wide for the docs, and at phone width.
 */
function traceViewScene(width, suffix) {
  const wide = width >= 1024;
  return {
    name: `trace-view${suffix}`,
    description: `The trace view of a failing execution: the axis, the actions with the failing one selected, the page after it and its call, at ${width} px`,
    tags: wide ? ['docs'] : ['desktop'],
    ...(wide ? { out: 'docs', colorScheme: 'light' } : {}),
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}/trace`,
    viewport: { width, height: wide ? 1240 : 2000 },
    async run({ page, settle, shoot }) {
      await page.getByRole('treeitem', { selected: true }).waitFor({ timeout: 60_000 });
      await page.locator('[data-shot="trace-action-page"] iframe').waitFor({ timeout: 30_000 });
      await page.getByTestId('trace-call-title').waitFor({ timeout: 30_000 });
      await settle();
      await shoot();
    },
  };
}

/**
 * A trace file opened from this machine at `/trace`: the drop zone, then the evidence trace read in the browser, its
 * second failure selected, with **Open another** and **Import into a project** in the header.
 */
const localTraceScene = {
  name: 'local-trace',
  description: 'A trace file read in the browser at /trace: the drop zone, then the file in the trace view',
  tags: ['desktop'],
  route: '/trace',
  viewport: { width: 1280, height: 1240 },
  async run({ page, settle, shoot }) {
    await page.getByTestId('local-trace-drop').waitFor({ timeout: 60_000 });
    await settle();
    await shoot('open');
    await page
      .getByTestId('local-trace-input')
      .setInputFiles(join(__dirname, '..', 'tests', 'fixtures', 'trace-evidence-1.65.zip'));
    await page.getByTestId('trace-failure-place').waitFor({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Next failed action' }).click();
    await page.locator('[data-shot="trace-action-page"] iframe').waitFor({ timeout: 30_000 });
    await settle();
    await shoot('opened');
  },
};

/** The local traces page's image: the evidence trace read from this machine, its failing call selected, in light. */
const localTraceFileScene = {
  name: 'local-trace-file',
  description: 'A trace file from this machine read in the trace view at /trace, its failing call selected',
  tags: ['docs'],
  out: 'docs',
  colorScheme: 'light',
  route: '/trace',
  viewport: { width: 1280, height: 1240 },
  async run({ page, settle, shoot }) {
    await page.getByTestId('local-trace-drop').waitFor({ timeout: 60_000 });
    await page
      .getByTestId('local-trace-input')
      .setInputFiles(join(__dirname, '..', 'tests', 'fixtures', 'trace-evidence-1.65.zip'));
    await page.getByTestId('trace-failure-place').waitFor({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Next failed action' }).click();
    await page.locator('[data-shot="trace-action-page"] iframe').waitFor({ timeout: 30_000 });
    await settle();
    // Selecting the action scrolls the panel to it: the image opens on the page's header.
    await page.locator('#dashboard-panel-local-trace > [data-slot="body"]').evaluate((el) => el.scrollTo(0, 0));
    await shoot();
  },
};

/**
 * The trace view's Network tab on the checkout Pay timeout: the request list with its text and type filters, its sort
 * and its HAR download, then the quote request's drawer, its Copy as menu open.
 */
const traceNetworkScene = {
  name: 'trace-network',
  description:
    "The trace view's request list, its filters, sort and HAR download, then a request's drawer with its Copy as menu",
  tags: ['desktop'],
  route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}/trace?tab=network`,
  viewport: { width: 1280, height: 1240 },
  async run({ page, settle, shoot }) {
    const rows = page.getByTestId('trace-network-row');
    await rows.first().waitFor({ timeout: 60_000 });
    await settle();
    await shoot('list', { of: '[data-shot="trace-action-details"]', pad: 16 });
    await rows.filter({ hasText: '/api/quote' }).click();
    await page.getByTestId('trace-request-copy').click();
    await page.getByRole('menuitem', { name: 'cURL (bash)' }).waitFor();
    await settle();
    await shoot('drawer');
  },
};

/**
 * The trace view's Locator tab on the checkout Pay timeout: `getByRole('textbox')` typed in, its matches outlined on the
 * page after the failing click and listed, the first one chosen with its accessibility snapshot.
 */
const traceLocatorsScene = {
  name: 'trace-locators',
  description:
    "The trace view's Locator tab: a locator's matches outlined on the action's page and listed, with the chosen one's accessibility snapshot",
  tags: ['docs'],
  out: 'docs',
  colorScheme: 'light',
  route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}/trace?tab=locator&locator=${encodeURIComponent("getByRole('textbox')")}`,
  viewport: { width: 1280, height: 1640 },
  async run({ page, settle, shoot }) {
    await page.getByTestId('trace-locator-matches').waitFor({ timeout: 60_000 });
    await page.getByTestId('trace-locator-aria').locator('pre').waitFor({ timeout: 30_000 });
    await settle();
    await shoot(undefined, { of: ['[data-shot="trace-action-page"]', '[data-shot="trace-action-details"]'], pad: 16 });
  },
};

/** The evidence card's Open trace, its menu open on the entry that keeps Playwright's trace viewer. */
const openTraceMenuScene = {
  name: 'open-trace-menu',
  description:
    "The evidence card's Open trace, which opens the trace view, with its menu holding Playwright's trace viewer",
  tags: ['desktop'],
  route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
  viewport: { width: 1280, height: 900 },
  async run({ page, settle, shoot }) {
    const more = page.getByRole('button', { name: 'More ways to open the trace' });
    await more.waitFor({ timeout: 60_000 });
    await more.scrollIntoViewIfNeeded();
    await more.click();
    await page.getByRole('menuitem', { name: "Open in Playwright's trace viewer" }).waitFor();
    await settle();
    await shoot(undefined, { of: '[data-tour="evidence"]', pad: 48 });
  },
};

/**
 * A screenshot the test attached under a long step name, enlarged from the Screen
 * tab of the passing cart total execution: the details give the name in full,
 * with its expected result on a line of its own.
 */
function namedScreenshotScene(width, suffix) {
  return {
    name: `screenshot-lightbox-named${suffix}`,
    description: `An enlarged attached screenshot whose details give its full step name and expected result, at ${width} px`,
    tags: ['desktop'],
    route: `/test-run-cases/${DEMO_EXECUTIONS.cartTotalPassing}?evidence=screen`,
    viewport: { width, height: width < 640 ? 844 : 900 },
    async run({ page, settle, shoot }) {
      const enlarge = page.getByRole('button', { name: /^Enlarge Step 2: Add one wireless mouse/ }).first();
      await enlarge.waitFor({ timeout: 60_000 });
      await settle();
      await enlarge.click();
      await page.getByRole('dialog').waitFor();
      await settle();
      await shoot();
    },
  };
}

/**
 * The Visual diff view of the latest Pay timeout in Blink, its failing screenshot and its last passing one in turn,
 * paused on the failing one so the capture holds still, at `width` px.
 */
function visualDiffBlinkScene(width, suffix) {
  return {
    name: `visual-diff-blink${suffix}`,
    description: `Failing execution: the Visual diff in Blink, the failing and the last passing screenshot in turn, at ${width} px`,
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}?evidence=screen`,
    viewport: { width, height: width < 640 ? 844 : 1000 },
    async run({ page, settle, shoot }) {
      const view = page.getByRole('tab', { name: 'Visual diff' });
      await view.waitFor({ timeout: 60_000 });
      await view.click();
      await page.getByRole('tab', { name: 'Blink' }).click();
      await page.getByTestId('image-blink').getByRole('button', { name: 'Failing', exact: true }).click();
      await page.mouse.move(0, 0);
      await settle();
      await shoot(undefined, { of: '[data-shot="visual-diff"]', pad: 12 });
    },
  };
}

/**
 * The Run trend of project 1 with one marker line hovered, clipped to the chart and its tooltip: `marker` is the line's
 * accessible name (`Marker: <label>`, or `<n> markers: <label>; …` for a line that holds several).
 */
function runTrendMarkerScene({ marker, ...scene }) {
  return {
    ...scene,
    route: '/projects/1',
    viewport: { width: 1400, height: 900 },
    charts: true,
    async run({ page, settle, shoot }) {
      const line = page.locator(`[data-shot="run-trend"]:visible [data-testid="chart-marker"][aria-label="${marker}"]`);
      await line.waitFor({ timeout: 60_000 });
      await settle();
      const box = await line.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.getByTestId('chart-marker-tooltip').waitFor();
      const boxes = [
        await page.locator('[data-shot="run-trend"]:visible').boundingBox(),
        await page.getByTestId('chart-marker-tooltip').boundingBox(),
      ];
      const x = Math.max(0, Math.min(...boxes.map((b) => b.x)) - 12);
      const y = Math.max(0, Math.min(...boxes.map((b) => b.y)) - 12);
      const right = Math.max(...boxes.map((b) => b.x + b.width)) + 12;
      const bottom = Math.max(...boxes.map((b) => b.y + b.height)) + 12;
      await shoot('', { of: false, clip: { x, y, width: right - x, height: bottom - y } });
    },
  };
}

function markersPanelScene(width, suffix) {
  return {
    name: `markers-panel${suffix}`,
    description: `The timeline markers panel: the markers as a vertical list, then the edit form in place, at ${width} px`,
    tags: ['desktop'],
    route: '/projects/1',
    viewport: { width, height: 1000 },
    async run({ page, settle, shoot }) {
      const open = page.getByRole('button', { name: /Markers \(/ });
      await open.waitFor({ timeout: 60_000 });
      await settle();
      await open.click();
      await page.locator('[data-shot="markers-panel"]').waitFor();
      await settle();
      await shoot('list');
      await page.getByRole('button', { name: 'Edit Enabled strict CSP in production' }).click();
      await page.getByTestId('marker-form').waitFor();
      await settle();
      await shoot('form');
    },
  };
}

/** The connect wizard on Settings → Connect a suite: each of its three paths, then local runs sent to the desktop app. */
function setupConnectScene(width, suffix) {
  return {
    name: `setup-connect${suffix}`,
    description: `Connect wizard on Settings → Connect a suite: one command, a coding agent, by hand, and the desktop-app switch, at ${width} px`,
    tags: ['desktop'],
    route: '/settings/connect',
    viewport: { width, height: 2400 },
    async run({ page, settle, shoot }) {
      const wizard = '[data-shot="get-started-wizard"]';
      await page.locator(wizard).waitFor({ timeout: 60_000 });
      await page.getByRole('textbox', { name: 'Project name' }).fill('checkout');
      await settle();
      await shoot('command', { of: wizard, pad: 12 });
      await page.getByRole('button', { name: 'Coding agent' }).click();
      await settle();
      await shoot('agent', { of: wizard, pad: 12 });
      await page.getByRole('button', { name: 'By hand' }).click();
      await settle();
      await shoot('manual', { of: wizard, pad: 12 });
      await page.getByRole('button', { name: 'One command' }).click();
      await page.getByRole('switch', { name: 'Local runs go to the desktop app' }).click();
      await settle();
      await shoot('prefer-desktop', { of: wizard, pad: 12 });
    },
  };
}

/** The seed's run from the editor whose one test stood paused at two breakpoints, and that test's execution. */
const PAUSED_SCENE_RUN = DEMO_RUNS.editorPaused;
const PAUSED_SCENE_EXECUTION = DEMO_EXECUTIONS.editorPausedCartTotal;

/**
 * A test that stood paused at editor breakpoints: its Timeline tab, with a Paused band over the lanes for each stop,
 * the steps the stops held and a request the page made during one, then its run's workers timeline with the stops on
 * the test's bar, at `width` px in `colorScheme`.
 */
function pausedTestScene(width, colorScheme, suffix) {
  const name = `paused-test${suffix}`;
  return {
    name,
    description: `A test paused at two editor breakpoints: its Timeline tab with the Paused bands, then its run's workers timeline, at ${width} px (${colorScheme})`,
    route: `/test-run-cases/${PAUSED_SCENE_EXECUTION}`,
    viewport: { width, height: width < 640 ? 2600 : 1500 },
    colorScheme,
    outputs: [`${name}.png`, `${name}-workers.png`],
    async run({ page, goto, openTab, settle, shoot }) {
      await openTab('Timeline');
      await page.locator('[data-shot="evidence-card"] [data-timeline-paused]').first().waitFor({ timeout: 30_000 });
      await settle();
      await shoot(undefined, { of: '[data-shot="evidence-card"]', pad: 12 });
      await goto(`/test-runs/${PAUSED_SCENE_RUN}?tab=timeline`);
      await page.locator('[data-shot="run-timeline"] [data-timeline-paused]').first().waitFor({ timeout: 30_000 });
      await settle();
      await shoot('workers', { of: '[data-shot="run-timeline"]', pad: 12 });
    },
  };
}

/** A failed execution of a run that left pages open in its workers: one earlier test's page was open when it started. */
const RESOURCES_TIMELINE_EXECUTION = DEMO_EXECUTIONS.dashboardCsvExport;

/**
 * The Timeline tab of a failed execution with its Resources rows switched on: the CPU and memory of the worker that
 * ran it with the browsers it started, and the pages open in that worker, under the lanes, the pointer over them so
 * the line under it crosses every lane with each row's value beside it, at `width` px in `colorScheme`.
 */
/**
 * The leaky run's workers timeline: under each worker's row, what it kept open
 * for nothing (each test's login context until the worker ended, a preview
 * popup open long after its last use), the left-open share on the open pages,
 * and the pointer over the lingering popup's tail.
 */
function runTimelineLeaksScene(colorScheme, suffix) {
  // The light one illustrates the Resource leaks page.
  const docs = colorScheme === 'light' ? { tags: ['docs'], out: 'docs' } : {};
  return {
    name: `run-timeline-leaks${suffix}`,
    description: `Run timeline of the leaky run: leak tails under each worker, the lingering popup hovered (${colorScheme})`,
    // Web Dashboard's newest run in the demo seed is a leaky one.
    route: `/test-runs/${DEMO_RUNS.dashboardLeaks}?tab=timeline`,
    viewport: { width: 1400, height: 1000 },
    colorScheme,
    ...docs,
    async run({ page, settle, shoot }) {
      const tail = page.locator('[data-shot="run-timeline"] [data-span-tails-verdict="lingering"]').first();
      await tail.waitFor({ state: 'attached', timeout: 30_000 });
      // Scrolled into view before the pointer moves, so the capture does not move the page under it.
      await page.locator('[data-shot="run-timeline"]').scrollIntoViewIfNeeded();
      await settle();
      const box = await tail.boundingBox();
      if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      const tooltip = page.getByTestId('timeline-span-tooltip');
      await tooltip.waitFor({ timeout: 10_000 });
      // The timeline and its tooltip, which can reach below it, clipped as they are: a capture region would
      // move the page under the pointer.
      const timeline = (await page.locator('[data-shot="run-timeline"]').boundingBox()) ?? undefined;
      const tip = (await tooltip.boundingBox()) ?? undefined;
      if (!timeline || !tip) return shoot();
      const pad = 12;
      const x = Math.max(0, timeline.x - pad);
      const y = Math.max(0, timeline.y - pad);
      const right = Math.max(timeline.x + timeline.width, tip.x + tip.width) + pad;
      const bottom = Math.max(timeline.y + timeline.height, tip.y + tip.height) + pad;
      await shoot(undefined, { clip: { x, y, width: right - x, height: bottom - y } });
    },
  };
}

/** A sharded run's header, with its setup, tests and teardown times, then its timeline with a Run row per shard. */
function runPhasesScene(width, colorScheme, suffix) {
  return {
    name: `run-phases${suffix}`,
    description: `A sharded run's header and its timeline, a Run row above each shard's workers, a named step hovered, at ${width} px (${colorScheme})`,
    route: `/test-runs/${DEMO_RUNS.dashboardCoverageRestart}?tab=timeline`,
    viewport: { width, height: 1000 },
    colorScheme,
    async run({ page, shoot, settle }) {
      await page.locator('[data-timeline-run-step]').first().waitFor({ timeout: 30_000 });
      await settle();
      await shoot('page', { of: false });
      const timeline = page.locator('[data-shot="run-timeline"]');
      await timeline.scrollIntoViewIfNeeded();
      const step = await timeline.locator('[data-timeline-run-step]').nth(1).boundingBox();
      await page.mouse.move(step.x + step.width / 2, step.y + step.height / 2);
      await page.getByTestId('timeline-tooltip').waitFor();
      await settle();
      await shoot('step', { of: false });
    },
  };
}

function timelineResourcesScene(width, colorScheme, suffix) {
  return {
    name: `failure-timeline-resources${suffix}`,
    description: `A failed execution's Timeline tab with the Resources rows on and the pointer over them: the line across every lane, each row's value beside it, at ${width} px (${colorScheme})`,
    route: `/test-run-cases/${RESOURCES_TIMELINE_EXECUTION}`,
    viewport: { width, height: width < 640 ? 2600 : 1500 },
    colorScheme,
    async run({ page, openTab, settle, shoot }) {
      await openTab('Timeline');
      const toggle = page.getByTestId('timeline-resources-toggle');
      await toggle.waitFor({ timeout: 30_000 });
      if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
      const rows = page.locator('[data-shot="evidence-card"] [data-timeline-resources]');
      await rows.waitFor({ timeout: 30_000 });
      // The card in view before the pointer moves: a scroll during the shot would carry the chart off the pointer.
      await page.locator('[data-shot="evidence-card"]').scrollIntoViewIfNeeded();
      await settle();
      const box = await rows.boundingBox();
      if (box) await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
      await page.getByTestId('resource-cursor').waitFor({ timeout: 10_000 });
      await shoot(undefined, { of: '[data-shot="evidence-card"]', pad: 12 });
    },
  };
}

function quarantineDismissScene(width, suffix) {
  return {
    name: `quarantine-dismiss${suffix}`,
    description: `Dismiss on a quarantine candidate (flaky list) and on a proposed release (quarantine view), at ${width} px`,
    tags: ['desktop'],
    route: '/',
    viewport: { width, height: 1000 },
    prepare: prepareQuarantineProposals,
    async run({ page, goto, settle, shoot }) {
      await goto(`/projects/${quarantineProposalsProjectId}?tab=flaky-tests`);
      await page.locator('[data-testid="flaky-quarantine-proposed"]').first().waitFor({ timeout: 60_000 });
      await settle();
      await shoot('candidate', { of: '[data-shot="flaky-table"]', pad: 12 });
      await page.locator('[data-shot="flaky-table"] [data-testid="quarantine-dismiss"]').first().click();
      const reason = page.getByPlaceholder('e.g. the fix is in review');
      await reason.waitFor();
      await reason.fill('Card sandbox times out, payments team on it');
      await settle();
      await shoot('popover');
      await page.keyboard.press('Escape');
      await goto('/projects/3?tab=quarantine');
      await page
        .locator('[data-shot="quarantine-table"] [data-testid="quarantine-dismiss"]')
        .first()
        .waitFor({ timeout: 60_000 });
      await settle();
      await shoot('release', { of: '[data-shot="quarantine-table"]', pad: 12 });
    },
    outputs: [
      `quarantine-dismiss${suffix}-candidate.png`,
      `quarantine-dismiss${suffix}-popover.png`,
      `quarantine-dismiss${suffix}-release.png`,
    ],
  };
}

/**
 * Waits for the guided tour's prompt, which a first visit gets by itself on a
 * `tour` server (a scene's browser context starts with nothing stored), and for
 * it to finish sliding in.
 */
async function waitForTourPrompt(page) {
  const prompt = page.getByTestId('tour-prompt');
  await prompt.waitFor({ state: 'visible', timeout: 30_000 });
  await prompt.evaluate((node) => Promise.all(node.getAnimations({ subtree: true }).map((a) => a.finished)));
}

/**
 * Starts a role's tour from the prompt, in `language` when given (its name in
 * the prompt's select, `Français`), and waits for the first stop to settle: the
 * popover rendered and the cutout on the stop's anchor. A stop whose anchor is
 * missing settles centered, with an empty `data-guide-anchor`.
 */
async function startTourFromPrompt(page, { profile, language }) {
  await waitForTourPrompt(page);
  if (language) {
    await page.getByTestId('tour-language').click();
    await page.getByRole('option', { name: language }).click();
  }
  await page.getByTestId(`tour-profile-${profile}`).click();
  const popover = page.locator('.driver-popover.piwi-guide[data-guide-settled]');
  await popover.waitFor({ timeout: 60_000 });
  const anchor = await popover.getAttribute('data-guide-anchor');
  if (anchor) await page.locator(`[data-tour="${anchor}"].driver-active-element`).waitFor();
}

/**
 * Walks the running tour with Next, calling `atStop` on each stop once it has
 * settled (its id, its anchor, empty for a stop shown centered), and ends the
 * tour on its last stop.
 */
async function walkTourStops(page, atStop) {
  let last = null;
  for (;;) {
    const popover = page.locator(
      `.driver-popover.piwi-guide[data-guide-settled]${last ? `:not([data-guide-stop="${last}"])` : ''}`,
    );
    await popover.waitFor({ timeout: 60_000 });
    const stop = await popover.evaluate((node) => ({
      id: node.dataset.guideStop,
      anchor: node.dataset.guideAnchor,
      isLast: Boolean(node.querySelector('.driver-popover-done-btn')),
    }));
    if (stop.anchor) await page.locator(`[data-tour="${stop.anchor}"].driver-active-element`).waitFor();
    await atStop(stop);
    if (stop.isLast) break;
    last = stop.id;
    await popover.locator('.driver-popover-next-btn').click();
  }
  await page.keyboard.press('Escape');
}

/** A fixed assistant answer holding one block of each kind, shared with `tests/assistant-panel.spec.ts`. */
const ASSISTANT_ANSWER = join(APP_DIR, 'tests', 'fixtures', 'assistant-answer.json');

/**
 * A short answer for the assistant's docs illustrations, from the fixture's
 * parts: it reads a run and its failure cluster, says why the test failed,
 * shows the run's card and the fix, and suggests the next question, which the
 * empty field then offers.
 */
function assistantDocsAnswer() {
  const fixture = JSON.parse(readFileSync(ASSISTANT_ANSWER, 'utf8'));
  const block = (id) => fixture.answer.find((e) => e.event === 'block' && e.data.block.id === id);
  return [
    ...fixture.answer.filter((e) => e.event === 'tool').slice(0, 2),
    {
      event: 'text',
      data: {
        text: '[Run #12](piwi:run/12) failed 3 of its 48 tests, all in one failure cluster, [Cart total is stale after removing an item](piwi:cluster/3): the test reads `cart-total` before the cart call returns.\n\n',
      },
    },
    block('run-12'),
    block('fix'),
    {
      event: 'block',
      data: { block: { kind: 'next', id: 'next', question: 'How do I check the fix on the next run?' } },
    },
    fixture.answer.find((e) => e.event === 'done'),
  ];
}

/**
 * The assistant's status with what its limits leave: the daily allowance with
 * `used` of 1,000,000 tokens spent, freeing up in three hours, and, when
 * `subscription` is set, a Claude subscription's 5-hour window at that share.
 */
function assistantStatusWithLimits(used, subscription = null) {
  const fixture = JSON.parse(readFileSync(ASSISTANT_ANSWER, 'utf8'));
  const halfHour = 30 * 60 * 1000;
  const freesAt = new Date(Math.ceil((Date.now() + 3 * 60 * 60 * 1000) / halfHour) * halfHour).toISOString();
  return {
    ...fixture.status,
    ...(subscription === null ? {} : { provider: 'claude-cli' }),
    allowance: { scope: 'user', limit: 1_000_000, used, freesAt },
    subscription:
      subscription === null
        ? null
        : {
            status: 'allowed',
            window: 'five_hour',
            utilization: subscription,
            resetsAt: freesAt,
            reportedAt: new Date().toISOString(),
          },
  };
}

/**
 * Answers the assistant's routes in the browser, so a scene shows the panel
 * whatever AI the server has: the status (the fixture's, or `options.status`)
 * names a model, a question starts a conversation, and asking streams the
 * fixture's answer (or `options.answer`). Reloads `path`, since the sidebar
 * reads the status as the page mounts.
 */
async function openAssistantAnswer(page, goto, path = '/', options = {}) {
  const fixture = JSON.parse(readFileSync(ASSISTANT_ANSWER, 'utf8'));
  const answer = options.answer ?? fixture.answer;
  const frames = answer.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('');
  await page.route('**/api/assistant/**', (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname.endsWith('/assistant/status')) return route.fulfill({ json: options.status ?? fixture.status });
    if (pathname.endsWith('/assistant/conversations')) {
      return request.method() === 'POST'
        ? route.fulfill({ status: 201, json: fixture.conversation })
        : route.fulfill({ json: { items: [fixture.conversation] } });
    }
    if (pathname.endsWith('/messages')) {
      return route.fulfill({ headers: { 'Content-Type': 'text/event-stream' }, body: frames });
    }
    if (pathname.endsWith('/proposal')) {
      const { blockId, status } = request.postDataJSON();
      const block = fixture.answer.find((e) => e.event === 'block' && e.data.block.id === blockId)?.data.block;
      return route.fulfill({ json: { block: { ...block, outcome: { status, at: new Date().toISOString() } } } });
    }
    return route.fallback();
  });
  // The fixture's proposal resolves cluster 3, which the scene's server need not hold: its route answers here.
  await page.route(`**/api/failure-clusters/${DEMO_CLUSTERS['auth-login-500']}/status`, (route) =>
    route.fulfill({ json: { id: 3, status: 'resolved' } }),
  );
  await goto(path);
  const launcher = page.getByRole('button', { name: 'Ask Piwi' });
  if (!(await launcher.isVisible())) await page.getByRole('button', { name: 'Open sidebar' }).first().click();
  await launcher.click();
  const panel = page.locator('[data-shot="assistant-panel"]');
  await panel.getByLabel('Your question').fill(fixture.question);
  await panel.getByLabel('Your question').press('Enter');
  await panel.locator('[data-assistant-read]').waitFor({ timeout: 30_000 });
  return panel;
}

// The nudges scene submits a timed-out failure in a project without capture
// fixtures; `prepareNudgeFailure` records its execution id.
let nudgeExecId = 0;
async function prepareNudgeFailure({ base, request }) {
  const projectName = 'nudge-demo-timeout';
  await request.post(`${base}/api/test-runs/submit`, {
    data: {
      projectName,
      status: 'failed',
      startTime: new Date().toISOString(),
      duration: 31000,
      totalTests: 1,
      passedTests: 0,
      failedTests: 0,
      timedOutTests: 1,
      skippedTests: 0,
      testCases: [
        {
          title: 'checkout waits for the payment provider',
          status: 'timedOut',
          duration: 30000,
          location: 'tests/checkout.spec.ts:12:3',
          error: 'Test timeout of 30000ms exceeded.',
        },
      ],
    },
  });
  const { items } = await (await request.get(`${base}/api/projects`)).json();
  const project = items.find((p) => p.name === projectName);
  const detail = await (await request.get(`${base}/api/projects/${project.id}`)).json();
  const run = await (await request.get(`${base}/api/test-runs/${detail.testRuns[0].id}`)).json();
  nudgeExecId = run.testCases[0].executionId;
}

/**
 * Answers the nudges scene's reads in the browser: the assistant's status names
 * a model, so the Setup nudge's question can be asked, and the diagnosis context
 * of a cluster with a completed diagnosis reads no commits for want of an SCM
 * token, as on an instance with none set.
 */
async function routeNudgeScene(page, clusterId) {
  await page.route('**/api/assistant/status', (route) =>
    route.fulfill({
      json: { available: true, reason: null, provider: 'anthropic', model: 'claude-sonnet-4-5', toolMode: 'native' },
    }),
  );
  await page.route(`**/api/failure-clusters/${clusterId}/context**`, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.scmChanges = null;
    json.coverage = {
      ...json.coverage,
      scm: {
        hasLastGreen: true,
        hasCommitRange: true,
        baseCommitUsed: null,
        provider: 'github',
        commitsCount: 0,
        filesCount: 0,
        patchedFilesCount: 0,
        patchesOmitted: false,
        patchesTruncated: false,
        baselineKind: 'run-green',
        repositoryUrl: 'https://github.com/acme/shop',
        range: { from: 'a1b2c3d', to: 'e4f5a6b' },
        compareUrl: 'https://github.com/acme/shop/compare/a1b2c3d...e4f5a6b',
        gitCommand: 'git log --oneline a1b2c3d..e4f5a6b',
        error: null,
        hasToken: false,
      },
    };
    await route.fulfill({ response, json });
  });
}

/** The release notes the desktop shell reads for an update from v0.64.0 to v0.67.0, cut down from the real releases. */
const DESKTOP_UPDATE_RELEASE_NOTES = {
  installed: '0.64.0',
  offered: '0.67.0',
  complete: true,
  releases: [
    {
      version: '0.67.0',
      date: '2026-11-05T10:00:00Z',
      url: 'https://github.com/PiwiTests/piwi/releases/tag/v0.67.0',
      body: [
        '### ⚠ BREAKING CHANGES',
        '',
        "* **app:** the run insights endpoint's `workerImbalance` entries are `{ worker, workerIndex, shardIndex, count }`: `worker` is the lane from 1",
        '',
        '### Features',
        '',
        '* **app:** dispatch CI re-runs to a CI server (Jenkins and Custom presets) ([a4e9ce7](https://github.com/PiwiTests/piwi/commit/a4e9ce7))',
        '* **app:** dock the live view beside the run page, with its address, zoom and verdict ([513f252](https://github.com/PiwiTests/piwi/commit/513f252))',
        '* **app:** name each worker by its lane, sent by the reporter with every test ([6760875](https://github.com/PiwiTests/piwi/commit/6760875))',
        '',
        '### Bug Fixes',
        '',
        '* **app:** keep a reported history when a later batch carries its earlier attempt ([da47453](https://github.com/PiwiTests/piwi/commit/da47453))',
        '* **reporter:** keep run errors and test output ([c95053f](https://github.com/PiwiTests/piwi/commit/c95053f))',
      ].join('\n'),
    },
    {
      version: '0.66.0',
      date: '2026-11-04T10:00:00Z',
      url: 'https://github.com/PiwiTests/piwi/releases/tag/v0.66.0',
      body: [
        'This release makes the branch a first-class dimension, saves test selections and reads impact from a diff.',
        '',
        '**Full diff:** [v0.65.0…v0.66.0](https://github.com/PiwiTests/piwi/compare/v0.65.0...v0.66.0)',
        '',
        '## ✨ Highlights',
        '',
        '- **🌿 Branch as a first-class dimension** — Every page filters by branch, and the default branch is read from the repository.',
        '- **🎯 Test selections** — Save a set of tests and run it again from the dashboard or the editor.',
        '- **🔍 Impact-from-diff** — Paste a diff and see the tests it touches.',
        '',
        '## Features',
        '',
        '### Branches',
        '',
        '- **app:** filter every project tab by branch',
        "- **reporter:** add `piwi rerun` to run a CI re-run's arguments without a shell",
        '',
        '## Bug Fixes',
        '',
        "- **app:** complete a stored retry's history when its earlier attempt comes with one",
        '',
        '<!-- notes:polished -->',
      ].join('\n'),
    },
    {
      version: '0.65.0',
      date: '2026-11-03T10:00:00Z',
      url: 'https://github.com/PiwiTests/piwi/releases/tag/v0.65.0',
      body: [
        '### Features',
        '',
        '* **app:** pause and watch a running test from its row on the run page ([e98d6cc](https://github.com/PiwiTests/piwi/commit/e98d6cc))',
        '* **app:** allow more host names with authentication off through PIWI_ALLOWED_HOSTS ([36b40ba](https://github.com/PiwiTests/piwi/commit/36b40ba))',
      ].join('\n'),
    },
  ],
};

/** A finished run of the checkout project whose tests all have a video. */
const VIDEO_MARKS_RUN = DEMO_RUNS.checkoutLatest;
/** One of its videoed tests: it checks a box and hovers the button a few ms apart, which merge into one mark, then clicks it. */
const VIDEO_MARKS_EXECUTION = DEMO_EXECUTIONS.cartNewFailure;

/**
 * The marks under the video review: the lane of a test's actions on the run's Video tab, a click, a fill and the
 * merged mark each hovered, one action shown as failed and the lane of a test with no recorded actions (answered
 * here, since every videoed test of the seed has some), then the same lane in the Evidence window. The narrow and
 * dark ones keep the lane and the merged mark.
 */
function videoMarksScene(width, colorScheme, suffix) {
  const name = `run-video-marks${suffix}`;
  const full = suffix === '';
  const lane = '[data-testid="video-action-marks"]';
  const byLabel = (page, pattern) => page.getByRole('button', { name: pattern }).locator('visible=true').first();
  const marksOf = (page) => page.locator(`${lane} [data-testid="video-action-mark"]`);
  const outputs = [`${name}-lane.png`, `${name}-merged.png`];
  if (full) {
    outputs.push(
      `${name}-click.png`,
      `${name}-fill.png`,
      `${name}-failed.png`,
      `${name}-evidence.png`,
      `${name}-empty.png`,
    );
  }
  return {
    name,
    description: `The marks under the video review on the run's Video tab (${width} px, ${colorScheme}): the lane and the merged mark${full ? ', a click, a fill and a failed action hovered, the Evidence window and a test with no recorded actions' : ''}`,
    route: `/test-runs/${VIDEO_MARKS_RUN}?tab=video`,
    viewport: { width, height: width < 640 ? 1500 : 1000 },
    colorScheme,
    outputs,
    async run({ page, goto, settle, shoot }) {
      const tab = '[data-shot="run-video-tab"]';
      const ready = async () => {
        await page.locator(`${tab} ${lane} [data-testid="video-action-count"]`).waitFor({ timeout: 60_000 });
        await settle();
      };
      const hover = async (locator, label) => {
        await locator.hover();
        await page.getByRole('tooltip').first().waitFor({ timeout: 10_000 });
        await shoot(label, { of: tab, pad: 12 });
      };
      await ready();
      await shoot('lane', { of: tab, pad: 12 });
      await hover(byLabel(page, /^2 actions/), 'merged');
      if (!full) return;

      await page.mouse.move(0, 0);
      await hover(byLabel(page, /^Click getByRole\('button', \{ name: 'Place order' \}\)/), 'click');
      await page.mouse.move(0, 0);
      await hover(byLabel(page, /^Fill getByLabel\('Email'\)/), 'fill');

      // The seed has no failed action, so the last one is answered as failed.
      await page.route('**/api/test-run-cases/*/video-actions', async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        const last = body.actions[body.actions.length - 1];
        if (last) last.failed = true;
        await route.fulfill({ response, json: body });
      });
      await goto(`/test-runs/${VIDEO_MARKS_RUN}?tab=video`);
      await ready();
      await page.mouse.move(0, 0);
      await hover(marksOf(page).last(), 'failed');
      await page.unroute('**/api/test-run-cases/*/video-actions');

      await page.route('**/api/test-run-cases/*/video-actions', (route) =>
        route.fulfill({ json: { source: 'none', timing: null, actions: [], total: 0, capped: false } }),
      );
      await goto(`/test-runs/${VIDEO_MARKS_RUN}?tab=video`);
      await page.getByText('No recorded actions for this test').first().waitFor({ timeout: 60_000 });
      await settle();
      await shoot('empty', { of: tab, pad: 12 });
      await page.unroute('**/api/test-run-cases/*/video-actions');

      await goto(`/test-run-cases/${VIDEO_MARKS_EXECUTION}`);
      await page.getByRole('button', { name: 'Open video review' }).click();
      await page.locator(`[role="dialog"] ${lane} [data-testid="video-action-count"]`).waitFor({ timeout: 60_000 });
      await settle();
      await shoot('evidence');
    },
  };
}

/** The run's Video tab and the Evidence's video review at a viewport: the whole reel in view, and the bar's ring. */
function videoFitScene(width, height, suffix) {
  const name = `video-review-fit${suffix}`;
  const bar = '[aria-label="Tests in this reel"]';
  return {
    name,
    description: `The video review fitted to a ${width}x${height} screen: video, Play row, bar and marks in view without scrolling the page, the current block's ring on the bar, and the Evidence window the same`,
    route: `/test-runs/${VIDEO_MARKS_RUN}?tab=video`,
    viewport: { width, height },
    outputs: [`${name}-tab.png`, `${name}-bar.png`, `${name}-evidence.png`],
    async run({ page, goto, settle, shoot }) {
      const ready = async (scope) => {
        await page.locator(`${scope} [data-testid="video-action-count"]`).waitFor({ timeout: 60_000 });
        await settle();
      };
      await ready('[data-shot="run-video-tab"]');
      await shoot('tab');
      await page.locator(`${bar} button`).first().focus();
      await shoot('bar', { of: bar, pad: 16 });

      await goto(`/test-run-cases/${VIDEO_MARKS_EXECUTION}`);
      await page.getByRole('button', { name: 'Open video review' }).click();
      await ready('[role="dialog"]');
      await shoot('evidence');
    },
  };
}

/** The run's Video tab with its Maximize button, then the same reel maximized into the video review dialog. */
function videoMaximizeScene(width, height, suffix) {
  const name = `run-video-maximized${suffix}`;
  return {
    name,
    description: `The run's Video tab at ${width}x${height}: the Maximize button, then the reel maximized into the video review dialog`,
    route: `/test-runs/${VIDEO_MARKS_RUN}?tab=video`,
    viewport: { width, height },
    outputs: [`${name}-button.png`, `${name}-dialog.png`],
    async run({ page, settle, shoot }) {
      const tab = '[data-shot="run-video-tab"]';
      await page.locator(`${tab} [data-testid="video-action-count"]`).waitFor({ timeout: 60_000 });
      await settle();
      await shoot('button');
      await page.getByRole('button', { name: 'Maximize video' }).click();
      await page.locator('[role="dialog"] [data-testid="video-action-count"]').waitFor({ timeout: 60_000 });
      await settle();
      await shoot('dialog');
    },
  };
}

/**
 * What the desktop app's server answers for Compare with team instance, as a team instance with two CI environments
 * would make it: the CI passed the test on this commit in `development`, failed it in `staging` with another error,
 * and teammates ran it too. `execution` adds the conclusion and the environment differences of a failing execution.
 */
function teamComparisonAnswer(execution) {
  const commit = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4';
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  let id = 900;
  const result = (values) => {
    id += 1;
    return {
      executionId: id,
      runId: id - 700,
      source: 'ci',
      status: 'passed',
      flaky: false,
      incident: false,
      startTime: now - (id - 900) * day,
      environment: 'development',
      branch: 'main',
      commit: 'f00dbabe00000000000000000000000000000000',
      playwrightProject: 'chromium',
      path: `/test-run-cases/${id}`,
      ...values,
    };
  };
  const development = [
    result({ commit }),
    result(),
    result({ status: 'failed' }),
    result(),
    result({ flaky: true }),
    result(),
    result(),
    result(),
  ];
  const staging = [
    result({ environment: 'staging', status: 'failed' }),
    ...[1, 2, 3, 4].map(() => result({ environment: 'staging' })),
  ];
  const teammates = [
    result({ source: 'local', environment: null, status: 'failed' }),
    result({ source: 'local', environment: null }),
  ];
  const closestPass = {
    executionId: development[0].executionId,
    runId: development[0].runId,
    startTime: development[0].startTime,
    environment: 'development',
    branch: 'main',
    commit,
    worktree: 'clean',
    sameCommit: true,
    snapshot: { values: {}, inferred: [] },
    path: development[0].path,
  };
  return {
    status: 'ok',
    instance: 'https://piwi.example.com',
    teamProjectId: 3,
    comparison: {
      testCase: {
        id: 41,
        title: 'should login with valid credentials',
        filePath: 'tests/auth.spec.ts',
        suitePath: '',
        quarantined: false,
        flakyRootCause: null,
        path: '/test-cases/41',
      },
      defaultBranch: 'main',
      localEnvironment: execution ? 'development' : null,
      playwrightProjectMatched: execution ? true : null,
      history: [...development, ...staging, ...teammates],
      fingerprintComparable: true,
      cluster: null,
      closestPass,
    },
    rows: [
      {
        source: 'ci',
        environment: 'development',
        isLocalEnvironment: true,
        results: development,
      },
      { source: 'ci', environment: 'staging', isLocalEnvironment: false, results: staging },
      { source: 'local', environment: null, isLocalEnvironment: false, results: teammates },
    ],
    conclusion: execution
      ? {
          rule: 'passes-on-commit',
          text: 'Passes in CI on this commit (development): the failure is likely specific to this machine',
          environment: 'development',
          result: development[0],
        }
      : null,
    environmentDiff: execution
      ? [
          {
            key: 'runner.timeZone',
            label: 'Time zone (runner)',
            group: 'runner',
            failing: 'Europe/Paris',
            baseline: 'UTC',
          },
          { key: 'runner.locale', label: 'Locale (runner)', group: 'runner', failing: 'fr-FR', baseline: 'en-US' },
          { key: 'headless', label: 'Headless', group: 'browser', failing: 'no', baseline: 'yes' },
          {
            key: 'playwrightVersion',
            label: 'Playwright version',
            group: 'run',
            failing: '1.58.0',
            baseline: '1.60.0',
          },
          { key: 'shardIndex', label: 'Shard index', group: 'run', failing: null, baseline: '2', informational: true },
        ]
      : null,
  };
}

const SCENES = [
  // ── Report artifacts (gitignored `.screens/`) ─────────────────────────────
  {
    name: 'sidebar-latest-run',
    description:
      "The sidebar's project status badges: one hovered (its title names the latest run it opens), then that run after a click",
    route: '/',
    viewport: { width: 1280, height: 900 },
    async run({ page, shoot, settle }) {
      const badge = page.locator('[data-shot="sidebar-latest-run"]').first();
      await badge.waitFor({ timeout: 60000 });
      await settle();
      await badge.hover();
      await shoot('hover');
      await badge.click();
      await page.waitForURL(/\/test-runs\/\d+/, { timeout: 60000 });
      await settle();
      await shoot('run');
    },
    outputs: ['sidebar-latest-run-hover.png', 'sidebar-latest-run-run.png'],
  },
  {
    name: 'page-not-found',
    description: 'The error page a link to a run that does not exist opens, inside the dashboard, wide then narrow',
    route: '/test-runs/2000000000',
    viewport: { width: 1280, height: 800 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="error-page"]').waitFor({ timeout: 60000 });
      await settle();
      await shoot('wide');
      await page.setViewportSize({ width: 390, height: 800 });
      await settle();
      await shoot('narrow');
    },
    outputs: ['page-not-found-wide.png', 'page-not-found-narrow.png'],
  },
  {
    name: 'assistant-panel',
    description:
      'The assistant panel on an answer holding every kind of block (a fixed answer streamed into it): beside the page, whole at 1280 and 390 px, and the command palette offering Ask Piwi',
    route: '/',
    viewport: { width: 1280, height: 860 },
    async run({ page, shoot, settle, goto }) {
      const panel = await openAssistantAnswer(page, goto);
      await settle();
      await shoot('wide');
      // Tall enough for the whole answer, so one image shows every block.
      const tall = async (width) => {
        await page.setViewportSize({ width, height: 860 });
        const content = await panel.locator('[data-assistant-panel]').evaluate((node) => node.scrollHeight);
        await page.setViewportSize({ width, height: content + 260 });
        await panel.locator('[data-assistant-panel]').evaluate((node) => node.scrollTo({ top: 0 }));
        await settle();
      };
      await tall(1280);
      await shoot('blocks', { of: '[data-shot="assistant-panel"]' });
      await tall(390);
      await shoot('phone', { of: '[data-shot="assistant-panel"]' });
      await page.setViewportSize({ width: 1280, height: 860 });
      await panel.getByRole('button', { name: 'Close' }).click();
      await page.getByRole('button', { name: /^Search…/ }).click();
      await page.getByPlaceholder('Type a command or search…').fill('Why does the cart test keep failing?');
      await page.getByRole('option', { name: /Ask Piwi/ }).waitFor();
      await settle();
      await shoot('palette');
    },
    outputs: [
      'assistant-panel-wide.png',
      'assistant-panel-blocks.png',
      'assistant-panel-phone.png',
      'assistant-panel-palette.png',
    ],
  },
  {
    name: 'assistant-docked',
    description:
      'The assistant docked beside Home at 1280 px, the sidebar folded to its rail: a short answer (the run read, its card and the fix) and the next question it suggests offered in the empty field, with the usage gauge',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 720 },
    async run({ page, shoot, settle, goto }) {
      const panel = await openAssistantAnswer(page, goto, '/', {
        answer: assistantDocsAnswer(),
        status: assistantStatusWithLimits(230_000),
      });
      await panel
        .getByLabel('Your question')
        .and(page.getByPlaceholder('How do I check the fix on the next run?'))
        .waitFor();
      await panel.locator('[data-assistant-panel]').evaluate((node) => node.scrollTo({ top: 0 }));
      await settle();
      await shoot();
    },
  },
  {
    name: 'assistant-input',
    description:
      'The docked assistant panel’s question field with its limits nearly spent: the warning at 85% of the daily allowance, the next question suggested in the empty field with its Right-arrow key, the model line and the usage gauge',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 720 },
    async run({ page, shoot, settle, goto }) {
      const panel = await openAssistantAnswer(page, goto, '/', {
        answer: assistantDocsAnswer(),
        status: assistantStatusWithLimits(850_000, 0.42),
      });
      await panel.locator('[data-assistant-usage-warning]').waitFor();
      await panel.locator('[data-assistant-suggestion-key]').waitFor();
      await settle();
      await shoot(undefined, { of: '[data-shot="assistant-input"]', pad: 16 });
    },
  },
  {
    name: 'assistant-demo',
    mode: 'demo',
    description:
      'The live demo’s assistant answering a prepared question with blocks computed from the seed (why a checkout test failed: the situation, the clues, the cluster, the diagnosed patch, the reproduce command and the ways to fix it): beside the page at 1280 px, and whole at 1280 and 390 px',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 860 },
    async run({ page, shoot, settle }) {
      // The demo's guided tour asks a first-time visitor their role; this scene is about the panel.
      await page.evaluate(() =>
        localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() })),
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[data-tour="situation"]').waitFor({ timeout: 90_000 });
      const launcher = page.getByRole('button', { name: 'Ask Piwi' });
      await launcher.click();
      const panel = page.locator('[data-shot="assistant-panel"]');
      await panel.locator('[data-assistant-empty]').getByRole('button', { name: 'Why did this test fail?' }).click();
      await panel.locator('[data-assistant-read]').waitFor({ timeout: 60_000 });
      await settle();
      await shoot('wide');
      // Tall enough for the whole answer, so one image shows every block: grown until the panel scrolls no more.
      const scroller = panel.locator('[data-assistant-panel]');
      const tall = async (width) => {
        await page.setViewportSize({ width, height: 860 });
        for (let attempt = 0; attempt < 5; attempt++) {
          const hidden = await scroller.evaluate((node) => node.scrollHeight - node.clientHeight);
          if (hidden <= 0) break;
          await page.setViewportSize({ width, height: page.viewportSize().height + hidden + 40 });
        }
        await scroller.evaluate((node) => node.scrollTo({ top: 0 }));
        await settle();
      };
      await tall(1280);
      await shoot('blocks', { of: '[data-shot="assistant-panel"]' });
      await tall(390);
      await shoot('phone', { of: '[data-shot="assistant-panel"]' });
    },
    outputs: ['assistant-demo-wide.png', 'assistant-demo-blocks.png', 'assistant-demo-phone.png'],
  },
  {
    name: 'run-on-my-machine',
    mode: 'demo',
    description:
      'The run dialog of an execution of the live demo with the seeded desktop app picked: what, where and the run options at 1280 and 390 px, the request followed while the app runs it and once it passed, the dialog opened again on that outcome, and Settings → Account → Your runs on my machine',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 860 },
    async run({ page, shoot, settle }) {
      // The demo's guided tour asks a first-time visitor their role; this scene is about the request.
      await page.evaluate(() =>
        localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() })),
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      const button = page.getByRole('button', { name: 'Run on my machine or CI' });
      await button.waitFor({ timeout: 90_000 });
      await button.click();
      const dialog = page.getByRole('dialog');
      // A re-run opens on the project's CI action: this scene is about the app.
      await dialog.getByTestId('run-dialog-apps').getByRole('radio').first().click({ timeout: 15_000 });
      await dialog.getByTestId('run-dialog-environment').waitFor();
      await settle();
      await shoot('menu', { of: '[role="dialog"]', pad: 0 });
      await page.setViewportSize({ width: 390, height: 1000 });
      await settle();
      await shoot('menu-phone', { of: '[role="dialog"]', pad: 0 });
      await page.setViewportSize({ width: 1280, height: 860 });
      await dialog.getByRole('button', { name: 'Send' }).click();
      const state = dialog.getByTestId('run-follow-up-state');
      await state.filter({ hasText: 'Running in' }).waitFor({ timeout: 20_000 });
      await settle();
      await shoot('running', { of: '[role="dialog"]', pad: 0 });
      await state.filter({ hasText: 'Ended' }).waitFor({ timeout: 30_000 });
      await settle();
      await shoot('ended', { of: '[role="dialog"]', pad: 0 });
      // Opened again, the window still shows the request that ended, until New request.
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await button.click();
      await dialog.getByTestId('run-follow-up-state').filter({ hasText: 'Ended' }).waitFor();
      await settle();
      await shoot('reopened', { of: '[role="dialog"]', pad: 0 });
      await page.keyboard.press('Escape');
      await page.goto(page.url().replace(/\/test-run-cases\/.*$/, '/settings/account'));
      await page
        .locator('[data-shot="account-run-requests"] [data-testid="run-requests-list"]')
        .waitFor({ timeout: 90_000 });
      await settle();
      await shoot('list', { of: '[data-shot="account-run-requests"]', pad: 12 });
      await page.goBack({ waitUntil: 'domcontentloaded' });
      await page
        .getByRole('link', { name: /^Run #\d+$/ })
        .first()
        .click();
      await page
        .locator('[data-shot="run-header"]')
        .getByRole('button', { name: 'Run on my machine or CI' })
        .waitFor({ timeout: 90_000 });
      await settle();
      await shoot('run-header', { of: '[data-shot="run-header"]', pad: 0 });
    },
    outputs: [
      'run-on-my-machine-run-header.png',
      'run-on-my-machine-menu.png',
      'run-on-my-machine-menu-phone.png',
      'run-on-my-machine-running.png',
      'run-on-my-machine-ended.png',
      'run-on-my-machine-reopened.png',
      'run-on-my-machine-list.png',
    ],
  },
  {
    name: 'run-button',
    mode: 'demo',
    description:
      'The run button and its dialog in the live demo: an execution’s dialog on its CI action at 1280 and 390 px and the dispatch followed once sent, a run’s failed tests listed under What, a test’s Flake Lab experiment with the action that takes none disabled, and the project page’s one-click runs',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 860 },
    async run({ page, shoot, settle, goto }) {
      await page.evaluate(() =>
        localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() })),
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      const dialog = page.getByRole('dialog');
      const openDialog = async (scope = page) => {
        await scope.getByRole('button', { name: /^Run on (my machine|CI)( or CI)?$/ }).click({ timeout: 90_000 });
        await dialog.getByRole('radio').first().waitFor({ timeout: 30_000 });
        await settle();
      };
      await openDialog();
      await shoot('execution', { of: '[role="dialog"]', pad: 0 });
      await page.setViewportSize({ width: 390, height: 900 });
      await settle();
      await shoot('phone', { of: '[role="dialog"]', pad: 0 });
      await page.setViewportSize({ width: 1280, height: 860 });
      await dialog.getByRole('button', { name: 'Send' }).click();
      await dialog.locator('[data-shot="run-follow-up"]').waitFor({ timeout: 30_000 });
      await settle();
      await shoot('follow-up', { of: '[role="dialog"]', pad: 0 });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });

      const runLink = await page
        .getByRole('link', { name: /^Run #\d+$/ })
        .first()
        .getAttribute('href');
      await goto(runLink.replace(/^\/demo/, ''));
      await openDialog(page.locator('[data-shot="run-header"]'));
      await shoot('run', { of: '[role="dialog"]', pad: 0 });
      await page.keyboard.press('Escape');

      await goto(`/test-cases/${DEMO_TESTS.discountCode}`);
      await openDialog();
      await dialog.getByRole('radio', { name: 'Flake Lab: reproduce the flake' }).click();
      await settle();
      await shoot('flake-lab', { of: '[role="dialog"]', pad: 0 });
      await page.keyboard.press('Escape');

      await goto('/projects/2');
      await page.getByRole('button', { name: 'One-click runs' }).click({ timeout: 90_000 });
      await page.getByRole('menu').waitFor();
      await settle();
      await shoot('menu', { clip: { x: 640, y: 40, width: 640, height: 180 } });
    },
    outputs: [
      'run-button-execution.png',
      'run-button-phone.png',
      'run-button-follow-up.png',
      'run-button-run.png',
      'run-button-flake-lab.png',
      'run-button-menu.png',
    ],
  },
  {
    name: 'project-waiting-rows',
    mode: 'demo',
    description:
      'The runs of API Integration in the live demo with what no run answered yet: its whole suite dispatched to its CI action from the project page, which the demo never sends, and a run request sent to the seeded desktop app from an execution, which only its sender sees, at 1280 and 390 px',
    route: '/projects/2',
    viewport: { width: 1280, height: 1100 },
    async run({ page, shoot, settle, goto }) {
      // The demo's guided tour asks a first-time visitor their role; this scene is about the runs list.
      await page.evaluate(() =>
        localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() })),
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      const dialog = page.getByRole('dialog');
      const send = async () => {
        await dialog.getByRole('button', { name: 'Send' }).click();
        await dialog.getByTestId('run-follow-up-state').waitFor({ timeout: 30_000 });
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
      };
      await page.getByRole('button', { name: 'Run on CI' }).click({ timeout: 90_000 });
      await dialog.getByTestId('run-dialog-ci').waitFor({ timeout: 30_000 });
      await send();
      await page.locator('[data-testid="waiting-dispatch"]').waitFor({ timeout: 30_000 });

      // The seeded desktop app answers a request within 15 seconds: the runs are captured before it ends.
      await goto(`/test-run-cases/${DEMO_EXECUTIONS.apiOrderStatus}`);
      await page.getByRole('button', { name: 'Run on my machine or CI' }).click({ timeout: 90_000 });
      await dialog.getByTestId('run-dialog-apps').getByRole('radio').first().click({ timeout: 15_000 });
      await send();
      await goto('/projects/2');
      const runs = '[data-shot="runs-table"]';
      const request = page.locator(`${runs} [data-testid="waiting-request"]`);
      await request.waitFor({ timeout: 10_000 });
      await settle();
      await shoot('wide', { of: runs, pad: 8 });
      await page.setViewportSize({ width: 390, height: 1600 });
      await settle();
      // The request leaves once it ends: a shot without it fails here rather than show only the dispatch.
      await request.waitFor({ timeout: 1_000 });
      await shoot('phone', { of: runs, pad: 0 });
    },
    outputs: ['project-waiting-rows-wide.png', 'project-waiting-rows-phone.png'],
  },
  {
    name: 'demo-simulator',
    mode: 'demo',
    description:
      'The live demo’s run simulator: its scenarios grouped by what they show, in a popover under the banner at 1280 px, and at 390 px the banner on two rows and the scenarios in a sheet from the bottom of the screen',
    route: '/',
    viewport: { width: 1280, height: 860 },
    async run({ page, shoot, settle }) {
      // The demo's guided tour asks a first-time visitor their role; this scene is about the simulator.
      await page.evaluate(() =>
        localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() })),
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      const launcher = page.getByRole('button', { name: 'Simulate a test run' });
      // The launcher is disabled until the in-browser database has loaded.
      await launcher.and(page.locator(':enabled')).waitFor({ timeout: 90_000 });
      await launcher.click();
      await page.locator('[data-shot="demo-simulator-menu"]').waitFor();
      await settle();
      await shoot('wide');
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 390, height: 844 });
      await settle();
      await shoot('banner');
      await launcher.click();
      await page.locator('[data-shot="demo-simulator-sheet"]').waitFor();
      await settle();
      await shoot('phone');
    },
    outputs: ['demo-simulator-wide.png', 'demo-simulator-banner.png', 'demo-simulator-phone.png'],
  },
  {
    name: 'assistant-proposal',
    description:
      'A change the assistant proposes, in the panel on the fixed answer: the card with Apply and Dismiss, then the same card applied, at 1280 and 390 px',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 860 },
    async run({ page, shoot, settle, goto }) {
      const panel = await openAssistantAnswer(page, goto);
      const card = panel.locator('[data-assistant-block="proposal"]');
      const showCard = async (width) => {
        await page.setViewportSize({ width, height: 860 });
        await card.evaluate((node) => node.scrollIntoView({ block: 'center' }));
        await settle();
      };
      await showCard(1280);
      await shoot('wide', { of: '[data-shot="assistant-panel"]' });
      await showCard(390);
      await shoot('phone', { of: '[data-shot="assistant-panel"]' });
      await card.getByRole('button', { name: 'Apply', exact: true }).click();
      await card.getByText('Applied').waitFor();
      await showCard(390);
      await shoot('phone-applied', { of: '[data-shot="assistant-panel"]' });
      await showCard(1280);
      await shoot('wide-applied', { of: '[data-shot="assistant-panel"]' });
    },
    outputs: ['assistant-proposal-wide.png', 'assistant-proposal-wide-applied.png'],
  },
  {
    name: 'assistant-nudges',
    description:
      'The three nudges in place, at 1280 and 390 px: Setup with undecided capabilities (Ask), a cluster diagnosis that read no commits for want of an SCM token, and a timed-out failure in a project without capture fixtures (Show me)',
    prepare: prepareNudgeFailure,
    route: '/',
    viewport: { width: 1280, height: 860 },
    async run({ page, shoot, settle, goto }) {
      const clusterId = DEMO_CLUSTERS['auth-login-500'];
      await routeNudgeScene(page, clusterId);
      const pages = [
        ['setup', '/settings/capabilities'],
        ['cluster', `/failure-clusters/${clusterId}`],
        ['failure', `/test-run-cases/${nudgeExecId}`],
      ];
      for (const [width, height, suffix] of [
        [1280, 860, ''],
        [390, 844, '-phone'],
      ]) {
        await page.setViewportSize({ width, height });
        for (const [label, path] of pages) {
          // Each page view gets the browser's weekly budget afresh.
          await page.evaluate(() => localStorage.removeItem('piwi-nudges'));
          await goto(path);
          const nudge = page.locator('[data-shot="assistant-nudge"]');
          await nudge.waitFor({ timeout: 90_000 });
          // Centered by scrolling the panel that holds it, so the page header stays in place.
          await nudge.evaluate((node) => {
            let panel = node.parentElement;
            while (panel && !/(auto|scroll)/.test(getComputedStyle(panel).overflowY)) panel = panel.parentElement;
            if (!panel) return;
            const offset = node.getBoundingClientRect().top - panel.getBoundingClientRect().top;
            panel.scrollTop += offset - (panel.clientHeight - node.offsetHeight) / 2;
          });
          await settle();
          await shoot(`${label}${suffix}`);
        }
      }
    },
    outputs: [
      'assistant-nudges-setup.png',
      'assistant-nudges-cluster.png',
      'assistant-nudges-failure.png',
      'assistant-nudges-setup-phone.png',
      'assistant-nudges-cluster-phone.png',
      'assistant-nudges-failure-phone.png',
    ],
  },
  {
    name: 'guides',
    description:
      "The command palette's Guides group, then the first stop of the Flake Lab guide started from it, at 1280 and 390 px",
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 860 },
    async run({ page, shoot, settle }) {
      const input = page.getByPlaceholder('Type a command or search…');
      const guides = page.getByRole('group', { name: 'Guides' });
      const showGuides = async () => {
        await page.keyboard.press('Control+KeyK');
        await guides.waitFor({ timeout: 30_000 });
        // The group follows Go to: scroll the palette's list to it.
        await guides.evaluate((group) => group.scrollIntoView({ block: 'start' }));
        await settle();
      };
      const startFlakeLab = async () => {
        await input.fill('Run the Flake Lab');
        await guides.getByRole('option').first().filter({ hasText: 'Run the Flake Lab' }).waitFor();
        await page.waitForTimeout(300);
        await guides.getByRole('option').first().click();
        await page
          .locator('.piwi-guide[data-guide="guide-run-flake-lab"][data-guide-settled]')
          .waitFor({ timeout: 60_000 });
        await settle();
      };
      await showGuides();
      await shoot('palette');
      await startFlakeLab();
      await shoot('stop');
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 390, height: 844 });
      await showGuides();
      await shoot('palette-phone');
      await startFlakeLab();
      await shoot('stop-phone');
    },
    outputs: ['guides-stop.png'],
  },
  {
    name: 'user-menu-piwi-tools',
    description:
      "The user menu's Companion tools submenu: where to get Piwi Picker, the VS Code extension, the JetBrains plugin, the desktop app, Piwi Runner and the reporter, and the docs",
    route: '/',
    viewport: { width: 1280, height: 900 },
    async run({ page, shoot, settle }) {
      const tools = page.getByRole('menuitem', { name: 'Companion tools', exact: true });
      await settle();
      // Hydration can lag the first paint on a dev server; retry the click until the menu opens.
      for (let attempt = 0; attempt < 20 && !(await tools.isVisible()); attempt++) {
        await page.locator('[data-shot="user-menu"]').click();
        await tools.waitFor({ timeout: 3000 }).catch(() => {});
      }
      await tools.hover();
      await page.getByRole('menuitem', { name: /Piwi for JetBrains IDEs/ }).waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'open-in-ide-settings',
    description:
      'The Open in editor dialog from the user menu: the Piwi plugin callout with its JetBrains Marketplace link, then the methods',
    route: '/',
    viewport: { width: 1280, height: 1000 },
    async run({ page, shoot, settle }) {
      const item = page.getByRole('menuitem', { name: 'Open in editor…' });
      await settle();
      for (let attempt = 0; attempt < 20 && !(await item.isVisible()); attempt++) {
        await page.locator('[data-shot="user-menu"]').click();
        await item.waitFor({ timeout: 3000 }).catch(() => {});
      }
      await item.click();
      await page.getByRole('link', { name: 'JetBrains Marketplace' }).waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'debug-in-editor',
    description:
      "Debug in my editor on a failure's Source tab, beside the failing line's frame (a helper its spec calls), then the toast once the Piwi extension in VS Code was asked",
    route: '/',
    viewport: { width: 1280, height: 800 },
    async run({ page, shoot, settle, goto }) {
      await page.evaluate(() =>
        localStorage.setItem('piwi-ide-prefs', JSON.stringify({ method: 'vscode', vscodeExtension: true })),
      );
      await goto(`/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}?evidence=source`);
      // The trace's full stack shows once it loads; the failing line's frame is in the captured frames.
      const captured = page.getByRole('tab', { name: /^Captured/ });
      await captured.waitFor({ timeout: 60000 });
      await captured.click();
      const button = page.locator('[data-shot="debug-in-editor"]');
      await button.waitFor({ timeout: 60000 });
      await button.scrollIntoViewIfNeeded();
      await settle();
      await shoot('button');
      await button.click();
      await page
        .getByText('Asked the Piwi extension in VS Code to debug the test', { exact: true })
        .waitFor({ timeout: 15000 });
      await shoot('asked');
    },
    outputs: ['debug-in-editor-button.png', 'debug-in-editor-asked.png'],
  },
  {
    name: 'analytics-scope-bar',
    description:
      'The Filters block on Analytics: Period, Runs and Tests groups, the period picker open with comparison and buckets',
    tags: ['docs'],
    out: 'docs',
    route: '/analytics?period=last-90d',
    viewport: { width: 1280, height: 1000 },
    async run({ page, shoot, settle }) {
      await page.getByTestId('analytics-period').waitFor({ timeout: 60000 });
      await page.getByTestId('analytics-scope-line').waitFor({ timeout: 60000 });
      await settle();
      await page.getByTestId('analytics-period').click();
      await page.getByText('Compare with').waitFor({ timeout: 15000 });
      await shoot();
    },
  },
  {
    name: 'analytics-scope-bar-mobile',
    description:
      'The Filters block at 375 px: folded to a summary of the active filters, then open, no horizontal scroll',
    route: '/analytics',
    viewport: { width: 375, height: 900 },
    async run({ page, shoot, settle }) {
      const summary = page.getByTestId('analytics-filters-summary');
      // The comparison in the summary comes from a client-side fetch, so the page has hydrated once it shows.
      await summary.filter({ hasText: ' vs ' }).waitFor({ timeout: 60000 });
      await settle();
      await shoot('folded', { of: '[data-shot="analytics-scope-bar"]', pad: 8 });
      await page.getByTestId('analytics-filters-toggle').click();
      await page.getByTestId('analytics-period').waitFor({ timeout: 15000 });
      await settle();
      await shoot('open', { of: '[data-shot="analytics-scope-bar"]', pad: 8 });
    },
    outputs: ['analytics-scope-bar-mobile-folded.png', 'analytics-scope-bar-mobile-open.png'],
  },
  {
    name: 'analytics-headline',
    description:
      'Analytics, the Overview dashboard: the headline tiles above the portfolio, and the pass rate over time',
    route: '/analytics',
    viewport: { width: 1280, height: 2400 },
    async run({ page, shoot, settle }) {
      await page.getByTestId('stat-test-pass-rate').waitFor({ timeout: 60000 });
      await page.locator('[data-shot="analytics-metric"] svg').first().waitFor({ timeout: 60000 });
      await settle();
      await shoot('tiles', { of: '[data-shot="analytics-headline"]', pad: 12 });
      await shoot('trend', { of: '[data-shot="analytics-metric"]', pad: 12 });
    },
    outputs: ['analytics-headline-tiles.png', 'analytics-headline-trend.png'],
  },
  ...[
    { name: 'analytics-handbacks', width: 1280, height: 3600, docs: true },
    { name: 'analytics-handbacks-mobile', width: 390, height: 7000, docs: false },
  ].map(({ name, width, height, docs }) => ({
    name,
    description: `Analytics, the Engineering dashboard: the Hand-back outcomes section (locator heals, AI diagnoses, the CI gate, a verified flaky test), at ${width} px`,
    ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
    route: '/analytics/d/engineering?period=last-30d',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="analytics-handbacks"] dl').waitFor({ timeout: 60000 });
      await settle();
      await shoot(undefined, { of: '[data-shot="analytics-handbacks"]', pad: 12 });
    },
  })),
  ...[390, 1280].map((width) => ({
    name: `ai-settings-${width}`,
    description: `Settings → AI at ${width} px: the status, the provider tiles and the Anthropic connection, the features`,
    route: '/settings/ai',
    viewport: { width, height: width < 640 ? 4200 : 2400 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-provider-tile="anthropic"]').click();
      await page.getByText('Connect to Anthropic').waitFor();
      await page.getByRole('switch', { name: 'Two-stage diagnosis' }).click();
      await page.getByRole('switch', { name: 'Semantic clustering' }).click();
      await page.locator('[data-tour="ai-embedding-model"] [data-provider-tile="ollama"]').click();
      await settle();
      await shoot();
    },
  })),
  {
    name: 'ai-usage',
    description: "Settings → AI: the AI usage panel, tokens per model, then how each model's diagnoses fared",
    tags: ['docs'],
    out: 'docs',
    route: '/settings/ai',
    viewport: { width: 1280, height: 2600 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="ai-usage-quality"]').waitFor({ timeout: 60000 });
      await settle();
      await shoot(undefined, { of: '[data-shot="ai-usage"]', pad: 12 });
    },
  },
  ...[
    { name: 'quality-report-preview', width: 1280, height: 1800 },
    { name: 'quality-report-preview-mobile', width: 375, height: 1400 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Quality report on the analytics page: the executive quality report previewed, at ${width} px`,
    route: '/analytics',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      const preview = page.getByTestId('report-view');
      await page.getByTestId('stat-test-pass-rate').waitFor({ timeout: 60000 });
      await settle();
      // Hydration can lag the first paint on a dev server; retry the click until the dialog opens.
      for (let attempt = 0; attempt < 20 && !(await preview.isVisible()); attempt++) {
        await page.getByRole('button', { name: 'Quality report', exact: true }).first().click();
        await preview.waitFor({ timeout: 3000 }).catch(() => {});
      }
      await preview.locator('svg').first().waitFor({ timeout: 60000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'quality-report-download-menu', width: 1280, height: 1000 },
    { name: 'quality-report-download-menu-mobile', width: 375, height: 1000 },
  ].map(({ name, width, height }) => ({
    name,
    description: `The quality report preview with its download menu open (PDF, HTML, Markdown, Excel, JSON) and each section's Excel button, at ${width} px`,
    route: '/analytics',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      const preview = page.getByTestId('report-view');
      await page.getByTestId('stat-test-pass-rate').waitFor({ timeout: 60000 });
      await settle();
      for (let attempt = 0; attempt < 20 && !(await preview.isVisible()); attempt++) {
        await page.getByRole('button', { name: 'Quality report', exact: true }).first().click();
        await preview.waitFor({ timeout: 3000 }).catch(() => {});
      }
      await preview.locator('[data-testid^="report-section-xlsx-"]').first().waitFor({ timeout: 60000 });
      await settle();
      await page.getByTestId('report-download').click();
      await page.getByRole('menuitem', { name: 'Excel' }).waitFor();
      await shoot();
    },
  })),
  // A failure cluster's Activity: the fix attempts reported on it and the agent's writes.
  ...[
    { suffix: '', width: 1280 },
    { suffix: '-mobile', width: 375 },
  ].map(({ suffix, width }) => ({
    name: `cluster-activity${suffix}`,
    description: `A failure cluster’s Activity section with reported fix attempts, unfolded, at ${width} px`,
    prepare: prepareClusterActivity,
    route: `/failure-clusters/${DEMO_CLUSTERS['checkout-email-renamed']}`,
    viewport: { width, height: 1400 },
    // The card is folded to one line by default.
    expand: ['[data-shot="cluster-activity"]'],
    of: '[data-shot="cluster-activity"]',
    pad: 8,
  })),
  // The Reports page and a snapshot: `prepare` makes a channel, a weekly
  // schedule and one run of it, so the page has a snapshot to list.
  ...[
    { name: 'report-schedules', width: 1280, height: 860, docs: true },
    { name: 'report-schedules-mobile', width: 375, height: 900, docs: false },
  ].map(({ name, width, height, docs }) => ({
    name,
    description: `The Reports page: report snapshots and schedules, at ${width} px`,
    ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
    prepare: prepareReportSchedule,
    route: '/reports',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.getByTestId('schedule-list').waitFor({ timeout: 60000 });
      await page.getByTestId('snapshot-list').waitFor({ timeout: 60000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'report-snapshot', width: 1280, height: 1600, docs: true },
    { name: 'report-snapshot-mobile', width: 375, height: 1600 },
  ].map(({ name, width, height, docs }) => ({
    name,
    ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
    description: `A report snapshot on /reports/:id, at ${width} px`,
    prepare: prepareReportSchedule,
    route: '/reports',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.getByTestId('snapshot-list').getByRole('link').first().click({ timeout: 60000 });
      await page.getByTestId('report-view').locator('svg').first().waitFor({ timeout: 60000 });
      await settle();
      await shoot();
    },
  })),
  // The share scenes need share links on, as the harness's own server has them: against a --url server, give it
  // PIWI_SHARE_LINKS_ENABLED=true.
  ...[
    { name: 'report-share-link', width: 1280, height: 900 },
    { name: 'report-share-link-mobile', width: 375, height: 1000 },
  ].map(({ name, width, height }) => ({
    name,
    description: `A report snapshot's share dialog with a minted link and its badge, at ${width} px`,
    prepare: prepareReportSchedule,
    route: '/reports',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.getByTestId('snapshot-list').getByRole('link').first().click({ timeout: 60000 });
      await page.getByTestId('report-view').locator('svg').first().waitFor({ timeout: 60000 });
      await page.getByRole('button', { name: 'Share', exact: true }).click();
      await page.getByRole('button', { name: 'Create link' }).click({ timeout: 30000 });
      await page.getByTestId('minted-badge').getByRole('img').waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'live-dashboard-link', width: 1280, height: 900 },
    { name: 'live-dashboard-link-mobile', width: 375, height: 1000 },
  ].map(({ name, width, height }) => ({
    name,
    description: `The live dashboard links dialog of the seeded Checkout team dashboard, at ${width} px`,
    route: '/analytics/d/1',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="dashboard"]').waitFor({ timeout: 60000 });
      await page.getByRole('button', { name: 'More dashboard actions' }).click();
      await page.getByRole('menuitem', { name: 'Live dashboard links' }).click();
      await page.getByRole('button', { name: 'Create link' }).click({ timeout: 30000 });
      await page.getByTestId('minted-badge').getByRole('img').waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'saved-dashboard', width: 1280, height: 1500, docs: true },
    { name: 'saved-dashboard-mobile', width: 375, height: 1600, docs: false },
  ].map(({ name, width, height, docs }) => ({
    name,
    description: `The seeded shared Checkout team dashboard on /analytics/d/1, at ${width} px`,
    ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
    route: '/analytics/d/1',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="dashboard"]').waitFor({ timeout: 60000 });
      await page.locator('[data-shot="analytics-note"]').waitFor({ timeout: 60000 });
      await settle();
      await shoot();
    },
  })),
  // Trend depth: one scene per new widget, tab and control, at 1280 and 375 px.
  ...[
    { shot: 'analytics-suite-growth', route: '/analytics?projects=1', what: 'the suite growth widget' },
    { shot: 'analytics-flaky-debt', route: '/analytics?projects=1', what: 'the flaky debt widget' },
    { shot: 'analytics-time-to-fix', route: '/analytics?projects=1', what: 'the time to fix widget' },
    { shot: 'analytics-headline', route: '/analytics?projects=1', what: 'the headline tiles with their target marks' },
    { shot: 'analytics-ownership', route: '/analytics/d/engineering', what: 'the ownership widget' },
    { shot: 'analytics-movers', route: '/analytics/d/engineering', what: 'the movers widget' },
    {
      shot: 'analytics-environment-comparison',
      route: '/analytics/d/engineering?projects=2',
      what: 'the environment comparison widget',
    },
    {
      shot: 'test-case-trend',
      route: `/test-cases/${DEMO_TESTS.creditCard}?tab=trend`,
      what: 'the Trend tab of a test',
    },
    {
      shot: 'cluster-occurrence-trend',
      route: `/failure-clusters/${DEMO_CLUSTERS['auth-login-500']}`,
      what: 'a failure cluster’s occurrences over time, unfolded',
      // The card is folded to one line by default.
      expand: [`[data-shot="cluster-occurrence-trend"]`],
    },
    { shot: 'project-targets', route: '/projects/1?tab=settings&section=targets', what: 'the project targets form' },
    {
      shot: 'project-status-filter',
      route: '/projects/3?tab=settings&section=status',
      what: 'the status filter of a project, the runs that set its status in the sidebar',
    },
    {
      shot: 'project-url-patterns',
      route: '/projects/1?tab=settings&section=browser-extension',
      what: 'the browser extension URL patterns of a project, with the origins its suite visited',
    },
  ].flatMap(({ shot, route, what, expand }) =>
    [
      { suffix: '', width: 1280 },
      { suffix: '-mobile', width: 375 },
    ].map(({ suffix, width }) => ({
      name: `${shot}${suffix}`,
      description: `${what[0].toUpperCase()}${what.slice(1)}, at ${width} px`,
      route,
      viewport: { width, height: 1800 },
      ...(expand && { expand }),
      of: `[data-shot="${shot}"]`,
      async run({ page, shoot, settle }) {
        const target = page.locator(`[data-shot="${shot}"]`).first();
        await target.waitFor({ timeout: 90000 });
        await target.scrollIntoViewIfNeeded();
        // Unfolding clicked the header: move the pointer off the chart so no tooltip shows.
        if (expand) await page.mouse.move(0, 0);
        await settle();
        await shoot();
      },
    })),
  ),
  ...[
    { name: 'project-tag-keys', width: 1280 },
    { name: 'project-tag-keys-mobile', width: 390 },
  ].map(({ name, width }) => ({
    name,
    description: `Project → Settings → Keys in test tags with two patterns that both read SHOP-1234, listed in the overlap warning, at ${width} px. The scene sets the patterns and puts the project's own back after the shot`,
    viewport: { width, height: 1800 },
    of: '[data-shot="project-tag-keys-settings"]',
    async run({ page, base, goto, shoot, settle }) {
      const res = await page.request.get(`${base}/api/projects/1`);
      if (!res.ok()) throw new Error(`reading project 1 failed (${res.status()}): ${await res.text()}`);
      const ownTagKeys = (await res.json()).tagKeys ?? null;
      await setSceneTagKeys(page.request, base, TAG_KEYS_THAT_OVERLAP);
      let shot = false;
      try {
        await goto('/projects/1?tab=settings&section=tag-keys');
        await page.locator('[data-shot="project-tag-keys-settings"]').waitFor({ timeout: 90000 });
        await page.getByText('Both patterns match these tags').waitFor({ timeout: 30000 });
        await page.locator('[data-testid="tag-keys-overlaps"] code', { hasText: 'SHOP-1234' }).waitFor();
        await settle();
        await shoot();
        shot = true;
      } finally {
        const restored = setSceneTagKeys(page.request, base, ownTagKeys);
        if (shot) await restored;
        else
          await restored.catch((error) =>
            console.error(`restoring project 1's tag key patterns failed: ${error.message}`),
          );
      }
    },
  })),
  ...[
    { name: 'project-settings', width: 1280, height: 1100 },
    { name: 'project-settings-mobile', width: 375, height: 1500 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Project → Settings: the section menu beside one section at a time, at ${width} px`,
    route: '/projects/1?tab=settings&section=source-control',
    viewport: { width, height },
    of: '[data-shot="project-settings"]',
  })),
  ...[
    { name: 'project-ci-actions', width: 1280, height: 800 },
    { name: 'project-ci-actions-mobile', width: 375, height: 1400 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Project → Settings → CI: the list of CI actions (a re-run, a staging smoke run with a fixed environment input, a nightly run with a choice input), their defaults and accepts, at ${width} px`,
    mode: 'demo',
    route: '/projects/2?tab=settings&section=ci',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      const list = page.locator('[data-shot="ci-actions"]');
      await list.getByTestId('ci-actions-list').waitFor({ timeout: 90000 });
      await list.evaluate((node) => node.scrollIntoView({ block: 'start' }));
      await settle();
      await shoot();
    },
  })),
  {
    name: 'project-ci-action-editor',
    description:
      'Project → Settings → CI: the editor of the staging smoke action, with its target, its fixed input, what it accepts, its environment and its defaults',
    mode: 'demo',
    route: '/projects/2?tab=settings&section=ci',
    viewport: { width: 1280, height: 800 },
    async run({ page, shoot, settle }) {
      const row = page.getByTestId('ci-action-row').filter({ hasText: 'Smoke · staging' });
      await row.getByTestId('ci-action-edit').click({ timeout: 90000 });
      const editor = page.locator('[data-shot="ci-action-editor"]');
      await editor.waitFor({ timeout: 30000 });
      // The target fields are long: show what an action adds, its inputs, what it accepts, its environment and defaults.
      await editor.getByTestId('ci-action-inputs').evaluate((node) => node.scrollIntoView({ block: 'start' }));
      await settle();
      await shoot();
    },
  },
  {
    name: 'project-ci-action-jenkins-fields',
    description:
      'Project → Settings → CI: the editor of the nightly Jenkins action, its job picked from the CI server’s jobs, and the input it sends that the job does not declare named beside the one it does',
    mode: 'demo',
    route: '/projects/2?tab=settings&section=ci',
    viewport: { width: 1280, height: 1600 },
    of: '[data-shot="ci-action-editor"]',
    async run({ page, shoot, settle }) {
      const row = page.getByTestId('ci-action-row').filter({ hasText: 'Nightly · Jenkins' });
      await row.getByTestId('ci-action-edit').click({ timeout: 90000 });
      const editor = page.locator('[data-shot="ci-action-editor"]');
      await editor.getByTestId('ci-action-declared-warnings').waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  },
  ...[
    { name: 'project-ci-action-check', width: 1280, height: 800 },
    { name: 'project-ci-action-check-mobile', width: 375, height: 1400 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Project → Settings → CI: Check on the nightly Jenkins action, whose job does not declare the choice input it sends, at ${width} px`,
    mode: 'demo',
    route: '/projects/2?tab=settings&section=ci',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      const row = page.getByTestId('ci-action-row').filter({ hasText: 'Nightly · Jenkins' });
      await row.getByTestId('ci-action-check').click({ timeout: 90000 });
      await row.getByTestId('ci-action-check-result').waitFor({ timeout: 30000 });
      await page.locator('[data-shot="ci-actions"]').evaluate((node) => node.scrollIntoView({ block: 'start' }));
      await settle();
      await shoot();
    },
  })),
  {
    name: 'run-dialog',
    tags: ['docs'],
    out: 'docs',
    description:
      'The run dialog of a failed run of API Integration: its failed tests or every test under What, the project’s CI actions under Where, the one that takes no re-runs disabled with the reason, and the picked action’s branch and inputs',
    route: `/test-runs/${DEMO_RUNS.apiFailing}`,
    viewport: { width: 1280, height: 900 },
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-shot="run-header"]')
        .getByRole('button', { name: 'Run on CI' })
        .click({ timeout: 90_000 });
      await page.getByRole('dialog').getByTestId('run-dialog-ci').waitFor({ timeout: 30_000 });
      await settle();
      await shoot(undefined, { of: '[role="dialog"]', pad: 0 });
    },
  },
  {
    name: 'run-dialog-tags',
    tags: ['docs'],
    out: 'docs',
    description:
      'The project page’s run dialog of API Integration on Tests tagged…: two of the project’s tags picked, a test carrying all of them, the nightly action that takes tagged tests and the smoke action disabled with the reason',
    route: '/projects/2',
    viewport: { width: 1280, height: 900 },
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'Run on CI' }).first().click({ timeout: 90_000 });
      const dialog = page.getByRole('dialog');
      await dialog.getByTestId('run-dialog-ci').waitFor({ timeout: 30_000 });
      await dialog.getByRole('radio', { name: 'Tests tagged…' }).click();
      const tags = dialog.getByTestId('run-dialog-tags');
      await tags.getByRole('button', { name: 'Tags' }).click({ timeout: 30_000 });
      const options = page.getByRole('listbox').getByRole('option');
      await options.filter({ hasText: '@api' }).click();
      await options.filter({ hasText: '@regression' }).click();
      await page.keyboard.press('Escape');
      await tags.getByRole('radio', { name: 'All of them' }).click();
      await settle();
      await shoot(undefined, { of: '[role="dialog"]', pad: 0 });
    },
  },
  {
    name: 'run-dialog-tags-demo',
    mode: 'demo',
    description:
      'Tests tagged… in the live demo: API Integration’s run dialog with two tags picked at 390 px, then the dispatch sent and waiting as a row of the runs list at 1280 and 390 px',
    route: '/projects/2',
    viewport: { width: 390, height: 1100 },
    async run({ page, shoot, settle }) {
      // The demo's guided tour asks a first-time visitor their role; this scene is about the run dialog.
      await page.evaluate(() =>
        localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() })),
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Run on CI' }).first().click({ timeout: 90_000 });
      const dialog = page.getByRole('dialog');
      await dialog.getByTestId('run-dialog-ci').waitFor({ timeout: 30_000 });
      await dialog.getByRole('radio', { name: 'Tests tagged…' }).click();
      const tags = dialog.getByTestId('run-dialog-tags');
      await tags.getByRole('button', { name: 'Tags' }).click({ timeout: 30_000 });
      const options = page.getByRole('listbox').getByRole('option');
      await options.filter({ hasText: '@api' }).click();
      await options.filter({ hasText: '@smoke' }).click();
      await page.keyboard.press('Escape');
      await settle();
      await shoot('phone', { of: '[role="dialog"]', pad: 0 });
      await dialog.getByRole('button', { name: 'Send' }).click();
      await dialog.getByTestId('run-follow-up-state').waitFor({ timeout: 30_000 });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      const runs = '[data-shot="runs-table"]';
      await page.locator(`${runs} [data-testid="waiting-dispatch"]`).waitFor({ timeout: 30_000 });
      await settle();
      await shoot('waiting-phone', { of: runs, pad: 0 });
      await page.setViewportSize({ width: 1280, height: 1100 });
      await settle();
      await shoot('waiting', { of: runs, pad: 8 });
    },
    outputs: [
      'run-dialog-tags-demo-phone.png',
      'run-dialog-tags-demo-waiting-phone.png',
      'run-dialog-tags-demo-waiting.png',
    ],
  },
  ...[
    { name: 'ci-rerun-last-run', cluster: 6, width: 1600, height: 1400, docs: true },
    { name: 'cluster-last-rerun-mobile', cluster: 6, width: 390, height: 2400 },
    { name: 'cluster-last-rerun-unreported', cluster: 3, width: 1280, height: 1400 },
  ].map(({ name, cluster, width, height, docs }) => ({
    name,
    ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
    description: `Failure cluster → More ways to fix → Verify: the run button and the last re-run in CI, ${
      cluster === 6 ? 'with the run that answered it and its result' : 'that no run answered'
    }, at ${width} px`,
    route: `/failure-clusters/${cluster}`,
    viewport: { width, height },
    of: '[data-shot="fix-verify"]',
    async run({ page, shoot, settle }) {
      const verify = page.locator('[data-tour="fix-section-verify"]');
      await verify.waitFor({ timeout: 90000 });
      if ((await verify.getAttribute('aria-expanded')) !== 'true') await verify.click();
      await page.getByTestId('ci-rerun-last-dispatch').waitFor({ timeout: 30000 });
      await page.locator('[data-shot="fix-verify"]').evaluate((node) => node.scrollIntoView({ block: 'center' }));
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'project-ci-settings', width: 1280, height: 1100 },
    { name: 'project-ci-settings-mobile', width: 375, height: 1700 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Project → Settings → CI: the CI section in the Integrations group, with its actions and its Save, at ${width} px`,
    mode: 'demo',
    route: '/projects/2?tab=settings&section=ci',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.getByTestId('ci-actions-list').waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'project-ci-credential', width: 1280, height: 1100 },
    { name: 'project-ci-credential-mobile', width: 375, height: 1700 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Project → Settings → CI: a Jenkins action's editor, its credential picked from the ones shared with the project and the request preview naming it, at ${width} px`,
    route: '/projects/2?tab=settings&section=ci',
    viewport: { width, height },
    of: '[data-shot="ci-server-target"]',
    async run({ page, shoot, settle }) {
      const row = page.getByTestId('ci-action-row').filter({ hasText: 'Re-run failed tests' });
      await row.getByTestId('ci-action-edit').click({ timeout: 90000 });
      await page
        .getByTestId('ci-server-credential-description')
        .filter({ hasText: 'is sent' })
        .waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'project-ci-action-pickers', width: 1280, height: 1400 },
    { name: 'project-ci-action-pickers-mobile', width: 375, height: 2400 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Project → Settings → CI: a new GitHub action whose workflow is picked from the ones the repository can dispatch, its arguments input and the input the workflow requires filled from what it declares, at ${width} px`,
    route: '/projects/1?tab=settings&section=ci',
    viewport: { width, height },
    of: '[data-shot="ci-action-editor"]',
    async run({ page, shoot, settle }) {
      await routeCiPickers(page);
      const listed = page.waitForResponse('**/api/projects/*/ci-actions/jobs', { timeout: 90000 });
      await page.getByTestId('ci-action-add').click({ timeout: 90000 });
      const editor = page.locator('[data-shot="ci-action-editor"]');
      await editor.getByTestId('ci-action-name').fill('Smoke · staging');
      // The workflow is a plain input until the listing answers, then a menu.
      await listed;
      await editor.locator('input[aria-label="GitHub workflow file"]').waitFor({ state: 'detached', timeout: 30000 });
      await editor.getByTestId('ci-action-github-workflow').click({ timeout: 30000 });
      await page.getByRole('option', { name: /^E2E/ }).click();
      await editor.getByTestId('ci-action-input-declared').first().waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'project-scm-credential', width: 1280, height: 900 },
    { name: 'project-scm-credential-mobile', width: 375, height: 1300 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Project → Settings → Source control: the SCM credential the project's repository calls carry, picked from the ones shared with it, at ${width} px`,
    route: '/projects/1?tab=settings&section=source-control',
    viewport: { width, height },
    of: '[data-shot="project-scm-credential"]',
    async run({ page, shoot, settle }) {
      await page
        .getByTestId('scm-credential-description')
        .filter({ hasText: 'is sent to' })
        .waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'project-ci-scm-credential', width: 1280, height: 1100 },
    { name: 'project-ci-scm-credential-mobile', width: 375, height: 1700 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Project → Settings → CI: a new GitHub action's Credential, the project's by default or one shared with the project for its dispatch, at ${width} px`,
    route: '/projects/1?tab=settings&section=ci',
    viewport: { width, height },
    of: '[data-shot="ci-action-scm-credential"]',
    async run({ page, shoot, settle }) {
      // A new action, added in the form and never saved.
      await page.getByTestId('ci-action-add').click({ timeout: 90000 });
      await page.locator('[data-shot="ci-action-scm-credential"]').waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'settings-source-control', width: 1280, height: 800 },
    { name: 'settings-source-control-mobile', width: 375, height: 1100 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Source control: the instance's SCM credentials, for every project that names none, at ${width} px`,
    route: '/settings/source-control',
    viewport: { width, height },
    of: '[data-shot="source-control-token"]',
    async run({ page, shoot, settle }) {
      await page
        .getByRole('button', { name: 'Instance repository credentials' })
        .filter({ hasText: 'GitHub · example' })
        .waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'settings-scm-credential-form', width: 1280, height: 1000 },
    { name: 'settings-scm-credential-form-mobile', width: 375, height: 1400 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Credentials: a new Source control credential, its destination one click per host, at ${width} px`,
    route: '/settings/credentials',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.getByTestId('credential-new').click({ timeout: 90000 });
      await page.getByTestId('credential-service').click();
      await page.getByRole('option', { name: 'Source control' }).click();
      await page.getByTestId('credential-form').getByRole('button', { name: 'GitHub', exact: true }).click();
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'settings-scm-credential-panel', width: 1280, height: 1000 },
    { name: 'settings-scm-credential-panel-mobile', width: 375, height: 1500 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Credentials: an SCM credential's panel, the project that names it and its log of repository reads, a commit status and a pull-request comment, at ${width} px`,
    route: '/settings/credentials',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.getByTestId('credential-row-4').click({ timeout: 90000 });
      await page.getByTestId('credential-use').first().waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'settings-credentials', width: 1280, height: 800 },
    { name: 'settings-credentials-mobile', width: 375, height: 1100 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Credentials: each credential's user, destination, projects, the actions that name it and its last use, at ${width} px`,
    route: '/settings/credentials',
    viewport: { width, height },
    of: '[data-shot="credentials-list"]',
  })),
  {
    name: 'credentials-settings',
    description:
      'Settings → Credentials at 1280 px: the list, and a credential’s panel with its user, destination, projects, the CI actions that name it and its log',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/credentials',
    viewport: { width: 1280, height: 800 },
    async run({ page, shoot, settle }) {
      await page.getByTestId('credential-row-1').click({ timeout: 90000 });
      await page.getByTestId('credential-use').first().waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'credentials-per-user',
    description:
      'Settings → Credentials at 1280 px: a per-user Jenkins credential’s panel, with the people who gave their own token, their Jenkins account and its state, and its log',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/credentials',
    viewport: { width: 1280, height: 900 },
    async run({ page, shoot, settle }) {
      await page.getByTestId('credential-row-7').click({ timeout: 90000 });
      await page.getByTestId('credential-user-tokens').getByText('quinn', { exact: true }).waitFor({ timeout: 30000 });
      await page.getByTestId('credential-use').first().waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'credentials-oauth-form',
    description:
      'Settings → Credentials at 1280 px: a per-user GitLab credential’s form, with the OAuth application’s client id and secret and the callback URL to register',
    route: '/settings/credentials',
    viewport: { width: 1280, height: 1000 },
    of: '[data-testid="credential-form"]',
    async run({ page, shoot, settle }) {
      await page.getByTestId('credential-row-8').click({ timeout: 90000 });
      await page.getByRole('button', { name: 'Edit or rotate' }).click();
      await page.getByTestId('credential-oauth-client-id').waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'audit-log-settings',
    description:
      'Settings → Audit log at 1280 px, filtered to sign-ins and passwords: sign-ins, a failed sign-in, a password change and the setup, each with who and from which address',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/audit-log',
    viewport: { width: 1280, height: 800 },
    of: '[data-shot="audit-log"]',
    async run({ page, shoot, settle }) {
      const log = page.locator('[data-shot="audit-log"]');
      await log.getByTestId('audit-event').first().waitFor({ timeout: 90000 });
      await log.getByRole('combobox', { name: 'Filter the log by kind of event' }).click();
      await page.getByRole('option', { name: 'Sign-ins and passwords' }).click();
      await log.getByTestId('audit-event').filter({ hasText: 'Failed to sign in' }).waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'two-factor-sign-in',
    description:
      'The sign-in’s Two-factor sign-in step at 1280 px: the code from the authenticator app or a recovery code, and Remember this browser for 30 days',
    tags: ['docs'],
    out: 'docs',
    route: '/login?step=code',
    viewport: { width: 1280, height: 800 },
    of: '[data-shot="two-factor-step"]',
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="two-factor-step"]').waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  },
  ...[
    { name: 'two-factor-setup', width: 1280 },
    { name: 'two-factor-setup-mobile', width: 390 },
  ].map(({ name, width }) => ({
    name,
    description: `The page a person the instance requires two-factor of is sent to until it is on: Turn on, and Sign out, at ${width} px. Signs in as PIWI_SCREENS_LOGIN, an account the instance requires two-factor of that has it off`,
    route: '/two-factor-setup',
    prepare: signInForScene,
    viewport: { width, height: 800 },
    of: '[data-shot="two-factor-setup"]',
    async run({ page, shoot, settle }) {
      await page
        .getByTestId('two-factor-settings')
        .getByRole('button', { name: 'Turn on' })
        .waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  })),
  {
    name: 'users-two-factor',
    description:
      'Settings → Users → Two-factor sign-in: who must sign in with a code, Nobody, Administrators or Everyone',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/users',
    viewport: { width: 1280, height: 800 },
    of: '[data-shot="users-two-factor"]',
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="users-two-factor"]').getByRole('combobox').waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  },
  ...[
    { name: 'settings-audit-log', width: 1280, height: 1000 },
    { name: 'settings-audit-log-mobile', width: 375, height: 1500 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Audit log filtered to sign-ins and passwords: sign-ins with a password and GitHub, a failed sign-in, a password change and the first administrator's setup, each with who and from which address, at ${width} px`,
    route: '/settings/audit-log',
    viewport: { width, height },
    of: '[data-shot="audit-log"]',
    async run({ page, shoot, settle }) {
      const log = page.locator('[data-shot="audit-log"]');
      await log.getByTestId('audit-event').first().waitFor({ timeout: 90000 });
      await log.getByRole('combobox', { name: 'Filter the log by kind of event' }).click();
      await page.getByRole('option', { name: 'Sign-ins and passwords' }).click();
      await log.getByTestId('audit-event').filter({ hasText: 'Failed to sign in' }).waitFor();
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'settings-credentials-log', width: 1280, height: 900 },
    { name: 'settings-credentials-log-mobile', width: 375, height: 1400 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Credentials: the log of every credential, deleted ones included, each row naming its credential and CI action, at ${width} px`,
    route: '/settings/credentials',
    viewport: { width, height },
    of: '[data-shot="credentials-log"]',
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-shot="credentials-log"]')
        .getByTestId('credential-use')
        .first()
        .waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'settings-credential-variable', width: 1280, height: 1000 },
    { name: 'settings-credential-variable-mobile', width: 375, height: 1500 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Credentials: a credential whose secret is read from a PIWI_CREDENTIAL_* variable of the server, its panel saying the variable is not set, then its edit form, at ${width} px`,
    route: '/settings/credentials',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.getByTestId('credential-row-2').click({ timeout: 90000 });
      await page.getByTestId('credential-panel').getByText('not set on the server').waitFor({ timeout: 30000 });
      await settle();
      await shoot('panel');
      await page.getByRole('button', { name: 'Edit or rotate' }).click();
      await page.getByTestId('credential-secret-env').waitFor({ timeout: 30000 });
      await settle();
      await shoot('form');
    },
  })),
  ...[
    { name: 'settings-credential-panel', width: 1280, height: 1000 },
    { name: 'settings-credential-panel-mobile', width: 375, height: 1500 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Credentials: a credential's panel, with what names it, Disable and Delete, and its log, at ${width} px`,
    route: '/settings/credentials',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.getByTestId('credential-row-1').click({ timeout: 90000 });
      await page.getByTestId('credential-use').first().waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'project-live-view-settings', width: 1280, height: 1180 },
    { name: 'project-live-view-settings-mobile', width: 375, height: 2200 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Project → Settings → Live view: the switches, the longest hold of a failing CI test, the masked elements, and what goes out, to whom and what is kept, at ${width} px`,
    route: '/projects/1?tab=settings&section=live-view',
    viewport: { width, height },
    of: '[data-shot="project-live-view-settings"]',
  })),
  ...[
    { name: 'project-run-variables-settings', width: 1280, height: 900, docs: true },
    { name: 'project-run-variables-settings-mobile', width: 375, height: 1300, docs: false },
  ].map(({ name, width, height, docs }) => ({
    name,
    ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
    description: `Project → Settings → Run variables: the project's name and value rows, and the command they start in each shell, at ${width} px`,
    route: '/projects/2?tab=settings&section=run-variables',
    viewport: { width, height },
    of: '[data-shot="project-run-variables-settings"]',
  })),
  ...[
    { name: 'project-environments-settings', width: 1280, height: 1000, docs: true },
    { name: 'project-environments-settings-mobile', width: 375, height: 1600, docs: false },
  ].map(({ name, width, height, docs }) => ({
    name,
    ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
    description: `Project → Settings → Environments: the project's environments in picker order, each with its key, aliases, run variables and protection, the archived ones apart, at ${width} px`,
    route: '/projects/1?tab=settings&section=environments',
    viewport: { width, height },
    of: '[data-shot="project-environments-settings"]',
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-testid="environments-list"], [data-testid="environments-empty"]')
        .first()
        .waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'environment-activity', width: 1280 },
    { name: 'environment-activity-mobile', width: 375 },
  ].map(({ name, width }) => ({
    name,
    description: `Project → Settings → Environments, Staging's last run, incidents and deploys: the deploy markers and the commits its recent runs ran against, at ${width} px`,
    route: '/projects/1?tab=settings&section=environments',
    viewport: { width, height: 1000 },
    of: '[data-shot="environment-activity"]',
    async run({ page, shoot, settle }) {
      const row = page.locator('[data-testid="environments-list"] > *').filter({ hasText: 'Staging' }).first();
      await row.getByTestId('environment-activity-open').click();
      await page.locator('[data-shot="environment-activity"]').waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'run-changes-deployed', width: 1280 },
    { name: 'run-changes-deployed-mobile', width: 375 },
  ].map(({ name, width }) => ({
    name,
    description: `Run Changes tab of a Staging run: the deployed commits of the run and its baseline, the application's commits between them and the deploys in between, at ${width} px`,
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}?tab=changes`,
    viewport: { width, height: 1200 },
    of: '[data-shot="run-changes-deployed"]',
    pad: 12,
  })),
  ...[
    { name: 'project-default-environment', width: 1280 },
    { name: 'project-default-environment-mobile', width: 375 },
  ].map(({ name, width }) => ({
    name,
    description: `Project → Settings → Environments: the default environment the project's views read, Staging for API Integration, at ${width} px`,
    route: '/projects/2?tab=settings&section=environments',
    viewport: { width, height: 700 },
    of: '[data-shot="project-default-environment"]',
  })),
  ...[
    { name: 'project-filters-default-environment', width: 1280 },
    { name: 'project-filters-default-environment-mobile', width: 375 },
  ].map(({ name, width }) => ({
    name,
    description: `A project page's Filters reading its default environment, Default environment (Staging), with the runs of the other environments it hides, at ${width} px`,
    route: '/projects/2',
    viewport: { width, height: 900 },
    of: '[data-shot="project-filters"]',
  })),
  ...[
    { name: 'project-url-patterns-empty', width: 1280 },
    { name: 'project-url-patterns-empty-mobile', width: 375 },
  ].map(({ name, width }) => ({
    name,
    description: `The URL patterns of a project whose runs recorded no baseURL, saying why nothing is suggested, at ${width} px`,
    route: '/projects/2?tab=settings&section=browser-extension',
    viewport: { width, height: 1000 },
    of: '[data-shot="project-url-patterns"]',
    async run({ page, shoot, settle }) {
      const card = page.locator('[data-shot="project-url-patterns"]');
      await card.getByTestId('url-pattern-no-suggestions').waitFor({ timeout: 90000 });
      await card.scrollIntoViewIfNeeded();
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'chart-export-menu', width: 1280, docs: true },
    { name: 'chart-export-menu-mobile', width: 375 },
  ].map(({ name, width, docs }) => ({
    name,
    ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
    description: `The export menu of a chart (copy as PNG, download Excel), at ${width} px`,
    route: '/analytics?projects=1',
    viewport: { width, height: 900 },
    async run({ page, shoot, settle }) {
      const card = page.locator('[data-shot="analytics-suite-growth"]');
      await card.waitFor({ timeout: 90000 });
      await card.scrollIntoViewIfNeeded();
      await settle();
      await card.getByTestId('chart-export').click();
      await page.getByRole('menuitem', { name: 'Download Excel' }).waitFor();
      await shoot();
    },
  })),
  ...[
    { name: 'execution-replay-export', width: 1280, docs: true },
    { name: 'execution-replay-export-mobile', width: 375 },
  ].map(({ name, width, docs }) => ({
    name,
    ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
    description: `A failed execution's Export menu: the .piwibug bug report for Piwi Picker's Replay, with how many steps are done by hand and not replayed, and Copy steps, at ${width} px`,
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width, height: 900 },
    async run({ page, shoot, settle }) {
      const summary = page.getByTestId('export-piwibug-summary');
      await settle();
      // Hydration can lag the first paint on a dev server; retry the click until the menu opens.
      for (let attempt = 0; attempt < 20 && !(await summary.isVisible()); attempt++) {
        await page.getByRole('button', { name: 'Export' }).first().click();
        await summary.waitFor({ timeout: 3000 }).catch(() => {});
      }
      await page.waitForFunction(
        () =>
          !/Reading the steps/.test(
            document.querySelector('[data-testid="export-piwibug-summary"]')?.textContent ?? 'Reading the steps',
          ),
        undefined,
        { timeout: 60000 },
      );
      await shoot();
    },
  })),
  ...[
    { name: 'test-title-path', width: 1280 },
    { name: 'test-title-path-mobile', width: 390 },
  ].map(({ name, width }) => ({
    name,
    description: `Where the failing test lives: the execution's identity line, then a cluster's affected tests and evidence, name it by its title path (folders, file and line, describe blocks, title), at ${width} px`,
    outputs: [`${name}-execution.png`, `${name}-cluster-affected.png`, `${name}-cluster-evidence.png`],
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width, height: 900 },
    async run({ page, goto, shoot, settle }) {
      await page.locator('[data-shot="test-title-path"]').waitFor({ timeout: 60000 });
      await settle();
      await shoot('execution', { of: '[data-shot="situation-block"]', pad: 8 });
      await goto(`/failure-clusters/${DEMO_CLUSTERS['modal-never-opens']}`);
      await page.locator('[data-shot="evidence-subject"]').waitFor({ timeout: 60000 });
      await shoot('cluster-affected', { of: '[data-shot="cluster-affected-tests"]', pad: 8 });
      await page.locator('[data-shot="evidence-subject"]').scrollIntoViewIfNeeded();
      await shoot('cluster-evidence', { of: '[data-shot="evidence-subject"]', pad: 8 });
    },
  })),
  ...[
    { name: 'dashboard-editor', width: 1280, height: 1200, docs: true },
    { name: 'dashboard-editor-mobile', width: 375, height: 1400, docs: false },
  ].map(({ name, width, height, docs }) => ({
    name,
    description: `The dashboard editor on the seeded wasted-CI dashboard, a widget menu open, at ${width} px`,
    ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
    route: '/analytics/d/2?edit=1',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.getByTestId('add-widget-button-0').waitFor({ timeout: 60000 });
      await page.locator('[data-shot="analytics-metric-display"]').first().waitFor({ timeout: 60000 });
      await settle();
      await page.getByTestId('widget-menu-wasted-by-browser').click();
      await page.getByRole('menuitem', { name: 'Configure' }).waitFor();
      await shoot();
    },
  })),
  // *Rename…* on Manage dashboards: the seeded wasted-CI dashboard's name and description.
  ...[
    { name: 'dashboard-rename', width: 1280, height: 800 },
    { name: 'dashboard-rename-mobile', width: 375, height: 800 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Manage dashboards, then Rename… on a saved dashboard, at ${width} px`,
    route: '/analytics/dashboards',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      const dialog = page.getByTestId('rename-dashboard');
      await page.getByTestId('dashboard-row-2').waitFor({ timeout: 60000 });
      await settle();
      for (let attempt = 0; attempt < 20 && !(await dialog.isVisible()); attempt++) {
        await page
          .getByTestId('dashboard-row-2')
          .getByRole('button', { name: /^Actions:/ })
          .click();
        await page
          .getByRole('menuitem', { name: 'Rename…' })
          .click({ timeout: 3000 })
          .catch(() => {});
        await dialog.waitFor({ timeout: 3000 }).catch(() => {});
      }
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'report-schedule-form', width: 1280, height: 900 },
    { name: 'report-schedule-form-mobile', width: 375, height: 900 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Schedule… on the analytics page: the schedule form, at ${width} px`,
    route: '/analytics',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      const form = page.getByTestId('schedule-form');
      await page.getByTestId('stat-test-pass-rate').waitFor({ timeout: 60000 });
      await settle();
      for (let attempt = 0; attempt < 20 && !(await form.isVisible()); attempt++) {
        await page.locator('button[title="Schedule a quality report of this scope"]').first().click();
        await form.waitFor({ timeout: 3000 }).catch(() => {});
      }
      await page.getByTestId('schedule-name').fill('Weekly executive report');
      await settle();
      await shoot();
    },
  })),
  // *Send to* in the schedule form: each channel with who receives it (`-picker`,
  // the list open), then the recipients of the picked channel under it.
  ...[
    { name: 'report-schedule-recipients', width: 1280, height: 1000 },
    { name: 'report-schedule-recipients-mobile', width: 375, height: 1000 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Schedule… then Send to: who each channel reaches, and the picked channels' recipients, at ${width} px`,
    prepare: prepareReportSchedule,
    route: '/analytics',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      const form = page.getByTestId('schedule-form');
      await page.getByTestId('stat-test-pass-rate').waitFor({ timeout: 60000 });
      await settle();
      for (let attempt = 0; attempt < 20 && !(await form.isVisible()); attempt++) {
        await page.locator('button[title="Schedule a quality report of this scope"]').first().click();
        await form.waitFor({ timeout: 3000 }).catch(() => {});
      }
      await page.getByTestId('schedule-name').fill('Weekly executive report');
      await page.getByTestId('schedule-channels').click();
      const option = page.getByRole('option', { name: /Email to/ }).first();
      await option.waitFor({ timeout: 30000 });
      await settle();
      await shoot('picker');
      await option.click();
      await page.keyboard.press('Escape');
      await page.getByTestId('schedule-recipients').waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  })),
  // *Preview* in the schedule form, sending to the email channel `prepare` makes.
  ...[
    { name: 'report-schedule-preview', width: 1280, height: 1400, docs: true },
    { name: 'report-schedule-preview-mobile', width: 375, height: 1000 },
  ].map(({ name, width, height, docs }) => ({
    name,
    ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
    description: `Schedule… then Preview: the email the schedule would send now, at ${width} px`,
    prepare: prepareReportSchedule,
    route: '/analytics',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      const form = page.getByTestId('schedule-form');
      await page.getByTestId('stat-test-pass-rate').waitFor({ timeout: 60000 });
      await settle();
      for (let attempt = 0; attempt < 20 && !(await form.isVisible()); attempt++) {
        await page.locator('button[title="Schedule a quality report of this scope"]').first().click();
        await form.waitFor({ timeout: 3000 }).catch(() => {});
      }
      await page.getByTestId('schedule-name').fill('Weekly executive report');
      await page.getByTestId('schedule-channels').click();
      await page
        .getByRole('option', { name: /Email to/ })
        .first()
        .click();
      await page.keyboard.press('Escape');
      await page.getByTestId('schedule-preview-open').click();
      await page.getByTestId('schedule-preview-email').waitFor({ timeout: 60000 });
      await settle();
      await shoot();
    },
  })),
  {
    name: 'test-case-locators',
    description:
      'Test case page: the Locators section, from the latest execution, with how many tests share each chain',
    route: `/test-cases/${DEMO_TESTS.creditCard}`,
    viewport: { width: 1280, height: 1800 },
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-shot="execution-locators"] ol')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot(undefined, { of: '[data-shot="test-case-locators"]', pad: 12 });
    },
  },
  ...['', '-mobile'].map((suffix) => ({
    name: `screen-views${suffix}`,
    description: suffix
      ? 'Screen tab at phone width: the views of the page at the failure, the strip wrapping onto two rows'
      : 'Screen tab: one strip of views of the page at the failure (Screenshot, DOM, Accessibility tree, Visual diff, Page diff, Video) over the files',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: suffix ? { width: 390, height: 1400 } : { width: 1280, height: 1100 },
    of: '[data-shot="evidence-card"]',
    pad: suffix ? 8 : 12,
    async run({ page, shoot, settle }) {
      await page
        .getByRole('tablist', { name: 'Evidence sections' })
        .getByRole('tab', { name: 'Screen', exact: true })
        .click();
      // The strip is whole once the diffs have reported.
      await page
        .getByRole('tablist', { name: 'Screen view' })
        .getByRole('tab', { name: 'Page diff' })
        .waitFor({ timeout: 30_000 });
      await settle();
      await shoot();
    },
  })),
  {
    name: 'screen-dom-picker',
    description: 'Screen tab: the DOM view → Open in picker, the locator picker over the same page',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 1000 },
    async run({ page, shoot, settle }) {
      await page
        .getByRole('tablist', { name: 'Evidence sections' })
        .getByRole('tab', { name: 'Screen', exact: true })
        .click();
      await page.getByRole('tablist', { name: 'Screen view' }).getByRole('tab', { name: 'DOM', exact: true }).click();
      await page.locator('iframe[title="DOM at the failure"]').waitFor({ timeout: 15000 });
      await page.getByRole('button', { name: 'Open in picker' }).click();
      await page.getByText('Rendered from the failure-time DOM snapshot').waitFor({ timeout: 15000 });
      await page.getByText('Initializing picker').waitFor({ state: 'detached', timeout: 15000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'locator-usage-drawer',
    description: 'Who uses this? drawer: the call sites and tests that use a locator, with the command that runs them',
    route: `/test-run-cases/${DEMO_EXECUTIONS.usersTablePageSize}`,
    viewport: { width: 1280, height: 1000 },
    async run({ page, shoot, settle, openTab }) {
      await openTab('Locators');
      const card = page.locator('[data-shot="execution-locators"]');
      await card
        .getByRole('button', { name: /tests?$/ })
        .first()
        .click();
      const drawer = page.locator('[data-shot="locator-usage-drawer"]');
      await drawer.getByText(/ call sites?$/).waitFor({ timeout: 15000 });
      await page.getByRole('button', { name: /^Run these/ }).click();
      await drawer.getByText('Run them').waitFor({ timeout: 15000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'project-locators',
    description:
      'Project Locators page: pasted locators checked against the locator index (exact, similar, unused), the tests reaching them, the branch select',
    route: `/projects/1/locators?q=${encodeURIComponent(
      ["getByLabel('Email')", "getByText('Order confirmed!')", "getByTestId('coupon')"].join('\n'),
    )}`,
    viewport: { width: 1280, height: 1400 },
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-shot="locator-check-tests"]')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot();
    },
  },
  {
    name: 'project-locators-mobile',
    description: 'Project Locators page at phone width',
    route: `/projects/1/locators?q=${encodeURIComponent(["getByLabel('Email')", "getByTestId('coupon')"].join('\n'))}`,
    viewport: { width: 390, height: 1400 },
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-shot="locator-check-tests"]')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot();
    },
  },
  {
    name: 'scenario-gaps-home-inbox',
    description: 'Home: the accepted-but-unwritten scenario-gaps inbox queue',
    route: '/',
    viewport: { width: 1280, height: 1400 },
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-shot="gaps-inbox"]')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot(undefined, { of: '[data-shot="gaps-inbox"]', pad: 12 });
    },
  },
  {
    name: 'storage-analysis',
    description: 'Settings → Storage: usage KPIs, storage over time, by file kind and top projects',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/storage',
    viewport: { width: 1280, height: 1700 },
    async run({ page, shoot, settle }) {
      // The dashboard fetches client-side; wait for a KPI to resolve before capture.
      await page
        .getByText('Total storage')
        .first()
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot(undefined, { of: '[data-shot="storage-analysis"]', pad: 12 });
    },
  },
  {
    name: 'operator-notice',
    description:
      'The operator’s notice: a warning banner above the Projects page, with its link and its dismiss button',
    route: '/projects',
    viewport: { width: 1280, height: 560 },
    // Set through the operator route for ten minutes at most, and cleared in the same `try` that sets it: every other
    // scene's server render would show it.
    async run({ page, base, shoot, settle }) {
      try {
        const set = await page.request.put(`${base}/api/operator/notice`, {
          headers: OPERATOR_HEADERS,
          data: {
            level: 'warning',
            text: 'Maintenance on Sunday from 06:00 to 06:30 UTC: uploads wait until it ends.',
            link: { url: 'https://status.example.com', label: 'Status page' },
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          },
        });
        if (!set.ok())
          throw new Error(`setting the notice answered ${set.status()}: is PIWI_OPERATOR_TOKEN the scene's?`);
        await page.reload();
        await page.locator('[data-shot="operator-notice"]').waitFor({ timeout: 15000 });
        await settle();
        await shoot();
      } finally {
        await page.request.delete(`${base}/api/operator/notice`, { headers: OPERATOR_HEADERS });
      }
    },
  },
  {
    name: 'operator-limits',
    description:
      'Settings → Storage once the operator set limits and made the instance read-only: the banner, then the Limits card with a lowered retention waiting its 14 days',
    route: '/settings/storage',
    viewport: { width: 1280, height: 900 },
    // Set through the operator route and cleared in the same `try` that sets them: every other scene's server would be
    // read-only.
    async run({ page, base, shoot, settle }) {
      try {
        const set = await page.request.put(`${base}/api/operator/limits`, {
          headers: OPERATOR_HEADERS,
          data: {
            storageQuotaBytes: 20 * 1024 ** 3,
            importMaxBytes: 200 * 1024 ** 2,
            retentionDays: 30,
            readOnly: true,
          },
        });
        if (!set.ok())
          throw new Error(`setting the limits answered ${set.status()}: is PIWI_OPERATOR_TOKEN the scene's?`);
        await page.reload();
        await page.locator('[data-shot="read-only"]').waitFor({ timeout: 15000 });
        await page.locator('[data-shot="retention-pending"]').waitFor({ timeout: 15000 });
        await settle();
        await shoot('banner');
        await shoot('card', { of: '[data-shot="instance-limits"]', pad: 8 });
      } finally {
        await page.request.put(`${base}/api/operator/limits`, {
          headers: OPERATOR_HEADERS,
          data: {
            storageQuotaBytes: null,
            importMaxBytes: null,
            submitMaxBytes: null,
            retentionDays: null,
            readOnly: null,
          },
        });
      }
    },
  },
  {
    name: 'localization-settings',
    description:
      'Settings → Localization: the per-viewer format override and the admin instance default, with a live preview',
    route: '/settings/localization',
    viewport: { width: 1280, height: 1100 },
    async run({ page, shoot, settle }) {
      // Both cards fetch the instance default client-side; wait for the preview
      // line to resolve before capturing.
      await page
        .getByText('Preview:')
        .first()
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot(undefined, { of: '[data-shot="localization-settings"]', pad: 12 });
    },
  },
  {
    name: 'user-api-keys',
    description: 'The API keys manager (shared ApiKeysManager) — here in the Users admin modal',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/users',
    viewport: { width: 1100, height: 1000 },
    async run({ page, shoot, settle }) {
      // The screenshot server runs with auth off, so every user's keys are
      // manageable; open the first user's modal. The same component backs the
      // Account page (Settings → Account → API keys), which needs auth enabled.
      await page.getByRole('button', { name: 'Manage API keys' }).first().click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      await settle();
      // A key to show in the list: the first capture on a database creates it.
      if (!(await dialog.getByText('GitHub Actions CI').count())) {
        await dialog.getByRole('button', { name: 'Create API key' }).click();
        await dialog.getByPlaceholder('e.g. GitHub Actions CI').fill('GitHub Actions CI');
        await dialog.getByRole('button', { name: 'Generate key' }).click();
        await dialog.getByRole('button', { name: 'Done' }).click();
      }
      await dialog.getByText('GitHub Actions CI').waitFor();
      await settle();
      await shoot(undefined, { of: '[role="dialog"]', pad: 0 });
    },
  },
  ...[
    { name: 'connected-apps', width: 1280 },
    { name: 'connected-apps-mobile', width: 390 },
  ].map(({ name, width }) => ({
    name,
    description: `Connected apps (shared ConnectedAppsManager) in the Users admin modal: the seeded desktop app, its version and when last seen, with Revoke, at ${width} px`,
    route: '/settings/users',
    viewport: { width: 1280, height: 1100 },
    async run({ page, shoot, settle }) {
      // The table is a card list below md: open the modal at full width, then narrow the viewport.
      await page.locator('[data-shot="users-table"]').waitFor({ timeout: 90000 });
      await page
        .getByRole('row')
        .filter({ hasText: 'Avery (Admin)' })
        .getByRole('button', { name: 'Manage API keys' })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog.locator('[data-shot="connected-apps"]').waitFor({ timeout: 15000 });
      if (width < 1280) await page.setViewportSize({ width, height: 1600 });
      await settle();
      await shoot(undefined, { of: '[role="dialog"]', pad: 0 });
    },
  })),
  {
    name: 'permission-grid-mobile',
    description:
      'Settings → Permissions at phone width: the group and user column stays pinned while the projects scroll sideways',
    route: '/settings/permissions',
    viewport: { width: 390, height: 1100 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="permission-grid"] table').waitFor({ timeout: 15000 });
      await settle();
      await shoot();
    },
  },
  ...[
    { name: 'settings-users', width: 1280, height: 900 },
    { name: 'settings-users-mobile', width: 390, height: 2000 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Users: each user's instance role and groups, changed in place, at ${width} px`,
    route: '/settings/users',
    viewport: { width, height },
    of: '[data-shot="users-table"]',
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="users-table"]').waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'letter-avatars', width: 1280, height: 900, colorScheme: 'light' },
    { name: 'letter-avatars-dark', width: 1280, height: 900, colorScheme: 'dark' },
    { name: 'letter-avatars-mobile', width: 390, height: 1400, colorScheme: 'light' },
  ].map(({ name, width, height, colorScheme }) => ({
    name,
    description: `Letter avatars: each account's initials on its own color in Settings → Users, the user menu and the group member picker, ${colorScheme}, at ${width} px. It exists with authentication on: pass --url of an auth-enabled server and PIWI_SCREENS_LOGIN=<username>:<password> of an administrator`,
    prepare: signInForScene,
    route: '/settings/users',
    viewport: { width, height },
    colorScheme,
    async run({ page, goto, shoot, settle }) {
      await page.locator('[data-shot="users-table"]').waitFor({ timeout: 90000 });
      await settle();
      await shoot('users', { of: '[data-shot="users-table"]' });
      if (width >= 1024) await shoot('menu', { of: '[data-shot="user-menu"]', pad: 8 });
      await goto('/settings/groups');
      await page.locator('[data-shot="groups-table"]').waitFor({ timeout: 90000 });
      await page.getByRole('button', { name: 'Edit QA' }).filter({ visible: true }).click();
      await page.locator('[data-shot="group-form"]').waitFor({ timeout: 15000 });
      await page.getByRole('dialog').getByRole('button', { name: 'Members', exact: true }).click();
      await page.getByRole('listbox').waitFor();
      await settle();
      await shoot('members');
    },
  })),
  ...[
    { name: 'settings-account-picture', width: 1280 },
    { name: 'settings-account-picture-mobile', width: 390 },
  ].map(({ name, width }) => ({
    name,
    description: `Settings → Account → Profile picture with an uploaded picture, its Upload and Remove buttons, at ${width} px. It exists with authentication on: pass --url of an auth-enabled server and PIWI_SCREENS_LOGIN=<username>:<password> of an account with no uploaded picture (the scene uploads one, then removes it)`,
    async prepare({ base, request }) {
      await signInForScene({ base, request });
      await uploadScenePicture({ base, request });
    },
    route: '/settings/account',
    viewport: { width, height: 900 },
    of: '[data-shot="account-profile-picture"]',
    async run({ page, shoot, settle }) {
      try {
        await page.locator('[data-shot="account-profile-picture"] img').waitFor({ timeout: 15000 });
        await settle();
        await shoot();
      } finally {
        await removeScenePicture(page);
      }
    },
  })),
  ...[
    { name: 'settings-users-remove-picture', width: 1280, height: 900 },
    { name: 'settings-users-remove-picture-mobile', width: 390, height: 2000 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Users with the signed-in administrator's uploaded picture: the Remove profile picture row action and the confirmation it opens, at ${width} px. It exists with authentication on: pass --url of an auth-enabled server and PIWI_SCREENS_LOGIN=<username>:<password> of an administrator with no uploaded picture (the scene uploads one, then removes it)`,
    async prepare({ base, request }) {
      await signInForScene({ base, request });
      await uploadScenePicture({ base, request });
    },
    route: '/settings/users',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      try {
        await page.locator('[data-shot="users-table"]').waitFor({ timeout: 90000 });
        await settle();
        await shoot('table', { of: '[data-shot="users-table"]' });
        const username = (process.env.PIWI_SCREENS_LOGIN ?? '').split(':')[0];
        await page
          .getByRole('button', { name: `Remove the profile picture of ${username}`, exact: true })
          .filter({ visible: true })
          .first()
          .click();
        await page.getByRole('dialog', { name: 'Remove profile picture' }).waitFor();
        await settle();
        await shoot('confirm', { of: '[role="dialog"]', pad: 0 });
      } finally {
        await removeScenePicture(page);
      }
    },
  })),
  ...[
    { name: 'settings-user-project-roles', width: 1280, height: 900 },
    { name: 'settings-user-project-roles-mobile', width: 390, height: 1100 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Users → Project roles of the QA lead: All projects, one role per project, and the groups adding to them, at ${width} px`,
    route: '/settings/users',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'Project roles of quinn-qa-lead' }).filter({ visible: true }).click();
      await page.locator('[data-shot="user-project-roles"]').waitFor({ timeout: 15000 });
      await settle();
      await shoot(undefined, { of: '[role="dialog"]', pad: 0 });
    },
  })),
  ...[
    { name: 'settings-roles', width: 1280, height: 1100 },
    { name: 'settings-roles-mobile', width: 390, height: 2600 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Roles: what each project role can do, read-only, at ${width} px`,
    route: '/settings/roles',
    viewport: { width, height },
    of: '[data-shot="roles-matrix"]',
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="roles-matrix"]').waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'settings-groups', width: 1280, height: 800 },
    { name: 'settings-groups-mobile', width: 390, height: 1000 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Groups: each group with its description and member count, at ${width} px`,
    route: '/settings/groups',
    viewport: { width, height },
    of: '[data-shot="groups-table"]',
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="groups-table"]').waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'settings-group-edit', width: 1280, height: 800 },
    { name: 'settings-group-edit-mobile', width: 390, height: 900 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Groups: editing the QA group, its name, description and members, at ${width} px`,
    route: '/settings/groups',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'Edit QA' }).filter({ visible: true }).click();
      await page.locator('[data-shot="group-form"]').waitFor({ timeout: 15000 });
      await settle();
      await shoot(undefined, { of: '[role="dialog"]', pad: 0 });
    },
  })),
  ...[
    { name: 'project-members', width: 1280, height: 1000 },
    { name: 'project-members-mobile', width: 390, height: 1800 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Project → Settings → Members: the groups and users holding a role on the project and where it comes from, at ${width} px. Members exist with authentication on: pass --url of an auth-enabled server and PIWI_SCREENS_LOGIN=<username>:<password> of an administrator or a Project admin of project 1`,
    route: '/projects/1?tab=settings&section=members',
    viewport: { width, height },
    of: '[data-shot="project-members"]',
    prepare: signInForScene,
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="project-members"] [data-member]').first().waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  })),

  // ── Docs illustrations (committed) ────────────────────────────────────────
  {
    name: 'scenario-gaps-feature-map',
    description:
      'Feature map of the web-dashboard project: one circle per feature, colored by its worst open gap, linked where features share nodes',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/5?tab=coverage&view=map',
    viewport: { width: 1280, height: 1100 },
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-shot="feature-map"] svg')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot(undefined, { of: '[data-shot="feature-map"]', pad: 12 });
    },
  },
  {
    name: 'scenario-gaps-tab',
    description:
      'Gaps view of the Coverage tab: the Users feature of the web-dashboard project, its top five gaps ranked with class, evidence and verbs',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/5?tab=coverage',
    viewport: { width: 1280, height: 1600 },
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-shot="gaps-group-Users"]')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      // The feature holds more gaps than a docs figure shows: keep the top five.
      await page.addStyleTag({
        content:
          '[data-shot="gaps-group-Users"] [data-shot^="gap-"]:nth-child(n+6) { display: none !important; }' +
          ' [data-shot="gaps-group-Users"] [data-shot^="gap-"]:nth-child(5) { border-bottom-width: 0 !important; }',
      });
      await settle();
      await shoot(undefined, { of: '[data-shot="gaps-group-Users"]', pad: 12 });
    },
  },
  {
    name: 'scenario-gaps-map-health',
    description:
      'Map health in the Coverage tab’s Map view: each input of the web-dashboard Test Map against what it could hold, and the step behind the one short',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/5?tab=coverage&view=map',
    viewport: { width: 1280, height: 2400 },
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-shot="map-health-probes"]')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot(undefined, { of: '[data-shot="map-health-card"]', pad: 12 });
    },
  },
  {
    name: 'scenario-gaps-graph',
    description: 'Feature graph around a page one test reaches: what leads to it, what it contains, links to and loads',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/5?tab=coverage',
    viewport: { width: 1280, height: 1800 },
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-shot="gaps-panel"]')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await page
        .locator('[data-shot^="gap-"]')
        .filter({ hasText: 'Only one test reaches page /settings/api' })
        .getByRole('button', { name: 'View', exact: false })
        .click();
      await page
        .locator('[data-shot="feature-graph"] svg')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot(undefined, { of: ['[data-shot="feature-graph-seed"]', '[data-shot="feature-graph-picture"]'] });
    },
  },
  {
    name: 'environment-incident',
    description:
      'Run header of an environment incident: not counted, the reason, the rule that decided and the action to clear it',
    tags: ['docs'],
    out: 'docs',
    route: `/test-runs/${DEMO_RUNS.checkoutIncident}`,
    viewport: { width: 1280, height: 900 },
    async run({ page, shoot, settle }) {
      await page
        .locator('[data-shot="run-incident"]')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot(undefined, { of: '[data-shot="run-header"]', pad: 12 });
    },
  },
  {
    name: 'execution-locators',
    description: 'Execution Locators tab: every locator the test used, in order, with how many tests share each chain',
    tags: ['docs'],
    out: 'docs',
    route: `/test-run-cases/${DEMO_EXECUTIONS.creditCardPassing}`,
    viewport: { width: 1280, height: 1400 },
    async run({ page, shoot, settle, openTab }) {
      await openTab('Locators');
      await page
        .locator('[data-shot="execution-locators"] ol')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot(undefined, { of: '[data-shot="evidence-card"]', pad: 12 });
    },
  },
  {
    name: 'permission-grid',
    description:
      'Settings → Permissions: groups above users against every project, a role in each cell, the focused cell’s row and column highlighted',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/permissions',
    viewport: { width: 1440, height: 900 },
    async run({ page, shoot, settle }) {
      // Jordan holds Maintainer on API Integration through the QA group: a faint, inherited role.
      const cell = page.getByRole('button', { name: 'Jordan (QA engineer) — API Integration', exact: true });
      await cell.waitFor({ timeout: 15000 });
      await settle();
      // The crosshair follows focus as well as the pointer. Focus survives the
      // capture's re-layout, where a stationary pointer would land on another cell.
      await cell.focus();
      await shoot(undefined, { of: '[data-shot="permission-grid"]', pad: 12 });
    },
  },
  {
    name: 'integrations-settings',
    description: 'Settings → Integrations: the Jira card with a connected system and a test button',
    tags: ['docs'],
    out: 'docs',
    // The scene connection reads as a checked Jira Cloud site; its real base URL is a dead port.
    prepare: prepareJiraSceneConnection,
    route: '/settings',
    viewport: { width: 1280, height: 1098 },
    of: '[data-shot="integrations-settings"]',
    pad: 12,
    async run({ page, goto, shoot, settle }) {
      await page.route('**/api/integrations/connections', async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const list = await (await route.fetch()).json();
        await route.fulfill({
          json: {
            ...list,
            connections: list.connections.map((c) =>
              c.id === jiraSceneConnectionId
                ? {
                    ...c,
                    baseUrl: 'https://acme.atlassian.net',
                    config: { flavor: 'cloud' },
                    status: 'ok',
                    lastCheckedAt: new Date().toISOString(),
                    credentialValues: { email: 'piwi-bot@acme.example' },
                  }
                : c,
            ),
          },
        });
      });
      // A client-side navigation, so the route above answers the page's fetch, not the server render.
      await goto('/settings');
      await page.locator('a[href="/settings/integrations"]').first().click();
      await page.locator('[data-shot="integrations-settings"]').waitFor({ timeout: 20000 });
      await page.getByText('acme.atlassian.net').first().waitFor({ timeout: 20000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'integrations-webhook-actions',
    description:
      'Settings → Integrations: Sync now on the Jira card, Disable webhook on a connection whose webhook is on, its confirmation and the sync toast',
    tags: ['desktop'],
    // The scene connection points at a dead port, so the sync reads nothing and says so.
    async prepare(ctx) {
      await prepareJiraSceneConnection(ctx);
      await ctx.request.post(`${ctx.base}/api/integrations/connections/${jiraSceneConnectionId}/webhook-token`);
    },
    route: '/settings/integrations',
    viewport: { width: 1280, height: 1000 },
    async run({ page, settle, shoot }) {
      const disable = page.getByRole('button', { name: 'Disable webhook' }).first();
      await disable.waitFor({ timeout: 60_000 });
      await settle();
      await shoot('card', { of: '[data-shot="integrations-settings"]', pad: 12 });
      await disable.click();
      await page.getByRole('dialog', { name: 'Disable the webhook' }).waitFor();
      await settle();
      await shoot('confirm');
      await page.getByRole('button', { name: 'Cancel' }).click();
      await page.getByRole('button', { name: 'Sync now' }).first().click();
      await page.getByText('Statuses synced').first().waitFor({ timeout: 30_000 });
      await settle();
      await shoot('toast');
    },
  },
  {
    name: 'jira-connect-form',
    description:
      'Settings → Integrations: the Jira connect form with a pasted board URL, scoped-token steps and a sign-in check',
    tags: ['docs'],
    out: 'docs',
    // The check endpoint would call the typed site, so the scene answers it with a
    // canned Cloud site and sign-in; no Atlassian host is contacted.
    route: '/settings/integrations',
    viewport: { width: 1280, height: 1700 },
    async run({ page, shoot, settle }) {
      await page.route('**/api/integrations/connections/check', async (route) => {
        const body = route.request().postDataJSON();
        const result = {
          baseUrl: body.baseUrl,
          site: {
            ok: true,
            reachable: true,
            deploymentType: 'Cloud',
            title: 'Jira',
            reportedUrl: null,
            cloudId: '8f1c2b7e-4d3a-4b6f-9a51-2c0e7d9b3f10',
          },
        };
        if (body.credentials?.apiToken) {
          result.auth = { ok: true, account: { id: 'acct-1', displayName: 'Piwi Bot' }, tokenKind: 'scoped' };
          result.projects = { ok: true, count: 3, keys: ['CHK', 'PAY', 'WEB'], hint: null };
        }
        await route.fulfill({ json: result });
      });
      await page.getByRole('button', { name: 'Connect Jira' }).first().click();
      const form = page.locator('[data-shot="jira-connection-form"]');
      await form.waitFor();
      await page.getByTestId('jira-site').fill('https://your-team.atlassian.net/jira/software/projects/CHK/boards/1');
      await page.getByTestId('jira-site-check').waitFor();
      await form.getByText('Scoped token', { exact: true }).click();
      await form.getByLabel('Account email').fill('piwi-bot@example.com');
      await form.getByLabel('API token', { exact: true }).fill('screenshot-token');
      await form.getByRole('button', { name: 'Check sign-in' }).click();
      await page.getByTestId('jira-credential-check').waitFor();
      await settle();
      await shoot(undefined, { of: '[data-shot="jira-connection-form"]', pad: 12 });
    },
  },
  {
    name: 'zephyr-integrations-card',
    description:
      'Settings → Integrations: the Zephyr Scale Cloud card with a verified connection on the Europe region, beside the Jira card',
    route: '/settings/integrations',
    viewport: { width: 1280, height: 1100 },
    colorScheme: 'light',
    async run({ page, goto, shoot, settle }) {
      // The scene answers the connection list with a canned Zephyr connection; no Zephyr host is contacted.
      await page.route('**/api/integrations/connections', async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const list = await (await route.fetch()).json();
        await route.fulfill({
          json: {
            ...list,
            connections: [
              ...list.connections,
              {
                id: 9001,
                provider: 'zephyr-scale',
                name: 'Zephyr Scale Cloud (Europe)',
                baseUrl: 'https://eu.api.zephyrscale.smartbear.com/v2',
                config: { region: 'eu' },
                status: 'ok',
                lastCheckedAt: new Date().toISOString(),
                lastError: null,
                managedBy: 'db',
                hasCredentials: true,
                credentialId: null,
                credentialName: null,
                credentialValues: {},
                hasWebhookToken: false,
                createdAt: null,
                updatedAt: null,
              },
            ],
          },
        });
      });
      await page.route('**/api/integrations/connections/9001/**', (route) => route.fulfill({ json: { events: [] } }));
      // A client-side navigation, so the route above answers the page's fetch, not the server render.
      await goto('/settings');
      await page.locator('a[href="/settings/integrations"]').first().click();
      const card = page.locator('[data-shot="integration-zephyr-scale"]');
      await card.getByText('Zephyr Scale Cloud (Europe)').waitFor({ timeout: 20000 });
      await settle();
      await shoot(undefined, { of: '[data-shot="integration-zephyr-scale"]', pad: 12 });
    },
  },
  {
    name: 'zephyr-connect-form',
    description:
      'Settings → Integrations: the Zephyr Scale Cloud connect form with a region chosen, a token pasted and a passed check',
    route: '/settings/integrations',
    viewport: { width: 1280, height: 1100 },
    colorScheme: 'light',
    async run({ page, shoot, settle }) {
      await page.route('**/api/integrations/connections/check', async (route) => {
        const body = route.request().postDataJSON();
        await route.fulfill({
          json: {
            baseUrl: 'https://eu.api.zephyrscale.smartbear.com/v2',
            site: {
              ok: true,
              reachable: true,
              deploymentType: null,
              title: 'Europe',
              reportedUrl: null,
              cloudId: null,
            },
            auth: {
              ok: true,
              account: { id: `zephyr-scale:${body.region}`, displayName: 'Zephyr Scale Cloud (Europe)' },
            },
            projects: { ok: true, count: 3, keys: ['CHK', 'PAY', 'WEB'], hint: null },
          },
        });
      });
      await page.getByRole('button', { name: 'Connect Zephyr Scale Cloud' }).click();
      const form = page.locator('[data-shot="zephyr-scale-connection-form"]');
      await form.waitFor();
      await form.getByTestId('region').click();
      await page.getByRole('option', { name: 'Europe' }).click();
      await form.getByTestId('credential-apiToken').fill('screenshot-token');
      await form.getByRole('button', { name: 'Check', exact: true }).click();
      await page.getByTestId('region-check').waitFor();
      await settle();
      await shoot(undefined, { of: '[data-shot="zephyr-scale-connection-form"]', pad: 12 });
    },
  },
  {
    name: 'zephyr-binding-form',
    mode: 'demo',
    description:
      'Project settings → Test management: the checkout project bound to a Zephyr Scale project with dry run on and the case key read from tags',
    route: '/projects/1?tab=settings&section=test-management',
    viewport: { width: 1280, height: 1400 },
    colorScheme: 'light',
    async run({ page, shoot, settle }) {
      await page.evaluate(() =>
        localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() })),
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      const form = page.locator('[data-shot="project-test-management-binding"]');
      await form.getByTestId('test-management-dry-run').waitFor({ timeout: 90_000 });
      await settle();
      await shoot(undefined, { of: '[data-shot="project-test-management-binding"]', pad: 12 });
    },
  },
  {
    name: 'zephyr-mapping-summary',
    mode: 'demo',
    description:
      'Project settings → Test management: how the last run’s tests map onto the case catalog (tests with a key, tests with none, a key the catalog does not hold) and the catalog with its Refresh button',
    route: '/projects/1?tab=settings&section=test-management',
    viewport: { width: 1280, height: 1400 },
    colorScheme: 'light',
    async run({ page, shoot, settle }) {
      await page.evaluate(() =>
        localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() })),
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      const summary = page.locator('[data-shot="test-management-summary"]');
      await summary.getByTestId('test-management-mapped').waitFor({ timeout: 90_000 });
      await summary.getByTestId('test-management-unknown').waitFor();
      await settle();
      await shoot(undefined, { of: '[data-shot="test-management-summary"]', pad: 12 });
    },
  },
  {
    name: 'zephyr-case-hover-card',
    mode: 'demo',
    description:
      'A test case page: hovering a case key tag opens a card with the name and status of the Zephyr Scale case behind it',
    route: '/projects/1',
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
    async run({ page, goto, shoot, settle }) {
      await page.evaluate(() =>
        localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() })),
      );
      const caseId = await page.evaluate(async () => {
        const res = await fetch('/demo/api/projects/1/test-cases?tags=SHOP-T123&maxAgeDays=0');
        const body = await res.json();
        return body.items?.[0]?.id ?? null;
      });
      if (caseId === null) throw new Error('No demo test carries the tag SHOP-T123');
      await goto(`/test-cases/${caseId}`);
      const tag = page.getByText('@SHOP-T123', { exact: true }).first();
      await tag.waitFor({ timeout: 90_000 });
      await tag.hover();
      const card = page.getByTestId('test-case-key-card');
      await card.getByTestId('test-case-key-name').waitFor({ timeout: 30_000 });
      await settle();
      await shoot(undefined, { of: '[data-testid="test-case-key-card"]', pad: 24 });
    },
  },
  {
    name: 'create-issue-modal',
    description: 'Create issue modal on a cluster: title, fields, include toggles and the fix-plan preview',
    tags: ['docs'],
    out: 'docs',
    // A db-managed Jira connection makes the entry points appear; its base URL
    // points at a dead local port so the dedupe search fails fast (no real Jira).
    prepare: prepareJiraSceneConnection,
    // An open cluster no scene links an issue to, so its Issue line keeps Create issue.
    // The draft is answered as for a project bound to CHK / Bug whose required
    // fields have defaults; the pickers and the create screen come from routeJiraScreen.
    route: `/failure-clusters/${DEMO_CLUSTERS['mobile-goto-timeout']}`,
    viewport: { width: 1280, height: 1100 },
    async run({ page, shoot, settle }) {
      await routeJiraScreen(page);
      await page.route('**/api/integrations/connections/*/projects/*/issue-types/*/fields', (route) =>
        route.fulfill({ json: { fields: JIRA_SCREEN_FIELDS.filter((field) => field.id !== 'customfield_10001') } }),
      );
      await page.route('**/api/integrations/issue-draft*', async (route) => {
        const draft = await (await route.fetch()).json();
        await route.fulfill({
          json: {
            ...draft,
            connectionId: jiraSceneConnectionId,
            projectKey: 'CHK',
            issueType: '10004',
            projectBound: true,
            fieldValues: { ...JIRA_FIELD_DEFAULTS, customfield_10080: { value: { id: '10401' }, label: 'Staging' } },
          },
        });
      });
      await page.locator('[data-shot="issue-line-create"]').first().click();
      await page.getByRole('dialog').waitFor();
      // The preview renders once the draft resolves.
      await page
        .getByText('What happened')
        .first()
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await shoot(undefined, { of: '[role="dialog"]', pad: 0 });
    },
  },
  ...[
    { suffix: '', viewport: { width: 1280, height: 1100 } },
    { suffix: '-phone', viewport: { width: 390, height: 844 } },
  ].flatMap(({ suffix, viewport }) => [
    {
      name: `run-create-issue${suffix}`,
      description: "Create issue on a run's header: the modal with its Comment field and the run's body in the preview",
      prepare: prepareJiraSceneConnection,
      route: `/test-runs/${DEMO_RUNS.dashboardCoverageRestart}`,
      viewport,
      async run({ page, shoot, settle }) {
        await routeJiraScreen(page);
        await page.route('**/api/integrations/connections/*/projects/*/issue-types/*/fields', (route) =>
          route.fulfill({ json: { fields: JIRA_SCREEN_FIELDS.filter((field) => field.id !== 'customfield_10001') } }),
        );
        await page.route('**/api/integrations/issue-draft*', async (route) => {
          const draft = await (await route.fetch()).json();
          await route.fulfill({
            json: {
              ...draft,
              connectionId: jiraSceneConnectionId,
              projectKey: 'CHK',
              issueType: '10004',
              projectBound: true,
              fieldValues: { ...JIRA_FIELD_DEFAULTS, customfield_10080: { value: { id: '10401' }, label: 'Staging' } },
            },
          });
        });
        await page.locator('[data-tour="run-create-issue"]').click();
        await page.getByRole('dialog').waitFor();
        await page
          .getByRole('dialog')
          .getByLabel('Comment')
          .fill('The coupon is accepted twice when the page reloads during checkout.');
        await settle();
        await shoot(undefined, suffix ? {} : { of: '[role="dialog"]', pad: 0 });
      },
    },
    {
      name: `retry-command-options${suffix}`,
      description: "Copy retry command's menu on a red run: how the tests are named and the run options",
      route: `/test-runs/${DEMO_RUNS.dashboardCoverageRestart}`,
      viewport,
      async run({ page, shoot, settle }) {
        await page.locator('[data-tour="run-retry-command"]').click();
        await page.locator('[data-shot="retry-command-options"]').waitFor();
        await settle();
        await shoot();
      },
    },
  ]),
  {
    name: 'cluster-issue-line',
    description:
      "Cluster situation block: the latest failure's headline as the heading, the cluster's name under it, and the Issue line naming the cluster's Jira issue and its status",
    tags: ['docs'],
    out: 'docs',
    // Pin a Jira issue to the cluster so its key shows on the Issue line.
    async prepare({ base, request }) {
      await pinSceneIssue(
        { base, request },
        { clusterId: DEMO_CLUSTERS['users-table-page-size'], key: 'PROJ-128', title: 'Checkout button is disabled' },
      );
    },
    route: `/failure-clusters/${DEMO_CLUSTERS['users-table-page-size']}`,
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="situation-block"]',
    pad: 12,
  },
  {
    name: 'project-integration-binding',
    description: 'Project → Settings → Issue tracker: the binding form with policies and owner routes',
    tags: ['docs'],
    out: 'docs',
    // A db-managed Jira connection makes the binding form appear; its base URL
    // points at a dead local port so no real Jira is contacted. The binding is
    // answered as bound to CHK / Bug, with its sync policies, a default assignee and an owner route.
    prepare: prepareJiraSceneConnection,
    route: '/projects/2?tab=settings&section=issue-tracker',
    viewport: { width: 1280, height: 2500 },
    of: '[data-shot="project-integration-binding"]',
    pad: 12,
    async run({ page, goto, shoot, settle }) {
      await routeJiraScreen(page);
      await page.route('**/api/projects/2/integrations', async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const binding = await (await route.fetch()).json();
        await route.fulfill({
          json: {
            ...binding,
            connectionId: jiraSceneConnectionId,
            projectKey: 'CHK',
            issueType: '10004',
            labels: ['piwi', 'e2e'],
            defaultAssignee: 'acct-2',
            fieldDefaults: JIRA_FIELD_DEFAULTS,
            policies: {
              ...binding.policies,
              scope: { ...binding.policies.scope, defaultBranch: true },
              commentOnFix: true,
              commentOnRegression: true,
              commentOnNewOccurrences: true,
              resolveOnClose: true,
            },
            ownerRoutes: [
              { owner: '@acme/checkout', projectKey: 'CHK', componentId: '10200', assigneeAccountId: 'acct-1' },
            ],
          },
        });
      });
      await goto('/projects/2?tab=settings&section=issue-tracker');
      await page.locator('[data-shot="project-integration-binding"]').waitFor({ timeout: 20000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'settings-title-prefix',
    description: 'Project → Settings → Issue tracker: the Title prefix field, set to [Piwi] on the binding',
    // The binding is answered as bound to CHK / Bug with the prefix the issues are filed under.
    prepare: prepareJiraSceneConnection,
    route: '/projects/2?tab=settings&section=issue-tracker',
    viewport: { width: 1280, height: 2400 },
    of: '[data-shot="issue-tracker-destination"]',
    pad: 12,
    async run({ page, goto, shoot, settle }) {
      await routeJiraScreen(page);
      await page.route('**/api/projects/2/integrations', async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const binding = await (await route.fetch()).json();
        await route.fulfill({
          json: {
            ...binding,
            connectionId: jiraSceneConnectionId,
            projectKey: 'CHK',
            issueType: '10004',
            labels: ['piwi'],
            fieldDefaults: JIRA_FIELD_DEFAULTS,
            titlePrefix: '[Piwi]',
          },
        });
      });
      await goto('/projects/2?tab=settings&section=issue-tracker');
      await page.locator('[data-shot="project-integration-binding"]').waitFor({ timeout: 20000 });
      await page.getByLabel('Title prefix').waitFor();
      await settle();
      await shoot();
    },
  },
  ...[
    {
      name: 'create-dialog-prefixed',
      of: '[role="dialog"]',
      description: 'Create issue modal: the title carries the prefix',
    },
    {
      name: 'ticket-preview-filed-by',
      of: '[data-shot="issue-preview"]',
      description: 'Create issue modal: the preview ends with the line naming who files the issue',
    },
  ].map(({ name, of, description }) => ({
    name,
    description,
    prepare: prepareJiraSceneConnection,
    route: `/failure-clusters/${DEMO_CLUSTERS['mobile-goto-timeout']}`,
    viewport: { width: 1280, height: 1300 },
    async run({ page, shoot, settle }) {
      await routeJiraScreen(page);
      await page.route('**/api/integrations/connections/*/projects/*/issue-types/*/fields', (route) =>
        route.fulfill({ json: { fields: JIRA_SCREEN_FIELDS.filter((field) => field.id !== 'customfield_10001') } }),
      );
      await page.route('**/api/integrations/issue-draft*', async (route) => {
        const draft = await (await route.fetch()).json();
        const markdown = String(draft.markdown ?? '').replace('Filed from Piwi.', 'Filed by Priya Shah from Piwi.');
        await route.fulfill({
          json: {
            ...draft,
            title: draft.title.startsWith('[Piwi] ') ? draft.title : `[Piwi] ${draft.title}`,
            markdown,
            connectionId: jiraSceneConnectionId,
            projectKey: 'CHK',
            issueType: '10004',
            projectBound: true,
            fieldValues: { ...JIRA_FIELD_DEFAULTS, customfield_10080: { value: { id: '10401' }, label: 'Staging' } },
          },
        });
      });
      await page.locator('[data-shot="issue-line-create"]').first().click();
      await page.getByRole('dialog').waitFor();
      await page
        .getByText('What happened')
        .first()
        .waitFor({ timeout: 15000 })
        .catch(() => {});
      await settle();
      await page.locator('[data-shot="issue-preview"] *').evaluateAll((nodes) => {
        for (const node of nodes) node.scrollTop = node.scrollHeight;
      });
      await settle();
      await shoot(undefined, { of, pad: 0 });
    },
  })),
  {
    name: 'issue-line-filed-by',
    description: 'Cluster situation block: the Issue line names the issue and says who filed it and when',
    prepare: async ({ base, request }) => {
      await pinSceneIssue(
        { base, request },
        { clusterId: DEMO_CLUSTERS['users-table-page-size'], key: 'PROJ-128', title: 'Checkout button is disabled' },
      );
    },
    route: `/failure-clusters/${DEMO_CLUSTERS['users-table-page-size']}`,
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="situation-block"]',
    pad: 12,
    async run({ page, goto, shoot, settle }) {
      await page.route(`**/api/failure-clusters/${DEMO_CLUSTERS['users-table-page-size']}`, async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const cluster = await (await route.fetch()).json();
        if (cluster.knownIssue) {
          cluster.knownIssue.filedBy = 'Priya Shah';
          cluster.knownIssue.automatic = false;
          cluster.knownIssue.linkedAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
        }
        await route.fulfill({ json: cluster });
      });
      // The cluster page is server-rendered on a direct load, which the page cannot answer for:
      // opening it from the app fetches it in the browser.
      await goto('/');
      await page.evaluate(() =>
        window.useNuxtApp().$router.push(`/failure-clusters/${DEMO_CLUSTERS['users-table-page-size']}`),
      );
      await page.locator('[data-testid="issue-line-filed-by"]').waitFor({ timeout: 30000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'project-integration-auto-create',
    description:
      'Project → Settings → Issue tracker: automatic creation with two rules, and the preview of what they file',
    tags: ['docs'],
    out: 'docs',
    // The binding is answered as bound to CHK / Bug with automatic creation on;
    // the preview runs for real against the seeded clusters of project 2.
    prepare: prepareJiraSceneConnection,
    route: '/projects/2?tab=settings&section=issue-tracker',
    viewport: { width: 1280, height: 1600 },
    async run({ page, goto, shoot, settle }) {
      await routeJiraScreen(page);
      await page.route('**/api/projects/2/integrations', async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const binding = await (await route.fetch()).json();
        await route.fulfill({
          json: {
            ...binding,
            connectionId: jiraSceneConnectionId,
            projectKey: 'CHK',
            issueType: '10004',
            autoCreate: {
              enabled: true,
              rules: [
                {
                  branches: ['release/*'],
                  defaultBranch: false,
                  environments: [],
                  tags: [],
                  minOccurrences: 1,
                  minRuns: 1,
                  minDays: 0,
                  labels: ['release-blocker'],
                },
                {
                  branches: [],
                  defaultBranch: true,
                  environments: ['staging'],
                  tags: [],
                  minOccurrences: 3,
                  minRuns: 2,
                  minDays: 1,
                  labels: [],
                },
              ],
              skipFlaky: true,
              dailyCap: 5,
              routeUnmatchedToDefault: false,
            },
          },
        });
      });
      await goto('/projects/2?tab=settings&section=issue-tracker');
      const block = page.locator('[data-shot="binding-auto-create"]');
      await block.waitFor({ timeout: 20000 });
      await block.getByRole('button', { name: 'Preview' }).click();
      await block.getByText(/issues filed automatically in the last 24 hours/).waitFor({ timeout: 15000 });
      await settle();
      await shoot(undefined, { of: '[data-shot="binding-auto-create"]', pad: 12 });
    },
  },
  {
    name: 'create-issue-required-fields',
    description: 'Create issue modal asking for the fields Jira requires, one filled from the project default',
    tags: ['docs'],
    out: 'docs',
    // The draft is answered as for a project bound to CHK / Bug with a Severity
    // default; the pickers and the create screen come from routeJiraScreen.
    prepare: prepareJiraSceneConnection,
    route: `/failure-clusters/${DEMO_CLUSTERS['mobile-goto-timeout']}`,
    viewport: { width: 1280, height: 1100 },
    async run({ page, shoot, settle }) {
      await routeJiraScreen(page);
      await page.route('**/api/integrations/issue-draft*', async (route) => {
        const draft = await (await route.fetch()).json();
        await route.fulfill({
          json: {
            ...draft,
            connectionId: jiraSceneConnectionId,
            projectKey: 'CHK',
            issueType: '10004',
            projectBound: true,
            fieldValues: JIRA_FIELD_DEFAULTS,
          },
        });
      });
      await page.locator('[data-shot="issue-line-create"]').first().click();
      const dialog = page.getByRole('dialog');
      await dialog.locator('[data-shot="create-issue-fields"]').waitFor({ timeout: 15000 });
      await dialog.getByTestId('create-issue-missing').waitFor();
      await settle();
      await shoot(undefined, { of: '[role="dialog"]', pad: 0 });
    },
  },
  {
    name: 'create-issue-added-field',
    description: 'Create issue modal with a Parent added on demand, its issue search open',
    tags: ['desktop'],
    prepare: prepareJiraSceneConnection,
    route: `/failure-clusters/${DEMO_CLUSTERS['mobile-goto-timeout']}`,
    viewport: { width: 1280, height: 1100 },
    async run({ page, shoot, settle }) {
      await routeJiraScreen(page);
      await page.route('**/api/integrations/issue-draft*', async (route) => {
        const draft = await (await route.fetch()).json();
        await route.fulfill({
          json: {
            ...draft,
            connectionId: jiraSceneConnectionId,
            projectKey: 'CHK',
            issueType: '10004',
            fieldValues: JIRA_FIELD_DEFAULTS,
          },
        });
      });
      await page.locator('[data-shot="issue-line-create"]').first().click();
      const dialog = page.getByRole('dialog');
      await dialog.locator('[data-shot="create-issue-fields"]').waitFor({ timeout: 15000 });
      await dialog.getByText('Unassigned').click();
      await page.getByRole('option', { name: 'Dana Reyes' }).click();
      await dialog.getByText('Add a field').click();
      await page.getByRole('option', { name: 'Parent', exact: true }).click();
      const parent = dialog.locator('[data-shot="create-issue-added-fields"] [data-field-id="parent"]');
      await parent.getByText('Search an issue').click();
      await page.keyboard.type('checkout');
      await page.getByRole('option', { name: 'CHK-12 — Checkout reliability' }).waitFor();
      await settle();
      await shoot(undefined, { of: '[role="dialog"]', pad: 0 });
    },
  },
  {
    name: 'binding-jira-fields',
    description:
      "Project → Settings → Issue tracker: the Jira fields the issue type requires, with the project's defaults",
    // The binding is answered as bound to CHK / Bug with a Severity and a
    // component default; the pickers and the create screen come from routeJiraScreen.
    prepare: prepareJiraSceneConnection,
    route: '/projects/2?tab=settings&section=issue-tracker',
    viewport: { width: 1280, height: 1600 },
    async run({ page, goto, shoot }) {
      await routeJiraScreen(page);
      await page.route('**/api/projects/2/integrations', async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const binding = await (await route.fetch()).json();
        await route.fulfill({
          json: {
            ...binding,
            connectionId: jiraSceneConnectionId,
            projectKey: 'CHK',
            issueType: '10004',
            fieldDefaults: JIRA_FIELD_DEFAULTS,
          },
        });
      });
      await goto('/projects/2?tab=settings&section=issue-tracker');
      await page.locator('[data-shot="binding-jira-fields"] [data-field-id="customfield_10001"]').waitFor();
      await shoot(undefined, { of: '[data-shot="binding-jira-fields"]', pad: 12 });
    },
  },
  {
    name: 'binding-transition-fields',
    description:
      "Project → Settings → Issue tracker: the fix and reopen transitions checked against the project's issues, with the resolution the fix transition requires",
    // The binding is answered as bound to CHK / Bug with both transitions set;
    // the transitions of an open and a done sample issue are canned, so no Jira
    // is contacted.
    prepare: prepareJiraSceneConnection,
    route: '/projects/2?tab=settings&section=issue-tracker',
    viewport: { width: 1280, height: 1800 },
    async run({ page, goto, shoot }) {
      await routeJiraScreen(page);
      await page.route('**/api/integrations/connections/*/projects/*/transitions*', (route) => {
        const done = new URL(route.request().url()).searchParams.get('from') === 'done';
        route.fulfill({ json: done ? JIRA_DONE_SAMPLE : JIRA_OPEN_SAMPLE });
      });
      await page.route('**/api/projects/2/integrations', async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const binding = await (await route.fetch()).json();
        await route.fulfill({
          json: {
            ...binding,
            connectionId: jiraSceneConnectionId,
            projectKey: 'CHK',
            issueType: '10004',
            policies: {
              ...binding.policies,
              commentOnFix: true,
              transitionOnFix: true,
              fixTransitionId: 'Done',
              fixTransitionFields: { resolution: { value: { id: '1' }, label: 'Fixed' } },
              commentOnRegression: true,
              reopenTransitionId: 'To Do',
              reopenTransitionFields: {},
            },
          },
        });
      });
      await goto('/projects/2?tab=settings&section=issue-tracker');
      await page.locator('[data-shot="transition-fields-open"] [data-field-id="resolution"]').waitFor();
      await page.locator('[data-shot="transition-fields-done"] [data-testid="transition-check"]').waitFor();
      await shoot(undefined, { of: '[data-shot="binding-sync-policies"]', pad: 12 });
    },
  },
  {
    name: 'locator-healing',
    description: 'Locator fix: ranked replacements and a recommended fix, in the side panel of More ways to fix',
    tags: ['docs'],
    out: 'docs',
    // `buttonStrictMode` is a strict-mode locator-resolution failure with pre-captured
    // alternatives; its Locator fix section opens in the side panel with the
    // healing panel in full.
    route: `/test-run-cases/${DEMO_EXECUTIONS.buttonStrictMode}`,
    viewport: { width: 1280, height: 1300 },
    of: '[data-shot="alternative-locators"]',
    pad: 12,
    async run({ page, shoot, settle }) {
      await openFixSection(page, 'locator-fix');
      await page.locator('[data-shot="alternative-locators"]').waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'next-step-change',
    description: 'The Next line of a locator step: the call site, the edit it copies as a diff, its source and button',
    tags: ['docs'],
    out: 'docs',
    // Cluster 2's latest occurrence has a locator edit captured from the last
    // passing run, so its step replaces the locator and copies an apply command.
    route: `/failure-clusters/${DEMO_CLUSTERS['checkout-email-renamed']}`,
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="next-step"]',
    pad: 12,
  },
  {
    name: 'gather-evidence',
    description: 'Failing execution: the situation block and the evidence card on one screen',
    tags: ['docs'],
    out: 'docs',
    // The latest Pay timeout carries an attachment, a trace and a visual diff, so the
    // evidence cards are populated rather than empty. The height takes in the
    // failing step's page views at the foot of the steps table.
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1560, height: 1800 },
  },
  {
    name: 'evidence-card',
    description: 'Failing execution: the evidence card alone, its tabs over the captured evidence',
    tags: ['docs'],
    out: 'docs',
    // The latest Pay timeout carries an attachment, a trace and a visual diff, so the
    // evidence tabs are populated rather than empty.
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 1760 },
    of: '[data-shot="evidence-card"]',
    pad: 12,
    deviceScaleFactor: 2,
    outputWidth: 1376,
  },
  visualDiffBlinkScene(1280, ''),
  visualDiffBlinkScene(390, '-narrow'),
  {
    name: 'evidence-output',
    description: 'Failing execution: the Output tab of its evidence, what the test wrote to stderr',
    // The Pay timeout's test wrote Node's deprecation warning to stderr.
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}?evidence=output`,
    viewport: { width: 1280, height: 1200 },
    of: '[data-shot="evidence-card"]',
    pad: 12,
  },
  {
    name: 'run-timeline',
    description: 'Per-worker run timeline: hook sections over each test, wasted waits switched on (dark)',
    tags: ['docs'],
    out: 'docs',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}?tab=timeline`,
    viewport: { width: 1600, height: 1000 },
    of: '[data-shot="run-timeline"]',
    pad: 12,
    colorScheme: 'dark',
    async run({ page, shoot, settle }) {
      await page.getByRole('switch', { name: 'Show waits' }).click();
      await settle();
      await shoot();
    },
  },
  {
    name: 'run-phases',
    description: 'Run timeline: the Run row above the workers, its global setup and the steps named in it',
    tags: ['docs'],
    out: 'docs',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}?tab=timeline`,
    viewport: { width: 1280, height: 1000 },
    of: '[data-shot="run-timeline"]',
    pad: 12,
    async run({ page, shoot, settle }) {
      await page.locator('[data-timeline-phase][data-phase="setup"]').waitFor({ timeout: 30_000 });
      await settle();
      await shoot();
    },
  },
  runPhasesScene(1280, 'light', '-sharded'),
  runPhasesScene(1280, 'dark', '-sharded-dark'),
  runPhasesScene(390, 'light', '-sharded-phone'),
  runTimelineLeaksScene('light', ''),
  runTimelineLeaksScene('dark', '-dark'),
  videoMarksScene(1280, 'light', ''),
  videoMarksScene(375, 'light', '-phone'),
  videoMarksScene(1280, 'dark', '-dark'),
  videoFitScene(1440, 900, ''),
  videoFitScene(375, 812, '-phone'),
  videoFitScene(1280, 720, '-laptop'),
  videoFitScene(375, 667, '-phone-short'),
  videoMaximizeScene(1280, 800, ''),
  videoMaximizeScene(375, 667, '-phone'),
  pausedTestScene(1280, 'light', ''),
  pausedTestScene(1280, 'dark', '-dark'),
  pausedTestScene(390, 'light', '-phone'),
  pausedTestScene(390, 'dark', '-phone-dark'),
  timelineResourcesScene(1280, 'light', ''),
  timelineResourcesScene(1280, 'dark', '-dark'),
  timelineResourcesScene(390, 'light', '-phone'),
  {
    name: 'run-timeline-retries',
    description:
      'A run whose failed tests were retried: the timeline at rest, with the passing retry hovered, with the first attempt of the test that failed every attempt hovered, then at phone width',
    route: '/projects',
    viewport: { width: 1280, height: 700 },
    of: '[data-shot="run-timeline"]',
    pad: 12,
    async prepare({ request, base }) {
      this.runId = await reportRetriedRun(request, base);
    },
    async run({ page, goto, settle, shoot }) {
      await goto(`/test-runs/${this.runId}?tab=timeline`);
      const bars = page.locator('[data-shot="run-timeline"] [data-timeline-test]');
      await bars.first().waitFor({ timeout: 60000 });
      await settle();
      await shoot();
      // The tooltip is fixed to the viewport and hangs below the timeline's box,
      // so a hovered capture clips to the two together.
      const shootWithTooltip = async (label) => {
        const boxes = [
          await page.locator('[data-shot="run-timeline"]').boundingBox(),
          await page.getByTestId('timeline-tooltip').boundingBox(),
        ];
        const viewport = page.viewportSize();
        const x = Math.max(0, Math.min(...boxes.map((b) => b.x)) - 12);
        const y = Math.max(0, Math.min(...boxes.map((b) => b.y)) - 12);
        const right = Math.min(viewport.width, Math.max(...boxes.map((b) => b.x + b.width)) + 12);
        const bottom = Math.min(viewport.height, Math.max(...boxes.map((b) => b.y + b.height)) + 12);
        await shoot(label, { of: false, clip: { x, y, width: right - x, height: bottom - y } });
      };
      const hoverBar = async (title, attempt) => {
        const box = await page
          .locator(`[data-shot="run-timeline"] [data-timeline-test][data-title="${title}"][data-attempt="${attempt}"]`)
          .first()
          .boundingBox();
        await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
        await page.getByTestId('timeline-tooltip-attempts').waitFor();
      };
      await hoverBar('applies a discount code', 2);
      await shootWithTooltip('passing-retry');
      await hoverBar('pays with a saved card', 1);
      await shootWithTooltip('failed-attempt');
      await page.mouse.move(0, 0);
      await page.setViewportSize({ width: 390, height: 700 });
      await settle();
      await hoverBar('pays with a saved card', 3);
      await shootWithTooltip('narrow');
      await page.mouse.move(0, 0);
    },
    outputs: [
      'run-timeline-retries.png',
      'run-timeline-retries-passing-retry.png',
      'run-timeline-retries-failed-attempt.png',
      'run-timeline-retries-narrow.png',
    ],
  },
  {
    name: 'run-timeline-resources',
    description:
      "The leaky run's workers timeline with the CPU, memory and open-pages tracks above the rows, each in its color: hovered, each track's value beside the line, with memory turned off, with each worker's open pages and each test's CPU under its row, then at phone width",
    tags: ['docs'],
    out: 'docs',
    // Web Dashboard's newest run is the seed's leaky one: its pages pile up test after test.
    route: `/test-runs/${DEMO_RUNS.dashboardLeaks}?tab=timeline`,
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="run-timeline"]',
    pad: 12,
    async run({ page, shoot, settle }) {
      const band = page.getByTestId('timeline-resource-band').first();
      await band.waitFor({ timeout: 60000 });
      await settle();
      const box = await band.boundingBox();
      await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.5);
      await page.getByTestId('resource-cursor').waitFor();
      await shoot('hover');
      await page.mouse.move(0, 0);
      // The menu's two groups name some items alike: the tracks above the rows come first.
      const menuItem = (name, group) => page.getByRole('menuitemcheckbox', { name, exact: true })[group]();
      const choose = async (name, group) => {
        await page.getByTestId('timeline-resources-menu').click();
        await menuItem(name, group).click();
        await page.keyboard.press('Escape');
        await page.mouse.move(0, 0);
        await settle();
      };
      await choose('Memory', 'first');
      await shoot('toggled');
      // Back on, so the next visit starts from every track shown.
      await choose('Memory', 'first');
      await choose('Open pages', 'last');
      await shoot('worker-pages');
      await choose('CPU', 'last');
      await shoot('worker-cpu');
      await choose('Nothing', 'last');
      await page.setViewportSize({ width: 390, height: 900 });
      await settle();
      await shoot('narrow');
    },
    outputs: ['run-timeline-resources-hover.png'],
  },
  {
    name: 'live-run-lists',
    description:
      "A run still going, as Home's Recent activity and the project's runs list show it: the count bar and '16 of 40 · 4 failed', the row moving on in place as results come in, at 1280 px and at phone width",
    route: '/projects',
    viewport: { width: 1280, height: 900 },
    pad: 8,
    outputs: [
      'live-run-lists-home.png',
      'live-run-lists-home-narrow.png',
      'live-run-lists-project.png',
      'live-run-lists-project-narrow.png',
    ],
    async prepare({ request, base }) {
      await reportLiveListsRun(request, base);
    },
    async run({ page, base, goto, shoot, settle }) {
      /** Wait until the page's running row says `text`, with no reload: the tally came over the stream. */
      const says = (of, text) =>
        page.locator(`${of} [data-live-progress]`).filter({ hasText: text }).first().waitFor({ timeout: 30_000 });
      for (const [route, of, label] of [
        ['/', '[data-shot="recent-activity"]', 'home'],
        [null, '[data-shot="runs-table"]', 'project'],
      ]) {
        await page.setViewportSize({ width: 1280, height: 900 });
        if (route) await goto(route);
        else {
          const projects = await (await page.request.get(`${base}/api/projects`)).json();
          const project = projects.items.find((p) => p.name === LIVE_LISTS_PROJECT);
          await goto(`/projects/${project.id}`);
        }
        const run = await liveListsRun;
        await says(of, `${run.reported} of ${LIVE_LISTS_TOTAL}`);
        // Four more results come in while the page is open: the row moves on by itself.
        await streamLiveListsResults(page.request, base, 4);
        await says(of, `${run.reported} of ${LIVE_LISTS_TOTAL}`);
        await page.mouse.move(0, 0);
        await settle();
        await shoot(label, { of });
        await page.setViewportSize({ width: 390, height: 900 });
        await settle();
        await shoot(`${label}-narrow`, { of });
      }
    },
  },
  {
    name: 'run-timeline-resources-live',
    description:
      "A run still going: the CPU, memory and open-pages tracks drawn as the reporter sends them, with each worker's open pages under its row, then each running test's worker values on the Tests tab, at 1280 px and at phone width",
    route: '/projects',
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="run-timeline"]',
    pad: 12,
    async prepare({ request, base }) {
      this.runId = await reportLiveRunWithResources(request, base);
    },
    async run({ page, goto, shoot, settle }) {
      await goto(`/test-runs/${this.runId}?tab=timeline`);
      await page.getByTestId('timeline-resource-band').first().waitFor({ timeout: 60000 });
      await page.getByTestId('timeline-resources-menu').click();
      await page.getByRole('menuitemcheckbox', { name: 'Open pages', exact: true }).last().click();
      await page.keyboard.press('Escape');
      await page.mouse.move(0, 0);
      await settle();
      await shoot();
      await page.setViewportSize({ width: 390, height: 900 });
      await settle();
      await shoot('narrow');
      // Back to no strip, so the next visit starts as the timeline does by default.
      await page.getByTestId('timeline-resources-menu').click();
      await page.getByRole('menuitemcheckbox', { name: 'Nothing', exact: true }).click();
      // The Tests tab: each running test shows what its worker uses right now.
      const list = '[data-shot="failure-clusters"]';
      for (const [width, label] of [
        [1280, 'tests'],
        [390, 'tests-narrow'],
      ]) {
        await page.setViewportSize({ width, height: 900 });
        await goto(`/test-runs/${this.runId}?tab=tests`);
        await page.getByTestId('live-worker-resources').first().waitFor({ timeout: 60000 });
        // A wide list follows the live run to its newest rows; on a phone the
        // page scrolls instead, so the newest rows are put first there.
        const newestFirst = width < 640;
        if (newestFirst) await page.getByRole('button', { name: 'Sorted ascending' }).click();
        await settle();
        await shoot(label, { of: list });
        if (newestFirst) await page.getByRole('button', { name: 'Sorted descending' }).click();
      }
    },
    outputs: [
      'run-timeline-resources-live.png',
      'run-timeline-resources-live-narrow.png',
      'run-timeline-resources-live-tests.png',
      'run-timeline-resources-live-tests-narrow.png',
    ],
  },
  {
    name: 'run-timeline-lanes',
    description:
      'A sharded run still going, two of its three shards started: its Timeline as lanes by shard, each running test a bar to now over the pale bar of its usual time, the stuck one amber, then its Tests tab searched for is:stuck, at 1280 px and at phone width',
    route: '/projects',
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="run-timeline"]',
    pad: 12,
    async prepare({ request, base }) {
      this.live = await reportLiveShardedRun(request, base);
    },
    async run({ page, base, goto, shoot, settle }) {
      const { runId, tokens } = this.live;
      // Each shard's heartbeat, so the run stays live through the captures.
      const beat = () =>
        Promise.all(
          tokens.map((streamToken) =>
            page.request.post(`${base}/api/test-runs/${runId}/heartbeat`, { data: { streamToken } }).catch(() => {}),
          ),
        );
      await beat();
      const heartbeat = setInterval(beat, 20_000);
      try {
        await goto(`/test-runs/${runId}?tab=timeline`);
        // The server checks its live runs for stuck tests every 15 seconds.
        await page.locator('[data-timeline-running][data-stuck]').first().waitFor({ timeout: 60_000 });
        await page.locator('[data-timeline-ghost]').first().waitFor({ timeout: 30_000 });
        await page.mouse.move(0, 0);
        await settle();
        await shoot();
        await page.setViewportSize({ width: 390, height: 900 });
        await settle();
        await shoot('narrow');
        for (const [width, label] of [
          [1280, 'tests'],
          [390, 'tests-narrow'],
        ]) {
          await page.setViewportSize({ width, height: 900 });
          await goto(`/test-runs/${runId}?tab=tests&search=is%3Astuck`);
          await page.locator('[data-testid="stuck-time"]:visible').first().waitFor({ timeout: 60_000 });
          await settle();
          await shoot(label, { of: '[data-shot="failure-clusters"]' });
        }
      } finally {
        clearInterval(heartbeat);
      }
    },
    outputs: [
      'run-timeline-lanes.png',
      'run-timeline-lanes-narrow.png',
      'run-timeline-lanes-tests.png',
      'run-timeline-lanes-tests-narrow.png',
    ],
  },
  {
    name: 'run-timeline-resources-worker-strip',
    description: "The leaky run's timeline with each test's CPU under its worker's row, one test's strip hovered",
    route: `/test-runs/${DEMO_RUNS.dashboardLeaks}?tab=timeline`,
    viewport: { width: 1280, height: 900 },
    // A whole-page capture: cropping to the timeline hides what is around it,
    // which moves the 10px strip out from under the pointer.
    async run({ page, shoot, settle }) {
      await page.getByTestId('timeline-resource-band').first().waitFor({ timeout: 60000 });
      await page.getByTestId('timeline-resources-menu').click();
      await page.getByRole('menuitemcheckbox', { name: 'CPU', exact: true }).last().click();
      await page.keyboard.press('Escape');
      await settle();
      const strip = page.getByTestId('timeline-worker-strip').nth(1);
      const box = await strip.boundingBox();
      await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2);
      await page.getByTestId('timeline-worker-strip-tooltip').waitFor();
      await shoot();
      // Back to no strip, so the next visit starts as the timeline does by default.
      await page.mouse.move(0, 0);
      await page.getByTestId('timeline-resources-menu').click();
      await page.getByRole('menuitemcheckbox', { name: 'Nothing', exact: true }).click();
    },
  },
  {
    name: 'run-timeline-resources-sharded',
    description:
      "A run sharded over two machines: each shard's CPU, memory and open-pages tracks above its own worker rows, the pointer over the second shard's, each shard's values beside the line",
    // The Web Dashboard run before the leaky one ran as two shards, each with its own resource report.
    route: `/test-runs/${DEMO_RUNS.dashboardCoverageRestart}?tab=timeline`,
    viewport: { width: 1280, height: 1000 },
    of: '[data-shot="run-timeline"]',
    pad: 12,
    async run({ page, shoot, settle }) {
      const band = page.getByTestId('timeline-resource-band').nth(1);
      await band.waitFor({ timeout: 60000 });
      await settle();
      const box = await band.boundingBox();
      await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
      await page.getByTestId('resource-cursor').waitFor();
      await shoot();
    },
  },
  {
    name: 'ai-diagnosis',
    description:
      'Failure cluster page: the AI diagnosis, as the card under the situation block when the next step comes from it, else in the side panel of More ways to fix (dark)',
    tags: ['docs'],
    out: 'docs',
    // Cluster 10 ships a stored diagnosis in the demo seed.
    route: `/failure-clusters/${DEMO_CLUSTERS['users-table-page-size']}`,
    viewport: { width: 1600, height: 1600 },
    of: '[data-shot="cluster-diagnosis"]',
    pad: 12,
    colorScheme: 'dark',
    run: openClusterDiagnosis,
    // The stored diagnosis renders with or without a provider, but run this
    // scene with the server's AI env vars set (PIWI_AI_PROVIDER / PIWI_AI_API_KEY
    // / PIWI_AI_MODEL) so the illustration shows the configured panel (Re-diagnose
    // and History, no "not configured" line); the model is never called because
    // cluster 10's diagnosis is already stored in the demo seed.
  },
  {
    name: 'flaky-detection',
    description: 'Flaky tests tab: composite score, failure rate, retry passes, flip counts',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/1?tab=flaky-tests',
    // Wide enough that the table lays out without its horizontal scroller —
    // the Root cause and Last flake columns the caption promises are the first
    // ones a narrower viewport cuts off.
    viewport: { width: 1800, height: 1000 },
    of: '[data-shot="flaky-table"]',
    pad: 12,
    prepare: classifyFlakyTests,
  },
  {
    name: 'failure-grid',
    description:
      'Failures tab, By run: the failing tests by the last 30 runs, a bar over each run counting its failures',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/1?tab=failure-grid',
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="failure-grid"]',
    pad: 12,
  },
  {
    name: 'failure-grid-phone',
    description: 'Failures tab, By run, on a phone: the test names stay while the runs scroll',
    route: '/projects/1?tab=failure-grid',
    viewport: { width: 390, height: 900 },
    of: '[data-shot="failure-grid"]',
    pad: 0,
  },
  {
    name: 'run-changes',
    description:
      'Run Changes tab: one baseline, the new failure, slower/faster, commits since and the deployed application',
    tags: ['docs'],
    out: 'docs',
    route: `/test-runs/${DEMO_RUNS.checkoutChanges}?tab=changes`,
    viewport: { width: 1280, height: 2060 },
    of: '[data-shot="run-changes"]',
    pad: 12,
  },
  {
    name: 'performance-trends',
    description: 'Performance tab: duration trend chart above the slowest-tests table',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/1?tab=performance',
    viewport: { width: 1400, height: 1480 },
    charts: true,
    of: ['[data-shot="performance-trend"]', '[data-shot="slowest-tests"]'],
    pad: 12,
  },
  {
    name: 'failure-clusters',
    description: 'Run page Tests tab grouped by failure cluster, failures first',
    tags: ['docs'],
    out: 'docs',
    // The run's Tests tab opens grouped by cluster on a red run; each group
    // header names the cluster and its triage status, with the failing rows
    // beneath and the passing tests folded away.
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 1000 },
    of: '[data-shot="failure-clusters"]',
    pad: 12,
  },
  {
    name: 'home',
    description: 'Home overview, light/dark diagonal split (docs gallery hero)',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 720 },
    // Captured at 2x and written at the width the featured tile actually gets,
    // so the hero is never upscaled and its text stays crisp.
    deviceScaleFactor: 2,
    outputWidth: 1152,
    split: true,
    async run({ page, shoot, settle }) {
      // The seeded data has partial runs, which the default filter hides. Include
      // them so the hero leads with the dashboard's own numbers; the choice rides
      // in a cookie, so the split's reloads keep it.
      const includePartial = page.getByRole('button', { name: 'Include partial runs' });
      if (await includePartial.count()) {
        await includePartial.first().click();
        await settle();
      }
      await shoot();
    },
  },
  {
    name: 'starred-projects',
    description:
      "Starred projects: the star beside a name in Home's Project health puts the project first there, under a Starred divider, and in the sidebar's Starred group",
    route: '/',
    viewport: { width: 1280, height: 1000 },
    async run({ page, shoot, settle }) {
      const includePartial = page.getByRole('button', { name: 'Include partial runs' });
      if (await includePartial.count()) {
        await includePartial.first().click();
        await settle();
      }
      await shoot('before');
      const health = page.locator('[data-tour="project-health"]');
      // Two projects lower in the table, so their move to the top shows.
      for (const nth of [4, 2]) {
        await health
          .getByRole('button', { name: /^Star / })
          .nth(nth)
          .click();
        await settle();
      }
      await shoot('after');
      await shoot('sidebar', { of: '#dashboard-sidebar-default' });
    },
  },
  {
    name: 'starred-projects-phone',
    description: 'Starred projects at phone width: the Starred label and divider in the card list of Project health',
    route: '/',
    viewport: { width: 390, height: 1900 },
    async run({ page, shoot, settle }) {
      const health = page.locator('[data-tour="project-health"]');
      for (const nth of [4, 2]) {
        await health
          .getByRole('button', { name: /^Star / })
          .filter({ visible: true })
          .nth(nth)
          .click();
        await settle();
      }
      await shoot(undefined, { of: '[data-tour="project-health"]', pad: 8 });
    },
  },
  {
    name: 'project-health-run-bars',
    description:
      "Home's Project health: each project's last 20 runs, oldest on the left, the latest on the right, and empty slots on the left when a project has fewer runs",
    route: '/',
    viewport: { width: 1280, height: 1000 },
    async run({ shoot }) {
      await shoot(undefined, { of: '[data-shot="project-health"]', pad: 8 });
    },
  },
  {
    name: 'project-health-run-bars-phone',
    description: "Home's Project health at phone width: the run bars of each project card, the latest run on the right",
    route: '/',
    viewport: { width: 390, height: 1900 },
    async run({ shoot }) {
      await shoot(undefined, { of: '[data-shot="project-health"]', pad: 8 });
    },
  },
  {
    name: 'failure-clusters-tab',
    description:
      'Failures tab: the failure inbox, one row per cluster of tests that failed for the same reason (docs gallery)',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/1?tab=failures',
    viewport: { width: 1280, height: 720 },
  },
  {
    name: 'flaky-tests',
    description:
      'Failures tab, Flaky view: each intermittent test scored and ranked by the CI time it wastes (docs gallery)',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/1?tab=flaky-tests',
    viewport: { width: 1280, height: 720 },
    prepare: classifyFlakyTests,
  },
  {
    name: 'bug-report',
    description: "A bug report's page: the recorded steps, the evidence and why the suite missed it",
    tags: ['docs'],
    out: 'docs',
    route: `/bug-reports/${DEMO_BUG_REPORTS.checkoutOpen}`,
    viewport: { width: 1280, height: 900 },
  },
  {
    name: 'test-selections',
    description: 'Project selections: the built-in and defined selections, each with its tests and health',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/1/selections',
    viewport: { width: 1280, height: 800 },
  },
  {
    name: 'run-reused-tests',
    description: 'Run page: the Reused row of a run whose pass reuse plan skipped every test, and the list it opens',
    tags: ['docs'],
    out: 'docs',
    route: `/test-runs/${DEMO_RUNS.dashboardAllReused}`,
    viewport: { width: 1280, height: 900 },
    run: async ({ page, shoot, settle }) => {
      await page.locator('[data-reused-open]').click();
      await page.locator('[data-shot="run-reused-tests"] li').first().waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'reuse-forecast',
    description:
      'Selections tab: the pass reuse forecast, the test time that ran code identical to an earlier pass and the test that needed a retry anyway',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/5/selections',
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="reuse-forecast"]',
  },
  {
    name: 'test-functions',
    description:
      'Test functions catalog: the page-object methods and helpers extracted from the suite, with their parameters',
    tags: ['docs'],
    out: 'docs',
    route: '/projects/5/test-functions',
    viewport: { width: 1280, height: 800 },
  },
  {
    name: 'notifications',
    description: 'Settings → Notifications: email status, the channels and what each one is subscribed to',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/notifications',
    viewport: { width: 1280, height: 1250 },
  },
  {
    name: 'mcp-client-setup',
    description: 'MCP page: the client setup card, one tab per agent with the command or config that connects it',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/mcp',
    viewport: { width: 1280, height: 1000 },
    of: '[data-shot="mcp-client-setup"]',
    pad: 12,
  },

  // ── README tour ───────────────────────────────────────────────────────────
  // The README shows these six in a two-column grid, so every one is a whole
  // screen at the same size and theme; a crop of one panel would leave the
  // grid's rows uneven. `--tag readme` recaptures the set.
  ...[
    {
      name: 'tour-run-clusters',
      description: 'Run page: the Tests tab of a red run grouped by failure cluster',
      route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    },
    {
      name: 'tour-ai-diagnosis',
      description: 'Failure cluster page scrolled to its stored AI diagnosis',
      // Needs a configured provider, or the card offers "Re-diagnose (configure
      // AI)": start the server with PIWI_AI_PROVIDER=anthropic and any
      // PIWI_AI_API_KEY. The stored diagnosis means no model is ever called.
      route: `/failure-clusters/${DEMO_CLUSTERS['users-table-page-size']}`,
      prepareShot: openDiagnosisSection,
      scrollTo: '[data-shot="diagnosis-result"]',
      scrollOffset: 16,
    },
    {
      name: 'tour-execution',
      description: 'Failing execution: headline, most likely cause, next step and the evidence tabs',
      route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    },
    {
      name: 'tour-locator-healing',
      description:
        'Broken locator: ranked replacements from the last passing run, in the side panel of More ways to fix',
      route: `/test-run-cases/${DEMO_EXECUTIONS.buttonStrictMode}`,
      prepareShot: (page) => openFixSection(page, 'locator-fix'),
      scrollTo: '[data-shot="alternative-locators"]',
    },
    {
      name: 'tour-analytics',
      description: 'Analytics: headline numbers and the health of every project',
      route: '/analytics',
      scrollTo: '[data-shot="analytics-headline"]',
      scrollOffset: 64,
      charts: true,
    },
    {
      name: 'tour-test-history',
      description: "Test history: one test's executions across every run",
      route: `/test-cases/${DEMO_TESTS.creditCard}`,
      charts: true,
    },
  ].map(({ scrollTo, scrollOffset = 72, prepareShot, ...scene }) => ({
    ...scene,
    tags: ['docs', 'readme'],
    out: 'docs',
    viewport: { width: 1440, height: 810 },
    deviceScaleFactor: 2,
    outputWidth: 1280,
    colorScheme: 'light',
    ...(scrollTo && {
      async run({ page, shoot, settle }) {
        if (prepareShot) await prepareShot(page);
        const target = page.locator(scrollTo).first();
        await target.waitFor({ timeout: 90000 });
        // The dashboard scrolls inside its content panel, not the document, so
        // scrollIntoView would shift the whole layout: scroll that panel until
        // the section sits `scrollOffset` px under its top, heading in view.
        await target.evaluate((node, offset) => {
          let panel = node.parentElement;
          while (
            panel &&
            !(panel.scrollHeight > panel.clientHeight && /auto|scroll/.test(getComputedStyle(panel).overflowY))
          )
            panel = panel.parentElement;
          panel?.scrollBy(0, node.getBoundingClientRect().top - panel.getBoundingClientRect().top - offset);
        }, scrollOffset);
        await settle();
        await shoot();
      },
    }),
  })),

  // ── Feature states (report artifacts) ─────────────────────────────────────
  {
    name: 'run-source',
    description:
      'Run page of a pull request run: the branch, the pull request and the branch it targets, and the commit under the title, with the newer run on its branch, wide then narrow',
    route: `/test-runs/${DEMO_RUNS.checkoutPullRequest}`,
    viewport: { width: 1280, height: 620 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-tour="run-source"]').waitFor();
      await settle();
      await shoot('wide', { of: '[data-shot="run-header"]', pad: 8 });
      await page.setViewportSize({ width: 390, height: 1400 });
      await settle();
      await shoot('narrow', { of: '[data-shot="run-header"]', pad: 8 });
    },
    outputs: ['run-source-wide.png', 'run-source-narrow.png'],
  },
  {
    name: 'run-kept',
    description: 'Run page of a kept run: the Kept mark in the header and who kept it, in Details',
    // The latest checkout run is the v2.4.0 release run, kept by its release marker.
    route: `/test-runs/${DEMO_RUNS.checkoutLatest}`,
    viewport: { width: 1280, height: 520 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="run-kept"]').waitFor();
      await shoot('header', { of: '[data-shot="run-header"]', pad: 8 });
      await page.getByRole('button', { name: 'Details' }).click();
      await settle();
      await shoot('details');
    },
  },
  {
    name: 'run-ingest-health',
    description:
      'Run page of a run stored incomplete: the ingest notes on the facts line, and the Ingest row in Details',
    // The interrupted checkout run came in over the step and console caps through the batch upload.
    route: `/test-runs/${DEMO_RUNS.checkoutInterrupted}`,
    viewport: { width: 1280, height: 620 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="run-ingest-fact"]').waitFor();
      await shoot('header', { of: '[data-shot="run-header"]', pad: 8 });
      await page.getByRole('button', { name: 'Details' }).click();
      await page.locator('[data-shot="run-ingest-health"]').waitFor();
      await settle();
      await shoot('details');
    },
  },
  // `checkoutTagsCut` has two tests that declare more tags than a test keeps.
  ...[
    { suffix: '', viewport: { width: 1280, height: 720 } },
    { suffix: '-mobile', viewport: { width: 390, height: 1400 } },
  ].map(({ suffix, viewport }) => ({
    name: `run-tags-truncated${suffix}`,
    description: `Run page at ${viewport.width} px of a run whose tests lost tags past the limit: the Tags cut fact on the facts line, and the Tags cut row in Details`,
    route: `/test-runs/${DEMO_RUNS.checkoutTagsCut}`,
    viewport,
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="run-tags-truncated-fact"]').waitFor({ timeout: 60_000 });
      await settle();
      await shoot('header', { of: '[data-shot="run-header"]', pad: 8 });
      await page.getByRole('button', { name: 'Details' }).click();
      await page.locator('[data-shot="run-tags-truncated"]').waitFor();
      await settle();
      await shoot('details');
    },
  })),
  {
    name: 'run-errors',
    description:
      'Run page of a run with errors outside its tests: the failure budget that stopped it and a worker fixture’s teardown with its worker, under the facts line, wide then narrow',
    // The interrupted checkout run stopped at its failure budget, then a worker fixture's teardown and its global teardown threw.
    route: `/test-runs/${DEMO_RUNS.checkoutInterrupted}`,
    viewport: { width: 1280, height: 900 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="run-errors"]').waitFor({ timeout: 60_000 });
      await settle();
      await shoot('wide', { of: '[data-shot="run-header"]', pad: 8 });
      await page.setViewportSize({ width: 390, height: 1400 });
      await settle();
      await shoot('narrow', { of: '[data-shot="run-header"]', pad: 8 });
    },
    outputs: ['run-errors-wide.png', 'run-errors-narrow.png'],
  },
  // `dashboardCoverageRestart`'s backend restarted halfway through: the run header flags its
  // coverage, Details says what the backend lost, and its commit's combined
  // coverage notes the run.
  ...[
    { suffix: '', viewport: { width: 1280, height: 900 } },
    { suffix: '-mobile', viewport: { width: 390, height: 1800 } },
  ].flatMap(({ suffix, viewport }) => [
    {
      name: `run-coverage-incomplete${suffix}`,
      description: `Run page at ${viewport.width} px of a run whose backend restarted: the Coverage incomplete flag on the facts line, and the Coverage row in Details`,
      route: `/test-runs/${DEMO_RUNS.dashboardCoverageRestart}`,
      viewport,
      async run({ page, shoot, settle }) {
        await page.locator('[data-shot="run-coverage-incomplete"]').waitFor({ timeout: 60_000 });
        await settle();
        await shoot('header', { of: '[data-shot="run-header"]', pad: 8 });
        await page.getByRole('button', { name: 'Details' }).click();
        await page.locator('[data-shot="run-coverage-gaps"]').waitFor();
        await settle();
        await shoot('details');
      },
    },
    {
      name: `coverage-restart-note${suffix}`,
      description: `A commit’s combined coverage at ${viewport.width} px whose only run’s backend restarted: the note naming the run`,
      route: '/projects/5?tab=coverage&view=code',
      viewport,
      async run({ page, settle, shoot }) {
        await page.locator('[data-testid="coverage-notes"] [data-note="runs-incomplete"]').waitFor({ timeout: 60_000 });
        await settle();
        await shoot(undefined, { of: '[data-shot="coverage-headline"]', pad: 8 });
      },
    },
  ]),
  {
    name: 'run-keep-modal',
    description: 'Run page menu: Keep forever… asks for an optional reason',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 720 },
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Keep forever…' }).click();
      await page.getByRole('dialog', { name: `Keep run #${DEMO_RUNS.checkoutFailing} forever` }).waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'project-header',
    description:
      'Project page header: name, description and tags, the Runs and Failures lines beside the Run trend, then the Filters block with what it hides',
    // Project 3 has runs on a feature branch and partial runs, so the note counts both.
    route: '/projects/3',
    viewport: { width: 1280, height: 720 },
    async run({ page, shoot, settle }) {
      await page.getByTestId('hidden-runs').waitFor();
      await page
        .getByTestId('project-state')
        .getByText(/open cluster|Nothing open/)
        .waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'project-header-mobile',
    description: 'The project header at phone width, the Filters block folded to its summary, then open',
    route: '/projects/3',
    viewport: { width: 390, height: 900 },
    async run({ page, shoot, settle }) {
      await page
        .getByTestId('project-state')
        .getByText(/open cluster|Nothing open/)
        .waitFor();
      await settle();
      await shoot('folded');
      await page.getByTestId('project-filters-toggle').click();
      await settle();
      await shoot('open');
    },
    outputs: ['project-header-mobile-folded.png', 'project-header-mobile-open.png'],
  },
  {
    name: 'project-delete-progress',
    description: 'Project menu › Delete: the modal following a running deletion, phase by phase with the run count',
    route: '/projects/1',
    viewport: { width: 1280, height: 720 },
    async run({ page, shoot }) {
      await captureProjectDeleteProgress(page, () => shoot(undefined, { of: '[role="dialog"]', pad: 0 }));
    },
  },
  {
    name: 'project-delete-progress-mobile',
    description: 'The project deletion progress modal at phone width',
    route: '/projects/1',
    viewport: { width: 390, height: 844 },
    async run({ page, shoot }) {
      await captureProjectDeleteProgress(page, () => shoot());
    },
  },
  {
    name: 'runs-selection',
    description: 'Project runs table: three runs selected, with Compare waiting for two and Delete for the selection',
    route: '/projects/1',
    viewport: { width: 1280, height: 1400 },
    async run({ page, shoot }) {
      await selectNewestRuns(page, 3);
      await shoot(undefined, { of: '[data-shot="runs-table"]', pad: 8 });
    },
  },
  {
    name: 'runs-delete-progress',
    description: 'Deleting three selected runs: one done, one running, one waiting, with the count and the clock',
    route: '/projects/1',
    viewport: { width: 1280, height: 720 },
    async run({ page, shoot }) {
      await captureRunsDeleteProgress(page, () => shoot(undefined, { of: '[role="dialog"]', pad: 0 }));
    },
  },
  {
    name: 'runs-delete-progress-mobile',
    description: 'The run deletion progress modal at phone width',
    route: '/projects/1',
    viewport: { width: 390, height: 844 },
    async run({ page, shoot }) {
      await captureRunsDeleteProgress(page, () => shoot());
    },
  },
  {
    name: 'kept-runs-table',
    description:
      'Project runs table: lock on kept runs, and the Kept runs only view of the Filters block reaching past the loaded window',
    route: '/projects/1',
    viewport: { width: 1280, height: 1400 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="kept-runs-toggle"]').waitFor();
      await shoot('all', { of: '[data-shot="runs-table"]', pad: 8 });
      await page.locator('[data-shot="kept-runs-toggle"]').click();
      await settle();
      await shoot('filters', { of: '[data-shot="project-filters"]', pad: 8 });
      await shoot('kept-only', { of: '[data-shot="runs-table"]', pad: 8 });
    },
  },
  {
    name: 'kept-runs-table-mobile',
    description: 'Project runs cards at phone width under Kept runs only, ticked in the unfolded Filters block',
    route: '/projects/1',
    viewport: { width: 390, height: 1400 },
    async run({ page, shoot, settle }) {
      await page.getByTestId('project-filters-toggle').click();
      await page.locator('[data-shot="kept-runs-toggle"]').waitFor();
      await page.locator('[data-shot="kept-runs-toggle"]').click();
      await settle();
      await shoot(undefined, { of: '[data-shot="runs-table"]', pad: 4 });
    },
  },
  {
    name: 'own-runs-list',
    description:
      'Project runs table with "Include partial runs" off: your own partial run from an editor listed, marked why',
    route: '/projects/1',
    viewport: { width: 1280, height: 1400 },
    async run({ page, shoot }) {
      await page.locator('[data-shot="runs-table"] [data-testid="own-run-mark"]:visible').first().waitFor();
      await shoot(undefined, { of: '[data-shot="runs-table"]', pad: 8 });
    },
  },
  {
    name: 'own-runs-list-mobile',
    description: 'Project runs cards at phone width: your own partial run listed with its mark',
    route: '/projects/1',
    viewport: { width: 390, height: 844 },
    async run({ page, shoot, settle }) {
      const mark = page.locator('[data-shot="runs-table"] [data-testid="own-run-mark"]:visible').first();
      await mark.waitFor();
      await mark.evaluate((node) => node.scrollIntoView({ block: 'center' }));
      await settle();
      await shoot();
    },
  },
  {
    name: 'database-space',
    description:
      'Settings › Storage database space card: the SQLite file, its free space, its auto-vacuum mode and the Compact the database button, then its confirmation',
    route: '/settings/storage',
    viewport: { width: 1280, height: 2000 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="database-space"]').waitFor();
      await settle();
      await shoot(undefined, { of: '[data-shot="database-space"]', pad: 8 });
      await page.getByRole('button', { name: 'Compact the database' }).click();
      await page.getByRole('dialog', { name: 'Compact the database' }).waitFor();
      await settle();
      // A dialog sits in a portal of no size: it is captured alone, without padding.
      await shoot('confirm', { of: '[role="dialog"]:has([data-shot="compact-confirm"])' });
    },
  },
  {
    name: 'database-space-narrow',
    description: 'Settings › Storage database space card on a phone',
    route: '/settings/storage',
    viewport: { width: 390, height: 2400 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="database-space"]').waitFor();
      await settle();
      await shoot(undefined, { of: '[data-shot="database-space"]', pad: 8 });
    },
  },
  {
    name: 'kept-runs-storage',
    description: 'Settings › Storage cleanup card: how many runs are kept and what their files hold',
    route: '/settings/storage',
    viewport: { width: 1280, height: 1600 },
    async run({ page, shoot }) {
      await page.locator('[data-shot="kept-runs-note"]').waitFor();
      await shoot(undefined, { of: '[data-shot="cleanup-card"]', pad: 8 });
    },
  },

  {
    name: 'attempt-diff',
    description: 'Attempts tab: every attempt, and what differed between the failing and passing attempt',
    tags: ['docs'],
    out: 'docs',
    // `discountPassedOnRetry` is a flaky test that passed on retry, so the Attempts tab holds a diff.
    route: `/test-run-cases/${DEMO_EXECUTIONS.discountPassedOnRetry}`,
    viewport: { width: 1280, height: 1000 },
    of: '[data-shot="attempts-diff"]',
    pad: 12,
    async run({ shoot, openTab }) {
      await openTab('Attempts');
      await shoot();
    },
  },
  ...[
    { width: 1280, suffix: '' },
    { width: 390, suffix: '-mobile' },
  ].map(({ width, suffix }) => ({
    name: `attempt-diff-call-log${suffix}`,
    description: `Attempts tab of a click that failed its first attempt and passed its retry, each with a trace: what the click's call log said on each attempt, at ${width} px`,
    viewport: { width, height: 1000 },
    of: '[data-shot="attempts-diff"]',
    pad: 12,
    async prepare({ request, base }) {
      this.executionId = await ingestAttemptCallLogRun(request, base);
    },
    async run({ page, goto, openTab, settle, shoot }) {
      await goto(`/test-run-cases/${this.executionId}`);
      await openTab('Attempts');
      await page.getByText(/after 5 retries on the failing attempt/).waitFor({ timeout: 30_000 });
      await settle();
      await shoot();
    },
  })),
  {
    name: 'execution-history',
    description:
      "Execution page: the History line of the situation block, this test's recent executions as squares opening each execution, its failing streak and last pass",
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 1000 },
    of: '[data-shot="execution-history"]',
    pad: 12,
  },
  {
    name: 'project-runs-tab',
    description:
      'Project page at a laptop size: the Run trend in the header, and the runs list filling the height left, scrolling on its own',
    route: '/projects/1',
    viewport: { width: 1280, height: 720 },
    async run({ page, shoot, settle }) {
      await page.getByTestId('runs-list').locator('tbody tr').first().waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'project-runs-tab-scrolled',
    description:
      'The runs list scrolled on its own at 1440×790: the page stays put and the column headers stay in view',
    route: '/projects/1',
    viewport: { width: 1440, height: 790 },
    async run({ page, shoot, settle }) {
      const list = page.getByTestId('runs-list');
      await list.locator('tbody tr').first().waitFor();
      await list.evaluate((root) => root.scrollTo({ top: root.scrollHeight }));
      await settle();
      await shoot();
    },
  },
  {
    name: 'project-runs-tab-narrow',
    description: 'Project page below 1280 px: the Run trend back at the top of the Runs tab, over the runs list',
    route: '/projects/1',
    viewport: { width: 1100, height: 800 },
    async run({ page, shoot, settle }) {
      await page.getByTestId('runs-list').locator('tbody tr').first().waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'run-trend',
    description: 'Project header: the Run trend, per-run stacked result bars with day ticks and markers',
    route: '/projects/1',
    viewport: { width: 1400, height: 900 },
    charts: true,
    of: '[data-shot="run-trend"]',
    pad: 12,
  },
  runTrendMarkerScene({
    name: 'run-trend-marker-tooltip',
    description:
      'Run trend: hovering a timeline marker line shows its category, label, date, environment, commit and description',
    tags: ['docs', 'desktop'],
    out: 'docs',
    marker: 'Marker: Staging deploy 4',
  }),
  runTrendMarkerScene({
    name: 'run-trend-marker-group',
    description:
      'Run trend: two markers close together share one line whose flag counts them; hovering it lists them, and the header holds the Auto markers switch',
    tags: ['docs', 'desktop'],
    out: 'docs',
    marker: '2 markers: v2.3.0; Production deploy v2.3.0',
  }),
  markersPanelScene(1280, ''),
  markersPanelScene(390, '-mobile'),
  {
    name: 'run-skip-kinds',
    description: 'Run page: the count bar draws skipped and fixme in two greys; the Tests list filters by tag',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 900 },
    async run({ page, shoot, settle }) {
      await shoot('header', { of: '[data-shot="run-header"]', pad: 12 });
      await page.getByRole('button', { name: '1 fixme' }).first().click();
      await settle();
      await shoot('fixme-filter');
      await page.getByRole('button', { name: '1 fixme' }).first().click();
      await page.getByRole('combobox', { name: 'Search tests' }).fill('tag:critical');
      await page.keyboard.press('Escape');
      await settle();
      await shoot('tag-filter');
    },
  },
  {
    name: 'run-skip-kinds-dark',
    description: 'Run page header in dark mode: the fixme grey stays the lighter, more visible one',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 900 },
    colorScheme: 'dark',
    of: '[data-shot="run-header"]',
    pad: 12,
  },
  {
    name: 'run-skip-kinds-mobile',
    description:
      'Run page at phone width: the two skipped greys on the count bar, and the search box with the New regressions and Newly flaky toggles',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 390, height: 1400 },
  },
  {
    name: 'run-count-bar-active',
    description:
      'Run page count bar: a selected segment carries a ring and the others fade, in the middle and at both ends, and a narrow one widens to its whole label',
    // `checkoutFailing` has one test passed on retry: its segment is too narrow for the
    // whole label until it is selected.
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 900 },
    async run({ page, shoot, settle }) {
      const header = page.locator('[data-shot="run-header"]');
      const segment = (name) => header.getByRole('button', { name });
      await segment('3 failed').click();
      await settle();
      await shoot('middle', { of: '[data-shot="run-header"]', pad: 12 });
      await segment('3 failed').click();
      await segment('6 passed').click();
      await segment('1 fixme').click();
      await settle();
      await shoot('ends', { of: '[data-shot="run-header"]', pad: 12 });
      await segment('6 passed').click();
      await segment('1 fixme').click();
      await segment(/^1 (flaky, )?passed on retry$/).click();
      await settle();
      await shoot('narrow', { of: '[data-shot="run-header"]', pad: 12 });
    },
  },
  {
    name: 'catalog-filters',
    description:
      'Project Tests catalog: the search box and status chips, and the list header grouping by file and describe block with a filter on',
    route: '/projects/1?tab=tests',
    viewport: { width: 1280, height: 1100 },
    async run({ page, shoot, settle }) {
      await shoot('flat', { of: '[data-shot="test-cases-catalog"]', pad: 12 });
      await page.getByRole('combobox', { name: 'Group tests by' }).click();
      await page.getByRole('option', { name: 'File + Describe' }).click();
      await page.getByRole('button', { name: 'Skipped', exact: true }).click();
      await settle();
      await shoot('grouped-filtered', { of: '[data-shot="test-cases-catalog"]', pad: 12 });
      // Leave the group-by cookie as the next capture expects it.
      await page.getByRole('combobox', { name: 'Group tests by' }).click();
      await page.getByRole('option', { name: 'None' }).click();
    },
  },
  {
    name: 'test-search',
    description:
      'Run Tests tab search: the qualifiers on focus, a file: value completed, the matches marked in the list, and the same box on the project catalog',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 900 },
    async run({ page, shoot, settle }) {
      const search = page.getByRole('combobox', { name: 'Search tests' });
      await page.keyboard.press('Control+f');
      await search.waitFor();
      await shoot('qualifiers');
      await page.keyboard.type('file:car');
      await page.getByRole('option').first().waitFor();
      await shoot('completion');
      await page.keyboard.press('Enter');
      await page.keyboard.type('discount');
      await page.keyboard.press('Escape');
      await settle();
      await shoot('highlighted');
      await page.goto(page.url().replace(/\/test-runs\/.*$/, '/projects/1?tab=tests&q=describe%3ACart'));
      await settle();
      await shoot('catalog', { of: '[data-shot="test-cases-catalog"]', pad: 12 });
    },
  },
  {
    name: 'test-search-mobile',
    description: 'Run Tests tab at phone width: the search box completing a describe: value',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 390, height: 1100 },
    async run({ page, shoot }) {
      await page.getByRole('combobox', { name: 'Search tests' }).click();
      await page.keyboard.type('describe:');
      await page.getByRole('option').first().waitFor();
      await shoot();
    },
  },
  {
    name: 'runs-table-skip-kinds',
    description: 'Project runs table: each run bar splits its skipped tests into skipped and fixme',
    route: '/projects/1',
    viewport: { width: 1400, height: 1500 },
    of: '[data-shot="runs-table"]',
    pad: 12,
  },
  {
    name: 'run-live-activity',
    description: 'Run page while live: each still-running row shows the step its worker is on',
    route: '/projects',
    viewport: { width: 1280, height: 900 },
    async prepare({ request, base }) {
      // Start a streaming run; the events are pushed after the page subscribes
      // to the run stream (the in-memory bus only delivers to live subscribers).
      const started = await (
        await request.post(`${base}/api/test-runs/start`, {
          data: { projectName: 'web-dashboard', startTime: new Date().toISOString() },
        })
      ).json();
      this.runId = started.runId;
      this.streamToken = started.streamToken;
    },
    async run({ page, base, shoot, goto }) {
      await goto(`/test-runs/${this.runId}`);
      // The dev server compiles an API route on its first hit, which can take a
      // while; retry the push until it lands, then let the rows render. One
      // completed row sits above the running ones so the shot shows the live
      // step readout in contrast with a finished test.
      const events = [
        {
          type: 'begin',
          title: 'guest checkout keeps the cart',
          location: 'tests/checkout.spec.ts:5:3',
          workerIndex: 0,
          startedAt: Date.now() - 9_500,
          browser: { projectName: 'chromium' },
        },
        {
          type: 'complete',
          title: 'guest checkout keeps the cart',
          location: 'tests/checkout.spec.ts:5:3',
          status: 'passed',
          duration: 8_400,
          workerIndex: 0,
          startedAt: Date.now() - 9_500,
          browser: { projectName: 'chromium' },
        },
        {
          type: 'begin',
          title: 'purchase flow submits the order',
          location: 'tests/checkout.spec.ts:12:5',
          workerIndex: 0,
          startedAt: Date.now(),
          browser: { projectName: 'chromium' },
        },
        {
          type: 'step-begin',
          title: 'Click',
          subtitle: "getByRole('button', { name: 'Place order' })",
          location: 'tests/checkout.spec.ts:14:5',
          stepCategory: 'pw:api',
          parentTitle: 'purchase flow submits the order',
          workerIndex: 0,
          startedAt: Date.now(),
        },
        {
          type: 'begin',
          title: 'filters apply to the product grid',
          location: 'tests/catalog.spec.ts:8:3',
          workerIndex: 1,
          startedAt: Date.now(),
          browser: { projectName: 'chromium' },
        },
        {
          type: 'step-end',
          title: 'clicking "Apply filters"',
          location: 'tests/catalog.spec.ts:11:5',
          stepCategory: 'pw:api',
          status: 'passed',
          duration: 240,
          parentTitle: 'filters apply to the product grid',
          workerIndex: 1,
          startedAt: Date.now(),
        },
        {
          type: 'step-begin',
          title: 'waiting for the result count to be visible',
          location: 'tests/catalog.spec.ts:13:5',
          stepCategory: 'expect',
          parentTitle: 'filters apply to the product grid',
          workerIndex: 1,
          startedAt: Date.now(),
        },
      ];
      let pushed = false;
      for (let attempt = 0; attempt < 5 && !pushed; attempt++) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 3000));
        try {
          const res = await page.request.post(`${base}/api/test-runs/${this.runId}/events`, {
            data: { streamToken: this.streamToken, testCases: events },
          });
          pushed = res.ok();
        } catch {
          // Route still compiling — retry.
        }
      }
      if (!pushed) throw new Error(`could not push step events to run ${this.runId}`);
      // The card and grid layouts both carry the testid; wait for the visible
      // one (the grid row at this width, not the `md:hidden` card copy).
      await page.locator('[data-testid="live-step"]:visible').first().waitFor({ timeout: 60_000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(400);
      await shoot();
    },
  },
  {
    name: 'run-live-view-readiness',
    description:
      'Live-view setup guidance on a running run, with project changes applied live and tests without a worker, at 1280 and 375 px',
    route: '/projects',
    viewport: { width: 1280, height: 900 },
    outputs: [
      'run-live-view-readiness.png',
      'run-live-view-readiness-help.png',
      'run-live-view-readiness-unavailable.png',
      'run-live-view-readiness-waiting.png',
      'run-live-view-readiness-narrow.png',
      'run-live-view-readiness-no-workers.png',
    ],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const { items } = await (await request.get(`${base}/api/projects/menu`)).json();
      const projectId = items.find((p) => p.name === 'web-dashboard')?.id;
      if (!projectId) throw new Error('run-live-view-readiness needs the seeded web-dashboard project');
      const project = await (await request.get(`${base}/api/projects/${projectId}`)).json();
      const runs = [];
      const setting = async (liveView) => {
        const response = await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView } });
        if (!response.ok()) throw new Error(`Live-view setting: ${response.status()}`);
      };
      const capture = async (state, name = '') => {
        await page.locator(`[data-shot="run-live-view-status"][data-state="${state}"]`).waitFor();
        await settle();
        await shoot(name);
      };
      try {
        await setting(false);
        const first = await (
          await postRetrying(request, base, '/api/test-runs/start', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString() },
          })
        ).json();
        runs.push(first);
        await goto(`/test-runs/${first.runId}`);
        await capture('disabled');
        await page
          .getByTestId('live-view-readiness')
          .getByRole('button', { name: 'Help: Live view prerequisites' })
          .click();
        await page.getByRole('dialog', { name: 'Help: Live view prerequisites' }).waitFor();
        await capture('disabled', 'help');
        await page.keyboard.press('Escape');
        await setting(true);
        await capture('unavailable', 'unavailable');
        const setup = await (
          await postRetrying(request, base, '/api/test-runs/setup', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString(), liveView: true },
          })
        ).json();
        const begun = await (
          await postRetrying(request, base, `/api/test-runs/${setup.runId}/begin`, {
            data: { setupToken: setup.setupToken, totalTests: 1, metadata: { ci: { provider: 'github' } } },
          })
        ).json();
        runs.push(begun);
        await goto(`/test-runs/${setup.runId}`);
        await capture('waiting', 'waiting');
        await page.setViewportSize({ width: 375, height: 1000 });
        await capture('waiting', 'narrow');
        // A test starts and no worker opens the view: after its grace, the status names the fixtures import.
        await page.setViewportSize({ width: 1280, height: 900 });
        await request.post(`${base}/api/test-runs/${setup.runId}/events`, {
          data: {
            streamToken: begun.streamToken,
            testCases: [{ type: 'begin', title: 'checkout', location: 'tests/checkout.spec.ts:3:1', workerIndex: 0 }],
          },
        });
        await page.locator('[data-shot="run-live-view-status"][data-state="no-workers"]').waitFor({ timeout: 20_000 });
        await page
          .getByTestId('live-view-readiness')
          .getByRole('button', { name: 'Help: No worker connected' })
          .click();
        await page.getByRole('dialog', { name: 'Help: No worker connected' }).waitFor();
        await capture('no-workers', 'no-workers');
      } finally {
        for (const run of runs) {
          await request.post(`${base}/api/test-runs/${run.runId}/finish`, {
            data: { streamToken: run.streamToken, status: 'passed', totalTests: 0 },
          });
        }
        await setting(project.liveView === true);
      }
    },
  },
  {
    name: 'run-read-ended',
    description:
      'A running run the page can no longer read: deleted while it was open, then the instance refusing it, at 1280 and 390 px',
    route: '/projects',
    viewport: { width: 1280, height: 800 },
    outputs: ['run-read-ended.png', 'run-read-ended-narrow.png', 'run-read-ended-refused.png'],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const run = await (
        await postRetrying(request, base, '/api/test-runs/start', {
          data: { projectName: 'web-dashboard', startTime: new Date().toISOString() },
        })
      ).json();
      /** The stream closes on an error answer and the run's read gets Piwi's own `status` error. */
      const refuse = async (status) => {
        await page.unrouteAll();
        const body = JSON.stringify({ statusCode: status, message: 'Refused' });
        await page.route(`**/api/test-runs/${run.runId}/stream`, (route) => route.fulfill({ status, body }));
        await page.route(
          (url) => url.pathname === `/api/test-runs/${run.runId}`,
          (route) => route.fulfill({ status, contentType: 'application/json', body }),
        );
      };
      const capture = async (state, name = '') => {
        await page.locator(`[data-shot="run-read-ended"][data-state="${state}"]`).waitFor({ timeout: 30_000 });
        await settle();
        await shoot(name);
      };
      try {
        await refuse(404);
        await goto(`/test-runs/${run.runId}`);
        await capture('gone');
        await page.setViewportSize({ width: 390, height: 800 });
        await capture('gone', 'narrow');
        await page.setViewportSize({ width: 1280, height: 800 });
        await refuse(401);
        await goto(`/test-runs/${run.runId}`);
        await capture('signed-out', 'refused');
      } finally {
        await page.unrouteAll();
        await request.post(`${base}/api/test-runs/${run.runId}/finish`, {
          data: { streamToken: run.streamToken, status: 'passed', totalTests: 0 },
        });
      }
    },
  },
  {
    name: 'run-ask-to-watch',
    description:
      'Ask to watch beside Not shared live, on a running run from a developer’s machine, then the ask waiting and the developer’s Not now, at 1280 and 390 px. It exists with authentication on: pass --url of an auth-enabled server and PIWI_SCREENS_LOGIN=<username>:<password> of an administrator',
    prepare: signInForScene,
    route: '/projects',
    viewport: { width: 1280, height: 480 },
    outputs: [
      'run-ask-to-watch.png',
      'run-ask-to-watch-asked.png',
      'run-ask-to-watch-not-now.png',
      'run-ask-to-watch-narrow.png',
    ],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const { items } = await (await request.get(`${base}/api/projects/menu`)).json();
      const projectId = items.find((p) => p.name === 'web-dashboard')?.id;
      if (!projectId) throw new Error('run-ask-to-watch needs the seeded web-dashboard project (npm run app:seed:dev)');
      const project = await (await request.get(`${base}/api/projects/${projectId}`)).json();
      let run = null;
      const capture = async (selector, name = '') => {
        await page.locator(selector).waitFor({ timeout: 20_000 });
        await settle();
        await shoot(name);
      };
      try {
        await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: true, askToWatch: true } });
        // A run on a developer's machine that holds a live view key, which nobody shares.
        const setup = await (
          await postRetrying(request, base, '/api/test-runs/setup', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString(), liveView: true },
          })
        ).json();
        const begun = await (
          await postRetrying(request, base, `/api/test-runs/${setup.runId}/begin`, {
            data: { setupToken: setup.setupToken, totalTests: 1 },
          })
        ).json();
        run = { runId: setup.runId, streamToken: begun.streamToken };
        await request.post(`${base}/api/test-runs/${run.runId}/events`, {
          data: {
            streamToken: run.streamToken,
            testCases: [{ type: 'begin', title: 'checkout', location: 'tests/checkout.spec.ts:3:1', workerIndex: 0 }],
          },
        });
        await goto(`/test-runs/${run.runId}`);
        await capture('[data-testid="ask-to-watch"]');
        await page.getByTestId('ask-to-watch').click();
        await capture('[data-testid="ask-to-watch-state"][data-state="asked"]', 'asked');
        // The run's reporter takes the ask in the answer of its heartbeat, and sends the developer's Not now back.
        const beat = async (body = {}) =>
          (
            await request.post(`${base}/api/test-runs/${run.runId}/heartbeat`, {
              data: { streamToken: run.streamToken, ...body },
            })
          ).json();
        const { ask } = await beat();
        if (!ask) throw new Error('the heartbeat handed no ask over');
        await beat({ askAnswer: { id: ask.id, answer: 'not-now' } });
        await capture('[data-testid="ask-to-watch-state"][data-state="not-now"]', 'not-now');
        await page.setViewportSize({ width: 390, height: 760 });
        await capture('[data-testid="ask-to-watch-state"][data-state="not-now"]', 'narrow');
      } finally {
        if (run) {
          await request.post(`${base}/api/test-runs/${run.runId}/finish`, {
            data: { streamToken: run.streamToken, status: 'passed', totalTests: 0 },
          });
        }
        await request.patch(`${base}/api/projects/${projectId}`, {
          data: { liveView: project.liveView === true, askToWatch: project.askToWatch !== false },
        });
      }
    },
  },
  {
    name: 'run-continued',
    description:
      'A run from a developer’s machine that the next run of its editor window continues: its page says Continued in run #N, at 1280 and 390 px',
    route: '/projects',
    viewport: { width: 1280, height: 640 },
    outputs: ['run-continued.png', 'run-continued-narrow.png'],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const { items } = await (await request.get(`${base}/api/projects/menu`)).json();
      const projectId = items.find((p) => p.name === 'web-dashboard')?.id;
      if (!projectId) throw new Error('run-continued needs the seeded web-dashboard project (npm run app:seed:dev)');
      const project = await (await request.get(`${base}/api/projects/${projectId}`)).json();
      const runs = [];
      let closeStream = () => {};
      /** A run outside CI that holds a live view key, as the reporter's global setup and begin start it. */
      const start = async () => {
        const setup = await (
          await postRetrying(request, base, '/api/test-runs/setup', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString(), liveView: true },
          })
        ).json();
        const begun = await (
          await postRetrying(request, base, `/api/test-runs/${setup.runId}/begin`, {
            data: { setupToken: setup.setupToken, totalTests: 1 },
          })
        ).json();
        const run = { runId: setup.runId, key: setup.liveView?.key, streamToken: begun.streamToken };
        runs.push(run);
        return run;
      };
      try {
        await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: true } });
        const earlier = await start();
        // Its developer runs the test again from the same window, which stops it.
        await request.post(`${base}/api/test-runs/${earlier.runId}/finish`, {
          data: { streamToken: earlier.streamToken, status: 'interrupted', totalTests: 0 },
        });
        // The window's next run, whose worker names the run it continues as it shares.
        const next = await start();
        if (!next.key) throw new Error('run-continued needs a live view key: is the project’s live view on?');
        closeStream = holdLiveWorkerStream(base, next.runId, next.key, earlier.runId);
        const linked = async () =>
          (await (await request.get(`${base}/api/test-runs/${earlier.runId}`)).json()).continuedInId === next.runId;
        for (let tries = 0; !(await linked()); tries++) {
          if (tries > 50) throw new Error('the next run did not continue the earlier one');
          await page.waitForTimeout(100);
        }
        await goto(`/test-runs/${earlier.runId}`);
        await page.locator('[data-shot="run-continued"]').waitFor();
        await settle();
        await shoot();
        await page.setViewportSize({ width: 390, height: 760 });
        await settle();
        await shoot('narrow');
      } finally {
        closeStream();
        for (const run of runs) {
          await request.post(`${base}/api/test-runs/${run.runId}/finish`, {
            data: { streamToken: run.streamToken, status: 'passed', totalTests: 0 },
          });
        }
        await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: project.liveView === true } });
      }
    },
  },
  {
    name: 'run-live-view',
    description:
      'The live view of a CI run’s worker, its click waiting on a disabled Pay button: the page with the button outlined, the call, how long it has run, and Playwright’s log of it, at 1280 and 390 px',
    route: '/projects',
    viewport: { width: 1280, height: 1000 },
    outputs: ['run-live-view.png', 'run-live-view-narrow.png'],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const ok = async (response, what) => {
        if (!response.ok()) throw new Error(`${what}: ${response.status()} ${await response.text()}`);
        return response;
      };
      const { items } = await (await ok(await request.get(`${base}/api/projects/menu`), 'projects')).json();
      const projectId = items.find((p) => p.name === 'web-dashboard')?.id;
      if (!projectId) throw new Error('run-live-view needs the seeded web-dashboard project (npm run app:seed:dev)');
      const project = await (await ok(await request.get(`${base}/api/projects/${projectId}`), 'project')).json();
      let run = null;
      let closeStream = () => {};
      let sending = null;
      try {
        await ok(
          await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: true } }),
          'live view on',
        );
        // A CI run's setup and begin, as the reporter's global setup asks for them, and its worker's stream.
        const setup = await (
          await postRetrying(request, base, '/api/test-runs/setup', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString(), liveView: true },
          })
        ).json();
        const begun = await (
          await postRetrying(request, base, `/api/test-runs/${setup.runId}/begin`, {
            data: { setupToken: setup.setupToken, totalTests: 6 },
          })
        ).json();
        run = { id: setup.runId, key: setup.liveView.key, streamToken: begun.streamToken };
        const now = Date.now();
        const browser = { projectName: 'chromium', browserName: 'chromium' };
        await postRetrying(request, base, `/api/test-runs/${run.id}/events`, {
          data: {
            streamToken: run.streamToken,
            testCases: [
              {
                type: 'complete',
                title: 'guest checkout keeps the cart',
                location: 'tests/checkout.spec.ts:5:3',
                status: 'passed',
                duration: 8_400,
                workerIndex: 0,
                parallelIndex: 0,
                startedAt: now - 16_000,
                browser,
              },
              {
                type: 'begin',
                title: 'pays with a saved card',
                location: 'tests/checkout.spec.ts:24:3',
                workerIndex: 0,
                parallelIndex: 0,
                startedAt: now - 7_000,
                browser,
              },
              {
                type: 'step-begin',
                title: 'Click',
                subtitle: "getByRole('button', { name: 'Pay' })",
                location: 'tests/checkout.spec.ts:31:5',
                stepCategory: 'pw:api',
                parentTitle: 'pays with a saved card',
                workerIndex: 0,
                parallelIndex: 0,
                startedAt: now - 6_400,
              },
            ],
          },
        });
        closeStream = holdLiveWorkerStream(base, run.id, run.key, null, 0);

        // The image the worker sends: the checkout as the test's page shows it, its button's box measured there.
        const viewport = { width: 1280, height: 800 };
        const testPage = await page.context().newPage();
        await testPage.setViewportSize(viewport);
        await testPage.setContent(LIVE_VIEW_CHECKOUT);
        const box = await testPage.getByRole('button', { name: 'Pay' }).boundingBox();
        const data = (await testPage.screenshot({ type: 'jpeg', quality: 50 })).toString('base64');
        await testPage.close();

        const test = 'pays with a saved card';
        const call = { title: "Click getByRole('button', { name: 'Pay' })", file: 'tests/checkout.spec.ts', line: 31 };
        const post = (message) =>
          request
            .post(`${base}/api/test-runs/${run.id}/live-view`, {
              headers: { Authorization: `Bearer ${run.key}` },
              data: { shard: null, worker: 0, slot: 0, ...message },
            })
            .catch(() => undefined);
        const send = () =>
          Promise.all([
            post({ type: 'frame', data, call, test }),
            post({
              type: 'call-log',
              test,
              log: {
                id: 'call@58',
                call,
                status: 'running',
                lines: LIVE_VIEW_CALL_LINES,
                point: null,
                target: { count: 1, box, enabled: false },
                viewport,
                ms: 6_400,
                error: null,
              },
            }),
          ]);
        sending = setInterval(send, 400);
        await goto(`/test-runs/${run.id}`);
        await page.getByRole('button', { name: 'Watch worker 1 live' }).first().click({ timeout: 60_000 });
        /** The live view in the lane panel: docked beside the run page when wide, a sheet (a dialog) when narrow. */
        const liveViewIn = async (panel) => {
          await panel.getByTestId('live-frame').waitFor({ timeout: 30_000 });
          await panel.getByTestId('live-target-box').waitFor({ state: 'attached', timeout: 30_000 });
          await panel.getByTestId('live-call-log').waitFor({ timeout: 30_000 });
        };
        await liveViewIn(page.getByTestId('lane-panel'));
        // The worker's sends stop, so every image is of the same call log.
        clearInterval(sending);
        await send();
        await settle();
        await shoot(undefined, { of: '[data-testid="lane-panel"]', pad: 0 });
        await page.setViewportSize({ width: 390, height: 844 });
        await send();
        await liveViewIn(page.getByRole('dialog'));
        await settle();
        await shoot('narrow', { of: '[role="dialog"]', pad: 0 });
      } finally {
        clearInterval(sending);
        closeStream();
        await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: project.liveView === true } });
        if (run) {
          await request.post(`${base}/api/test-runs/${run.id}/finish`, {
            data: { streamToken: run.streamToken, status: 'passed', totalTests: 2 },
          });
        }
      }
    },
  },
  {
    name: 'run-live-view-pages',
    tags: ['docs'],
    out: 'docs',
    description:
      'The live view of a CI run’s worker whose test opened a second page, the card issuer’s check: the pages as tabs over the image, that page picked and shown in place of the checkout, at 1280 px',
    route: '/projects',
    viewport: { width: 1280, height: 1000 },
    outputs: ['run-live-view-pages.png'],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const ok = async (response, what) => {
        if (!response.ok()) throw new Error(`${what}: ${response.status()} ${await response.text()}`);
        return response;
      };
      const { items } = await (await ok(await request.get(`${base}/api/projects/menu`), 'projects')).json();
      const projectId = items.find((p) => p.name === 'web-dashboard')?.id;
      if (!projectId) throw new Error('run-live-view-pages needs the seeded web-dashboard project');
      const project = await (await ok(await request.get(`${base}/api/projects/${projectId}`), 'project')).json();
      let run = null;
      let closeStream = () => {};
      let sending = null;
      try {
        await ok(
          await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: true } }),
          'live view on',
        );
        const setup = await (
          await postRetrying(request, base, '/api/test-runs/setup', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString(), liveView: true },
          })
        ).json();
        const begun = await (
          await postRetrying(request, base, `/api/test-runs/${setup.runId}/begin`, {
            data: { setupToken: setup.setupToken, totalTests: 6 },
          })
        ).json();
        run = { id: setup.runId, key: setup.liveView.key, streamToken: begun.streamToken };
        const test = 'pays with a card that asks for a code';
        await postRetrying(request, base, `/api/test-runs/${run.id}/events`, {
          data: {
            streamToken: run.streamToken,
            testCases: [
              {
                type: 'begin',
                title: test,
                location: 'tests/checkout.spec.ts:42:3',
                workerIndex: 0,
                parallelIndex: 0,
                startedAt: Date.now() - 5_000,
                browser: { projectName: 'chromium', browserName: 'chromium' },
              },
            ],
          },
        });
        closeStream = holdLiveWorkerStream(base, run.id, run.key, null, 0);

        // The two pages the test has open: the checkout it shows, and the issuer's check it opened as a popup.
        const viewport = { width: 1280, height: 800 };
        const shotOf = async (html, size) => {
          const testPage = await page.context().newPage();
          await testPage.setViewportSize(size);
          await testPage.setContent(html);
          const image = await testPage.screenshot({ type: 'jpeg', quality: 50 });
          await testPage.close();
          return image;
        };
        const checkout = await shotOf(LIVE_VIEW_CHECKOUT, viewport);
        const issuer = await shotOf(LIVE_VIEW_ISSUER_CHECK, { width: 480, height: 640 });
        const pages = [
          { page: 'p1', url: 'https://shop.example.test/checkout', ...viewport, shown: true },
          { page: 'p2', url: 'https://bank.example.test/3ds/verify', width: 480, height: 640, shown: false },
        ];
        const id = { shard: null, worker: 0, slot: 0 };
        const call = { title: "Click getByRole('button', { name: 'Pay' })", file: 'tests/checkout.spec.ts', line: 51 };
        const post = (message) =>
          request
            .post(`${base}/api/test-runs/${run.id}/live-view`, {
              headers: { Authorization: `Bearer ${run.key}` },
              data: { ...id, ...message },
            })
            .catch(() => undefined);
        const postFrame = (image, pageId) =>
          request
            .post(`${base}/api/test-runs/${run.id}/live-view`, {
              headers: { Authorization: `Bearer ${run.key}`, 'Content-Type': 'application/vnd.piwi.live-frame' },
              data: liveMessage({ type: 'frame', ...id, call, test, at: Date.now(), page: pageId }, image),
            })
            .catch(() => undefined);
        const send = () =>
          Promise.all([postFrame(checkout, undefined), postFrame(issuer, 'p2'), post({ type: 'pages', pages, test })]);
        sending = setInterval(send, 400);
        await goto(`/test-runs/${run.id}`);
        await page.getByRole('button', { name: 'Watch worker 1 live' }).first().click({ timeout: 60_000 });
        const panel = page.getByTestId('lane-panel');
        await panel.getByTestId('live-frame').waitFor({ timeout: 30_000 });
        const tabs = panel.getByTestId('desktop-lane-pages');
        await tabs.waitFor({ timeout: 30_000 });
        await tabs.getByRole('button', { name: /bank\.example\.test/ }).click();
        await tabs.getByRole('button', { name: /bank\.example\.test/, pressed: true }).waitFor({ timeout: 30_000 });
        // The worker's sends stop, so the capture holds the picked page's image.
        clearInterval(sending);
        await send();
        await send();
        await settle();
        await shoot(undefined, { of: '[data-testid="lane-panel"]', pad: 0 });
      } finally {
        clearInterval(sending);
        closeStream();
        await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: project.liveView === true } });
        if (run) {
          await request.post(`${base}/api/test-runs/${run.id}/finish`, {
            data: { streamToken: run.streamToken, status: 'passed', totalTests: 1 },
          });
        }
      }
    },
  },
  {
    name: 'run-live-view-held',
    description:
      'A failed CI test held at its failure for the people who may control the run, in the lane panel: Failed, held at its line, until when, the failure, the CI job’s timeout, and Let it go, at 1280 and 390 px',
    route: '/projects',
    viewport: { width: 1280, height: 1000 },
    outputs: ['run-live-view-held.png', 'run-live-view-held-narrow.png'],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const ok = async (response, what) => {
        if (!response.ok()) throw new Error(`${what}: ${response.status()} ${await response.text()}`);
        return response;
      };
      const { items } = await (await ok(await request.get(`${base}/api/projects/menu`), 'projects')).json();
      const projectId = items.find((p) => p.name === 'web-dashboard')?.id;
      if (!projectId)
        throw new Error('run-live-view-held needs the seeded web-dashboard project (npm run app:seed:dev)');
      const project = await (await ok(await request.get(`${base}/api/projects/${projectId}`), 'project')).json();
      let run = null;
      let closeStream = () => {};
      let sending = null;
      try {
        await ok(
          await request.patch(`${base}/api/projects/${projectId}`, {
            data: { liveView: true, liveViewHold: true, liveViewHoldMinutes: 5 },
          }),
          'hold on',
        );
        const setup = await (
          await postRetrying(request, base, '/api/test-runs/setup', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString(), liveView: true },
          })
        ).json();
        const begun = await (
          await postRetrying(request, base, `/api/test-runs/${setup.runId}/begin`, {
            data: { setupToken: setup.setupToken, totalTests: 6 },
          })
        ).json();
        run = { id: setup.runId, key: setup.liveView.key, streamToken: begun.streamToken };
        const test = 'pays with a saved card';
        await postRetrying(request, base, `/api/test-runs/${run.id}/events`, {
          data: {
            streamToken: run.streamToken,
            testCases: [
              {
                type: 'begin',
                title: test,
                location: 'tests/checkout.spec.ts:24:3',
                workerIndex: 0,
                parallelIndex: 0,
                startedAt: Date.now() - 9_000,
                browser: { projectName: 'chromium', browserName: 'chromium' },
              },
            ],
          },
        });
        closeStream = holdLiveWorkerStream(base, run.id, run.key, null, 0, 'hold');
        const viewport = { width: 1280, height: 800 };
        const testPage = await page.context().newPage();
        await testPage.setViewportSize(viewport);
        await testPage.setContent(LIVE_VIEW_CHECKOUT);
        const data = (await testPage.screenshot({ type: 'jpeg', quality: 50 })).toString('base64');
        await testPage.close();
        const post = (message) =>
          request.post(`${base}/api/test-runs/${run.id}/live-view`, {
            headers: { Authorization: `Bearer ${run.key}` },
            data: { shard: null, worker: 0, slot: 0, ...message },
          });
        const failure = {
          title: 'Failed: expect(locator).toBeEnabled() failed',
          file: 'tests/checkout.spec.ts',
          line: 31,
        };
        await goto(`/test-runs/${run.id}`);
        // The worker sends its page while someone watches it.
        sending = setInterval(
          () => void post({ type: 'frame', data, call: failure, test }).catch(() => undefined),
          400,
        );
        await page.getByRole('button', { name: 'Watch worker 1 live' }).first().click({ timeout: 60_000 });
        // Docked beside the run page when wide, a sheet when narrow.
        await page.getByTestId('live-frame').waitFor({ timeout: 30_000 });
        await ok(
          await post({ type: 'stop', stop: { reason: 'held', call: failure, test, until: Date.now() + 5 * 60_000 } }),
          'held stop',
        );
        await page.getByTestId('live-held-panel').waitFor({ timeout: 30_000 });
        clearInterval(sending);
        await settle();
        await shoot(undefined, { of: '[data-testid="lane-panel"]', pad: 0 });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByRole('dialog').getByTestId('live-held-panel').waitFor({ timeout: 30_000 });
        await settle();
        await shoot('narrow', { of: '[role="dialog"]', pad: 0 });
      } finally {
        clearInterval(sending);
        closeStream();
        await request.patch(`${base}/api/projects/${projectId}`, {
          data: {
            liveView: project.liveView === true,
            liveViewHold: project.liveViewHold === true,
            liveViewHoldMinutes: project.liveViewHoldMinutes ?? 5,
          },
        });
        if (run) {
          await request.post(`${base}/api/test-runs/${run.id}/finish`, {
            data: { streamToken: run.streamToken, status: 'failed', totalTests: 1 },
          });
        }
      }
    },
  },
  {
    name: 'run-live-view-ci-paused',
    description:
      'A CI test paused for the people who may control the run, in the lane panel: Pause asked from the panel, then Paused, until when, the call it stopped before, the CI job’s timeout, and Resume and End the test, at 1280 and 390 px',
    route: '/projects',
    viewport: { width: 1280, height: 1000 },
    outputs: ['run-live-view-ci-paused.png', 'run-live-view-ci-paused-narrow.png'],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const ok = async (response, what) => {
        if (!response.ok()) throw new Error(`${what}: ${response.status()} ${await response.text()}`);
        return response;
      };
      const { items } = await (await ok(await request.get(`${base}/api/projects/menu`), 'projects')).json();
      const projectId = items.find((p) => p.name === 'web-dashboard')?.id;
      if (!projectId)
        throw new Error('run-live-view-ci-paused needs the seeded web-dashboard project (npm run app:seed:dev)');
      const project = await (await ok(await request.get(`${base}/api/projects/${projectId}`), 'project')).json();
      let run = null;
      let closeStream = () => {};
      let sending = null;
      try {
        await ok(
          await request.patch(`${base}/api/projects/${projectId}`, {
            data: { liveView: true, liveViewHold: true, liveViewHoldMinutes: 5, liveViewPause: true },
          }),
          'pause on',
        );
        const setup = await (
          await postRetrying(request, base, '/api/test-runs/setup', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString(), liveView: true },
          })
        ).json();
        const begun = await (
          await postRetrying(request, base, `/api/test-runs/${setup.runId}/begin`, {
            data: { setupToken: setup.setupToken, totalTests: 6 },
          })
        ).json();
        run = { id: setup.runId, key: setup.liveView.key, streamToken: begun.streamToken };
        const test = 'pays with a saved card';
        await postRetrying(request, base, `/api/test-runs/${run.id}/events`, {
          data: {
            streamToken: run.streamToken,
            testCases: [
              {
                type: 'begin',
                title: test,
                location: 'tests/checkout.spec.ts:24:3',
                workerIndex: 0,
                parallelIndex: 0,
                startedAt: Date.now() - 9_000,
                browser: { projectName: 'chromium', browserName: 'chromium' },
              },
            ],
          },
        });
        closeStream = holdLiveWorkerStream(base, run.id, run.key, null, 0, 'hold,pause');
        const viewport = { width: 1280, height: 800 };
        const testPage = await page.context().newPage();
        await testPage.setViewportSize(viewport);
        await testPage.setContent(LIVE_VIEW_CHECKOUT);
        const data = (await testPage.screenshot({ type: 'jpeg', quality: 50 })).toString('base64');
        await testPage.close();
        const post = (message) =>
          request.post(`${base}/api/test-runs/${run.id}/live-view`, {
            headers: { Authorization: `Bearer ${run.key}` },
            data: { shard: null, worker: 0, slot: 0, ...message },
          });
        const failure = {
          title: "Click getByRole('button', { name: 'Pay' })",
          file: 'tests/checkout.spec.ts',
          line: 31,
        };
        await goto(`/test-runs/${run.id}`);
        // The worker sends its page while someone watches it.
        sending = setInterval(
          () => void post({ type: 'frame', data, call: failure, test }).catch(() => undefined),
          400,
        );
        await page.getByRole('button', { name: 'Watch worker 1 live' }).first().click({ timeout: 60_000 });
        // Docked beside the run page when wide, a sheet when narrow.
        await page.getByTestId('live-frame').waitFor({ timeout: 30_000 });
        // Pause, asked from the panel, then the worker's paused stop.
        await page.getByTestId('live-control-pause').click({ timeout: 30_000 });
        await ok(
          await post({ type: 'stop', stop: { reason: 'pause', call: failure, test, until: Date.now() + 5 * 60_000 } }),
          'paused stop',
        );
        await page.getByTestId('live-paused-panel').waitFor({ timeout: 30_000 });
        clearInterval(sending);
        await settle();
        await shoot(undefined, { of: '[data-testid="lane-panel"]', pad: 0 });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByRole('dialog').getByTestId('live-paused-panel').waitFor({ timeout: 30_000 });
        await settle();
        await shoot('narrow', { of: '[role="dialog"]', pad: 0 });
      } finally {
        clearInterval(sending);
        closeStream();
        await request.patch(`${base}/api/projects/${projectId}`, {
          data: {
            liveView: project.liveView === true,
            liveViewHold: project.liveViewHold === true,
            liveViewHoldMinutes: project.liveViewHoldMinutes ?? 5,
            liveViewPause: project.liveViewPause === true,
          },
        });
        if (run) {
          await request.post(`${base}/api/test-runs/${run.id}/finish`, {
            data: { streamToken: run.streamToken, status: 'passed', totalTests: 1 },
          });
        }
      }
    },
  },
  {
    name: 'run-live-view-paused',
    description:
      'The live view of a shared run’s worker whose test a developer paused two minutes ago: its row and the lane panel both say Paused for 2 minutes at the call it waits at, with no running time, at 1280 and 390 px',
    route: '/projects',
    viewport: { width: 1280, height: 900 },
    outputs: ['run-live-view-paused.png', 'run-live-view-paused-narrow.png'],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const ok = async (response, what) => {
        if (!response.ok()) throw new Error(`${what}: ${response.status()} ${await response.text()}`);
        return response;
      };
      const { items } = await (await ok(await request.get(`${base}/api/projects/menu`), 'projects')).json();
      const projectId = items.find((p) => p.name === 'web-dashboard')?.id;
      if (!projectId) throw new Error('run-live-view-paused needs the seeded web-dashboard project');
      const project = await (await ok(await request.get(`${base}/api/projects/${projectId}`), 'project')).json();
      let run = null;
      let closeStream = () => {};
      let sending = null;
      try {
        await ok(
          await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: true } }),
          'live view on',
        );
        const setup = await (
          await postRetrying(request, base, '/api/test-runs/setup', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString(), liveView: true },
          })
        ).json();
        const begun = await (
          await postRetrying(request, base, `/api/test-runs/${setup.runId}/begin`, {
            data: { setupToken: setup.setupToken, totalTests: 4 },
          })
        ).json();
        run = { id: setup.runId, key: setup.liveView.key, streamToken: begun.streamToken };
        const test = 'places an order';
        const attempt = {
          title: test,
          location: 'tests/checkout.spec.ts:12:3',
          retries: 0,
          workerIndex: 0,
          parallelIndex: 0,
          browser: { projectName: 'chromium', browserName: 'chromium' },
        };
        await postRetrying(request, base, `/api/test-runs/${run.id}/events`, {
          data: {
            streamToken: run.streamToken,
            testCases: [{ type: 'begin', ...attempt, startedAt: Date.now() - 9_000 }],
          },
        });
        closeStream = holdLiveWorkerStream(base, run.id, run.key, null, 0);

        const viewport = { width: 1280, height: 800 };
        const testPage = await page.context().newPage();
        await testPage.setViewportSize(viewport);
        await testPage.setContent(LIVE_VIEW_CHECKOUT);
        const data = (await testPage.screenshot({ type: 'jpeg', quality: 50 })).toString('base64');
        await testPage.close();

        const call = {
          title: "Check getByRole('checkbox', { name: 'I accept the terms' })",
          file: 'tests/pages/checkout-page.ts',
          line: 19,
        };
        const post = (message) =>
          request
            .post(`${base}/api/test-runs/${run.id}/live-view`, {
              headers: { Authorization: `Bearer ${run.key}` },
              data: { shard: null, worker: 0, slot: 0, ...message },
            })
            .catch(() => undefined);
        const send = () =>
          Promise.all([
            post({ type: 'frame', data, call, test }),
            post({
              type: 'call-log',
              test,
              log: {
                id: 'call@41',
                call,
                status: 'running',
                lines: ["- waiting for getByRole('checkbox', { name: 'I accept the terms' })"],
                point: null,
                target: null,
                viewport,
                ms: 1_200,
                error: null,
              },
            }),
          ]);
        sending = setInterval(send, 400);
        // The stop as a reporter says it with the live view on: its worker at once, its run's stream since when.
        await post({ type: 'stop', stop: { reason: 'pause', call, test } });
        await postRetrying(request, base, `/api/test-runs/${run.id}/events`, {
          data: {
            streamToken: run.streamToken,
            testCases: [
              {
                type: 'test-stopped',
                ...attempt,
                stop: { ...call, reason: 'pause', bar: true, since: Date.now() - 2 * 60_000 - 15_000, pausedMs: 0 },
              },
            ],
          },
        });
        await goto(`/test-runs/${run.id}`);
        await page.getByTestId('live-paused').first().waitFor({ timeout: 60_000 });
        await page
          .getByRole('button', { name: /^Watch worker \d+ live$/ })
          .first()
          .click({ timeout: 60_000 });
        const panel = page.getByTestId('lane-panel');
        await panel.getByTestId('live-frame').waitFor({ timeout: 30_000 });
        await panel.locator('[data-testid="live-call-state"][data-stop="pause"]').waitFor({ timeout: 30_000 });
        clearInterval(sending);
        await send();
        await settle();
        await shoot();
        await page.setViewportSize({ width: 390, height: 844 });
        await send();
        await settle();
        await shoot('narrow', { of: '[data-testid="lane-panel"]', pad: 0 });
      } finally {
        clearInterval(sending);
        closeStream();
        await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: project.liveView === true } });
        if (run) {
          await request.post(`${base}/api/test-runs/${run.id}/finish`, {
            data: { streamToken: run.streamToken, status: 'passed', totalTests: 1 },
          });
        }
      }
    },
  },
  {
    name: 'run-live-view-layers',
    description:
      'The lane panel of a CI run’s worker with its layers: the filmstrip of the test’s calls, the page’s events (an API call, a console error, a request pending, then failing with the backend’s exception under it) and its text, masked, with the element the call waits on marked, at 1280 px; at 390 px the sheet’s filmstrip with one image larger, then its events and its text searched',
    route: '/projects',
    viewport: { width: 1280, height: 1500 },
    outputs: ['run-live-view-layers.png', 'run-live-view-layers-narrow.png', 'run-live-view-layers-narrow-text.png'],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const ok = async (response, what) => {
        if (!response.ok()) throw new Error(`${what}: ${response.status()} ${await response.text()}`);
        return response;
      };
      const { items } = await (await ok(await request.get(`${base}/api/projects/menu`), 'projects')).json();
      const projectId = items.find((p) => p.name === 'web-dashboard')?.id;
      if (!projectId) {
        throw new Error('run-live-view-layers needs the seeded web-dashboard project (npm run app:seed:dev)');
      }
      const project = await (await ok(await request.get(`${base}/api/projects/${projectId}`), 'project')).json();
      let run = null;
      let closeStream = () => {};
      let sending = null;
      try {
        await ok(
          await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: true } }),
          'live view on',
        );
        // A CI run's setup and begin, as the reporter's global setup asks for them, and its worker's stream.
        const setup = await (
          await postRetrying(request, base, '/api/test-runs/setup', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString(), liveView: true },
          })
        ).json();
        const begun = await (
          await postRetrying(request, base, `/api/test-runs/${setup.runId}/begin`, {
            data: { setupToken: setup.setupToken, totalTests: 6 },
          })
        ).json();
        run = { id: setup.runId, key: setup.liveView.key, streamToken: begun.streamToken };
        const test = 'pays with a saved card';
        const now = Date.now();
        const browser = { projectName: 'chromium', browserName: 'chromium' };
        await postRetrying(request, base, `/api/test-runs/${run.id}/events`, {
          data: {
            streamToken: run.streamToken,
            testCases: [
              {
                type: 'begin',
                title: test,
                location: 'tests/checkout.spec.ts:24:3',
                workerIndex: 0,
                parallelIndex: 0,
                startedAt: now - 21_000,
                browser,
              },
              {
                type: 'step-begin',
                title: 'Click',
                subtitle: "getByRole('button', { name: 'Pay' })",
                location: 'tests/checkout.spec.ts:31:5',
                stepCategory: 'pw:api',
                parentTitle: test,
                workerIndex: 0,
                startedAt: now - 6_400,
              },
            ],
          },
        });
        const client = base.startsWith('https:') ? https : http;
        const stream = client.request(`${base}/api/test-runs/${run.id}/live-view?worker=0&slot=0`, {
          headers: { Accept: 'text/event-stream', Authorization: `Bearer ${run.key}` },
        });
        stream.on('response', (response) => response.resume());
        stream.on('error', () => {});
        stream.end();
        closeStream = () => stream.destroy();

        // The page the worker is on, its card and password fields painted over as the worker masks them, and the
        // image of each call of its filmstrip.
        const viewport = { width: 1280, height: 800 };
        const testPage = await page.context().newPage();
        await testPage.setViewportSize(viewport);
        const paint = async (fill) => {
          await testPage.setContent(LIVE_VIEW_CHECKOUT);
          await testPage.evaluate((values) => {
            const [email, card, password] = document.querySelectorAll('input');
            email.value = values.email ?? '';
            card.value = values.card ?? '';
            password.value = values.password ?? '';
          }, fill);
        };
        const masked = async () => {
          const style = await testPage.addStyleTag({
            content: 'label:nth-of-type(n+2) input { background: #9aa5b1 !important; color: transparent !important }',
          });
          const image = await testPage.screenshot({ type: 'jpeg', quality: 50 });
          await style.evaluate((node) => node.remove());
          return image;
        };
        const thumbs = [];
        for (const [i, shot] of LIVE_LAYERS_CALLS.entries()) {
          await paint(shot.fill);
          const image = await sharp(await masked())
            .resize({ width: 320 })
            .jpeg({ quality: 60 })
            .toBuffer();
          thumbs.push({ ...shot, index: i + 1, image });
        }
        await paint(LIVE_LAYERS_CALLS.at(-1).fill);
        const box = await testPage.getByRole('button', { name: 'Pay' }).boundingBox();
        const frame = (await masked()).toString('base64');
        const text = await testPage.ariaSnapshot({ mode: 'ai' });
        await testPage.close();

        const id = { shard: null, worker: 0, slot: 0 };
        const call = { title: "Click getByRole('button', { name: 'Pay' })", file: 'tests/checkout.spec.ts', line: 31 };
        const post = (message) =>
          request
            .post(`${base}/api/test-runs/${run.id}/live-view`, {
              headers: { Authorization: `Bearer ${run.key}` },
              data: { ...id, test, ...message },
            })
            .catch(() => undefined);
        const send = () =>
          Promise.all([
            post({ type: 'frame', data: frame, call }),
            post({
              type: 'call-log',
              log: {
                id: 'call@58',
                call,
                status: 'running',
                lines: LIVE_VIEW_CALL_LINES,
                point: null,
                target: { count: 1, box, enabled: false },
                viewport,
                ms: 6_400,
                error: null,
              },
            }),
          ]);
        sending = setInterval(send, 400);
        await goto(`/test-runs/${run.id}`);
        await page.evaluate(() => localStorage.setItem('piwi-lane-panel-width', '40'));
        await page
          .getByRole('button', { name: /^Watch worker \d+ live$/ })
          .first()
          .click({ timeout: 60_000 });
        const panel = page.getByTestId('lane-panel');
        await panel.getByTestId('live-frame').waitFor({ timeout: 30_000 });
        await panel.getByTestId('live-call-log').waitFor({ timeout: 30_000 });

        // The layers, as the worker posts them while the panel shows them.
        const at = Date.now() - 4_000;
        for (const [i, event] of LIVE_LAYERS_EVENTS.entries()) {
          await post({ type: 'page-event', event, at: at + i * 500 });
        }
        for (const thumb of thumbs) {
          const header = {
            type: 'thumb',
            ...id,
            test,
            thumb: { call: thumb.call, title: thumb.title, index: thumb.index, width: 320, height: 200, at: at },
          };
          await request.post(`${base}/api/test-runs/${run.id}/live-view`, {
            headers: { Authorization: `Bearer ${run.key}`, 'Content-Type': 'application/vnd.piwi.live-frame' },
            data: liveMessage(header, thumb.image),
          });
        }
        await panel
          .getByTestId('lane-film-shot')
          .nth(thumbs.length - 1)
          .waitFor({ timeout: 30_000 });
        if ((await panel.getByTestId('live-text-section').getAttribute('data-state')) !== 'open') {
          await panel.getByRole('button', { name: 'Page text' }).click();
        }
        await post({ type: 'text', text: { call: null, source: 'snapshot', text, cut: false, at: Date.now() } });
        await panel.getByTestId('live-text').waitFor({ timeout: 30_000 });
        // The worker's sends stop, so every image is of the same call log.
        clearInterval(sending);
        await send();
        await page.mouse.move(0, 0);
        await settle();
        await shoot();

        // At 390 px, in the sheet: the filmstrip with one of its images larger, then the events and the text searched.
        await page.setViewportSize({ width: 390, height: 844 });
        await send();
        await settle();
        const sheet = page.getByRole('dialog');
        await sheet.getByTestId('lane-film-shot').nth(2).click();
        await sheet.getByTestId('live-filmstrip').evaluate((node) => node.scrollIntoView({ block: 'start' }));
        await settle();
        await shoot('narrow', { of: '[role="dialog"]', pad: 0 });
        await sheet.getByTestId('lane-film-shot').nth(2).click();
        await sheet.getByTestId('live-text-search').fill('card');
        await sheet.getByTestId('live-text-search').scrollIntoViewIfNeeded();
        await settle();
        await shoot('narrow-text', { of: '[role="dialog"]', pad: 0 });
        await sheet.getByTestId('live-text-search').fill('');
      } finally {
        clearInterval(sending);
        closeStream();
        await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: project.liveView === true } });
        if (run) {
          await request.post(`${base}/api/test-runs/${run.id}/finish`, {
            data: { streamToken: run.streamToken, status: 'passed', totalTests: 2 },
          });
        }
      }
    },
  },
  {
    name: 'run-live-inspect',
    description:
      'The lane panel of a CI run’s worker with Inspect open: the page at the test’s latest call as a document, its stylesheet inlined, the Pay button outlined at the click’s action, Before / Action / After and the calls whose page came, at 1280 px; the same in the sheet at 390 px; then Open in the trace view: the trace view of the running test, built from the trace lines the worker sends, the click still running, also at 390 px',
    route: '/projects',
    viewport: { width: 1280, height: 1400 },
    outputs: [
      'run-live-inspect.png',
      'run-live-inspect-narrow.png',
      'run-live-inspect-trace.png',
      'run-live-inspect-trace-narrow.png',
    ],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const ok = async (response, what) => {
        if (!response.ok()) throw new Error(`${what}: ${response.status()} ${await response.text()}`);
        return response;
      };
      const { items } = await (await ok(await request.get(`${base}/api/projects/menu`), 'projects')).json();
      const projectId = items.find((p) => p.name === 'web-dashboard')?.id;
      if (!projectId) throw new Error('run-live-inspect needs the seeded web-dashboard project (npm run app:seed:dev)');
      const project = await (await ok(await request.get(`${base}/api/projects/${projectId}`), 'project')).json();
      let run = null;
      let closeStream = () => {};
      let sending = null;
      try {
        await ok(
          await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: true } }),
          'live view on',
        );
        const setup = await (
          await postRetrying(request, base, '/api/test-runs/setup', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString(), liveView: true },
          })
        ).json();
        const begun = await (
          await postRetrying(request, base, `/api/test-runs/${setup.runId}/begin`, {
            data: { setupToken: setup.setupToken, totalTests: 6 },
          })
        ).json();
        run = { id: setup.runId, key: setup.liveView.key, streamToken: begun.streamToken };
        const test = 'pays with a saved card';
        await postRetrying(request, base, `/api/test-runs/${run.id}/events`, {
          data: {
            streamToken: run.streamToken,
            testCases: [
              {
                type: 'begin',
                title: test,
                location: 'tests/checkout.spec.ts:24:3',
                workerIndex: 0,
                parallelIndex: 0,
                startedAt: Date.now() - 21_000,
                browser: { projectName: 'chromium', browserName: 'chromium' },
              },
            ],
          },
        });
        const client = base.startsWith('https:') ? https : http;
        const stream = client.request(`${base}/api/test-runs/${run.id}/live-view?worker=0&slot=0`, {
          headers: { Accept: 'text/event-stream', Authorization: `Bearer ${run.key}` },
        });
        stream.on('response', (response) => response.resume());
        stream.on('error', () => {});
        stream.end();
        closeStream = () => stream.destroy();

        // The page the worker is on, as its image shows it, its card and password fields painted over.
        const testPage = await page.context().newPage();
        await testPage.setViewportSize({ width: 1280, height: 800 });
        await testPage.setContent(LIVE_VIEW_CHECKOUT);
        const style = await testPage.addStyleTag({
          content: 'label:nth-of-type(n+2) input { background: #9aa5b1 !important; color: transparent !important }',
        });
        const frame = (await testPage.screenshot({ type: 'jpeg', quality: 50 })).toString('base64');
        await style.evaluate((node) => node.remove());
        await testPage.close();

        const id = { shard: null, worker: 0, slot: 0 };
        const call = {
          title: "Click getByRole('button', { name: 'Pay €84.90' })",
          file: 'tests/checkout.spec.ts',
          line: 31,
        };
        const post = (data, headers = {}) =>
          request
            .post(`${base}/api/test-runs/${run.id}/live-view`, {
              headers: { Authorization: `Bearer ${run.key}`, ...headers },
              data,
            })
            .catch(() => undefined);
        const send = () => post({ ...id, test, type: 'frame', data: frame, call });
        sending = setInterval(send, 500);
        await goto(`/test-runs/${run.id}`);
        await page.evaluate(() => localStorage.setItem('piwi-lane-panel-width', '44'));
        await page
          .getByRole('button', { name: /^Watch worker \d+ live$/ })
          .first()
          .click({ timeout: 60_000 });
        const panel = page.getByTestId('lane-panel');
        await panel.getByTestId('live-frame').waitFor({ timeout: 30_000 });

        if ((await panel.getByTestId('live-inspect-section').getAttribute('data-state')) !== 'open') {
          await panel.getByRole('button', { name: 'Inspect', exact: true }).click();
        }
        await panel.getByText('Waiting for the page at the test’s next call').waitFor({ timeout: 30_000 });
        // The page's stylesheet, then its snapshot at each call, as the worker posts them while Inspect is open.
        const css = LIVE_VIEW_CHECKOUT.slice(
          LIVE_VIEW_CHECKOUT.indexOf('<style>') + 7,
          LIVE_VIEW_CHECKOUT.indexOf('</style>'),
        );
        const sha1 = `${createHash('sha1').update(css).digest('hex')}.css`;
        const binary = { 'Content-Type': 'application/vnd.piwi.live-frame' };
        await post(liveMessage({ type: 'resource', ...id, sha1, contentType: 'text/css' }, Buffer.from(css)), binary);
        const field = (label, attrs) => ['LABEL', {}, `${label} `, ['INPUT', attrs]];
        const checkout = (values, button) => [
          'HTML',
          {},
          ['HEAD', {}, ['LINK', { rel: 'stylesheet', href: '/assets/checkout.css' }]],
          [
            'BODY',
            {},
            ['HEADER', {}, 'Checkout'],
            [
              'MAIN',
              {},
              [
                'SECTION',
                {},
                ['H2', {}, 'Payment'],
                field('Email', { __playwright_value_: values.email ?? '' }),
                field('Card number', { __playwright_value_: values.card ?? '' }),
                field('Password', { type: 'password', __playwright_value_: values.password ?? '' }),
                ['P', { class: 'note' }, values.note ?? ''],
                ['BUTTON', button, 'Pay €84.90'],
              ],
              [
                'SECTION',
                {},
                ['H2', {}, 'Order'],
                ['DIV', { class: 'row' }, ['SPAN', {}, 'Running shoes'], ['SPAN', {}, '€79.90']],
                ['DIV', { class: 'row' }, ['SPAN', {}, 'Delivery'], ['SPAN', {}, '€5.00']],
                ['HR', {}],
                ['DIV', { class: 'row' }, ['B', {}, 'Total'], ['B', {}, '€84.90']],
              ],
            ],
          ],
        ];
        const filled = { email: 'jo@example.test', card: '<hidden>', password: '<hidden>' };
        const moments = [
          ['call@41', 'Navigate to "/checkout"', 'after', {}, { disabled: '' }],
          [
            'call@47',
            'Fill "jo@example.test" getByLabel(\'Email\')',
            'after',
            { email: filled.email },
            { disabled: '' },
          ],
          ['call@52', "Fill getByLabel('Card number')", 'after', { ...filled, password: '' }, { disabled: '' }],
          ['call@55', "Fill getByLabel('Password')", 'after', filled, {}],
          ['call@58', call.title, 'before', { ...filled, note: 'Checking your card…' }, {}],
          ['call@58', call.title, 'action', { ...filled, note: 'Checking your card…' }, { __playwright_target__: '' }],
        ];
        for (const [index, [callId, title, phase, values, button]] of moments.entries()) {
          const json = {
            html: checkout(values, button),
            frameUrl: 'https://shop.example.test/checkout',
            viewport: { width: 1280, height: 800 },
          };
          const header = {
            type: 'snapshot',
            ...id,
            call: callId,
            title,
            phase,
            page: 'page@3',
            frame: 'frame@4',
            main: true,
            full: true,
            index,
            at: Date.now(),
            resources: [{ url: 'https://shop.example.test/assets/checkout.css', sha1 }],
            test,
          };
          await post(liveMessage(header, Buffer.from(JSON.stringify(json))), binary);
        }
        const inspect = panel.getByTestId('live-inspect');
        const shown = inspect.getByTestId('live-inspect-frame').locator('iframe').contentFrame();
        await shown.getByRole('button', { name: 'Pay €84.90' }).waitFor({ timeout: 30_000 });
        clearInterval(sending);
        await send();
        await inspect.scrollIntoViewIfNeeded();
        await page.mouse.move(0, 0);
        await settle();
        await shoot();

        // At 390 px, in the sheet.
        await page.setViewportSize({ width: 390, height: 844 });
        await send();
        const sheet = page.getByRole('dialog');
        await sheet
          .getByTestId('live-inspect-frame')
          .locator('iframe')
          .contentFrame()
          .getByRole('button', { name: 'Pay €84.90' })
          .waitFor({ timeout: 30_000 });
        await sheet.getByTestId('live-inspect').evaluate((node) => node.scrollIntoView({ block: 'start' }));
        await settle();
        await shoot('narrow', { of: '[role="dialog"]', pad: 0 });

        // The trace lines of the same calls, as the worker sends them while Inspect is open: a page's snapshot without
        // the page, the click still waiting on the button.
        const start = Date.now() - 21_000;
        const lines = [
          {
            version: 8,
            type: 'context-options',
            browserName: 'chromium',
            platform: 'linux',
            wallTime: start,
            monotonicTime: 0,
            sdkLanguage: 'javascript',
            options: { viewport: { width: 1280, height: 800 } },
          },
        ];
        const steps = [
          ['call@41', 'goto', 'page.goto', { url: '/checkout' }, 'Navigate to "/checkout"', 1_000, 1_900],
          [
            'call@47',
            'fill',
            'locator.fill',
            { selector: 'internal:label="Email"i', value: 'jo@example.test' },
            moments[1][1],
            3_000,
            3_400,
          ],
          [
            'call@52',
            'fill',
            'locator.fill',
            { selector: 'internal:label="Card number"i', value: '<hidden>' },
            moments[2][1],
            4_000,
            4_300,
          ],
          [
            'call@55',
            'fill',
            'locator.fill',
            { selector: 'internal:label="Password"i', value: '<hidden>' },
            moments[3][1],
            5_000,
            5_300,
          ],
          [
            'call@58',
            'click',
            'locator.click',
            { selector: 'internal:role=button[name="Pay €84.90"i]' },
            call.title,
            6_000,
            null,
          ],
        ];
        for (const [callId, method, apiName, params, title, at, end] of steps) {
          lines.push({
            type: 'before',
            callId,
            startTime: at,
            apiName,
            class: 'Frame',
            method,
            params,
            title,
            pageId: 'page@3',
          });
          for (const [moment, , phase] of moments.filter(([id]) => id === callId)) {
            lines.push({
              type: 'frame-snapshot',
              snapshot: {
                callId: moment,
                phase,
                pageId: 'page@3',
                frameId: 'frame@4',
                frameUrl: 'https://shop.example.test/checkout',
                timestamp: at + 50,
                viewport: { width: 1280, height: 800 },
              },
            });
          }
          if (end) lines.push({ type: 'after', callId, endTime: end });
        }
        lines.push(
          {
            type: 'log',
            callId: 'call@58',
            time: 6_010,
            message: "waiting for getByRole('button', { name: 'Pay €84.90' })",
          },
          {
            type: 'log',
            callId: 'call@58',
            time: 6_100,
            message: '  - locator resolved to <button>Pay €84.90</button>',
          },
          { type: 'log', callId: 'call@58', time: 6_200, message: '  - element is not enabled' },
        );
        const text = lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
        await page.setViewportSize({ width: 1280, height: 900 });
        sending = setInterval(send, 500);
        await goto(`/test-runs/${run.id}/live-trace?worker=0&slot=0`);
        // The page's own watch has Inspect open: the worker sends its lines to it.
        await page
          .getByText(/No action of this worker/)
          .first()
          .waitFor({ timeout: 60_000 });
        await ok(
          await request.post(`${base}/api/test-runs/${run.id}/live-view`, {
            headers: { Authorization: `Bearer ${run.key}`, ...binary },
            data: liveMessage(
              { type: 'trace-lines', ...id, stream: 1, file: 'trace', from: 0, test },
              Buffer.from(text),
            ),
          }),
          'trace lines',
        );
        // The click still waiting on the button, its call log so far.
        await page.getByText(call.title, { exact: true }).first().click({ timeout: 60_000 });
        await page.getByRole('tab', { name: 'Log' }).click();
        await page.getByText('element is not enabled').first().waitFor({ timeout: 30_000 });
        clearInterval(sending);
        await page.mouse.move(0, 0);
        await settle();
        await shoot('trace');

        // At 390 px.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByText('element is not enabled').first().waitFor({ timeout: 30_000 });
        await settle();
        await shoot('trace-narrow');
      } finally {
        clearInterval(sending);
        closeStream();
        await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: project.liveView === true } });
        if (run) {
          await request.post(`${base}/api/test-runs/${run.id}/finish`, {
            data: { streamToken: run.streamToken, status: 'passed', totalTests: 2 },
          });
        }
      }
    },
  },
  {
    name: 'run-watch-all',
    description:
      'Watch all on a running CI run of four workers: a tile of each worker’s page with its test and step, and a click showing one in full in the lane panel, at 1280 px; the tiles alone at 390 px',
    route: '/projects',
    viewport: { width: 1280, height: 900 },
    outputs: ['run-watch-all.png', 'run-watch-all-narrow.png'],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const ok = async (response, what) => {
        if (!response.ok()) throw new Error(`${what}: ${response.status()} ${await response.text()}`);
        return response;
      };
      const { items } = await (await ok(await request.get(`${base}/api/projects/menu`), 'projects')).json();
      const projectId = items.find((p) => p.name === 'web-dashboard')?.id;
      if (!projectId) throw new Error('run-watch-all needs the seeded web-dashboard project (npm run app:seed:dev)');
      const project = await (await ok(await request.get(`${base}/api/projects/${projectId}`), 'project')).json();
      let run = null;
      const closers = [];
      let sending = null;
      // Each worker's test: its title, its step and the page it is on.
      const lanes = [
        {
          test: 'pays with a saved card',
          step: ['Click', "getByRole('button', { name: 'Pay' })"],
          html: LIVE_VIEW_CHECKOUT,
        },
        {
          test: 'searches the catalog by brand',
          step: ['Fill', "getByPlaceholder('Search')"],
          html: WATCH_ALL_PAGES.search,
        },
        {
          test: 'keeps the cart after sign-in',
          step: ['Click', "getByRole('link', { name: 'Cart' })"],
          html: WATCH_ALL_PAGES.cart,
        },
        {
          test: 'signs in with a magic link',
          step: ['Expect toBeVisible', "getByText('Check your inbox')"],
          html: WATCH_ALL_PAGES.signIn,
        },
      ];
      try {
        await ok(
          await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: true } }),
          'live view on',
        );
        // A CI run's setup and begin, as the reporter's global setup asks for them, and each worker's stream.
        const setup = await (
          await postRetrying(request, base, '/api/test-runs/setup', {
            data: { projectName: 'web-dashboard', startTime: new Date().toISOString(), liveView: true },
          })
        ).json();
        const begun = await (
          await postRetrying(request, base, `/api/test-runs/${setup.runId}/begin`, {
            data: { setupToken: setup.setupToken, totalTests: 24 },
          })
        ).json();
        run = { id: setup.runId, key: setup.liveView.key, streamToken: begun.streamToken };
        const now = Date.now();
        const browser = { projectName: 'chromium', browserName: 'chromium' };
        await postRetrying(request, base, `/api/test-runs/${run.id}/events`, {
          data: {
            streamToken: run.streamToken,
            testCases: lanes.flatMap((lane, worker) => [
              {
                type: 'begin',
                title: lane.test,
                location: `tests/shop.spec.ts:${worker * 20 + 4}:3`,
                workerIndex: worker,
                parallelIndex: worker,
                startedAt: now - 4_000 - worker * 1_500,
                browser,
              },
              {
                type: 'step-begin',
                title: lane.step[0],
                subtitle: lane.step[1],
                location: `tests/shop.spec.ts:${worker * 20 + 9}:5`,
                stepCategory: 'pw:api',
                parentTitle: lane.test,
                workerIndex: worker,
                startedAt: now - 2_000,
              },
            ]),
          },
        });
        for (const worker of lanes.keys()) {
          const client = base.startsWith('https:') ? https : http;
          const stream = client.request(`${base}/api/test-runs/${run.id}/live-view?worker=${worker}&slot=${worker}`, {
            headers: { Accept: 'text/event-stream', Authorization: `Bearer ${run.key}` },
          });
          stream.on('response', (response) => response.resume());
          stream.on('error', () => {});
          stream.end();
          closers.push(() => stream.destroy());
        }

        // The image each worker sends: its page as the test's browser shows it.
        const testPage = await page.context().newPage();
        await testPage.setViewportSize({ width: 1280, height: 800 });
        const images = [];
        for (const lane of lanes) {
          await testPage.setContent(lane.html);
          images.push((await testPage.screenshot({ type: 'jpeg', quality: 50 })).toString('base64'));
        }
        await testPage.close();
        const send = () =>
          Promise.all(
            lanes.map((lane, worker) =>
              request
                .post(`${base}/api/test-runs/${run.id}/live-view`, {
                  headers: { Authorization: `Bearer ${run.key}` },
                  data: {
                    type: 'frame',
                    shard: null,
                    worker,
                    slot: worker,
                    data: images[worker],
                    call: {
                      title: `${lane.step[0]} ${lane.step[1]}`,
                      file: 'tests/shop.spec.ts',
                      line: worker * 20 + 9,
                    },
                    test: lane.test,
                  },
                })
                .catch(() => undefined),
            ),
          );
        sending = setInterval(send, 1000);
        await goto(`/test-runs/${run.id}`);
        // The step each worker is on: live steps reach the pages open as they stream.
        await postRetrying(request, base, `/api/test-runs/${run.id}/events`, {
          data: {
            streamToken: run.streamToken,
            testCases: lanes.map((lane, worker) => ({
              type: 'step-begin',
              title: lane.step[0],
              subtitle: lane.step[1],
              location: `tests/shop.spec.ts:${worker * 20 + 9}:5`,
              stepCategory: 'pw:api',
              parentTitle: lane.test,
              workerIndex: worker,
              startedAt: Date.now() - 1_000,
            })),
          },
        });
        await page.getByTestId('watch-all-toggle').click({ timeout: 60_000 });
        await page
          .getByTestId('watch-all-image')
          .nth(lanes.length - 1)
          .waitFor({ timeout: 30_000 });
        await page.getByRole('button', { name: /^Show worker 1 in full/ }).click();
        await page.getByTestId('live-frame').waitFor({ timeout: 30_000 });
        clearInterval(sending);
        await send();
        await settle();
        await shoot();
        await page.getByRole('button', { name: 'Close the live view' }).click();
        await page.setViewportSize({ width: 390, height: 844 });
        await send();
        await settle();
        await shoot('narrow', { of: '[data-shot="watch-all"]', pad: 8 });
      } finally {
        clearInterval(sending);
        for (const close of closers) close();
        await request.patch(`${base}/api/projects/${projectId}`, { data: { liveView: project.liveView === true } });
        if (run) {
          await request.post(`${base}/api/test-runs/${run.id}/finish`, {
            data: { streamToken: run.streamToken, status: 'passed', totalTests: 4 },
          });
        }
      }
    },
  },
  {
    name: 'run-stuck-test',
    description:
      'Run page while live: a test running five minutes where its passing runs took seconds is marked Stuck?, with how long it has run against its usual time, at 1280 and 390 px',
    route: '/projects',
    viewport: { width: 1280, height: 720 },
    outputs: ['run-stuck-test.png', 'run-stuck-test-narrow.png'],
    async run({ page, base, goto, shoot, settle }) {
      const request = page.request;
      const post = (path, options) => postRetrying(request, base, path, options);
      const project = 'checkout-stuck';
      const browser = { projectName: 'chromium' };
      const tests = [
        { title: 'pays with PayPal', location: 'tests/checkout.spec.ts:24:3', usual: 6400 },
        { title: 'pays with a saved card', location: 'tests/checkout.spec.ts:41:3', usual: 5200 },
        { title: 'keeps the cart after sign-in', location: 'tests/cart.spec.ts:12:3', usual: 3100 },
      ];
      // Two earlier runs where every test passed in seconds.
      for (const day of [2, 1]) {
        await post('/api/test-runs/submit', {
          data: {
            projectName: project,
            status: 'passed',
            startTime: new Date(Date.now() - day * 86_400_000).toISOString(),
            duration: 20_000,
            totalTests: tests.length,
            passedTests: tests.length,
            failedTests: 0,
            skippedTests: 0,
            testCases: tests.map((t) => ({
              title: t.title,
              status: 'passed',
              duration: t.usual,
              location: t.location,
              browser,
            })),
          },
        });
      }
      const { runId, streamToken } = await (
        await post('/api/test-runs/start', {
          data: { projectName: project, startTime: new Date(Date.now() - 6 * 60_000).toISOString(), totalTests: 3 },
        })
      ).json();
      const now = Date.now();
      try {
        await post(`/api/test-runs/${runId}/events`, {
          data: {
            streamToken,
            testCases: [
              { ...tests[2], type: 'begin', workerIndex: 1, startedAt: now - 6 * 60_000, browser },
              {
                type: 'complete',
                title: tests[2].title,
                location: tests[2].location,
                status: 'passed',
                duration: 3300,
                workerIndex: 1,
                startedAt: now - 6 * 60_000,
                browser,
              },
              { ...tests[0], type: 'begin', workerIndex: 0, startedAt: now - 5 * 60_000, browser },
              { ...tests[1], type: 'begin', workerIndex: 1, startedAt: now - 2000, browser },
            ],
          },
        });
        await goto(`/test-runs/${runId}`);
        // The server checks its live runs every 15 seconds.
        await page.locator('[data-testid="stuck-time"]:visible').first().waitFor({ timeout: 60_000 });
        // The step it waits on: live steps reach only the pages open as they stream.
        await post(`/api/test-runs/${runId}/events`, {
          data: {
            streamToken,
            testCases: [
              {
                type: 'step-begin',
                title: 'Click',
                subtitle: "getByRole('button', { name: 'Pay with PayPal' })",
                location: 'tests/checkout.spec.ts:31:5',
                stepCategory: 'pw:api',
                parentTitle: tests[0].title,
                workerIndex: 0,
                startedAt: now - 4 * 60_000,
              },
            ],
          },
        });
        await page.locator('[data-testid="live-step"]:visible').first().waitFor({ timeout: 30_000 });
        await settle();
        await shoot();
        await page.setViewportSize({ width: 390, height: 844 });
        await settle();
        await shoot('narrow');
      } finally {
        await request.post(`${base}/api/test-runs/${runId}/finish`, {
          data: { streamToken, status: 'passed', totalTests: 3 },
        });
      }
    },
  },
  {
    name: 'desktop-run-home',
    description:
      'Run page in the desktop app while a run it started goes on: On your machine, the run’s Stop, Hold failures, its worker with its controls and the output, as the Local runs tray shows them, scrolling inside the card so the tabs keep their room at 1280×800, and at 390 px',
    mode: 'desktop',
    link: { path: '/home/dev/code/acme-checkout', exists: true },
    localRunId: 41,
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 800 },
    outputs: ['desktop-run-home.png', 'desktop-run-home-narrow.png'],
    async run({ page, base, goto, settle, shoot }) {
      await playDesktopRunHub(page, () => ({}));
      const intents = ['assert-region', 'mock', 'view', 'input', 'pick-at'];
      const { finish } = await openDesktopLiveRun({ page, base, goto, intents });
      try {
        const home = page.locator('[data-shot="desktop-run-home"]');
        await home.waitFor({ timeout: 60_000 });
        await home.locator('[data-shot="desktop-run-worker"]').waitFor();
        await page
          .getByRole('button', { name: 'Close local runs' })
          .click({ timeout: 1000 })
          .catch(() => {});
        await settle();
        await shoot('');
        await page.setViewportSize({ width: 390, height: 1100 });
        await settle();
        await shoot('narrow', { of: '[data-shot="desktop-run-home"]', pad: 0 });
      } finally {
        await finish();
      }
    },
  },
  {
    name: 'desktop-page-window',
    description:
      'A page window (desktop app): a page of a running test in a window of its own, smaller than its viewport to fit the window, its bar naming the worker, its test, the page’s address, its size and the share shown, with Real size',
    tags: ['desktop'],
    mode: 'desktop',
    link: { path: '/home/dev/code/acme-checkout', exists: true },
    route: '/desktop/run-page?ref=desktop-41&lane=0',
    viewport: { width: 960, height: 640 },
    async run({ page, goto, settle, shoot }) {
      const image = await shopPageJpeg(page.context());
      await playDesktopRunHub(page, () => ({}));
      await goto('/desktop/run-page?ref=desktop-41&lane=0');
      await page.waitForFunction(() => window.__hub?.open() === 1);
      const root = '/home/dev/code/acme-checkout';
      const uri = `file://${root}/tests/checkout.spec.ts`;
      const worker = {
        worker: 0,
        parallelIndex: 0,
        state: 'running',
        pausing: false,
        intents: ['mock', 'view', 'input', 'pick-at', 'watch'],
        stop: null,
        test: {
          id: 't1',
          title: ['checkout', 'pays with a saved card'],
          uri,
          line: 11,
          project: 'chromium',
          retry: 0,
          cannotPause: null,
        },
        pages: [
          { page: 'p1', url: 'http://localhost:3000/checkout?step=2', width: 1280, height: 800, shown: true },
          { page: 'p2', url: 'https://pay.example.com/', width: 500, height: 400, shown: false },
        ],
      };
      const session = {
        ref: 'desktop-41',
        root,
        label: 'acme-checkout',
        command: null,
        project: 'checkout-web',
        workers: [worker],
        ended: false,
      };
      await page.evaluate(() => window.__hub.send({ type: 'hello', viewer: 'f'.repeat(32) }));
      await page.evaluate((s) => window.__hub.send({ type: 'session', session: s }), session);
      await page.evaluate(() => window.__hub.send({ type: 'listed' }));
      const shown = page.locator('[data-shot="desktop-page-window"]');
      await shown.waitFor();
      await page.evaluate(
        (data) =>
          window.__hub.send({
            type: 'lane-frame',
            ref: 'desktop-41',
            lane: 0,
            worker: 0,
            test: 't1',
            since: null,
            width: 1280,
            height: 800,
            data,
          }),
        image,
      );
      await shown.locator('img').waitFor();
      await settle();
      await shoot('');
    },
  },
  {
    name: 'desktop-runs-window',
    description:
      'Runs window (desktop app): a run of four workers as tiles, each page live with its worker’s CPU and memory, the run’s timeline under them, the linked folder’s Tests panel beside them under its folders, its result chips counting, the tests running spinning, a test that runs on change and a row’s actions under the pointer; then the panel wider with a row’s context menu, and the tests not run yet alone; then one worker large on a click, the others beside it; then at the window’s smallest width',
    tags: ['desktop', 'docs'],
    out: 'docs',
    colorScheme: 'light',
    outputs: ['desktop-runs-window.png', 'desktop-runs-window-focused.png'],
    mode: 'desktop',
    route: '/desktop/runs',
    viewport: { width: 1280, height: 860 },
    async run({ page, goto, settle, shoot }) {
      const shop = await shopPageJpeg(page.context());
      const signIn = await (async () => {
        const shot = await page.context().newPage();
        await shot.setViewportSize({ width: 1280, height: 800 });
        await shot.setContent(`<!doctype html><style>
          body { margin: 0; font: 22px system-ui, sans-serif; color: #1f2937; background: #f9fafb }
          header { background: #4c1d95; color: #fff; padding: 22px 40px; font-weight: 700; font-size: 28px; text-align: center }
          form { margin: 80px auto; width: 460px; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 36px }
          input { display: block; width: 100%; box-sizing: border-box; margin: 10px 0 22px; padding: 14px; font: inherit; border: 1px solid #d1d5db; border-radius: 8px }
          button { width: 100%; padding: 16px; font: inherit; font-weight: 600; color: #fff; background: #6d28d9; border: 0; border-radius: 10px }
        </style><header>Acme shop</header><form><h1>Sign in</h1><label>Email<input value="dev@acme.test"></label>
          <label>Password<input type="password" value="secret"></label><button>Sign in</button></form>`);
        const data = (await shot.screenshot({ type: 'jpeg', quality: 70 })).toString('base64');
        await shot.close();
        return data;
      })();
      await playDesktopRunHub(page, () => ({}));
      await routeDesktopTests(page);
      await goto('/desktop/runs');
      await page.waitForFunction(() => window.__hub?.open() === 1);
      const root = '/home/dev/code/acme-checkout';
      const uri = `file://${root}/tests/checkout.spec.ts`;
      const tests = [
        ['checkout', 'pays with a saved card'],
        ['account', 'signs in with a password'],
        ['cart', 'keeps items after a reload'],
        ['account', 'resets a forgotten password'],
      ];
      const workers = tests.map((title, lane) => ({
        worker: lane,
        parallelIndex: lane,
        state: 'running',
        pausing: false,
        intents: ['mock', 'view', 'input', 'pick-at', 'watch'],
        stop: null,
        test: { id: `t${lane}`, title, uri, line: 10 + lane * 12, project: 'chromium', retry: 0, cannotPause: null },
      }));
      const started = Date.now() - 95_000;
      const session = {
        ref: 'desktop-41',
        root,
        label: 'acme-checkout',
        command: null,
        project: 'checkout-web',
        workers,
        ended: false,
        started,
      };
      await page.evaluate(() => window.__hub.send({ type: 'hello', viewer: 'f'.repeat(32) }));
      await page.evaluate((s) => window.__hub.send({ type: 'session', session: s }), session);
      const ended = [
        [0, 'cart › adds an item', 2, 14, 'passed'],
        [1, 'account › signs out', 1, 11, 'passed'],
        [2, 'search › finds a mug', 3, 19, 'failed'],
        [3, 'cart › empties the cart', 2, 9, 'passed'],
        [0, 'checkout › applies a coupon', 15, 41, 'passed'],
        [1, 'account › edits the profile', 12, 37, 'passed'],
        [2, 'search › finds a mug', 20, 33, 'passed'],
        [3, 'checkout › shows the total', 10, 58, 'passed'],
        [2, 'cart › removes an item', 34, 66, 'skipped'],
      ];
      let n = 0;
      const attempt = (lane, title, from, to, status, retry = 0) =>
        page.evaluate((event) => window.__hub.send(event), {
          type: 'attempt',
          ref: 'desktop-41',
          started,
          attempt: {
            n: n++,
            lane,
            test: `${lane}-${title}`,
            retry,
            title,
            project: 'chromium',
            began: started + from * 1000,
            ended: to === null ? null : started + to * 1000,
            status: to === null ? null : status,
            ok: to === null ? null : status !== 'failed',
            pausedMs: 0,
          },
        });
      for (const [lane, title, from, to, status] of ended) {
        await attempt(lane, title, from, to, status, title === 'search › finds a mug' && from === 20 ? 1 : 0);
      }
      const running = [42, 38, 67, 59];
      for (const [lane, title] of tests.entries()) await attempt(lane, title.join(' › '), running[lane], null, null);
      // What each worker and its browsers cost now, as the run's process measures it.
      await page.evaluate((event) => window.__hub.send(event), {
        type: 'cost',
        ref: 'desktop-41',
        memory: 'pss',
        lanes: [0.62, 0.48, 0.91, 0.37].map((cpu, lane) => ({
          lane,
          cpu,
          memoryBytes: [412, 356, 538, 301][lane] * 1024 * 1024,
        })),
      });
      const frame = (lane) =>
        page.evaluate((event) => window.__hub.send(event), {
          type: 'lane-frame',
          ref: 'desktop-41',
          lane,
          worker: lane,
          test: `t${lane}`,
          since: null,
          width: 1280,
          height: 800,
          data: lane % 2 ? signIn : shop,
        });
      const tiles = page.getByTestId('runs-window-tile');
      await tiles.nth(3).waitFor();
      for (const lane of [0, 1, 2, 3]) await frame(lane);
      for (const lane of [0, 1, 2, 3]) await tiles.nth(lane).locator('img').waitFor();
      const testsPanel = page.getByTestId('runs-window-tests');
      // A row's name is its label, then how it stands ("cart.spec.ts, passed here, 4 tests").
      const testRow = (label) =>
        testsPanel.getByRole('treeitem', { name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(,|$)`) });
      await testRow('checkout.spec.ts').click();
      await testRow('checkout').click();
      await testRow('cart.spec.ts').click();
      await testsPanel.getByTestId('runs-window-tests-watching').waitFor();
      await testRow('applies a coupon').hover();
      await settle();
      await shoot('');

      // The panel wider, a spec opened from the keyboard, a row's context menu open, then the tests not run yet alone
      // (report material).
      await page.mouse.move(640, 10);
      await testsPanel.getByTestId('runs-window-tests-resize').focus();
      for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowRight');
      await testRow('account.spec.ts').focus();
      for (const key of ['ArrowRight', 'ArrowRight', 'ArrowLeft', 'ArrowLeft', 'Space']) await page.keyboard.press(key);
      await testRow('signs in with a password').waitFor();
      await testRow('cart.spec.ts').click({ button: 'right' });
      await page.getByRole('menu').waitFor();
      await settle();
      await shoot('tests-menu');
      await page.keyboard.press('Escape');
      await testsPanel.getByRole('button', { name: /^Not run \d/ }).click();
      await settle();
      await shoot('tests-not-run');
      await testsPanel.getByRole('button', { name: /^Not run \d/ }).click();
      await testsPanel.getByTestId('runs-window-tests-resize').dblclick();

      await tiles.nth(0).getByRole('button', { name: 'Show worker 1 large' }).click();
      await page.locator('[data-shot="desktop-run-worker"]').waitFor();
      await frame(0);
      for (const lane of [1, 2, 3]) await frame(lane);
      await page.locator('[data-shot="desktop-run-lane"]').getByRole('img').first().waitFor();
      await settle();
      await shoot('focused');

      await page.getByRole('button', { name: 'All workers' }).click();
      await page.setViewportSize({ width: 480, height: 860 });
      await tiles.nth(3).waitFor();
      for (const lane of [0, 1, 2, 3]) await frame(lane);
      await settle();
      await shoot('narrow');
    },
  },
  {
    name: 'desktop-editor-run-note',
    description:
      'Run page in the desktop app while an editor follows a run that reports to the app: the run’s header names the editor, then says which worker waits at a stop, its test and its place, which opens in the IDE, also at 390 px; then the same two states in the Local runs tray, for a reproduction the app runs on the editor’s run channel (desktop shell)',
    mode: 'desktop',
    link: { path: '/home/dev/code/acme-checkout', exists: true },
    localRunId: 41,
    route: '/',
    viewport: { width: 1280, height: 800 },
    outputs: [
      'desktop-editor-run-note.png',
      'desktop-editor-run-note-waits.png',
      'desktop-editor-run-note-waits-narrow.png',
      'desktop-editor-run-note-tray.png',
      'desktop-editor-run-note-tray-waits.png',
    ],
    async run({ page, base, goto, settle, shoot }) {
      await playDesktopRunHub(page, () => ({}));
      const post = async (path, data) => {
        const res = await page.request.post(`${base}${path}`, { data });
        if (!res.ok()) throw new Error(`POST ${path} answered ${res.status()}`);
        return res.json();
      };
      const source = await (await page.request.get(`${base}/api/test-runs/${DEMO_RUNS.checkoutFailing}`)).json();
      const started = await post('/api/test-runs/start', {
        projectName: source.project.name,
        startTime: new Date().toISOString(),
        metadata: { piwiOrigin: { kind: 'terminal', ref: 'terminal-4242-1700000000000' } },
      });
      const finish = () =>
        page.request.post(`${base}/api/test-runs/${started.runId}/finish`, {
          data: { streamToken: started.streamToken, status: 'passed', totalTests: 1 },
        });
      try {
        await post(`/api/test-runs/${started.runId}/events`, {
          streamToken: started.streamToken,
          testCases: [
            {
              type: 'begin',
              title: 'pays with a saved card',
              location: 'tests/checkout.spec.ts:11:3',
              workerIndex: 0,
              startedAt: Date.now(),
              browser: { projectName: 'chromium' },
            },
          ],
        });
        // The server observes the editor's run: its stream says where its test waits.
        const root = '/home/dev/code/acme-checkout';
        const uri = `file://${root}/tests/checkout.spec.ts`;
        const test = {
          id: 't1',
          title: ['checkout', 'pays with a saved card'],
          uri,
          line: 10,
          project: 'chromium',
          retry: 0,
        };
        const running = {
          worker: 0,
          parallelIndex: 0,
          state: 'running',
          pausing: false,
          intents: [],
          test,
          stop: null,
        };
        const stopped = {
          ...running,
          state: 'stopped',
          stop: {
            reason: 'breakpoint',
            title: "Click getByRole('button', { name: 'Pay now' })",
            uri,
            line: 17,
            character: 4,
            locator: "getByRole('button', { name: 'Pay now' })",
            bar: false,
            since: '1',
          },
        };
        const editorRun = (session) => ({
          client: 'Visual Studio Code',
          session: { root, label: 'acme-checkout', command: null, project: 'checkout-web', ended: false, ...session },
        });
        /** The editor's run that follows the terminal's, as it stands with `worker`. */
        const follows = (worker) =>
          editorRun({
            ref: 'terminal-4242-1700000000000',
            terminal: true,
            page: { id: started.runId, url: `${base}/test-runs/${started.runId}` },
            workers: [worker],
          });
        let observed = follows(running);
        await page.route('**/api/desktop/events', (route) =>
          route.fulfill({
            contentType: 'text/event-stream',
            body: `data: ${JSON.stringify({ type: 'snapshot', runs: [] })}\n\ndata: ${JSON.stringify({ type: 'editor-runs', runs: [observed] })}\n\n`,
          }),
        );
        const capture = async (testId, name = '') => {
          await page.getByTestId(testId).waitFor({ timeout: 60_000 });
          await settle();
          await shoot(name, { of: '[data-shot="run-header"]', pad: 8 });
        };
        await goto(`/test-runs/${started.runId}`);
        await capture('desktop-editor-run-follows');
        observed = follows(stopped);
        await goto(`/test-runs/${started.runId}`);
        await capture('desktop-editor-run-waits', 'waits');
        await page.setViewportSize({ width: 390, height: 800 });
        await capture('desktop-editor-run-waits', 'waits-narrow');

        // A reproduction the app runs in a throwaway checkout, on the run channel of the editor open on the linked
        // folder: the tray names the editor, then says where the reproduction waits, as the window's stream hears it
        // on its next connection. The checkout sits outside the editor's workspace, so its run names no folder.
        await page.setViewportSize({ width: 1280, height: 800 });
        const checkout = 'file:///home/dev/.local/share/io.piwitests.dashboard/worktrees/1/9f3c2ab41d07-41';
        const reproduction = (worker) =>
          editorRun({
            ref: 'desktop-41-at-9f3c2ab41d07',
            root: null,
            label: null,
            workers: [
              {
                ...worker,
                test: { ...worker.test, uri: `${checkout}/tests/checkout.spec.ts` },
                stop: worker.stop && {
                  ...worker.stop,
                  reason: 'failure',
                  title: 'Failed: Error: expect(locator).toBeVisible() failed',
                  error: 'Error: expect(locator).toBeVisible() failed',
                  uri: `${checkout}/tests/checkout.spec.ts`,
                },
              },
            ],
          });
        observed = reproduction(running);
        await goto(`/test-run-cases/${DEMO_EXECUTIONS.dashboardCsvExport}`);
        await openFixSection(page, 'reproduce');
        await page.getByRole('button', { name: 'Reproduce here' }).click();
        const tray = page.getByRole('region', { name: 'Local runs' });
        const captureTray = async (testId, name) => {
          await tray.getByTestId(testId).waitFor({ timeout: 60_000 });
          await settle();
          await shoot(name, { of: '[data-shot="desktop-runs-tray"]', pad: 0 });
        };
        await captureTray('desktop-editor-run-follows', 'tray');
        observed = reproduction(stopped);
        await captureTray('desktop-editor-run-waits', 'tray-waits');
      } finally {
        await finish();
      }
    },
  },
  {
    name: 'run-live-desktop-pause',
    description:
      'Run page in the desktop app while a run it started goes on: a running test’s Pause and watch, also at 390 px, then the test paused before its next call, its page live in the Local runs tray, and its row once the tray is closed',
    mode: 'desktop',
    link: { path: '/home/dev/code/acme-checkout', exists: true },
    localRunId: 41,
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 900 },
    outputs: [
      'run-live-desktop-pause.png',
      'run-live-desktop-pause-narrow.png',
      'run-live-desktop-pause-paused.png',
      'run-live-desktop-pause-closed.png',
    ],
    async run({ page, base, goto, settle, shoot }) {
      const image = await shopPageJpeg(page.context());
      await playDesktopRunHub(page, (command) =>
        command.type === 'pausedPage' ? { image: { mime: 'image/jpeg', data: image, width: 1280, height: 800 } } : {},
      );
      const intents = ['assert-region', 'mock', 'view', 'input', 'pick-at'];
      const { tray, uri, running, session, started, post, finish } = await openDesktopLiveRun({
        page,
        base,
        goto,
        intents,
      });
      try {
        const watch = page.getByRole('button', { name: 'Pause and watch' });
        await watch.waitFor({ timeout: 60_000 });
        // Its step reaches the pages open as it streams: the run's page, now.
        const step = {
          type: 'step-begin',
          title: 'Fill',
          subtitle: "getByLabel('Card number')",
          location: 'tests/checkout.spec.ts:16:5',
          stepCategory: 'pw:api',
          parentTitle: 'pays with a saved card',
          workerIndex: 0,
          startedAt: Date.now(),
        };
        await post(`/api/test-runs/${started.runId}/events`, { streamToken: started.streamToken, testCases: [step] });
        await page.locator('[data-testid="live-step"]:visible').first().waitFor({ timeout: 30_000 });
        await settle();
        await shoot();
        await page.setViewportSize({ width: 390, height: 844 });
        await settle();
        await shoot('narrow');
        await page.setViewportSize({ width: 1280, height: 900 });

        // Paused before its next call: the tray opens on the stop and watches its page live.
        await watch.click();
        await page.evaluate((event) => window.__hub.send(event), session({ ...running, pausing: true }));
        const stop = {
          reason: 'pause',
          title: "Click getByRole('button', { name: 'Pay now' })",
          uri,
          line: 17,
          character: 4,
          locator: "getByRole('button', { name: 'Pay now' })",
          bar: false,
          since: 's1',
          intents,
        };
        await page.evaluate((event) => window.__hub.send(event), session({ ...running, state: 'stopped', stop }));
        const worker = tray.locator('[data-shot="desktop-run-worker"]');
        await worker.locator('button[aria-pressed="true"]', { hasText: /^\s*Watch\s*$/ }).waitFor();
        await page.evaluate(
          (data) =>
            window.__hub.send({
              type: 'frame',
              ref: 'desktop-41',
              worker: 0,
              since: 's1',
              width: 1280,
              height: 800,
              data,
            }),
          image,
        );
        await worker.getByRole('img', { name: /^Live view/ }).waitFor();
        await settle();
        await shoot('paused');

        // The tray closed: the row says where the test stopped, and Show its page opens the tray again.
        await tray.getByRole('button', { name: 'Close local runs' }).click();
        await page.getByRole('button', { name: 'Show its page' }).waitFor();
        await settle();
        await shoot('closed');
      } finally {
        await finish();
      }
    },
  },
  {
    name: 'run-live-desktop-watch',
    description:
      'Run page in the desktop app while a run it started goes on: a running test’s Watch beside Pause and watch, also at 390 px, then its page in the Local runs tray, live as it runs (also at 390 px), with Open the trace so far in its head for a reporter that says where the trace grows, at a stop that takes the clicks on it, dimmed and marked running after Resume, paused while the test waits in a long call (the call, how long it has run, and End the test), and a worker of an older reporter, which says to update it',
    mode: 'desktop',
    link: { path: '/home/dev/code/acme-checkout', exists: true },
    localRunId: 41,
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 900 },
    outputs: [
      'run-live-desktop-watch.png',
      'run-live-desktop-watch-narrow.png',
      'run-live-desktop-watch-tray.png',
      'run-live-desktop-watch-tray-narrow.png',
      'run-live-desktop-watch-trace.png',
      'run-live-desktop-watch-stop.png',
      'run-live-desktop-watch-running.png',
      'run-live-desktop-watch-waiting.png',
      'run-live-desktop-watch-outdated.png',
    ],
    async run({ page, base, goto, settle, shoot }) {
      const image = await shopPageJpeg(page.context());
      await playDesktopRunHub(page, (command) =>
        command.type === 'pausedPage' ? { image: { mime: 'image/jpeg', data: image, width: 1280, height: 800 } } : {},
      );
      const intents = ['assert-region', 'mock', 'view', 'input', 'pick-at', 'watch'];
      const { tray, uri, running, session, finish } = await openDesktopLiveRun({ page, base, goto, intents });
      const send = (event) => page.evaluate((e) => window.__hub.send(e), event);
      const laneFrame = (since) =>
        send({
          type: 'lane-frame',
          ref: 'desktop-41',
          lane: 0,
          worker: 0,
          test: 't1',
          since,
          width: 1280,
          height: 800,
          data: image,
        });
      try {
        // The running row: Watch beside Pause and watch.
        const watch = page.getByRole('button', { name: 'Watch: checkout › pays with a saved card', exact: true });
        await watch.waitFor({ timeout: 60_000 });
        await settle();
        await shoot();
        await page.setViewportSize({ width: 390, height: 844 });
        await settle();
        await shoot('narrow');
        await page.setViewportSize({ width: 1280, height: 900 });

        // Watched: the tray opens on the worker, its page live as the test runs.
        await watch.click();
        const worker = tray.locator('[data-shot="desktop-run-worker"]');
        await worker.locator('[data-shot="desktop-run-lane"][data-watching]').waitFor();
        await laneFrame(null);
        await worker.getByRole('img', { name: 'Live view of the test’s page', exact: true }).waitFor();
        await settle();
        await shoot('tray', { of: '[aria-label="Local runs"]', pad: 0 });
        await page.setViewportSize({ width: 390, height: 844 });
        await settle();
        await shoot('tray-narrow');
        await page.setViewportSize({ width: 1280, height: 900 });

        // A reporter that says where the running test's trace grows: Open the trace so far in the page's head.
        await send(session({ ...running, traces: true }));
        await worker.getByRole('button', { name: 'Open the trace so far' }).waitFor();
        await settle();
        await shoot('trace', { of: '[data-shot="desktop-run-worker"]', pad: 8 });

        // At a stop, the lane shows the stopped page, which takes the clicks and keys on it.
        const stop = {
          reason: 'pause',
          title: "Click getByRole('button', { name: 'Pay now' })",
          uri,
          line: 17,
          character: 4,
          locator: "getByRole('button', { name: 'Pay now' })",
          bar: false,
          since: 's1',
          intents: ['assert-region', 'mock', 'view', 'input', 'pick-at'],
        };
        await send(session({ ...running, state: 'stopped', stop }));
        await laneFrame('s1');
        await worker.getByRole('button', { name: 'Interact' }).click();
        await worker
          .getByRole('img', { name: 'Live view of the test’s page: keys and clicks go to the page' })
          .waitFor();
        await settle();
        await shoot('stop', { of: '[aria-label="Local runs"]', pad: 0 });

        // Resumed: the last image stays, dimmed and marked as running, until the next frame.
        await send(session(running));
        await worker.locator('img[data-stale]').waitFor();
        await settle();
        await shoot('running', { of: '[aria-label="Local runs"]', pad: 0 });

        // Paused while the test waits in a long call: the call, how long it has run, and End the test there.
        const waiting = {
          title: "Click getByRole('button', { name: 'Pay now' })",
          uri,
          line: 17,
          since: new Date(Date.now() - 12_000).toISOString(),
          endable: true,
        };
        await send(session({ ...running, pausing: true, waiting, intents: [...intents, 'give-up'] }));
        await worker.getByTestId('desktop-waited').waitFor();
        await settle();
        await shoot('waiting', { of: '[data-shot="desktop-run-worker"]', pad: 8 });

        // A worker of an older reporter offers no Watch, and says what would.
        await send(session({ ...running, intents: intents.filter((what) => what !== 'watch') }));
        await worker.getByTestId('desktop-watch-needs-update').waitFor();
        await settle();
        await shoot('outdated', { of: '[data-shot="desktop-run-worker"]', pad: 8 });
      } finally {
        await finish();
      }
    },
  },
  {
    name: 'run-live-desktop-inspect',
    description:
      'Local runs tray in the desktop app: a watched lane’s card with Inspect open beside Open the trace so far, the page of the running test at its latest call as its own trace on this machine took it, Before, Action and After, the calls read, and Pick a locator, also at 390 px',
    mode: 'desktop',
    link: { path: '/home/dev/code/acme-checkout', exists: true },
    localRunId: 41,
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 1800 },
    outputs: [
      'run-live-desktop-inspect.png',
      'run-live-desktop-inspect-narrow.png',
      'run-live-desktop-inspect-trace.png',
    ],
    async run({ page, base, goto, settle, shoot }) {
      const image = await shopPageJpeg(page.context());
      await playDesktopRunHub(page, () => ({}));
      // The server's routes of Inspect: the calls it read of the test's trace, and each page rendered.
      const notice = (call, phase, title, at) => ({
        type: 'snapshot',
        shard: null,
        worker: 0,
        call,
        title,
        phase,
        page: 'page@1',
        frame: 'frame@1',
        main: true,
        full: true,
        index: 0,
        at,
        test: 'checkout › pays with a saved card',
      });
      const now = Date.now();
      const heard = [
        notice('call@1', 'after', 'Navigate to "/cart"', now - 4000),
        notice('call@2', 'before', "Click getByRole('link', { name: 'Checkout' })", now - 3000),
        notice('call@2', 'after', "Click getByRole('link', { name: 'Checkout' })", now - 2900),
        notice('call@3', 'before', 'Fill "<hidden>" getByLabel(\'Card number\')', now - 2000),
        notice('call@3', 'action', 'Fill "<hidden>" getByLabel(\'Card number\')', now - 1990),
        notice('call@3', 'after', 'Fill "<hidden>" getByLabel(\'Card number\')', now - 1980),
        notice('call@4', 'before', "Click getByRole('button', { name: 'Pay now' })", now - 1000),
      ];
      await page.route('**/api/desktop/runs/inspect/calls?**', (route) =>
        route.fulfill({ json: { attempt: 't1#0', heard, refused: null } }),
      );
      await page.route('**/api/desktop/runs/inspect/page?**', (route) => {
        if (new URL(route.request().url()).searchParams.get('format') === 'json') {
          return route.fulfill({ json: { viewport: { width: 1280, height: 800 } } });
        }
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          headers: {
            'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'",
          },
          body: `<!doctype html><html><head><meta charset="utf-8"><style>
    body { margin: 0; font: 22px system-ui, sans-serif; color: #1f2937; background: #f9fafb }
    header { background: #4c1d95; color: #fff; padding: 22px 40px; font-weight: 700; font-size: 28px; text-align: center }
    main { padding: 40px; display: grid; grid-template-columns: 1fr 380px; gap: 40px }
    label { display: block; margin-top: 18px } input { display: block; width: 100%; margin-top: 8px; padding: 14px; font: inherit; border: 1px solid #d1d5db; border-radius: 10px; background: #fff }
    aside { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 28px }
    button { margin-top: 24px; width: 100%; padding: 18px; font: inherit; font-weight: 600; color: #fff; background: #6d28d9; border: 0; border-radius: 10px }
  </style></head><body><header>Acme shop</header><main><section><h1>Payment</h1>
    <label>Name on card<input value="Ada Lovelace"></label>
    <label>Card number<input value="&lt;hidden&gt;"></label></section>
    <aside><h2>Total</h2><p>€36.00</p><button>Pay now</button></aside></main></body></html>`,
        });
      });
      const intents = ['assert-region', 'mock', 'view', 'input', 'pick-at', 'watch'];
      const { tray, running, session, finish } = await openDesktopLiveRun({ page, base, goto, intents });
      const send = (event) => page.evaluate((e) => window.__hub.send(e), event);
      try {
        const watch = page.getByRole('button', { name: 'Watch: checkout › pays with a saved card', exact: true });
        await watch.waitFor({ timeout: 60_000 });
        await watch.click();
        const worker = tray.locator('[data-shot="desktop-run-worker"]');
        await worker.locator('[data-shot="desktop-run-lane"][data-watching]').waitFor();
        await send(session({ ...running, traces: true }));
        await send({
          type: 'lane-frame',
          ref: 'desktop-41',
          lane: 0,
          worker: 0,
          test: 't1',
          since: null,
          width: 1280,
          height: 800,
          data: image,
        });
        await worker.getByRole('img', { name: 'Live view of the test’s page', exact: true }).waitFor();
        // Inspect opened: the page at the latest call, as the test's own trace took it.
        await worker.getByRole('button', { name: 'Inspect', exact: true }).click();
        const inspect = worker.locator('[data-shot="desktop-run-inspect"]');
        await inspect.getByTestId('live-inspect-frame').locator('iframe').contentFrame().getByText('Payment').waitFor();
        await settle();
        await shoot(undefined, { of: '[data-shot="desktop-run-lane"]', pad: 8 });
        // At 390 px, Inspect alone under the page, scrolled into the tray's view.
        await page.setViewportSize({ width: 390, height: 1400 });
        await inspect.scrollIntoViewIfNeeded();
        await settle();
        await shoot('narrow', { of: '[data-shot="desktop-run-inspect"]', pad: 0 });
        // Open in the trace view: the test so far, its model and details read as a stored trace's are (a stored
        // trace's routes stand in for the server's reading of the running test's own).
        const executionId = await ingestTraceSnapshotCase(page.request, base);
        const stored = `${base.replace(/\/$/, '')}/api/test-run-cases/${executionId}`;
        const proxy = (part) => async (route) => {
          // The stored route names the action by `action`, the lane's by `id`.
          const id = new URL(route.request().url()).searchParams.get('id');
          try {
            const answer = await fetch(`${stored}/${part}${id ? `?action=${encodeURIComponent(id)}` : ''}`);
            await route.fulfill({ json: await answer.json() });
          } catch {
            // The scene ended while the view still read the trace.
          }
        };
        await page.route('**/api/desktop/runs/trace/model?**', proxy('trace-model'));
        await page.route('**/api/desktop/runs/trace/action?**', proxy('trace-action'));
        await page.route('**/api/desktop/runs/trace/network?**', proxy('trace-network'));
        await page.setViewportSize({ width: 1280, height: 1240 });
        await worker.getByTestId('desktop-lane-trace-open').click();
        await page.getByTestId('trace-call-title').waitFor({ timeout: 60_000 });
        await page.locator('[data-shot="trace-action-page"] iframe').waitFor({ timeout: 30_000 });
        await settle();
        await shoot('trace');

        // At 390 px.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByText('element is not enabled').first().waitFor({ timeout: 30_000 });
        await settle();
        await shoot('trace-narrow');
      } finally {
        await finish();
      }
    },
  },
  {
    name: 'run-live-desktop',
    description:
      'Run page in the desktop app while live: a running row of a run it did not start says where its test’s page shows, and its help lists where',
    mode: 'desktop',
    route: '/projects',
    viewport: { width: 1280, height: 900 },
    outputs: ['run-live-desktop.png', 'run-live-desktop-help.png'],
    async prepare({ request, base }) {
      const started = await (
        await request.post(`${base}/api/test-runs/start`, {
          data: { projectName: 'web-dashboard', startTime: new Date().toISOString() },
        })
      ).json();
      this.runId = started.runId;
      this.streamToken = started.streamToken;
    },
    async run({ page, base, shoot, goto, settle }) {
      await goto(`/test-runs/${this.runId}`);
      const events = [
        {
          type: 'begin',
          title: 'purchase flow submits the order',
          location: 'tests/checkout.spec.ts:12:5',
          workerIndex: 0,
          startedAt: Date.now(),
          browser: { projectName: 'chromium' },
        },
        {
          type: 'step-begin',
          title: 'Click',
          subtitle: "getByRole('button', { name: 'Place order' })",
          location: 'tests/checkout.spec.ts:14:5',
          stepCategory: 'pw:api',
          parentTitle: 'purchase flow submits the order',
          workerIndex: 0,
          startedAt: Date.now(),
        },
      ];
      let pushed = false;
      for (let attempt = 0; attempt < 5 && !pushed; attempt++) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 3000));
        try {
          const res = await page.request.post(`${base}/api/test-runs/${this.runId}/events`, {
            data: { streamToken: this.streamToken, testCases: events },
          });
          pushed = res.ok();
        } catch {
          // Route still compiling — retry.
        }
      }
      if (!pushed) throw new Error(`could not push step events to run ${this.runId}`);
      const note = page.locator('[data-testid="live-at-stop"]:visible').first();
      await note.waitFor({ timeout: 60_000 });
      await settle();
      await shoot();
      await note.getByRole('button').click();
      await page.getByRole('dialog').waitFor();
      await settle();
      await shoot('help');
    },
  },

  {
    name: 'step-params',
    description: "Whole-test steps table: a step's muted subtitle and its parameters, opened from its title",
    route: '/projects',
    viewport: { width: 1280, height: 2400 },
    of: 'table',
    pad: 12,
    async run({ page, base, goto, shoot }) {
      // Find a failing execution whose steps carry the 1.63 params shape, then
      // open its Timeline tab on the whole test and open the first step's parameters.
      const projects = await (await page.request.get(`${base}/api/projects`)).json();
      const projectList = Array.isArray(projects) ? projects : (projects.items ?? projects.projects ?? []);
      let execId = null;
      outer: for (const project of projectList) {
        const detail = await (await page.request.get(`${base}/api/projects/${project.id}`)).json();
        for (const run of detail.testRuns ?? []) {
          const runDetail = await (await page.request.get(`${base}/api/test-runs/${run.id}`)).json();
          for (const c of runDetail.testCases ?? []) {
            if (c.status !== 'failed' || !c.executionId) continue;
            const exec = await (await page.request.get(`${base}/api/test-run-cases/${c.executionId}`)).json();
            if ((exec.steps ?? []).some((s) => s && s.params && Object.keys(s.params).length > 0)) {
              execId = c.executionId;
              break outer;
            }
          }
        }
      }
      if (!execId) throw new Error('no execution with 1.63 step params found for the step-params scene');
      await goto(`/test-run-cases/${execId}`);
      await page.getByRole('tab', { name: /^Timeline/ }).click();
      const whole = page.getByRole('button', { name: 'Whole test' });
      if (await whole.count()) await whole.click();
      await page.locator('table [data-testid="step-params-toggle"]:visible').first().click();
      await page.locator('table [data-testid="step-params"]:visible').first().waitFor({ timeout: 10_000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(300);
      await shoot();
    },
  },

  {
    name: 'page-diff',
    description: 'Screen tab: the Page diff view, the structural diff of the failing page',
    tags: ['docs'],
    out: 'docs',
    // The Pay timeout (checkout) has a green ARIA sample and a failing one that
    // renames the "Pay" button and disables it — a legible one-line diff.
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 1200 },
    of: '[data-shot="screen-evidence"]',
    pad: 12,
    async run({ page, shoot, settle }) {
      await page
        .getByRole('tablist', { name: 'Evidence sections' })
        .getByRole('tab', { name: 'Screen', exact: true })
        .click();
      const toggle = page.getByRole('tablist', { name: 'Screen view' }).getByRole('tab', { name: 'Page diff' });
      await toggle.waitFor({ state: 'visible', timeout: 30_000 });
      await toggle.click();
      await settle();
      await shoot();
    },
  },
  ...[
    { view: 'Screenshot', suffix: '' },
    { view: 'DOM', suffix: '-dom' },
    { view: 'Accessibility tree', suffix: '-aria' },
  ].map(({ view, suffix }) => ({
    name: `failing-step-evidence${suffix}`,
    description: `Timeline tab: the page at the failing step on its ${view} view, in the step's block`,
    viewport: { width: 1280, height: 1600 },
    of: 'table',
    pad: 12,
    async prepare({ request, base }) {
      this.executionId = await ingestTraceSnapshotCase(request, base);
    },
    async run({ page, goto, settle, shoot }) {
      await goto(`/test-run-cases/${this.executionId}`);
      await page
        .getByRole('tablist', { name: 'Evidence sections' })
        .getByRole('tab', { name: 'Timeline', exact: true })
        .click();
      const tab = page
        .locator('table')
        .getByRole('tablist', { name: 'Page at the failing step' })
        .getByRole('tab', { name: view, exact: true });
      await tab.waitFor({ state: 'visible', timeout: 30_000 });
      await tab.click();
      if (view === 'DOM') await page.locator('table iframe[title="DOM at the failure"]').waitFor({ timeout: 15000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { width: 1280, suffix: '' },
    { width: 390, suffix: '-mobile' },
  ].map(({ width, suffix }) => ({
    name: `timeline-screen-lane${suffix}`,
    description: `Timeline tab of a failing execution with a 1.63 trace: the Screen lane over the axis, the page hovered, a dragged range, a row's page, then the hover card and thumbnails, at ${width} px`,
    viewport: { width, height: width < 640 ? 2000 : 1300 },
    outputs: [
      `timeline-screen-lane${suffix}.png`,
      `timeline-screen-lane${suffix}-hover.png`,
      `timeline-screen-lane${suffix}-zoomed.png`,
      `timeline-screen-lane${suffix}-row.png`,
      ...(width >= 1280 ? [`timeline-screen-lane${suffix}-hover-card.png`] : []),
      `timeline-screen-lane${suffix}-thumbs.png`,
    ],
    async prepare({ request, base }) {
      this.executionId = await ingestTraceSnapshotCase(request, base);
    },
    async run({ page, goto, settle, shoot }) {
      await goto(`/test-run-cases/${this.executionId}`);
      await page
        .getByRole('tablist', { name: 'Evidence sections' })
        .getByRole('tab', { name: 'Timeline', exact: true })
        .click();
      const lane = page.getByTestId('timeline-screen-lane').first();
      await lane.waitFor({ state: 'visible', timeout: 30_000 });
      await lane.scrollIntoViewIfNeeded();
      await settle();
      await shoot(undefined, { of: '[data-shot="evidence-card"]', pad: 12 });

      const box = await lane.boundingBox();
      await page.mouse.move(box.x + box.width * 0.62, box.y + box.height / 2);
      await page.getByTestId('timeline-screen-preview').waitFor({ timeout: 10_000 });
      await settle();
      await shoot('hover', { of: '[data-shot="evidence-card"]', pad: 12 });

      // A drag across the steps lane, on the first part of the test.
      const axis = await page.locator('svg:has([data-timeline-screen])').boundingBox();
      const y = axis.y + axis.height - 40;
      await page.mouse.move(box.x + box.width * 0.02, y);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.2, y, { steps: 4 });
      await page.mouse.move(box.x + box.width * 0.35, y, { steps: 4 });
      await page.mouse.up();
      await page.getByTestId('timeline-zoom-reset').waitFor({ timeout: 10_000 });
      await page.mouse.move(0, 0);
      await settle();
      await shoot('zoomed', { of: '[data-shot="evidence-card"]', pad: 12 });

      // The failing step's page at the failure: beside the table from 1280 px, under its tapped row below.
      await page.getByTestId('timeline-zoom-reset').click();
      if (width < 1280)
        await page
          .getByRole('button', { name: /^Show the page at / })
          .last()
          .click();
      const panel = page.getByTestId('timeline-page-panel');
      await panel.getByRole('button', { name: 'At the failure', exact: true }).click();
      await panel.locator('img').waitFor();
      await settle();
      await shoot('row', { of: '[data-shot="evidence-card"]', pad: 12 });

      // The two other ways the list shows the page: a card on hover, and thumbnails.
      const views = page.getByRole('group', { name: 'How the list shows the page' });
      if (width >= 1280) {
        await views.getByRole('button', { name: 'Hover card' }).click();
        // In view first: the capture must not scroll the row away from the pointer.
        await page.locator('[data-shot="evidence-card"]').scrollIntoViewIfNeeded();
        await page
          .locator('table tbody tr', { hasText: 'Cancel' })
          .first()
          .hover({ position: { x: 240, y: 12 } });
        await page.getByTestId('timeline-page-hover-card').locator('img').first().waitFor();
        await settle();
        await shoot('hover-card', { of: '[data-shot="evidence-card"]', pad: 12 });
        await page.mouse.move(0, 0);
      }
      await views.getByRole('button', { name: 'Thumbnails' }).click();
      await settle();
      await shoot('thumbs', { of: '[data-shot="evidence-card"]', pad: 12 });
    },
  })),
  {
    name: 'failing-step-picker',
    description: "Timeline tab: Open in picker on the failing step's page, the picker over the DOM of that moment",
    viewport: { width: 1280, height: 1000 },
    async prepare({ request, base }) {
      this.executionId = await ingestTraceSnapshotCase(request, base);
    },
    async run({ page, goto, settle, shoot }) {
      await goto(`/test-run-cases/${this.executionId}`);
      await page
        .getByRole('tablist', { name: 'Evidence sections' })
        .getByRole('tab', { name: 'Timeline', exact: true })
        .click();
      await page.locator('table').getByRole('button', { name: 'Open in picker' }).click();
      await page.getByRole('dialog').locator('iframe[title="DOM snapshot"]').waitFor({ timeout: 15000 });
      await page.getByText('Initializing picker').waitFor({ state: 'detached', timeout: 15000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'failing-step-evidence-mobile',
    description: "Failing step's page at phone width, on its Screenshot view",
    viewport: { width: 390, height: 1800 },
    of: '[data-shot="failing-step-evidence"]',
    pad: 12,
    async prepare({ request, base }) {
      this.executionId = await ingestTraceSnapshotCase(request, base);
    },
    async run({ page, goto, settle, shoot }) {
      await goto(`/test-run-cases/${this.executionId}`);
      await page
        .getByRole('tablist', { name: 'Evidence sections' })
        .getByRole('tab', { name: 'Timeline', exact: true })
        .click();
      await page.locator('[data-shot="failing-step-evidence"]').waitFor({ state: 'visible', timeout: 30_000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'failing-step-evidence-fallback',
    description:
      "Failing step evidence on a pre-1.63 trace: the run's failure screenshot bound to the failing step, with the failure-time DOM and tree as views",
    route: '/projects',
    viewport: { width: 1280, height: 2000 },
    of: 'table',
    pad: 12,
    async run({ page, base, goto, settle, shoot }) {
      // Find a failed execution whose steps carry a failing step and whose case
      // has an image attachment — the seeded demo traces predate 1.63, so the
      // failing step falls back to the run's failure screenshot.
      const projects = await (await page.request.get(`${base}/api/projects`)).json();
      const projectList = Array.isArray(projects) ? projects : (projects.items ?? projects.projects ?? []);
      let execId = null;
      outer: for (const project of projectList) {
        const detail = await (await page.request.get(`${base}/api/projects/${project.id}`)).json();
        for (const run of detail.testRuns ?? []) {
          const runDetail = await (await page.request.get(`${base}/api/test-runs/${run.id}`)).json();
          for (const c of runDetail.testCases ?? []) {
            if (c.status !== 'failed' || !c.executionId) continue;
            const exec = await (await page.request.get(`${base}/api/test-run-cases/${c.executionId}`)).json();
            const hasFailedStep = (exec.steps ?? []).some((s) => s && s.failed);
            const hasImage = (exec.attachments ?? []).some(
              (a) => (a.contentType ?? '').startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(a.path ?? ''),
            );
            if (hasFailedStep && hasImage) {
              execId = c.executionId;
              break outer;
            }
          }
        }
      }
      if (!execId)
        throw new Error('no failed execution with a failing step and an image attachment for the fallback scene');
      await goto(`/test-run-cases/${execId}`);
      await page
        .getByRole('tablist', { name: 'Evidence sections' })
        .getByRole('tab', { name: 'Timeline', exact: true })
        .click();
      await page
        .locator('table')
        .getByText('Page at the failing step')
        .first()
        .waitFor({ state: 'visible', timeout: 30_000 });
      await settle();
      await shoot();
    },
  },
  ...['', '-mobile'].map((suffix) => ({
    name: `hook-failure-timeline${suffix}`,
    description: suffix
      ? 'The hook-failure timeline at phone width: the Setup section as stacked cards'
      : 'Timeline tab of a test whose beforeEach failed: the Setup section open on the failing click, Teardown folded',
    route: '/projects',
    viewport: suffix ? { width: 375, height: 2400 } : { width: 1280, height: 1800 },
    of: '[data-shot="evidence-card"]',
    pad: suffix ? 8 : 12,
    async prepare({ request, base }) {
      this.executionId = await reportHookFailure(request, base);
    },
    async run({ page, goto, settle, shoot }) {
      await goto(`/test-run-cases/${this.executionId}`);
      await page
        .getByRole('tablist', { name: 'Evidence sections' })
        .getByRole('tab', { name: 'Timeline', exact: true })
        .click();
      await page
        .locator('[data-shot="evidence-card"] button[aria-expanded="true"]:visible', { hasText: 'Setup' })
        .first()
        .waitFor({ timeout: 30_000 });
      await settle();
      await shoot();
    },
  })),
  ...['', '-mobile'].map((suffix) => ({
    name: `caught-error-timeline${suffix}`,
    description: suffix
      ? 'The timeline at phone width: a probe the test caught greyed out, the failing assertion in red'
      : 'Timeline tab of a test that caught a probe then failed: the probe greyed out as caught, the failing assertion red',
    route: '/projects',
    viewport: suffix ? { width: 375, height: 2400 } : { width: 1280, height: 1400 },
    of: '[data-shot="evidence-card"]',
    pad: suffix ? 8 : 12,
    async prepare({ request, base }) {
      this.executionId = await reportCaughtError(request, base);
    },
    async run({ page, goto, settle, shoot }) {
      await goto(`/test-run-cases/${this.executionId}`);
      await page
        .getByRole('tablist', { name: 'Evidence sections' })
        .getByRole('tab', { name: 'Timeline', exact: true })
        .click();
      await page
        .locator('[data-shot="evidence-card"]')
        .getByText('Error caught, the test continued')
        .filter({ visible: true })
        .first()
        .waitFor({ timeout: 30_000 });
      await settle();
      await shoot();
    },
  })),
  // Suspect lines: cluster 5's newest failing run carries coverage. A dev
  // server cannot read the demo's canned repositories, so these scenes serve
  // the demo's own answers (`lib/suspect-lines-scene.mjs`, checked against the
  // demo handlers by a unit test): the What changed line, then the card's list
  // and the diff marking them, on the cluster page; the line on its execution.
  ...[
    { suffix: '', viewport: { width: 1280, height: 1600 }, pad: 12 },
    { suffix: '-mobile', viewport: { width: 375, height: 2600 }, pad: 8 },
  ].map(({ suffix, viewport, pad }) => ({
    name: `cluster-suspect-lines${suffix}`,
    description: `Cluster page with suspect lines: the What changed line names the first, the card lists them and marks them in the diff, at ${viewport.width} px`,
    route: '/',
    viewport,
    async run({ page, goto, settle, shoot }) {
      await serveSuspectLinesScene(page);
      await goto(`/failure-clusters/${SUSPECT_SCENE_CLUSTER.id}`);
      await page.locator('[data-shot="suspect-lines-sentence"]').waitFor({ timeout: 60_000 });
      await page.locator('[data-shot="suspect-lines"]').waitFor({ timeout: 60_000 });
      await page.locator('[data-suspect]').first().waitFor({ timeout: 30_000 });
      await settle();
      await shoot('line', { of: '[data-shot="situation-block"]', pad });
      await shoot('card', { of: '[data-shot="what-changed-card"]', pad });
    },
    outputs: [`cluster-suspect-lines${suffix}-line.png`, `cluster-suspect-lines${suffix}-card.png`],
  })),
  // The execution page's Coverage section: `usersTablePageSize`, whose run carries
  // server coverage of the web dashboard's ASP.NET Core API. A dev server
  // cannot read the demo's canned repositories, so these scenes serve the
  // demo's own suspect lines and sources (`lib/coverage-scene.mjs`, checked
  // against the demo handlers by a unit test). The users endpoints open on
  // their source, the lines the test ran marked and the executable lines it
  // did not run in the lighter mark.
  {
    name: 'execution-coverage',
    description:
      'Execution page, Source tab: the Coverage section with the users endpoints unfolded to their source, the lines the test ran and the executable lines it did not run marked',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 2800 },
    async run({ page, goto, settle, shoot }) {
      await openCoverageScene(page, goto, settle);
      await shoot(undefined, { of: '[data-shot="execution-coverage"]', pad: 12 });
    },
  },
  ...[
    { suffix: 'wide', viewport: { width: 1280, height: 2800 }, pad: 12 },
    { suffix: 'mobile', viewport: { width: 390, height: 4400 }, pad: 8 },
  ].map(({ suffix, viewport, pad }) => ({
    name: `execution-coverage-${suffix}`,
    description: `Execution page at ${viewport.width} px with the Source tab's Coverage section, the users endpoints unfolded: the section, then the whole page`,
    route: '/',
    viewport,
    async run({ page, goto, settle, shoot }) {
      await openCoverageScene(page, goto, settle);
      await shoot('section', { of: '[data-shot="execution-coverage"]', pad });
      await shoot('page');
    },
    outputs: [`execution-coverage-${suffix}-section.png`, `execution-coverage-${suffix}-page.png`],
  })),
  // A passing test of the same run, `invites a user by email`: the backend
  // files it ran, recorded by line, and the session handler unfolded to the
  // lines it ran and the executable lines it did not.
  {
    name: 'server-coverage',
    description:
      'Execution page, Source tab: the server files one test ran, recorded by line, with the session handler unfolded to its source',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 1600 },
    async run({ page, goto, settle, shoot }) {
      await serveCoverageSceneSource(page);
      await goto(`/test-run-cases/${SERVER_COVERAGE_SCENE_EXECUTION}?evidence=source`);
      const section = page.locator('[data-shot="execution-coverage"]');
      await section
        .getByRole('button', { name: 'Show the source of api/Auth/SessionAuthenticationHandler.cs' })
        .click({ timeout: 60_000 });
      await section.locator('[data-coverage-source] [data-not-executed]').first().waitFor({ timeout: 30_000 });
      await page.mouse.move(0, 0);
      await settle();
      await shoot(undefined, { of: '[data-shot="execution-coverage"]', pad: 12 });
    },
  },
  // The coverage insights, on the demo seed's order-dependent flake: Web
  // Dashboard's `toggles dark mode` fails its first attempt when `updates the
  // organization name` has not finished (`lib/coverage-insights-scene.mjs`).
  // Its failed attempt against its last passing run, the preferences
  // endpoints unfolded to the lines only each ran; a dev server cannot read the
  // demo's canned repositories, so the scenes serve that source.
  {
    name: 'coverage-divergence',
    description:
      'Execution page, Source tab: a failed attempt compared with the test’s last passing run, the preferences endpoints unfolded to the lines only each run ran',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 1800 },
    async run({ page, goto, settle, shoot }) {
      await openDivergenceScene(page, goto, settle);
      await shoot(undefined, { of: '[data-shot="execution-coverage-divergence"]', pad: 12 });
    },
  },
  ...[
    { suffix: 'wide', viewport: { width: 1280, height: 2000 }, pad: 12 },
    { suffix: 'mobile', viewport: { width: 390, height: 3600 }, pad: 8 },
  ].map(({ suffix, viewport, pad }) => ({
    name: `coverage-divergence-${suffix}`,
    description: `Execution page at ${viewport.width} px: the comparison with the last passing run, then the whole Coverage section`,
    route: '/',
    viewport,
    async run({ page, goto, settle, shoot }) {
      await openDivergenceScene(page, goto, settle);
      await shoot('part', { of: '[data-shot="execution-coverage-divergence"]', pad });
      await shoot('section', { of: '[data-shot="execution-coverage"]', pad });
    },
    outputs: [`coverage-divergence-${suffix}-part.png`, `coverage-divergence-${suffix}-section.png`],
  })),
  // The flake's test page: the Path variation card, which names the
  // organization test whose having finished first predicts the toggle's path.
  {
    name: 'path-variation',
    description:
      'Test page: the Path variation card of an order-dependent test, the earlier test that predicts its path and the varying code',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 2400 },
    async run({ page, goto, settle, shoot }) {
      await openPathVariationScene(page, goto, settle);
      await shoot(undefined, { of: '[data-shot="test-path-variation"]', pad: 12 });
    },
  },
  ...[
    { suffix: 'wide', viewport: { width: 1280, height: 2400 }, pad: 12 },
    { suffix: 'mobile', viewport: { width: 390, height: 4400 }, pad: 8 },
  ].map(({ suffix, viewport, pad }) => ({
    name: `path-variation-${suffix}`,
    description: `Test page at ${viewport.width} px: the Path variation card`,
    route: '/',
    viewport,
    async run({ page, goto, settle, shoot }) {
      await openPathVariationScene(page, goto, settle);
      await shoot(undefined, { of: '[data-shot="test-path-variation"]', pad });
    },
  })),
  // The flaky list's Quarantine button on the toggle, hovered: what
  // quarantining it leaves to no other trusted test, its preferences endpoints.
  {
    name: 'quarantine-coverage-loss',
    description:
      'Flaky tests list: the Quarantine button of an order-dependent test with the code quarantining it leaves to no other trusted test',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 1000 },
    async run({ page, goto, settle, shoot }) {
      const clip = await openQuarantineLossScene(page, goto, settle, 'hover');
      await shoot(undefined, { of: false, clip });
    },
  },
  ...[
    { suffix: 'wide', viewport: { width: 1280, height: 1000 }, reach: 'hover' },
    { suffix: 'mobile', viewport: { width: 390, height: 1400 }, reach: 'focus' },
  ].map(({ suffix, viewport, reach }) => ({
    name: `quarantine-coverage-loss-${suffix}`,
    description: `Flaky tests list at ${viewport.width} px, the toggle's Quarantine button reached by ${reach}: its coverage-loss preview`,
    route: '/',
    viewport,
    async run({ page, goto, settle, shoot }) {
      const clip = await openQuarantineLossScene(page, goto, settle, reach);
      await shoot(undefined, { of: false, clip });
    },
  })),
  // A file's coverage page: the web dashboard's users endpoints, which the
  // three users tests ran at one version. A dev server cannot read the demo's
  // canned repositories, so the scenes serve the demo's own source
  // (`lib/coverage-scene.mjs`). Line 37, which one test of the three ran, is
  // selected, so the tests panel lists that test.
  {
    name: 'coverage-file',
    description:
      'A file’s coverage page: the users endpoints with how many tests ran each line, the executable lines no test runs, and the test that ran the selected line',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 1000 },
    async run({ page, goto, settle, shoot }) {
      await openFileCoverageScene(page, goto, settle);
      await shoot(undefined, { of: '[data-shot="coverage-file"]', pad: 12 });
    },
  },
  ...[
    { suffix: 'wide', viewport: { width: 1280, height: 1000 } },
    { suffix: 'mobile', viewport: { width: 390, height: 2200 } },
  ].map(({ suffix, viewport }) => ({
    name: `coverage-file-${suffix}`,
    description: `A file’s coverage page at ${viewport.width} px, line 37 selected: the whole page`,
    route: '/',
    viewport,
    async run({ page, goto, settle, shoot }) {
      await openFileCoverageScene(page, goto, settle);
      await shoot();
    },
  })),
  // The combined coverage of the web dashboard's covered commit: its two unit
  // reports and the Playwright run, the API files counted on the span table's
  // lines, and the two tracked files no suite names. `src/` is selected, so the
  // folder aside lists its least-covered files, and `src/components/` is open
  // to its files.
  {
    name: 'combined-coverage',
    description:
      'A project’s combined coverage page: the share of lines every suite ran at one commit, each suite’s share, and the folders with src/ open beside its least-covered files',
    tags: ['docs'],
    out: 'docs',
    route: `/projects/${COVERAGE_SCENE_PROJECT}?tab=coverage&view=code&folder=src`,
    viewport: { width: 1280, height: 1400 },
    async run({ page, settle, shoot }) {
      const tree = page.locator('[data-testid="coverage-tree"]');
      await tree.locator('[data-entry="src/components"]').waitFor({ timeout: 60_000 });
      await tree.getByRole('button', { name: 'Open src/components' }).click();
      await tree.locator('[data-entry^="src/components/"]').first().waitFor({ timeout: 30_000 });
      await page.locator('[data-testid="coverage-least-covered"] li').first().waitFor({ timeout: 30_000 });
      await page.mouse.move(0, 0);
      await settle();
      await shoot(undefined, { of: '[data-shot="coverage-overview"]', pad: 12 });
    },
  },
  // The same commit's file view of the users endpoints, marked by suite: line
  // 40, which the back end's unit tests and the Playwright suite both ran, is
  // selected, and the lines no suite ran are one click away.
  {
    name: 'combined-coverage-file',
    description:
      'A file’s view marked by suite at the covered commit: each line by the kinds of suite that ran it, the controls that step through the lines not run, and the suites of the selected line',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 1280, height: 1200 },
    async run({ page, goto, settle, shoot }) {
      await serveCoverageSceneSource(page);
      await goto(`/projects/${COVERAGE_SCENE_PROJECT}/coverage?file=api/Users/UsersEndpoints.cs&marks=suites&line=40`);
      const view = page.locator('[data-shot="coverage-file"]');
      await view.locator('[data-coverage-source] [data-line="40"][data-selected]').waitFor({ timeout: 60_000 });
      await view.getByTestId('coverage-unrun-next').waitFor({ timeout: 30_000 });
      await view.locator('[data-coverage-test]').first().waitFor({ timeout: 30_000 });
      // The source scrolls inside its own box: show ListUsers and UpdateUser, lines 28–65, and end the image there.
      const scroller = view.getByLabel('Source of api/Users/UsersEndpoints.cs');
      await scroller.evaluate((el) => {
        el.scrollTop = el.querySelector('[data-line="28"]').offsetTop - 4;
      });
      await settle();
      const box = await view.boundingBox();
      const last = await scroller.locator('[data-line="65"]').boundingBox();
      const top = box.y - 12;
      await shoot(undefined, {
        of: false,
        clip: { x: box.x - 12, y: top, width: box.width + 24, height: last.y + last.height + 4 - top },
      });
    },
  },
  // The pull-request comment's Uncovered changes section, rendered from
  // `renderChangeCoverage` with a change's patch coverage and laid out like a
  // code host's comment: no screen of the dashboard shows the comment.
  {
    name: 'uncovered-changes',
    description:
      'The pull-request comment’s Uncovered changes section: the patch coverage line, the changed files no test reaches by ticket, the changed lines no suite ran, and the files not counted',
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 900, height: 900 },
    async run({ page, settle, shoot }) {
      await page.setContent(await prCommentPage(await uncoveredChangesMarkdown()));
      await settle();
      await shoot(undefined, { of: '[data-shot="pr-comment"]', pad: 12 });
    },
  },
  // The whole pull-request comment and an auto-heal pull request's body,
  // rendered from their builders and laid out like a code host's comment.
  ...[
    {
      name: 'pr-comment',
      markdown: prSummaryMarkdown,
      description:
        'The pull-request comment of a run: a new regression with its suggested locator, a failure that predates the change, a flake that is flaky on main too, and a cluster the change fixed',
    },
    {
      name: 'heal-pr',
      markdown: healPrMarkdown,
      description:
        'The body of an auto-heal pull request: one row per replaced locator with where it came from, the owners, the clusters and the command that verifies it',
    },
  ].map(({ name, markdown, description }) => ({
    name,
    description,
    tags: ['docs'],
    out: 'docs',
    route: '/',
    viewport: { width: 900, height: 1600 },
    async run({ page, settle, shoot }) {
      await page.setContent(await prCommentPage(await markdown()));
      await settle();
      await shoot(undefined, { of: '[data-shot="pr-comment"]', pad: 12 });
    },
  })),
  // The Coverage trend widget of the Engineering dashboard on the web
  // dashboard alone: the thirty seeded days of combined coverage, each suite
  // as a dashed line.
  {
    name: 'combined-coverage-trend',
    description:
      'The Coverage trend widget: a month of combined line coverage, with each suite’s share as a dashed line',
    tags: ['docs'],
    out: 'docs',
    route: `/analytics/d/engineering?projects=${COVERAGE_SCENE_PROJECT}&period=last-30d`,
    viewport: { width: 1280, height: 1800 },
    async run({ page, settle, shoot }) {
      const widget = page.locator('[data-shot="analytics-coverage-trend"]');
      await widget.locator('svg path').first().waitFor({ timeout: 90_000 });
      await widget.scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
      await settle();
      await shoot(undefined, { of: '[data-shot="analytics-coverage-trend"]', pad: 12 });
    },
  },
  // A branch's coverage after a second push: the notes above the numbers say
  // which suite it carries from the first push, and the first push keeps only
  // its totals (`reportSupersededBranch`). The wide notes image is the
  // Combined coverage card alone, the notes above its headline.
  ...[
    { suffix: '', viewport: { width: 1280, height: 1100 }, pad: 12, docs: true },
    { suffix: '-mobile', viewport: { width: 390, height: 2200 }, pad: 8, docs: false },
  ].flatMap(({ suffix, viewport, pad, docs }) => [
    {
      name: `coverage-notes${suffix}`,
      description: `A branch’s combined coverage at ${viewport.width} px: the notes callout naming the suite carried from the push before`,
      ...(docs ? { tags: ['docs'], out: 'docs' } : {}),
      route: '/projects',
      viewport,
      async prepare({ request, base }) {
        this.branch = await reportSupersededBranch(request, base);
      },
      async run({ page, goto, settle, shoot }) {
        await goto(
          `/projects/${this.branch.projectId}?tab=coverage&view=code&branch=${encodeURIComponent(this.branch.branch)}`,
        );
        await page.locator('[data-testid="coverage-notes"] [data-note="carried"]').waitFor({ timeout: 60_000 });
        await page.locator('[data-testid="coverage-tree"] [data-entry]').first().waitFor({ timeout: 60_000 });
        await settle();
        await shoot(undefined, { of: `[data-shot="${docs ? 'coverage-headline' : 'coverage-overview'}"]`, pad });
      },
    },
    {
      name: `coverage-totals-only${suffix}`,
      description: `A superseded push’s combined coverage at ${viewport.width} px: its stored totals, suites and the note that its files went`,
      route: '/projects',
      viewport,
      async prepare({ request, base }) {
        this.branch = await reportSupersededBranch(request, base);
      },
      async run({ page, goto, settle, shoot }) {
        await goto(`/projects/${this.branch.projectId}?tab=coverage&view=code&commit=${this.branch.first}`);
        await page.locator('[data-testid="coverage-files-removed"]').waitFor({ timeout: 60_000 });
        await settle();
        await shoot(undefined, { of: '[data-shot="coverage-overview"]', pad });
      },
    },
  ]),
  {
    name: 'what-changed-coverage-hint',
    description:
      'Cluster What changed line for failing tests with no coverage in a project that records some: the diff summary, then the help hint on why',
    // Cluster 6 shares cluster 5's project, which records coverage, and its
    // tests recorded none; the demo's canned diff gives its line the summary
    // the hint sits on.
    route: '/',
    viewport: { width: 1280, height: 1100 },
    of: '[data-shot="situation-block"]',
    pad: 12,
    async run({ page, goto, settle, shoot }) {
      await serveSuspectLinesScene(page, 6);
      await goto(`/failure-clusters/${DEMO_CLUSTERS['button-strict-mode']}`);
      await page.getByRole('button', { name: 'Help: Suspect lines need coverage' }).waitFor({ timeout: 60_000 });
      await settle();
      await shoot();
    },
  },
  ...[
    { suffix: '', viewport: { width: 1280, height: 900 }, pad: 12 },
    { suffix: '-mobile', viewport: { width: 375, height: 1400 }, pad: 8 },
  ].map(({ suffix, viewport, pad }) => ({
    name: `execution-suspect-lines${suffix}`,
    description: `Execution situation block whose What changed line names the first of its suspect lines, at ${viewport.width} px`,
    route: '/',
    viewport,
    of: '[data-shot="situation-block"]',
    pad,
    async run({ page, goto, settle, shoot }) {
      await serveSuspectLinesScene(page);
      await goto(`/test-run-cases/${SUSPECT_SCENE_EXECUTION.id}`);
      await page.locator('[data-shot="suspect-lines-sentence"]').waitFor({ timeout: 60_000 });
      await settle();
      await shoot();
    },
  })),
  ...['', '-mobile'].map((suffix) => ({
    name: `what-changed-no-repository${suffix}`,
    description: suffix
      ? 'The cluster situation block at phone width, for runs without a repository URL: the range and its help hint'
      : 'Cluster situation block for runs that record commits but no repository URL: What changed keeps the range and a help hint',
    route: '/projects',
    viewport: suffix ? { width: 375, height: 1200 } : { width: 1280, height: 900 },
    of: '[data-shot="situation-block"]',
    pad: suffix ? 8 : 12,
    async prepare({ request, base }) {
      this.clusterId = await reportNoRepositoryCluster(request, base);
    },
    async run({ page, goto, settle, shoot }) {
      await goto(`/failure-clusters/${this.clusterId}`);
      await page.locator('[data-testid="what-changed-range"]').waitFor({ timeout: 60_000 });
      await settle();
      await shoot();
    },
  })),
  {
    name: 'timeline-type-filter',
    description: 'Timeline tab: the type chips with Network hidden, and the line naming the failed request it hides',
    // `apiLogin500` (the login API test) interleaves four requests with its
    // steps, the login a 500 — hiding Network names that failed request.
    route: `/test-run-cases/${DEMO_EXECUTIONS.apiLogin500}`,
    viewport: { width: 1280, height: 1200 },
    of: '[data-shot="evidence-card"]',
    pad: 12,
    async run({ page, openTab, settle, shoot }) {
      await openTab('Timeline');
      await page
        .getByRole('group', { name: 'Show on the timeline' })
        .getByRole('button', { name: /^Network/ })
        .click();
      await page.getByTestId('timeline-hidden-summary').waitFor({ state: 'visible', timeout: 10_000 });
      await settle();
      await shoot();
    },
  },
  ...[
    { suffix: '', viewport: { width: 1280, height: 1400 } },
    { suffix: '-dark', viewport: { width: 1280, height: 1400 }, colorScheme: 'dark' },
    { suffix: '-mobile', viewport: { width: 375, height: 2000 } },
  ].map(({ suffix, viewport, colorScheme }) => ({
    name: `evidence-source${suffix}`,
    description: `Source tab: the failing helper line and its caller, syntax-highlighted${suffix ? ` (${suffix.slice(1)})` : ''}`,
    // The Pay timeout fails inside a helper whose snippet opens mid-JSDoc, so the
    // capture also shows the comment tail read as a comment.
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport,
    colorScheme,
    of: '[data-shot="evidence-card"]',
    pad: suffix === '-mobile' ? 8 : 12,
    async run({ openTab, settle, shoot }) {
      await openTab(/^Source/);
      await settle();
      await shoot();
    },
  })),
  ...['', '-mobile'].map((suffix) => ({
    name: `timeline-durations${suffix}`,
    description: suffix
      ? 'The timeline at phone width: the step and request cards, only the 28 s Pay click and the 28.4 s request colored'
      : 'Timeline tab: durations colored only where they stand out (the 28 s Pay click, the 28.4 s request), the cut bar ending in an arrow',
    // The Pay timeout: five sub-second steps, then a Pay click the 30 s test
    // timeout stops after 28 s, and a 28.4 s request that outlasts the test,
    // which the window around the failure cuts.
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: suffix ? { width: 375, height: 2400 } : { width: 1280, height: 1400 },
    of: '[data-shot="evidence-card"]',
    pad: suffix ? 8 : 12,
    async run({ openTab, settle, shoot }) {
      await openTab('Timeline');
      await settle();
      await shoot();
    },
  })),
  ...['', '-mobile'].map((suffix) => ({
    name: `network-tab-durations${suffix}`,
    description: suffix
      ? 'The Network tab at phone width: the 28.4 s quote request in the same tone as on the Timeline, the others neutral'
      : 'Network tab of the Pay timeout: only the 28.4 s quote request colored, as on the Timeline (timeline-durations)',
    // The Pay timeout: the quote request outlasts the 30 s test, every other
    // request is quick, so it is the one line in the warning tone.
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: suffix ? { width: 390, height: 1600 } : { width: 1280, height: 1000 },
    of: '[data-shot="evidence-card"]',
    pad: suffix ? 8 : 12,
    async run({ page, openTab, settle, shoot }) {
      await openTab(/^Network/);
      await page.locator('[data-shot="evidence-card"] [data-standout]').first().waitFor({ timeout: 30_000 });
      await settle();
      await shoot();
    },
  })),
  {
    name: 'timeline-usual-duration',
    description:
      'Timeline tab: a click and a request colored against their usual time (usually 600ms, usually 300ms), under a third of the test each',
    route: '/projects',
    viewport: { width: 1280, height: 1200 },
    of: '[data-shot="evidence-card"]',
    pad: 12,
    async prepare({ request, base }) {
      this.executionId = await reportUsualDuration(request, base);
    },
    async run({ page, goto, settle, shoot }) {
      await goto(`/test-run-cases/${this.executionId}`);
      await page
        .getByRole('tablist', { name: 'Evidence sections' })
        .getByRole('tab', { name: 'Timeline', exact: true })
        .click();
      await page
        .locator('[data-shot="evidence-card"] [data-testid="usual-duration"]')
        .filter({ visible: true })
        .first()
        .waitFor({ timeout: 30_000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'timeline-cited-row',
    description:
      'The Pay timeout: the timeline rows and the tabs Most likely cites, then its Console and its Network citation opened, the tab strip in view and the entry ringed',
    // The Pay timeout's story chains the 28.4 s quote request and the console
    // warning: both rows read "Cited by Most likely", and Screen, Network and Console carry the mark.
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 800 },
    outputs: ['timeline-cited-row.png', 'timeline-cited-row-console.png', 'timeline-cited-row-network.png'],
    async run({ page, openTab, settle, shoot }) {
      await openTab('Timeline');
      const card = page.locator('[data-shot="evidence-card"]');
      await card.locator('tr[data-cited]').first().scrollIntoViewIfNeeded();
      await settle();
      await shoot();

      // A citation rings its entry for two seconds: capture once the scroll has ended.
      const clues = page.locator('[data-shot="failure-clues"]');
      for (const section of ['Console', 'Network']) {
        if (!(await clues.isVisible())) {
          await page.locator('[data-shot="most-likely"]').getByRole('button', { name: 'All clues' }).click();
        }
        await clues.getByRole('button', { name: section, exact: true }).first().click();
        await card.locator('div[data-cited]').first().waitFor();
        await page.waitForTimeout(700);
        await shoot(section.toLowerCase());
      }
    },
  },
  {
    name: 'timeline-type-filter-mobile',
    description: 'Timeline tab at phone width: the type chips wrap, Network hidden, the hidden line under them',
    route: `/test-run-cases/${DEMO_EXECUTIONS.apiLogin500}`,
    viewport: { width: 375, height: 1800 },
    of: '[data-shot="evidence-card"]',
    pad: 12,
    async run({ page, openTab, settle, shoot }) {
      await openTab('Timeline');
      await page
        .getByRole('group', { name: 'Show on the timeline' })
        .getByRole('button', { name: /^Network/ })
        .click();
      await page.getByTestId('timeline-hidden-summary').waitFor({ state: 'visible', timeout: 10_000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'setup-companion-tools',
    description: 'Settings → Companion tools: the tools that install outside the dashboard',
    route: '/settings/companion-tools',
    viewport: { width: 1280, height: 2600 },
    of: '[data-shot="companion-tools"]',
    pad: 12,
  },
  setupConnectScene(1280, ''),
  setupConnectScene(390, '-phone'),
  ...[
    { name: 'settings-setup', width: 1280, height: 900 },
    { name: 'settings-setup-phone', width: 390, height: 844 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Capabilities under the Setup section of the Settings menu (a select below lg), at ${width} px`,
    route: '/settings/capabilities',
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="setup-ladder"]').waitFor({ timeout: 90_000 });
      await settle();
      await shoot();
    },
  })),
  {
    name: 'settings-setup-user-menu',
    description:
      'The user menu with its Setup submenu open: Connect a suite, Capabilities, MCP server, API reference, Companion tools',
    route: '/projects',
    viewport: { width: 1280, height: 900 },
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Setup' }).hover();
      await page.getByRole('menuitem', { name: 'Connect a suite' }).waitFor({ timeout: 15_000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'desktop-update-notes',
    description:
      "Settings → About in the desktop app with an update on offer: the Updates card's summary of the releases since the installed version, then What's new open, breaking changes first, at 1280 and 390 px",
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/about',
    viewport: { width: 1280, height: 900 },
    update: {
      check: { state: 'available', version: '0.67.0', date: null },
      releaseNotes: DESKTOP_UPDATE_RELEASE_NOTES,
    },
    outputs: [
      'desktop-update-notes.png',
      'desktop-update-notes-modal.png',
      'desktop-update-notes-narrow.png',
      'desktop-update-notes-modal-narrow.png',
    ],
    async run({ page, shoot, settle }) {
      const capture = async (suffix) => {
        const card = page.locator('[data-shot="desktop-update-card"]');
        await card.getByRole('button', { name: "What's new" }).waitFor({ timeout: 60_000 });
        await card.scrollIntoViewIfNeeded();
        await settle();
        await shoot(suffix || undefined, { of: '[data-shot="desktop-update-card"]', pad: 24 });
        await card.getByRole('button', { name: "What's new" }).click();
        await page.locator('[data-shot="desktop-release-notes"]').waitFor();
        await settle();
        await shoot(suffix ? `modal-${suffix}` : 'modal');
        await page.keyboard.press('Escape');
      };
      await capture('');
      await page.setViewportSize({ width: 390, height: 844 });
      await settle();
      await capture('narrow');
    },
  },
  {
    name: 'changelog',
    description:
      "Settings → About, then the Changelog window: the changelog shipped with this build, the running version's release marked and open, at 1280 and 390 px",
    route: '/settings/about',
    viewport: { width: 1280, height: 900 },
    outputs: ['changelog.png', 'changelog-narrow.png'],
    async run({ page, shoot, settle }) {
      await page.getByTestId('about-changelog').click();
      await page.locator('[data-shot="changelog"] [data-release]').first().waitFor({ timeout: 60_000 });
      await settle();
      await shoot();
      await page.setViewportSize({ width: 390, height: 844 });
      await settle();
      await shoot('narrow');
    },
  },
  {
    name: 'desktop-update-changelog',
    description:
      'Settings → About in the desktop app: the Updates card with its Changelog button, then the Changelog window it opens',
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/about',
    viewport: { width: 1280, height: 900 },
    outputs: ['desktop-update-changelog.png', 'desktop-update-changelog-modal.png'],
    async run({ page, shoot, settle }) {
      const card = page.locator('[data-shot="desktop-updates"]');
      await card.getByTestId('update-card-changelog').waitFor({ timeout: 60_000 });
      await card.scrollIntoViewIfNeeded();
      await settle();
      await shoot(undefined, { of: '[data-shot="desktop-updates"]', pad: 24 });
      await card.getByTestId('update-card-changelog').click();
      await page.locator('[data-shot="changelog"] [data-release]').first().waitFor({ timeout: 60_000 });
      await settle();
      await shoot('modal');
    },
  },
  {
    name: 'settings-desktop',
    description:
      'Settings → Desktop app (desktop app), the first page of Settings there: the address and token, Piwi Picker pairing, the data location and the background service',
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/desktop',
    viewport: { width: 1280, height: 1000 },
    async run({ page, shoot, settle }) {
      await page.locator('[data-shot="desktop-service"]').waitFor({ timeout: 60_000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'home-empty-connect',
    description:
      'Home on an instance with no project yet: the connect wizard waiting for the first run, then the run reporting',
    tags: ['docs', 'desktop'],
    out: 'docs',
    outputs: ['home-empty-connect-waiting.png', 'home-empty-connect-reporting.png'],
    route: '/settings',
    viewport: { width: 1280, height: 2000 },
    async run({ page, settle, shoot }) {
      let runs = [];
      for (const api of ['projects/overview', 'failure-clusters', 'gaps/inbox', 'flake-lab/inbox']) {
        await page.route(`**/api/${api}*`, (route) => route.fulfill({ json: { items: [] } }));
      }
      await page.route('**/api/test-runs/recent*', (route) => route.fulfill({ json: { items: runs } }));
      // A client-side navigation, so the routes above answer the page's first fetch, not the server render.
      await page.locator('a[href="/"]').first().click();
      const wizard = '[data-shot="get-started-wizard"]';
      await page.locator(wizard).waitFor({ timeout: 60_000 });
      await page.getByText('Waiting for the first run').waitFor();
      await settle();
      await shoot('waiting', { of: wizard, pad: 12 });
      runs = [
        {
          id: 1,
          projectName: 'checkout',
          status: 'running',
          startTime: new Date().toISOString(),
          passedTests: 3,
          failedTests: 0,
          skippedTests: 0,
          didNotRunTests: 0,
          flakyTests: 0,
          totalTests: 12,
        },
      ];
      await page.locator('a[href="/settings/account"], a[href="/projects"]').first().click();
      await page.locator('a[href="/"]').first().click();
      await page.getByText('A run of checkout is reporting now').waitFor({ timeout: 30_000 });
      await settle();
      await shoot('reporting', { of: '[data-shot="setup-run-status"]', pad: 16 });
    },
  },
  {
    name: 'setup-connect-desktop',
    description:
      'Connect wizard (desktop app): the one command with no URL, then with CI reporting to a team server and local runs kept in the app',
    tags: ['docs', 'desktop'],
    out: 'docs',
    outputs: ['setup-connect-desktop.png'],
    mode: 'desktop',
    route: '/settings/connect',
    viewport: { width: 1280, height: 2400 },
    async run({ page, settle, shoot }) {
      const wizard = '[data-shot="get-started-wizard"]';
      await page.locator(wizard).waitFor({ timeout: 60_000 });
      await settle();
      await shoot('', { of: wizard, pad: 12 });
      await page.getByRole('switch', { name: 'CI reports to a team server' }).click();
      await page.getByRole('textbox', { name: 'Team server URL' }).fill('https://piwi.acme.dev');
      await settle();
      await shoot('team-server', { of: wizard, pad: 12 });
    },
  },
  {
    name: 'desktop-service-card',
    description:
      'Settings → Desktop app (desktop app): run in background, start on login and the server port, saved while the server still listens on another, then a new port being typed',
    tags: ['desktop'],
    mode: 'desktop',
    serverPort: 4100,
    activePort: 51234,
    route: '/settings/desktop',
    viewport: { width: 1280, height: 2400 },
    async run({ page, settle, shoot }) {
      const card = '[data-shot="desktop-service"]';
      await page.locator(card).waitFor({ timeout: 60_000 });
      await page.locator(card).scrollIntoViewIfNeeded();
      await settle();
      await shoot('', { of: card, pad: 12 });
      await page.getByRole('spinbutton', { name: 'Server port' }).fill('4200');
      await settle();
      await shoot('editing', { of: card, pad: 12 });
    },
  },
  {
    name: 'desktop-settings-notifications',
    description:
      'Settings → Notifications (desktop app): the built-in desktop notifications with their test button, no SMTP card, and the Settings nav without the pull-request pages',
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/notifications',
    viewport: { width: 1280, height: 1100 },
    async run({ page, settle, shoot }) {
      await page.locator('[data-shot="desktop-notifications"]').waitFor({ timeout: 60_000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'desktop-settings-about',
    description:
      'Settings → About (desktop app): Node.js, database, platform, and the reporter and Playwright versions of the latest run',
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/about',
    viewport: { width: 1280, height: 900 },
    async run({ page, settle, shoot }) {
      await page.getByText('Playwright', { exact: true }).waitFor({ timeout: 60_000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'desktop-run-options',
    description:
      "Run options (desktop app): the run button's menu with Hold failures and, for a repeat, Stop at the first failing repetition, the button naming both, and the Run with options dialog at 1280 and 390 px",
    tags: ['desktop'],
    mode: 'desktop',
    link: { path: '/home/dev/code/acme-checkout', exists: true },
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 900 },
    outputs: [
      'desktop-run-options.png',
      'desktop-run-options-button.png',
      'desktop-run-options-dialog.png',
      'desktop-run-options-dialog-narrow.png',
    ],
    async run({ page, settle, shoot }) {
      const runButton = page.getByRole('button', { name: /^Re-run \d+ failed tests?/ }).first();
      await runButton.waitFor({ timeout: 60_000 });
      const menu = async () => {
        await page.getByRole('button', { name: 'Run options' }).first().click();
        await page.getByText('Options of this button', { exact: true }).waitFor();
      };
      await menu();
      await page.getByRole('menuitem', { name: /^Repeat each/ }).hover();
      await page.getByRole('menuitemcheckbox', { name: '× 20' }).click();
      await page.getByRole('menuitemcheckbox', { name: 'Stop at the first failing repetition' }).click();
      await page.getByRole('menuitemcheckbox', { name: 'Hold failures' }).click();
      await settle();
      await shoot('', { of: '[role="menu"]', pad: 12 });
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await settle();
      const box = await runButton.locator('xpath=..').boundingBox();
      await shoot('button', {
        of: false,
        clip: { x: box.x - 12, y: box.y - 12, width: box.width + 24, height: box.height + 24 },
      });
      await menu();
      await page.getByRole('menuitem', { name: 'Run with options…' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      await settle();
      await shoot('dialog', { of: '[role="dialog"]', pad: 0 });
      await page.setViewportSize({ width: 390, height: 1100 });
      await settle();
      await shoot('dialog-narrow', { of: '[role="dialog"]', pad: 0 });
    },
  },
  {
    name: 'desktop-run-front',
    description:
      'Local runs tray (desktop app): a worker stopped at a breakpoint of a headed run, with Show the browser beside Resume, Step, Finish and End the test',
    tags: ['desktop'],
    mode: 'desktop',
    link: { path: '/home/dev/code/acme-checkout', exists: true },
    localRunId: 41,
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 1100 },
    async run({ page, goto, settle, shoot }) {
      await playDesktopRunHub(page, () => ({}));
      await goto(`/test-runs/${DEMO_RUNS.checkoutFailing}`);
      await page
        .getByRole('button', { name: /^Re-run \d+ failed tests?/ })
        .first()
        .click();
      const tray = page.getByRole('region', { name: 'Local runs' });
      await tray.waitFor();
      await page.waitForFunction(() => window.__hub?.open() === 1);
      const root = '/home/dev/code/acme-checkout';
      const uri = `file://${root}/tests/checkout.spec.ts`;
      const intents = ['assert-region', 'mock', 'view', 'pick-at', 'front', 'end'];
      const session = {
        ref: 'desktop-41',
        root,
        label: 'acme-checkout',
        command: null,
        project: 'checkout-web',
        ended: false,
        workers: [
          {
            worker: 0,
            parallelIndex: 0,
            state: 'stopped',
            pausing: false,
            intents,
            test: {
              id: 't1',
              title: ['checkout', 'pays with a saved card'],
              uri,
              line: 11,
              project: 'chromium',
              retry: 0,
              cannotPause: null,
            },
            stop: {
              reason: 'breakpoint',
              title: "Click getByRole('button', { name: 'Pay now' })",
              uri,
              line: 17,
              character: 4,
              locator: "getByRole('button', { name: 'Pay now' })",
              bar: true,
              since: 's1',
              intents,
            },
          },
        ],
      };
      await page.evaluate(() => window.__hub.send({ type: 'hello', viewer: 'f'.repeat(32) }));
      await page.evaluate((s) => window.__hub.send({ type: 'session', session: s }), session);
      const shown = tray.locator('[data-shot="desktop-run-worker"]');
      await shown.getByRole('button', { name: 'Show the browser' }).waitFor();
      await settle();
      await shoot('', { of: '[data-shot="desktop-run-worker"]', pad: 8 });
    },
  },
  {
    name: 'desktop-run-live',
    description:
      'Local runs tray (desktop app): a run the shell started, its number and page (Run #41 · Open), stopped at its page.pause() before its click on Pay, watched live with Interact on, with Resume, Step and Finish, Pick on the image and the code a stop makes, and that code to copy',
    tags: ['docs', 'desktop'],
    out: 'docs',
    outputs: ['desktop-run-live.png', 'desktop-run-live-code.png'],
    mode: 'desktop',
    link: { path: '/home/dev/code/acme-checkout', exists: true },
    localRunId: 41,
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 1100 },
    async run({ page, goto, settle, shoot }) {
      const image = await shopPageJpeg(page.context());
      await playDesktopRunHub(page, (command) => {
        if (command.type === 'pausedPage')
          return { image: { mime: 'image/jpeg', data: image, width: 1280, height: 800 } };
        return {};
      });
      await goto(`/test-runs/${DEMO_RUNS.checkoutFailing}`);
      await page
        .getByRole('button', { name: /^Re-run \d+ failed tests?/ })
        .first()
        .click();
      const tray = page.getByRole('region', { name: 'Local runs' });
      await tray.waitFor();
      // Docked under the page, the tray takes most of the window, so the test's page shows whole.
      await tray.getByRole('button', { name: 'Maximize local runs' }).click();
      await page.waitForFunction(() => window.__hub?.open() === 1);
      const root = '/home/dev/code/acme-checkout';
      const uri = `file://${root}/tests/checkout.spec.ts`;
      const worker = {
        worker: 0,
        parallelIndex: 0,
        state: 'stopped',
        pausing: false,
        intents: ['assert-region', 'mock', 'view', 'input', 'pick-at'],
        test: {
          id: 't1',
          title: ['checkout', 'pays with a saved card'],
          uri,
          line: 11,
          project: 'chromium',
          retry: 0,
          cannotPause: null,
        },
        stop: {
          reason: 'page-pause',
          title: "Click getByRole('button', { name: 'Pay now' })",
          uri,
          line: 17,
          character: 4,
          locator: "getByRole('button', { name: 'Pay now' })",
          bar: false,
          since: 's1',
          intents: ['assert-region', 'mock', 'view', 'input', 'pick-at'],
        },
      };
      const session = {
        ref: 'desktop-41',
        root,
        label: 'acme-checkout',
        command: null,
        project: 'checkout-web',
        workers: [worker],
        ended: false,
        // Its number and page on this app's server, as the run's own process names them.
        page: { id: 41, url: `${new URL(page.url()).origin}/test-runs/41` },
      };
      await page.evaluate(() => window.__hub.send({ type: 'hello', viewer: 'f'.repeat(32) }));
      await page.evaluate((s) => window.__hub.send({ type: 'session', session: s }), session);
      const shown = tray.locator('[data-shot="desktop-run-worker"]');
      await shown.getByRole('img', { name: /stopped before/ }).waitFor();
      await shown.getByRole('button', { name: 'Watch', exact: true }).click();
      await page.evaluate(
        (data) =>
          window.__hub.send({
            type: 'frame',
            ref: 'desktop-41',
            worker: 0,
            since: 's1',
            width: 1280,
            height: 800,
            data,
          }),
        image,
      );
      await shown.getByRole('img', { name: /^Live view/ }).waitFor();
      await shown.getByRole('button', { name: 'Interact' }).click();
      await shown.getByRole('img', { name: 'Live view of the test’s page: keys and clicks go to the page' }).waitFor();
      await settle();
      await shoot('', { of: '[aria-label="Local runs"]', pad: 0 });

      // A Mock a request made at the stop: its block and its imports, each to copy.
      const code = [
        "    await page.route('**/api/cards', (route) =>",
        '      route.fulfill({',
        "        json: { cards: [{ last4: '4242' }] },",
        '      }),',
        '    );',
      ].join('\n');
      await page.evaluate(
        ({ uri, code }) =>
          window.__hub.send({
            type: 'stop-code',
            code: {
              ref: 'desktop-41',
              worker: 0,
              since: 's1',
              action: 'mock',
              uri,
              version: null,
              line: 17,
              code,
              edits: [
                { range: { start: { line: 17, character: 0 }, end: { line: 17, character: 0 } }, newText: `${code}\n` },
              ],
              message: 'Piwi made the mock to write above checkout.spec.ts:18.',
              warnings: [],
            },
          }),
        { uri, code },
      );
      await tray.locator('[data-shot="desktop-run-copy"]').waitFor();
      await settle();
      await shoot('code', { of: '[data-shot="desktop-run-copy"]', pad: 8 });
    },
  },
  {
    name: 'desktop-run-workers',
    description:
      'Local runs tray (desktop app): a run of two workers, one stopped at its page.pause() with its page watched live, the other running, at the tray’s width, at 390 px and in dark mode; then the running worker watched, its tab showing its page live',
    tags: ['desktop'],
    outputs: [
      'desktop-run-workers.png',
      'desktop-run-workers-narrow.png',
      'desktop-run-workers-dark.png',
      'desktop-run-workers-tabs.png',
    ],
    mode: 'desktop',
    link: { path: '/home/dev/code/acme-checkout', exists: true },
    localRunId: 41,
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 1100 },
    async run({ page, goto, settle, shoot }) {
      const image = await shopPageJpeg(page.context());
      await playDesktopRunHub(page, (command) =>
        command.type === 'pausedPage' ? { image: { mime: 'image/jpeg', data: image, width: 1280, height: 800 } } : {},
      );
      await goto(`/test-runs/${DEMO_RUNS.checkoutFailing}`);
      await page
        .getByRole('button', { name: /^Re-run \d+ failed tests?/ })
        .first()
        .click();
      const tray = page.getByRole('region', { name: 'Local runs' });
      await tray.waitFor();
      // Docked under the page, the tray takes most of the window, so the test's page shows whole.
      await tray.getByRole('button', { name: 'Maximize local runs' }).click();
      await page.waitForFunction(() => window.__hub?.open() === 1);
      const root = '/home/dev/code/acme-checkout';
      const uri = `file://${root}/tests/checkout.spec.ts`;
      const intents = ['assert-region', 'mock', 'view', 'input', 'pick-at'];
      const test = (id, title, line) => ({ id, title, uri, line, project: 'chromium', retry: 0, cannotPause: null });
      const stopped = {
        worker: 0,
        parallelIndex: 0,
        state: 'stopped',
        pausing: false,
        intents,
        test: test('t1', ['checkout', 'pays with a saved card'], 11),
        stop: {
          reason: 'page-pause',
          title: "Click getByRole('button', { name: 'Pay now' })",
          uri,
          line: 17,
          character: 4,
          locator: "getByRole('button', { name: 'Pay now' })",
          bar: false,
          since: 's1',
          intents,
        },
      };
      const running = {
        worker: 1,
        parallelIndex: 1,
        state: 'running',
        pausing: false,
        intents: [...intents, 'watch'],
        test: test('t2', ['checkout', 'refunds a returned mug'], 31),
        stop: null,
      };
      const session = {
        ref: 'desktop-41',
        root,
        label: 'acme-checkout',
        command: null,
        project: 'checkout-web',
        workers: [stopped, running],
        ended: false,
      };
      await page.evaluate(() => window.__hub.send({ type: 'hello', viewer: 'f'.repeat(32) }));
      await page.evaluate((s) => window.__hub.send({ type: 'session', session: s }), session);
      const shown = tray.locator('[data-worker="desktop-41|0"]');
      await shown.getByRole('button', { name: 'Watch', exact: true }).click();
      await page.evaluate(
        (data) =>
          window.__hub.send({
            type: 'frame',
            ref: 'desktop-41',
            worker: 0,
            since: 's1',
            width: 1280,
            height: 800,
            data,
          }),
        image,
      );
      await shown.getByRole('img', { name: /live/i }).waitFor();
      await settle();
      await shoot('', { of: '[aria-label="Local runs"]', pad: 0 });
      await page.setViewportSize({ width: 390, height: 844 });
      await settle();
      await shoot('narrow', { of: '[aria-label="Local runs"]', pad: 0 });
      await page.setViewportSize({ width: 1280, height: 1100 });
      await page.evaluate(() => document.documentElement.classList.add('dark'));
      await settle();
      await shoot('dark', { of: '[aria-label="Local runs"]', pad: 0 });

      // The running worker watched: its tab shows its page live above its name.
      await page.evaluate(() => document.documentElement.classList.remove('dark'));
      await tray.getByRole('tab', { name: /worker 2/ }).click();
      const second = tray.locator('[data-worker="desktop-41|1"]');
      await second.getByRole('button', { name: 'Watch', exact: true }).click();
      await page.evaluate(
        (data) =>
          window.__hub.send({
            type: 'lane-frame',
            ref: 'desktop-41',
            lane: 1,
            worker: 1,
            test: 't2',
            since: null,
            width: 1280,
            height: 800,
            data,
          }),
        image,
      );
      await tray.getByTestId('desktop-run-tab-thumb').locator('img').waitFor();
      await settle();
      await shoot('tabs', { of: '[aria-label="Local runs"]', pad: 0 });
    },
  },
  {
    name: 'desktop-runs-tray',
    description:
      'Local runs tray (desktop app), docked under the run page: three runs listed, the newest running with a worker stopped at its page.pause(), counted as its process counts its tests, then one that passed and one that failed, shown with its failed tests; the window, the tray alone and 390 px',
    tags: ['docs', 'desktop'],
    out: 'docs',
    // The docs show the window with the tray docked; the other shots go to .screens/.
    outputs: ['desktop-runs-tray.png'],
    mode: 'desktop',
    link: { path: '/home/dev/code/acme-checkout', exists: true },
    localRunId: [51, 52, 53],
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 1100 },
    async run({ page, base, goto, settle, shoot }) {
      const image = await shopPageJpeg(page.context());
      await playDesktopRunHub(page, (command) =>
        command.type === 'pausedPage' ? { image: { mime: 'image/jpeg', data: image, width: 1280, height: 800 } } : {},
      );
      await goto(`/test-runs/${DEMO_RUNS.checkoutFailing}`);
      await page
        .getByRole('button', { name: /^Re-run \d+ failed tests?/ })
        .first()
        .click();
      const tray = page.getByRole('region', { name: 'Local runs' });
      await tray.waitFor();
      await page.waitForFunction(() => window.__hub?.open() === 1);
      await page.evaluate(() => window.__hub.send({ type: 'hello', viewer: 'f'.repeat(32) }));
      const root = '/home/dev/code/acme-checkout';
      const uri = `file://${root}/tests/checkout.spec.ts`;
      const progress = (counts) => ({ flaky: 0, skipped: 0, failure: null, ...counts });
      const send = (session) =>
        page.evaluate((s) => window.__hub.send({ type: 'session', session: s }), {
          root,
          label: 'acme-checkout',
          command: null,
          project: 'checkout-web',
          workers: [],
          ...session,
        });
      const exit = (id, code) =>
        page.evaluate(({ id, code }) => window.__emitTauri('piwi:local-run', { id, kind: 'exit', line: null, code }), {
          id,
          code,
        });

      // The first run reports to the app and fails: its process names its first failure as it ends.
      await page.waitForFunction(() => window.__runArgs?.originRef);
      const originRef = await page.evaluate(() => window.__runArgs.originRef);
      const source = await (await page.request.get(`${base}/api/test-runs/${DEMO_RUNS.checkoutFailing}`)).json();
      const failed = (title) => ({
        title,
        status: 'failed',
        duration: 4100,
        location: 'tests/checkout.spec.ts:11:3',
        browser: { name: 'chromium', projectName: 'chromium' },
        error: 'expect(locator).toBeVisible() failed',
        retries: 0,
        workerIndex: 0,
        startedAt: Date.now(),
      });
      const reported = await page.request.post(`${base}/api/test-runs/submit`, {
        data: {
          projectName: source.project.name,
          metadata: { piwiOrigin: { kind: 'desktop', ref: originRef } },
          status: 'failed',
          startTime: new Date().toISOString(),
          duration: 9000,
          totalTests: 2,
          passedTests: 0,
          failedTests: 2,
          skippedTests: 0,
          testCases: [failed('pays with a saved card'), failed('applies a coupon')],
        },
      });
      if (!reported.ok()) throw new Error(`the run did not report: ${reported.status()}`);
      await tray.getByRole('link', { name: /^Open run #\d+$/ }).waitFor({ timeout: 60_000 });
      await send({
        ref: 'desktop-51',
        ended: true,
        progress: progress({
          total: 12,
          done: 12,
          failed: 2,
          status: 'failed',
          failure: { title: 'checkout › pays with a saved card', error: 'expect(locator).toBeVisible() failed' },
        }),
      });
      await exit(51, 1);
      await tray.getByRole('button', { name: 'Open the failure' }).waitFor();

      // Run again: it passes, once the shell started it.
      const runAgain = async () => {
        await page.evaluate(() => (window.__runArgs = null));
        await tray.getByRole('button', { name: 'Run again' }).first().click();
        await page.waitForFunction(() => window.__runArgs);
      };
      await runAgain();
      await send({
        ref: 'desktop-52',
        ended: true,
        progress: progress({ total: 12, done: 12, failed: 0, status: 'passed' }),
      });
      await exit(52, 0);
      await tray.getByText('Passed', { exact: true }).waitFor();

      // Run again: it goes on, a worker stopped at its page.pause(), another running.
      await runAgain();
      // The window holds the hub's stream again while the run goes on.
      await page.waitForFunction(() => window.__hub?.open() === 1);
      await page.evaluate(() => window.__hub.send({ type: 'hello', viewer: 'f'.repeat(32) }));
      const intents = ['assert-region', 'mock', 'view', 'input', 'pick-at'];
      const test = (id, title, line) => ({ id, title, uri, line, project: 'chromium', retry: 0, cannotPause: null });
      await send({
        ref: 'desktop-53',
        ended: false,
        progress: progress({ total: 12, done: 5, failed: 1, status: 'running' }),
        workers: [
          {
            worker: 0,
            parallelIndex: 0,
            state: 'stopped',
            pausing: false,
            intents,
            test: test('t1', ['checkout', 'pays with a saved card'], 11),
            stop: {
              reason: 'page-pause',
              title: "Click getByRole('button', { name: 'Pay now' })",
              uri,
              line: 17,
              character: 4,
              locator: "getByRole('button', { name: 'Pay now' })",
              bar: false,
              since: 's1',
              intents,
            },
          },
          {
            worker: 1,
            parallelIndex: 1,
            state: 'running',
            pausing: false,
            intents,
            test: test('t2', ['checkout', 'refunds a returned mug'], 31),
            stop: null,
          },
        ],
      });
      await tray.getByText('5 of 12 tests · 1 failed', { exact: true }).waitFor();
      await tray.getByRole('img', { name: /stopped before/ }).waitFor();
      // The end toasts of the first two runs go, so the tray shows whole.
      await page.mouse.move(0, 0);
      await page.waitForFunction(
        () =>
          ![...document.querySelectorAll('li')].some((li) => /Local run (passed|failed)/.test(li.textContent ?? '')),
        null,
        { timeout: 30_000 },
      );
      // The window, the tray docked under the run page and given most of its height.
      await page.setViewportSize({ width: 1280, height: 1000 });
      await tray.getByRole('separator', { name: 'Resize local runs' }).focus();
      for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowUp');
      await page.mouse.click(1, 1);
      await settle();
      await shoot('');
      await shoot('panel', { of: '[aria-label="Local runs"]', pad: 0 });
      await page.setViewportSize({ width: 390, height: 844 });
      await settle();
      await shoot('narrow', { of: '[aria-label="Local runs"]', pad: 0 });

      // Report shots: the run that failed chosen, with its failed tests; a run winding down after Stop; and the
      // sidebar's entry once it ended with the tray closed.
      await page.setViewportSize({ width: 1280, height: 1000 });
      await tray.locator('[data-run-line]').nth(2).click();
      await tray.locator('[data-shot="desktop-run-results"]').waitFor();
      await settle();
      await shoot('failed', { of: '[aria-label="Local runs"]', pad: 0 });
      await shoot('results', { of: '[data-shot="desktop-run-results"]', pad: 12 });
      await tray.locator('[data-run-line]').nth(0).click();
      await tray.getByRole('button', { name: 'Stop', exact: true }).click();
      await tray.getByRole('button', { name: 'Force stop' }).waitFor();
      await tray.getByText(/^Ends within \d+ s$/).waitFor();
      await settle();
      await shoot('stopping', { of: '[aria-label="Local runs"]', pad: 0 });
      await page.setViewportSize({ width: 390, height: 844 });
      await settle();
      await shoot('stopping-narrow', { of: '[aria-label="Local runs"]', pad: 0 });
      await page.setViewportSize({ width: 1280, height: 1100 });
      await tray.getByRole('button', { name: 'Close local runs' }).click();
      await exit(53, 130);
      await page.getByTestId('local-runs-unseen').waitFor();
      await settle();
      await shoot('sidebar-entry', { of: '[data-testid="local-runs-entry"]', pad: 12 });
    },
  },
  {
    name: 'mcp-tool-details',
    description: 'MCP page: one tool opened, its Markdown description and parameters',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/mcp',
    viewport: { width: 1280, height: 2400 },
    of: '[data-shot="mcp-tool-get_fix_plan"]',
    pad: 12,
    run: async ({ page, shoot, settle }) => {
      const tool = page.locator('[data-shot="mcp-tool-get_fix_plan"]');
      await tool.getByRole('button', { expanded: false }).click();
      await tool.getByRole('button', { expanded: true }).waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'mcp-agent-skills',
    description: 'MCP page: the agent-skills section with the install command',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/mcp',
    viewport: { width: 1280, height: 2400 },
    of: '[data-shot="mcp-agent-skills"]',
    pad: 12,
  },
  {
    name: 'mcp-desktop-tools',
    description: 'MCP page (desktop app): the local-only tools a hosted instance cannot offer',
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/mcp',
    viewport: { width: 1000, height: 1000 },
    of: '[data-shot="mcp-desktop-tools"]',
    pad: 12,
  },
  {
    name: 'mcp-tool-modules',
    description: 'MCP page: the tool catalog grouped by module with the Core tools only switch',
    route: '/settings/mcp',
    viewport: { width: 1280, height: 6200 },
    of: '[data-shot="mcp-tool-modules"]',
    pad: 12,
  },

  // ── Flake suspects and the lab ───────────────────────────────────────────
  // Test case 9 is the checkout project's flaky test, whose seeded failures
  // wait on a slow `GET /api/cart`; a seeded Flake Lab experiment reproduced it
  // with a delay on that route.
  {
    name: 'flakiness-tab',
    description:
      'A flaky test’s Flakiness tab: suspects with their counts, conditions and lab results, context and experiments',
    tags: ['docs', 'desktop'],
    out: 'docs',
    route: `/test-cases/${DEMO_TESTS.discountCode}?tab=flakiness`,
    viewport: { width: 1280, height: 1400 },
    of: '[data-shot="flakiness-tab"]',
    pad: 12,
  },
  {
    name: 'flakiness-tab-dark',
    description: 'A flaky test’s Flakiness tab (dark)',
    tags: ['desktop'],
    route: `/test-cases/${DEMO_TESTS.discountCode}?tab=flakiness`,
    viewport: { width: 1280, height: 1400 },
    of: '[data-shot="flakiness-tab"]',
    pad: 12,
    colorScheme: 'dark',
  },
  {
    name: 'flakiness-tab-mobile',
    description: 'A flaky test’s Flakiness tab at phone width',
    tags: ['desktop'],
    route: `/test-cases/${DEMO_TESTS.discountCode}?tab=flakiness`,
    viewport: { width: 390, height: 2200 },
  },
  // Project 3's pagination test ran the whole lab: a reproduction, a verify
  // that still failed and one that held; its two modal tests are untested.
  {
    name: 'flake-lab-tab',
    description: 'A project’s Flake Lab tab: each flaky test’s lab state and next command, and the newest experiments',
    tags: ['docs', 'desktop'],
    out: 'docs',
    route: '/projects/1?tab=flake-lab',
    viewport: { width: 1280, height: 1400 },
    of: '[data-shot="flake-lab"]',
    pad: 12,
  },
  {
    name: 'flake-lab-tab-mobile',
    description: 'A project’s Flake Lab tab at phone width',
    tags: ['desktop'],
    route: '/projects/1?tab=flake-lab',
    viewport: { width: 390, height: 2400 },
  },
  {
    name: 'home-flake-lab-inbox',
    description:
      'Home’s Flake Lab queue: flaky tests whose fix waits for a verify, then those with an untested top suspect',
    tags: ['desktop'],
    route: '/',
    viewport: { width: 1280, height: 1600 },
    of: '[data-shot="flake-lab-inbox"]',
    pad: 12,
  },
  {
    name: 'home-flake-lab-inbox-mobile',
    description: 'Home’s Flake Lab queue at phone width',
    tags: ['desktop'],
    route: '/',
    viewport: { width: 390, height: 4000 },
    of: '[data-shot="flake-lab-inbox"]',
    pad: 8,
  },
  quarantineDismissScene(1280, ''),
  quarantineDismissScene(390, '-mobile'),
  screenshotLightboxScene(1280, ''),
  screenshotLightboxScene(390, '-mobile'),
  namedScreenshotScene(1280, ''),
  namedScreenshotScene(390, '-mobile'),
  traceViewScene(1280, ''),
  traceViewScene(390, '-mobile'),
  traceNetworkScene,
  localTraceScene,
  localTraceFileScene,
  traceLocatorsScene,
  openTraceMenuScene,
  {
    name: 'flaky-list-suspects',
    description: 'The flaky list with each test’s top suspect and the reproduced badge',
    tags: ['desktop'],
    route: '/projects/1?tab=flaky-tests',
    viewport: { width: 1400, height: 1000 },
    of: '[data-shot="flaky-table"]',
    pad: 12,
  },
  {
    name: 'flaky-list-suspects-dark',
    description: 'The flaky list with each test’s top suspect and the reproduced badge (dark)',
    tags: ['desktop'],
    route: '/projects/1?tab=flaky-tests',
    viewport: { width: 1400, height: 1000 },
    of: '[data-shot="flaky-table"]',
    pad: 12,
    colorScheme: 'dark',
  },
  {
    name: 'flaky-bulk-quarantine',
    description:
      'The flaky list with every test not yet quarantined selected, and the bar that quarantines them at once',
    route: '/projects/1?tab=flaky-tests',
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="flaky-table"]',
    pad: 12,
    run: async ({ page, shoot, settle }) => {
      await page.getByLabel('Select all flaky tests').check();
      await page.locator('[data-testid="flaky-bulk-quarantine"]').waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'quarantine-bulk-release',
    description: 'The quarantine list searched, its shown tests selected, and the bar that releases them at once',
    route: '/projects/1?tab=quarantine',
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="quarantine-table"]',
    pad: 12,
    run: async ({ page, shoot, settle }) => {
      await page.getByLabel('Search quarantined tests').fill('file:cart');
      await page.keyboard.press('Escape');
      await page.getByLabel('Select all quarantined tests').check();
      await page.locator('[data-testid="quarantine-bulk-release"]').waitFor();
      await settle();
      await shoot();
    },
  },

  // ── Resources ──────────────────────────────────────────────────────────
  // Web Dashboard's newest run in the demo seed is a leaky one.
  {
    name: 'run-resources',
    description: 'Run Resources tab: findings, the open-pages pointer, the machine and the costliest tests',
    tags: ['docs', 'desktop'],
    out: 'docs',
    route: `/test-runs/${DEMO_RUNS.dashboardLeaks}?tab=resources`,
    viewport: { width: 1280, height: 2900 },
    charts: true,
    of: '[data-shot="run-resources"]',
    pad: 12,
  },
  {
    name: 'run-resources-narrow',
    description: 'Run Resources tab at phone width',
    tags: ['desktop'],
    route: `/test-runs/${DEMO_RUNS.dashboardLeaks}?tab=resources`,
    viewport: { width: 390, height: 3000 },
    charts: true,
    of: '[data-shot="run-resources"]',
  },
  {
    name: 'execution-resources',
    description: 'Execution Performance tab: what the costliest test of the leaky run cost',
    tags: ['desktop'],
    route: `/test-runs/${DEMO_RUNS.dashboardLeaks}?tab=resources`,
    viewport: { width: 1280, height: 1600 },
    of: '[data-shot="execution-resources"]',
    pad: 12,
    async run({ page, base, goto, openTab, shoot }) {
      const resources = await (
        await page.request.get(`${base}/api/test-runs/${DEMO_RUNS.dashboardLeaks}/resources`)
      ).json();
      await goto(`/test-run-cases/${resources.costliest[0].executionId}`);
      await openTab('Performance');
      await shoot();
    },
  },

  // ── Bug reports ──────────────────────────────────────────────────────────
  {
    name: 'bug-report-page',
    description: 'A bug report sent from Piwi Picker: what was expected, where it stands, and its steps',
    tags: ['desktop'],
    route: `/bug-reports/${DEMO_BUG_REPORTS.checkoutOpen}`,
    viewport: { width: 1280, height: 900 },
  },
  {
    name: 'bug-report-spec',
    description: 'A bug report’s Spec tab: the failing test to commit, rendered with the project’s settings',
    tags: ['docs', 'desktop'],
    out: 'docs',
    route: `/bug-reports/${DEMO_BUG_REPORTS.checkoutOpen}?tab=spec`,
    viewport: { width: 1280, height: 1100 },
    of: '[data-shot="bug-report-spec"]',
    pad: 12,
  },
  {
    name: 'bug-report-mobile',
    description: 'The same bug report at phone width',
    tags: ['desktop'],
    route: `/bug-reports/${DEMO_BUG_REPORTS.checkoutOpen}`,
    viewport: { width: 375, height: 1100 },
  },
  {
    name: 'bug-report-step-shots',
    description: 'A bug report’s evidence: the page as each step began, the step’s element outlined',
    tags: ['desktop'],
    viewport: { width: 1280, height: 1000 },
    async prepare({ base, request }) {
      // A report sent as Piwi Picker sends one, with a screenshot of each step: committed docs images stand in.
      const target = (role, name, testId = null) => ({
        tagName: role === 'textbox' ? 'input' : 'button',
        role,
        accessibleName: name,
        testId,
        text: null,
        alternatives: [
          testId
            ? { locator: `getByTestId('${testId}')`, method: 'getByTestId', score: 100 }
            : { locator: `getByRole('${role}', { name: '${name}' })`, method: 'getByRole', score: 90 },
        ],
      });
      const at = (step) => ({ redacted: false, pageUrl: '/cart', timestamp: step });
      const steps = [
        { action: 'goto', target: null, value: '/cart', ...at(0) },
        { action: 'click', target: target('button', 'Failure clusters'), value: null, ...at(1) },
        { action: 'fill', target: target('textbox', 'Search'), value: 'checkout', ...at(2) },
        { action: 'click', target: target('button', 'Network'), value: null, ...at(3) },
      ];
      // Each box is where the step's element is in its image, in the image's pixels.
      const images = [
        { step: 1, png: 'flaky-tests.png', box: { x: 472, y: 196, width: 146, height: 28 } },
        { step: 2, png: 'failure-clusters-tab.png', box: { x: 16, y: 72, width: 207, height: 32 } },
        { step: 3, png: 'execution-locators.png', box: { x: 580, y: 64, width: 114, height: 32 } },
      ];
      const form = new FormData();
      const stepShots = [];
      for (const image of images) {
        const source = join(__dirname, '..', '..', 'docs', 'public', 'screenshots', image.png);
        const { data, info } = await sharp(readFileSync(source))
          .jpeg({ quality: 60 })
          .toBuffer({ resolveWithObject: true });
        const file = `steps/${String(image.step + 1).padStart(3, '0')}.jpg`;
        stepShots.push({
          step: image.step,
          file,
          box: image.box,
          viewport: { width: info.width, height: info.height },
          takenAt: image.step,
        });
        form.append('stepShot', new Blob([data], { type: 'image/jpeg' }), file.replace(/^steps\//, ''));
      }
      const report = {
        v: 1,
        steps: {
          v: 1,
          title: 'Search results lose their filter',
          origin: 'https://shop.example',
          recordedAt: 0,
          note: null,
          steps,
        },
        evidence: {
          console: [],
          consoleDropped: 0,
          requests: [],
          requestsDropped: 0,
          screenshots: [],
          screenshotNote: 'none was taken',
          outline: null,
          stepShots,
        },
        context: { origin: 'https://shop.example', pageKey: '/cart', path: '/cart', time: Date.now() },
      };
      form.append('report', JSON.stringify(report));
      const sent = await request.post(`${base}/api/projects/1/bug-reports`, { multipart: form });
      this.reportId = (await sent.json()).id;
    },
    async run({ page, goto, shoot }) {
      await goto(`/bug-reports/${this.reportId}?tab=evidence`);
      await shoot(undefined, { of: '[data-shot="bug-report-step-shots"]', pad: 12 });
      await page.setViewportSize({ width: 390, height: 1600 });
      await shoot('mobile', { of: '[data-shot="bug-report-step-shots"]', pad: 12 });
    },
  },
  {
    name: 'bug-report-list',
    description: 'A project’s bug reports',
    tags: ['desktop'],
    route: '/projects/1/bug-reports',
    viewport: { width: 1280, height: 700 },
    of: '[data-shot="bug-report-list"]',
    pad: 12,
  },
  {
    name: 'picker-install-hint',
    description: 'A project with no bug report yet: the hint to install Piwi Picker, with the store of this browser',
    route: '/projects/2/bug-reports',
    viewport: { width: 1280, height: 700 },
    of: '[data-shot="bug-report-list"]',
    pad: 12,
    pickerHint: true,
  },

  // ── Failure headline (report artifacts) ──────────────────────────────────
  {
    name: 'failure-headline',
    description:
      'Failing execution: the situation block, the headline and the line under it (since when, not the latest), most likely, next step and the cluster',
    tags: ['docs', 'desktop'],
    out: 'docs',
    deviceScaleFactor: 2,
    outputWidth: 1376,
    // `payTimeoutEarlier` is a new regression clustered with a sibling in its run, and
    // its test failed again in later runs: the line under the headline says so,
    // and the Cluster line names the sibling.
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutEarlier}`,
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="situation-block"]',
    pad: 12,
  },
  {
    name: 'failure-headline-mobile',
    description: 'The same situation block at phone width, "Not the latest" on a line of its own',
    tags: ['desktop'],
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutEarlier}`,
    viewport: { width: 375, height: 812 },
    of: '[data-shot="situation-block"]',
    pad: 8,
  },

  // ── The change a Next step copies (report artifacts) ─────────────────────
  {
    name: 'next-step-locator',
    description: 'Cluster situation block whose Next line shows the locator edit it copies with Copy apply command',
    tags: ['desktop'],
    route: `/failure-clusters/${DEMO_CLUSTERS['checkout-email-renamed']}`,
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="situation-block"]',
    pad: 12,
  },
  {
    name: 'next-step-locator-mobile',
    description: 'The same block at phone width, the diff scrolling inside its box',
    tags: ['desktop'],
    route: `/failure-clusters/${DEMO_CLUSTERS['checkout-email-renamed']}`,
    viewport: { width: 375, height: 1200 },
    of: '[data-shot="situation-block"]',
    pad: 8,
  },
  {
    name: 'next-step-copy-locator',
    description:
      'Execution situation block whose locator step has no line edit: the failing and recommended locator, Copy locator',
    tags: ['desktop'],
    // `mobileDatePicker`'s healing reads the failure-time ARIA snapshot, and its
    // locator lives in a helper, so the test's line has no locator call to rewrite.
    route: `/test-run-cases/${DEMO_EXECUTIONS.mobileDatePicker}`,
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="situation-block"]',
    pad: 12,
  },

  // ── Not the latest execution (report artifacts) ──────────────────────────
  {
    name: 'execution-latest-passed',
    description:
      'Failing execution whose test passed in a later run: "Not the latest: passed in run #N" under the headline',
    tags: ['desktop'],
    // `usersTablePageSize` failed in cluster #10; the same test passed in a later run.
    route: `/test-run-cases/${DEMO_EXECUTIONS.usersTablePageSize}`,
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="situation-block"]',
    pad: 12,
  },
  {
    name: 'execution-latest-passed-mobile',
    description: 'The same situation block at phone width',
    tags: ['desktop'],
    route: `/test-run-cases/${DEMO_EXECUTIONS.usersTablePageSize}`,
    viewport: { width: 390, height: 900 },
    of: '[data-shot="situation-block"]',
    pad: 8,
  },

  // ── The ticket on the execution page (report artifacts) ──────────────────
  {
    name: 'execution-issue-line',
    description: "Failing execution whose cluster is tracked: the Cluster line ends with the cluster's issue",
    tags: ['desktop'],
    prepare: prepareClusterOneTracked,
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="situation-block"]',
    pad: 12,
  },
  {
    name: 'execution-details-links',
    description: "Failing execution's Details open, scrolled to its links: by owner, then the cluster's, read-only",
    tags: ['desktop'],
    prepare: prepareClusterOneTracked,
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 800 },
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'Details' }).first().click();
      const details = page.getByTestId('execution-details');
      await details.waitFor();
      await details.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
      await settle();
      await shoot();
    },
  },
  {
    name: 'execution-issue-line-untracked',
    description: 'Failing execution whose cluster has no issue: the Cluster line offers to create or link one',
    tags: ['desktop'],
    prepare: prepareJiraSceneConnection,
    route: `/test-run-cases/${DEMO_EXECUTIONS.applePayEmailRenamed}`,
    viewport: { width: 1280, height: 900 },
    of: '[data-shot="situation-block"]',
    pad: 12,
  },

  // ── Failure page clarity (report artifacts) ───────────────────────────────
  // The first screen of each detail page in its default state, at wide and phone
  // width, the visual side of the `app:measure` legibility numbers.
  // Full-viewport, nothing expanded.
  {
    name: 'execution-clarity',
    description: 'Execution page first screen, default state (1280×800 clarity baseline)',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 800 },
  },
  {
    name: 'execution-clarity-mobile',
    description: 'The same execution page first screen at phone width',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 390, height: 800 },
  },
  {
    name: 'cluster-clarity',
    description: 'Failure cluster page first screen, default state (1280×800 clarity baseline)',
    route: `/failure-clusters/${DEMO_CLUSTERS['users-table-page-size']}`,
    viewport: { width: 1280, height: 800 },
  },
  {
    name: 'cluster-clarity-mobile',
    description: 'The same cluster page first screen at phone width',
    route: `/failure-clusters/${DEMO_CLUSTERS['users-table-page-size']}`,
    viewport: { width: 390, height: 800 },
  },
  ...[{ suffix: '' }, { suffix: '-dark', colorScheme: 'dark' }].map(({ suffix, colorScheme }) => ({
    name: `cluster-affected-tests-selected${suffix}`,
    description: `Affected tests of cluster #1 with its second test selected: a neutral selected row${suffix ? ' (dark)' : ''}`,
    // Cluster #1 fails in two tests; the row clicked here picks the evidence below.
    route: `/failure-clusters/${DEMO_CLUSTERS['checkout-pay-timeout']}`,
    viewport: { width: 1280, height: 900 },
    colorScheme,
    of: '[data-shot="cluster-affected-tests"]',
    pad: 12,
    async run({ page, settle, shoot }) {
      const card = page.locator('[data-shot="cluster-affected-tests"]');
      const other = card.locator('[role="button"][aria-pressed="false"]').first();
      const title = (await other.innerText()).split('\n')[0].trim();
      await other.click();
      await card.locator('[role="button"][aria-pressed="true"]', { hasText: title }).waitFor();
      await settle();
      await shoot();
    },
  })),
  {
    name: 'retry-pass-clarity',
    description: 'Execution page first screen for a test that passed on retry (1280×800 clarity baseline)',
    // `darkModePassedOnRetry` failed its first attempt and passed its retry.
    route: `/test-run-cases/${DEMO_EXECUTIONS.darkModePassedOnRetry}`,
    viewport: { width: 1280, height: 800 },
  },
  {
    name: 'retry-pass-clarity-mobile',
    description: 'The same passed-on-retry execution first screen at phone width',
    route: `/test-run-cases/${DEMO_EXECUTIONS.darkModePassedOnRetry}`,
    viewport: { width: 390, height: 800 },
  },
  {
    name: 'execution-retry-pass-flake-lab',
    description: 'Execution page first screen for a retry pass whose flake the Flake Lab reproduced (1280×800)',
    // `discountPassedOnRetry` passed on retry; its next step verifies the flake fix under the condition the lab found.
    route: `/test-run-cases/${DEMO_EXECUTIONS.discountPassedOnRetry}`,
    viewport: { width: 1280, height: 800 },
  },
  {
    name: 'did-not-run-clarity',
    description: 'Execution page first screen for a test that did not run (1280×800 clarity baseline)',
    // `darkModeDidNotRun` never ran: its run stopped at the max-failures limit.
    route: `/test-run-cases/${DEMO_EXECUTIONS.darkModeDidNotRun}`,
    viewport: { width: 1280, height: 800 },
  },
  {
    name: 'did-not-run-clarity-mobile',
    description: 'The same did-not-run execution first screen at phone width',
    route: `/test-run-cases/${DEMO_EXECUTIONS.darkModeDidNotRun}`,
    viewport: { width: 390, height: 800 },
  },
  {
    name: 'execution-did-not-run-blocked',
    description: 'Execution page first screen for a test an earlier failure of its serial group blocked (1280×800)',
    // `cartDidNotRun` did not run: Most likely links the test that blocked it, and Next opens that failure.
    route: `/test-run-cases/${DEMO_EXECUTIONS.cartDidNotRun}`,
    viewport: { width: 1280, height: 800 },
  },

  // ── Desktop shell (report artifacts) ──────────────────────────────────────
  {
    name: 'desktop-repro-request',
    description: 'A repro request from Piwi Picker, waiting in the desktop window for the developer (desktop shell)',
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/connect',
    viewport: { width: 1280, height: 1000 },
    link: { path: '/home/dev/shop', exists: true },
    async run({ page, shoot, settle }) {
      // The desktop event stream delivers the request; outside the shell the
      // repro endpoints do not exist, so the stream is answered here.
      const request = {
        id: 'a1b2c3d4e5f60718',
        title: 'Coupon not applied to the total',
        steps: REPRO_SCENE_STEPS,
        options: { headed: true, trace: true, project: null, repeatEach: 1 },
        bugReportId: 37,
        instanceUrl: 'https://piwi.acme.test',
        status: 'waiting',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        projectId: null,
        verdict: null,
        runId: null,
      };
      await page.route('**/api/desktop/events', (route) =>
        route.fulfill({
          contentType: 'text/event-stream',
          body: `data: ${JSON.stringify({ type: 'repro-request', request })}\n\n`,
        }),
      );
      await page.reload();
      await page.getByRole('dialog', { name: 'Run a bug report with Playwright' }).waitFor();
      await page.getByText('/home/dev/shop').first().waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'desktop-team-run-request',
    description:
      'A run request from a team instance, asked about in the desktop window: the tests, the checks of the linked folder (off the run’s commit, so by title) and the command (desktop shell)',
    tags: ['desktop'],
    mode: 'desktop',
    route: '/',
    viewport: { width: 1280, height: 1000 },
    async run({ page, shoot, settle }) {
      // The desktop event stream delivers the request; outside the shell the
      // run-target routes do not exist, so the stream is answered here.
      const request = {
        id: '0f1e2d3c4b5a69788796a5b4c3d2e1f0',
        instance: 'https://piwi.example.com',
        projectId: 1,
        projectName: 'Acme Checkout',
        tests: [
          { filePath: 'tests/checkout.spec.ts', title: 'pays with a saved card', line: 42, projectName: 'chromium' },
          {
            filePath: 'tests/checkout.spec.ts',
            title: 'applies a coupon to the total',
            line: 77,
            projectName: 'chromium',
          },
        ],
        options: { headed: true, trace: 'retain-on-failure' },
        source: {
          runId: DEMO_RUNS.checkoutFailing,
          branch: 'main',
          commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e',
        },
        checks: [
          { id: 'folder', level: 'ok', message: 'Linked folder: /home/dev/code/acme-checkout' },
          { id: 'config', level: 'ok', message: 'Playwright config: playwright.config.ts' },
          { id: 'specs', level: 'ok', message: 'Both spec files are in the folder' },
          { id: 'playwright', level: 'ok', message: '@playwright/test 1.61.0 is installed' },
          {
            id: 'commit',
            level: 'warn',
            message:
              'The run was on main at a1b2c3d; this folder is on feat/coupons at 9f8e7d6: the tests are picked by title',
          },
        ],
        runnable: true,
        command:
          'npx playwright test /home/dev/code/acme-checkout/tests/checkout.spec.ts "--grep=(?:^| )(?:pays with a saved card|applies a coupon to the total)(?: @\\S+)*$" --project=chromium --headed --trace=retain-on-failure',
        hasFolder: true,
        answerBy: new Date(Date.now() + 600_000).toISOString(),
      };
      await page.route('**/api/desktop/events', (route) =>
        route.fulfill({
          contentType: 'text/event-stream',
          body: `data: ${JSON.stringify({ type: 'run-request', request })}\n\n`,
        }),
      );
      await page.reload();
      await page.locator('[data-shot="desktop-team-run-request"]').waitFor({ timeout: 60_000 });
      // **Run** is armed once the request has been shown, unchanged, for a second.
      await page.locator('[role="dialog"] button:not([disabled])', { hasText: /^Run$/ }).waitFor();
      await settle();
      await shoot(undefined, { of: '[role="dialog"]', pad: 0 });
    },
  },
  {
    name: 'desktop-team-run-request-find',
    description:
      'A run request for a project with no folder on this machine: which folder it needs, and what Find it for me found (desktop shell, and Piwi Runner)',
    tags: ['desktop'],
    mode: 'desktop',
    route: '/',
    viewport: { width: 1280, height: 1000 },
    requestRepository: 'github.com/acme/checkout',
    requestFindings: [
      {
        path: '/home/dev/code/acme-checkout',
        playwrightConfig: 'playwright.config.ts',
        specsFound: 1,
        source: 'run',
      },
      {
        path: '/home/dev/Documents/GitHub/acme-checkout',
        playwrightConfig: 'playwright.config.ts',
        specsFound: 1,
        source: 'clone',
      },
    ],
    async run({ page, shoot, settle }) {
      const request = {
        id: '1f1e2d3c4b5a69788796a5b4c3d2e1f0',
        instance: 'https://piwi.example.com',
        projectId: 1,
        projectName: 'Acme Checkout',
        tests: [
          { filePath: 'tests/checkout.spec.ts', title: 'pays with a saved card', line: 42, projectName: 'chromium' },
        ],
        options: { headed: true },
        source: {
          runId: DEMO_RUNS.checkoutFailing,
          branch: 'main',
          commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e',
        },
        checks: [{ id: 'folder', level: 'fail', message: 'No folder is linked to this project on this machine.' }],
        runnable: false,
        command: '',
        hasFolder: false,
        answerBy: new Date(Date.now() + 600_000).toISOString(),
      };
      await page.route('**/api/desktop/events', (route) =>
        route.fulfill({
          contentType: 'text/event-stream',
          body: `data: ${JSON.stringify({ type: 'run-request', request })}\n\n`,
        }),
      );
      await page.reload();
      const folder = page.getByTestId('team-run-request-folder');
      await folder.waitFor({ timeout: 60_000 });
      await folder.getByRole('button', { name: 'Find it for me' }).click();
      await folder.getByText('Found on this computer').waitFor();
      await settle();
      await shoot(undefined, { of: '[role="dialog"]', pad: 0 });
    },
  },
  {
    name: 'desktop-team-instance-card',
    description:
      'Settings → Team instance → Connection: connected to a team instance, which takes run requests and compares with its CI (desktop shell)',
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/team-instance',
    viewport: { width: 1280, height: 2400 },
    async run({ page, shoot, settle }) {
      const connection = {
        state: 'online',
        instance: 'https://piwi.example.com',
        userCode: null,
        verificationUrl: null,
        error: null,
        keyToKeep: false,
        linkedProjectIds: [1],
        projectNames: { 1: 'Acme Checkout' },
        compares: true,
      };
      await page.route('**/api/desktop/run-target', (route) => route.fulfill({ json: { connection } }));
      await page.route('**/api/desktop/events', (route) =>
        route.fulfill({
          contentType: 'text/event-stream',
          body: `data: ${JSON.stringify({ type: 'run-target', connection })}\n\n`,
        }),
      );
      await page.reload();
      const card = page.locator('[data-shot="desktop-team-instance-card"]');
      await card.getByText('Connected: requests from your pages come here').waitFor({ timeout: 60_000 });
      await card.scrollIntoViewIfNeeded();
      await settle();
      await shoot(undefined, { of: '[data-shot="desktop-team-instance-card"]', pad: 16 });
    },
  },
  ...[
    { name: 'desktop-team-project-links', width: 1280, height: 1400 },
    { name: 'desktop-team-project-links-narrow', width: 390, height: 2200 },
  ].map(({ name, width, height }) => ({
    name,
    description: `Settings → Team instance at ${width} px: each project with a folder on this machine and the team project its folder is linked to, one not linked yet, and a folder a run request linked (desktop shell)`,
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/team-instance',
    requestFolders: { 1: '/home/dev/code/acme-checkout', 3: '/home/dev/code/acme-mobile' },
    viewport: { width, height },
    async run({ page, shoot, settle }) {
      const connection = {
        state: 'online',
        instance: 'https://piwi.example.com',
        userCode: null,
        verificationUrl: null,
        error: null,
        keyToKeep: false,
        linkedProjectIds: [1, 3],
        projectNames: { 1: 'Acme Checkout', 3: 'Acme Mobile' },
        compares: true,
      };
      await page.route('**/api/desktop/run-target', (route) => route.fulfill({ json: { connection } }));
      await page.route('**/api/desktop/events', (route) =>
        route.fulfill({
          contentType: 'text/event-stream',
          body: `data: ${JSON.stringify({ type: 'run-target', connection })}\n\n`,
        }),
      );
      await page.route('**/api/desktop/team/projects', (route) =>
        route.fulfill({
          json: {
            status: 'ok',
            instance: 'https://piwi.example.com',
            teamProjects: [
              { id: 1, name: 'Acme Checkout' },
              { id: 2, name: 'Acme Back office' },
            ],
            folders: [
              { projectId: 1, projectName: 'Acme Checkout', folder: '/home/dev/code/acme-checkout', teamProjectId: 1 },
              {
                projectId: 2,
                projectName: 'Acme Back office',
                folder: '/home/dev/code/acme-admin',
                teamProjectId: null,
              },
            ],
          },
        }),
      );
      await page.reload();
      const card = page.locator('[data-shot="desktop-team-project-links"]');
      await card.getByText('/home/dev/code/acme-mobile').waitFor({ timeout: 60_000 });
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'desktop-team-ci', width: 1280, height: 1100 },
    { name: 'desktop-team-ci-narrow', width: 390, height: 1800 },
  ].map(({ name, width, height }) => ({
    name,
    description: `A failing execution in the desktop app, compared with the team instance's CI: the Team CI line's conclusion, one strip per CI environment and the teammates' runs, and the side panel of what differs from the closest CI pass, at ${width} px (desktop shell)`,
    mode: 'desktop',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width, height },
    outputs: [`${name}.png`, `${name}-differences.png`],
    async run({ page, shoot, settle }) {
      await page.route('**/api/desktop/team/executions/*/comparison', (route) =>
        route.fulfill({ json: teamComparisonAnswer(true) }),
      );
      await page.reload();
      const line = page.locator('[data-shot="team-ci-line"]');
      await line.waitFor({ timeout: 60_000 });
      await settle();
      await shoot('', { of: '[data-shot="situation-block"]', pad: 12 });
      await page.locator('[data-shot="team-ci-differences"]').click();
      await page.locator('[data-shot="team-ci-differences-panel"]').waitFor();
      await settle();
      await shoot('differences', { of: '[role="dialog"]', pad: 0 });
    },
  })),
  {
    name: 'desktop-test-team-ci',
    description:
      "A test's page in the desktop app: the Team CI card, the test's results on the team instance by CI environment and the teammates' runs (desktop shell)",
    mode: 'desktop',
    route: `/test-cases/${DEMO_TESTS.creditCard}`,
    viewport: { width: 1280, height: 1600 },
    async run({ page, shoot, settle }) {
      await page.route('**/api/desktop/team/test-cases/*/comparison', (route) =>
        route.fulfill({ json: teamComparisonAnswer(false) }),
      );
      await page.reload();
      const card = page.locator('[data-shot="test-case-team-ci"]');
      await card.waitFor({ timeout: 60_000 });
      await card.scrollIntoViewIfNeeded();
      await settle();
      await shoot(undefined, { of: '[data-shot="test-case-team-ci"]', pad: 12 });
    },
  },
  {
    name: 'desktop-team-ci-unlinked',
    description:
      "A failing execution in the desktop app, connected to a team instance, whose project's folder is linked to no team project: the Team CI line says so and links Settings → Team instance (desktop shell)",
    mode: 'desktop',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    viewport: { width: 1280, height: 1600 },
    async run({ page, shoot, settle }) {
      await page.route('**/api/desktop/team/executions/*/comparison', (route) =>
        route.fulfill({
          json: {
            status: 'unavailable',
            problem: 'no-team-project',
            message: 'This folder is linked to no project of the team instance.',
          },
        }),
      );
      await page.reload();
      const line = page.locator('[data-shot="team-ci-line"]');
      await line.getByText('Link it on Settings → Team instance').waitFor({ timeout: 60_000 });
      await line.scrollIntoViewIfNeeded();
      await settle();
      await shoot(undefined, { of: '[data-shot="situation-block"]', pad: 12 });
    },
  },
  {
    name: 'desktop-reproduce-section',
    description:
      "A failure's Reproduce section in the desktop shell, for a linked folder whose Playwright config starts no app (desktop shell)",
    tags: ['desktop'],
    mode: 'desktop',
    route: `/test-run-cases/${DEMO_EXECUTIONS.dashboardCsvExport}`,
    viewport: { width: 1280, height: 1000 },
    link: { path: READY_INSPECTION.path, exists: true },
    inspection: { ...READY_INSPECTION, webServer: false },
    of: '[data-shot="fix-reproduce-body"]',
    pad: 12,
    async run({ page, shoot, settle }) {
      await openFixSection(page, 'reproduce');
      await page.locator('[data-shot="fix-reproduce-body"]').waitFor({ timeout: 90000 });
      await settle();
      await shoot();
    },
  },
  {
    name: 'desktop-rerun',
    description:
      "Re-run buttons in the desktop shell: a red run's header, its menu with the exact command, the tray, an execution's header and a project's default run options",
    tags: ['desktop'],
    mode: 'desktop',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 860 },
    link: { path: READY_INSPECTION.path, exists: true },
    localRunId: 51,
    outputs: [
      'desktop-rerun.png',
      'desktop-rerun-menu.png',
      'desktop-rerun-tray.png',
      'desktop-rerun-execution.png',
      'desktop-rerun-defaults.png',
    ],
    async run({ page, goto, settle, shoot }) {
      const rerun = page.getByRole('button', { name: /^Re-run \d+ failed tests?/ });
      await rerun.waitFor({ timeout: 60_000 });
      await settle();
      await shoot('', { of: '[data-shot="run-header"]', pad: 12 });
      await page.getByRole('button', { name: 'Run options' }).first().click();
      await page.getByText(/^Runs (this command|these commands)/).waitFor();
      await settle();
      await shoot('menu', { clip: { x: 480, y: 0, width: 800, height: 860 } });
      await page.keyboard.press('Escape');
      // The run goes on until the scene ends: the execution page's button, for other tests, stays ready.
      await rerun.click();
      const tray = page.getByRole('region', { name: 'Local runs' });
      await tray.getByText('Running', { exact: false }).first().waitFor();
      await settle();
      const box = await tray.boundingBox();
      await shoot('tray', {
        clip: { x: box.x - 8, y: box.y - 8, width: box.width + 16, height: box.height + 16 },
      });
      await goto(`/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`);
      await page.getByRole('button', { name: 'Re-run this test' }).waitFor({ timeout: 60_000 });
      await settle();
      await shoot('execution', { clip: { x: 0, y: 0, width: 1280, height: 320 } });
      await goto('/projects/1?tab=settings&section=local-folder');
      await page.locator('[data-shot="local-folder-run-defaults"]').waitFor({ timeout: 60_000 });
      await settle();
      await shoot('defaults', { of: '[data-shot="local-folder-run-defaults"]', pad: 12 });
    },
  },
  {
    name: 'run-button-desktop',
    description:
      "The run button in the desktop shell, at 1280 and 390 px: a red run's header, its menu and its dialog on This computer beside the project's CI action, an execution's, a test's and a cluster's buttons, a selection of the run's tests, the button and its dialog once a CI action was the last Where, and the face of a run of the failed tests going on",
    tags: ['desktop'],
    mode: 'desktop',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 1100 },
    link: { path: READY_INSPECTION.path, exists: true },
    localRunId: 61,
    outputs: [
      'run-button-desktop-run.png',
      'run-button-desktop-run-narrow.png',
      'run-button-desktop-run-menu.png',
      'run-button-desktop-run-dialog.png',
      'run-button-desktop-run-dialog-narrow.png',
      'run-button-desktop-execution.png',
      'run-button-desktop-execution-narrow.png',
      'run-button-desktop-test.png',
      'run-button-desktop-test-narrow.png',
      'run-button-desktop-cluster.png',
      'run-button-desktop-cluster-narrow.png',
      'run-button-desktop-selection.png',
      'run-button-desktop-run-running.png',
      'run-button-desktop-run-ci-kept.png',
      'run-button-desktop-run-ci-kept-dialog.png',
    ],
    async run({ page, base, goto, settle, shoot }) {
      const wide = () => page.setViewportSize({ width: 1280, height: 1100 });
      const narrow = () => page.setViewportSize({ width: 390, height: 860 });
      const header = '[data-shot="run-header"]';
      const rerun = page.getByRole('button', { name: /^Re-run \d+ failed tests?/ }).first();
      await rerun.waitFor({ timeout: 60_000 });
      await settle();
      await shoot('run', { of: header, pad: 0 });
      await page.getByRole('button', { name: 'Run options' }).first().click();
      const menu = page.getByRole('menu');
      await menu.waitFor();
      await settle();
      const menuBox = await menu.boundingBox();
      await shoot('run-menu', {
        of: false,
        clip: { x: menuBox.x - 12, y: menuBox.y - 12, width: menuBox.width + 24, height: menuBox.height + 24 },
      });
      await page.getByRole('menuitem', { name: 'Run with options…' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: 'Run', exact: true }).waitFor();
      await settle();
      await shoot('run-dialog', { of: '[role="dialog"]', pad: 0 });
      await page.setViewportSize({ width: 390, height: 1400 });
      await settle();
      await shoot('run-dialog-narrow', { of: '[role="dialog"]', pad: 0 });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await narrow();
      await settle();
      await shoot('run-narrow', { of: header, pad: 0 });

      const navbar = async (label, path, button) => {
        await wide();
        await goto(path);
        await page.getByRole('button', { name: button }).first().waitFor({ timeout: 60_000 });
        await settle();
        await shoot(label, { clip: { x: 0, y: 0, width: 1280, height: 200 } });
        await narrow();
        await settle();
        await shoot(`${label}-narrow`, { clip: { x: 0, y: 0, width: 390, height: 260 } });
      };
      await navbar('execution', `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutFailingRun}`, 'Re-run this test');
      await navbar('test', `/test-cases/${DEMO_TESTS.discountCode}`, 'Run this test');

      for (const [label, width] of [
        ['cluster', 1280],
        ['cluster-narrow', 390],
      ]) {
        await page.setViewportSize({ width, height: 860 });
        await goto(`/failure-clusters/${DEMO_CLUSTERS['checkout-pay-timeout']}`);
        const verify = page.locator('[data-tour="fix-section-verify"]');
        await verify.waitFor({ timeout: 60_000 });
        if ((await verify.getAttribute('aria-expanded')) === 'false') await verify.click();
        const inVerify = page.getByRole('button', { name: /^Re-run the \d+ affected tests?/ }).last();
        await inVerify.waitFor({ timeout: 60_000 });
        await inVerify.scrollIntoViewIfNeeded();
        await settle();
        const box = await inVerify.boundingBox();
        await shoot(label, {
          of: false,
          clip: { x: 0, y: Math.max(0, box.y - 200), width, height: 280 },
        });
      }

      await wide();
      await goto(`/test-runs/${DEMO_RUNS.checkoutFailing}`);
      await page.getByRole('checkbox', { name: 'Select all failing tests' }).click({ timeout: 60_000 });
      const bar = page.locator('[data-shot="test-selection-bar"]');
      await bar.getByRole('button', { name: /^Re-run \d+ selected tests?/ }).waitFor();
      await settle();
      await shoot('selection', { of: '[data-shot="test-selection-bar"]', pad: 0 });
      await page.getByRole('checkbox', { name: 'Deselect all failing tests' }).click();

      // Sent to a CI action last, the button opens the dialog on it.
      const offered = await (
        await page.request.get(
          `${base}/api/projects/1/ci-actions/offered?runId=${DEMO_RUNS.checkoutFailing}&tests=failed`,
        )
      ).json();
      const action = offered.actions.find((a) => a.available);
      if (!action)
        throw new Error(
          `run-button-desktop needs a CI action that re-runs run #${DEMO_RUNS.checkoutFailing} (npm run app:seed:dev)`,
        );
      await page.evaluate((id) => localStorage.setItem('piwi-run-where', JSON.stringify({ 1: `ci:${id}` })), action.id);
      await goto(`/test-runs/${DEMO_RUNS.checkoutFailing}`);
      const either = page.locator(header).getByRole('button', { name: 'Run on this computer or CI' });
      await either.waitFor({ timeout: 60_000 });
      await settle();
      await shoot('run-ci-kept', { of: header, pad: 0 });
      await either.click();
      await dialog.getByTestId('run-dialog-branch').waitFor();
      await settle();
      await shoot('run-ci-kept-dialog', { of: '[role="dialog"]', pad: 0 });
      await page.keyboard.press('Escape');
      await page.evaluate(() => localStorage.removeItem('piwi-run-where'));
      await goto(`/test-runs/${DEMO_RUNS.checkoutFailing}`);

      await page
        .getByRole('button', { name: /^Re-run \d+ failed tests?/ })
        .first()
        .click();
      await page.getByRole('region', { name: 'Local runs' }).waitFor();
      await page.getByRole('button', { name: 'Close local runs' }).click();
      await page
        .locator(header)
        .getByRole('button', { name: /Running/ })
        .first()
        .waitFor({ timeout: 30_000 });
      await settle();
      await shoot('run-running', { of: header, pad: 0 });
    },
  },
  {
    name: 'run-on-this-computer',
    description:
      "The run dialog of a failed run in the desktop shell, opened by the run button's Run with options…: its failed tests, flaky tests or every test, This computer picked above the project's CI action, and the linked folder's run options and environment",
    tags: ['docs', 'desktop'],
    out: 'docs',
    mode: 'desktop',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 1500 },
    link: { path: READY_INSPECTION.path, exists: true },
    async run({ page, settle, shoot }) {
      await page
        .getByRole('button', { name: /^Re-run \d+ failed tests?/ })
        .first()
        .waitFor({ timeout: 60_000 });
      await page.getByRole('button', { name: 'Run options' }).first().click();
      await page.getByRole('menuitem', { name: 'Run with options…' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByTestId('run-dialog-local-fields').waitFor();
      await dialog.getByTestId('run-dialog-ci').waitFor();
      await settle();
      await shoot('', { of: '[role="dialog"]', pad: 0 });
    },
  },
  {
    name: 'desktop-run-output',
    description:
      "A local run in the desktop shell: Playwright's list output in its colors in the tray, the tray made taller and its output with it, then the whole run in a separate window, its worker live and its Hold failures, and once it failed, what it failed on with Run again",
    tags: ['desktop'],
    mode: 'desktop',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}`,
    viewport: { width: 1280, height: 860 },
    link: { path: READY_INSPECTION.path, exists: true },
    localRunId: 61,
    outputs: [
      'desktop-run-output-tray.png',
      'desktop-run-output-tray-tall.png',
      'desktop-run-output-window.png',
      'desktop-run-output-window-ended.png',
    ],
    async run({ page, base, settle, shoot }) {
      const rerun = page.getByRole('button', { name: /^Re-run \d+ failed tests?/ });
      await rerun.waitFor({ timeout: 60_000 });
      await rerun.click();
      const tray = page.getByRole('region', { name: 'Local runs' });
      await tray.waitFor();
      // Output streams once the shell has started the run.
      await page.waitForFunction(() => window.__runArgs);
      await page.evaluate((lines) => {
        for (const line of lines) window.__emitTauri('piwi:local-run', { id: 61, kind: 'stdout', line, code: null });
      }, COLORED_RUN_OUTPUT);
      await tray.getByText('2 passed').waitFor();
      await settle();
      const box = await tray.boundingBox();
      await shoot('tray', {
        clip: { x: box.x - 8, y: box.y - 8, width: box.width + 16, height: box.height + 16 },
      });
      // The tray made taller from its top edge: its output takes the room.
      const edge = tray.getByRole('separator', { name: 'Resize local runs' });
      for (let i = 0; i < 8; i++) await edge.press('ArrowUp');
      await settle();
      const tall = await tray.boundingBox();
      await shoot('tray-tall', {
        clip: { x: tall.x - 8, y: tall.y - 8, width: tall.width + 16, height: tall.height + 16 },
      });
      // The shell opens the window on the run's page, which the tray feeds over their BroadcastChannel; the window
      // holds the hub's stream for the run's worker itself.
      await tray.getByRole('button', { name: 'Open the run in a separate window' }).click();
      await page.waitForFunction(() => window.__outputWindowName);
      const name = await page.evaluate(() => window.__outputWindowName);
      const outputPage = await page.context().newPage();
      await playDesktopRunHub(outputPage, () => ({}));
      await outputPage.setViewportSize({ width: 960, height: 640 });
      await outputPage.goto(`${base}/desktop/run-output?name=${name}`, { waitUntil: 'domcontentloaded' });
      const runWindow = outputPage.getByRole('main', { name: 'Local run' });
      await runWindow.getByText('2 passed').waitFor({ timeout: 60_000 });
      await outputPage.waitForFunction(() => window.__hub?.open() === 1);
      const test = {
        id: 't1',
        title: ['checkout', 'pays with a saved card'],
        uri: 'file:///home/dev/code/acme-checkout/tests/checkout.spec.ts',
        line: 11,
        project: 'chromium',
        retry: 0,
        cannotPause: null,
      };
      await outputPage.evaluate(
        (session) => {
          window.__hub.send({ type: 'hello', viewer: 'f'.repeat(32) });
          window.__hub.send({ type: 'session', session });
        },
        {
          ref: 'desktop-61',
          root: '/home/dev/code/acme-checkout',
          label: 'acme-checkout',
          command: null,
          project: 'checkout-web',
          ended: false,
          workers: [
            { worker: 0, parallelIndex: 0, state: 'running', pausing: false, intents: ['view'], test, stop: null },
          ],
        },
      );
      await runWindow.locator('[data-shot="desktop-run-worker"]').waitFor();
      await outputPage.evaluate(() => document.fonts.ready);
      await shoot('window', { page: outputPage });
      // The run fails: the window lists what it failed on, each test to run again there, and Run again.
      await page.evaluate(() => window.__emitTauri('piwi:local-run', { id: 61, kind: 'exit', line: null, code: 1 }));
      await runWindow.getByRole('list', { name: 'Results' }).waitFor();
      await runWindow.getByRole('button', { name: 'Run again', exact: true }).waitFor();
      await shoot('window-ended', { page: outputPage });
    },
  },
  {
    name: 'desktop-nav',
    description: 'Back/forward pair in the sidebar header (desktop shell)',
    tags: ['desktop'],
    mode: 'desktop',
    route: '/projects',
    outputs: ['desktop-nav.png', 'desktop-nav-collapsed.png'],
    async run({ page, shoot, settle }) {
      // Navigate away and back — client-side, a reload would reset the router's
      // history markers — so both directions are enabled in the shot.
      await page.getByRole('link', { name: 'Analytics' }).click();
      await page.waitForURL('**/analytics');
      await settle();
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.waitForURL('**/projects');
      await settle();
      await shoot();
      await page.getByRole('button', { name: /collapse sidebar/i }).click();
      await settle();
      await shoot('collapsed', { clip: { x: 0, y: 0, width: 320, height: 560 } });
    },
  },
  ...[375, 1280].map((width) => ({
    name: `ai-codex-cli-${width}`,
    description: `Settings → AI: local Codex login and provider at ${width} px`,
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/ai',
    viewport: { width, height: 1800 },
    async run({ page, shoot, settle }) {
      const tile = page.locator('[data-provider-tile="codex-cli"]');
      await tile.waitFor();
      await tile.getByText('Checking…', { exact: true }).waitFor({ state: 'hidden' });
      await settle();
      await shoot('before');
      await tile.click();
      await page.getByText('with its own tools turned off').first().waitFor();
      await settle();
      await shoot();
    },
  })),
  ...[375, 1280].map((width) => ({
    name: `ai-deepseek-cli-${width}`,
    description: `Settings → AI: official DeepSeek Harness credentials and provider at ${width} px`,
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/ai',
    viewport: { width, height: 1800 },
    async run({ page, shoot, settle }) {
      const tile = page.locator('[data-provider-tile="deepseek-cli"]');
      await tile.waitFor();
      await tile.getByText('Checking…', { exact: true }).waitFor({ state: 'hidden' });
      await settle();
      await shoot('before');
      await tile.click();
      await page.getByText('with its own tools turned off').first().waitFor();
      await settle();
      await shoot();
    },
  })),
  {
    name: 'ai-claude-cli',
    description: 'Settings → AI: use the local Claude Code CLI as the provider, on its own sign-in (desktop shell)',
    tags: ['desktop'],
    mode: 'desktop',
    route: '/settings/ai',
    viewport: { width: 1000, height: 1400 },
    of: '[data-shot="ai-model-providers"]',
    pad: 12,
    outputs: ['ai-claude-cli.png', 'ai-claude-cli-selected.png'],
    async run({ page, shoot, settle }) {
      // The Claude Code tile probes the real `claude` on this machine
      // (installed + signed-in; no tokens spent): wait for that probe first.
      const tile = page.locator('[data-provider-tile="claude-cli"]');
      await tile.waitFor();
      await tile.getByText('Checking…', { exact: true }).waitFor({ state: 'hidden' });
      await settle();
      await shoot();

      // Pick the CLI as the provider to reveal its status, how it is signed in and its usage.
      await tile.click();
      await page.getByText('with its own tools turned off').first().waitFor();
      await settle();
      await shoot('selected');
    },
  },
  {
    name: 'project-from-folder',
    description: 'New-project modal: start from a local folder (desktop shell)',
    tags: ['desktop'],
    mode: 'desktop',
    link: null,
    inspection: { ...READY_INSPECTION, reporterConfigured: false, configuredProjectName: null },
    route: '/projects',
    outputs: ['project-from-folder-empty.png', 'project-from-folder-picked.png'],
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'New project' }).click();
      await page.getByRole('heading', { name: 'Create new project' }).waitFor();
      await settle();
      await shoot('empty');
      await page.getByRole('button', { name: 'Choose folder…' }).click();
      await page.getByText(READY_INSPECTION.path).first().waitFor();
      await settle();
      await shoot('picked');
    },
  },
  {
    name: 'project-from-folder-mobile',
    description: 'The same modal at phone width',
    tags: ['desktop'],
    mode: 'desktop',
    link: null,
    inspection: { ...READY_INSPECTION, reporterConfigured: false, configuredProjectName: null },
    viewport: { width: 375, height: 812 },
    route: '/projects',
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'New project' }).click();
      await page.getByRole('heading', { name: 'Create new project' }).waitFor();
      await page.getByRole('button', { name: 'Choose folder…' }).click();
      await page.getByText(READY_INSPECTION.path).first().waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'project-from-folder-monorepo',
    description: 'New-project modal: a monorepo root offers the folder that holds the Playwright config',
    tags: ['desktop'],
    mode: 'desktop',
    link: null,
    inspection: {
      ...READY_INSPECTION,
      playwrightConfig: null,
      playwrightInstalled: false,
      reporterInstalled: false,
      reporterConfigured: false,
      configuredProjectName: null,
    },
    folderCheck: {
      ...MONOREPO_ROOT_CHECK,
      path: READY_INSPECTION.path,
      alternatives: [{ ...MONOREPO_ROOT_CHECK.alternatives[0], path: `${READY_INSPECTION.path}/e2e` }],
    },
    route: '/projects',
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'New project' }).click();
      await page.getByRole('heading', { name: 'Create new project' }).waitFor();
      await page.getByRole('button', { name: 'Choose folder…' }).click();
      await page.getByTestId('desktop-new-project-alternatives').waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'link-folder-dialog',
    description: 'Link a project to its folder: the folders found on this machine (desktop shell)',
    tags: ['desktop'],
    mode: 'desktop',
    link: null,
    folderSuggestions: LINK_FOLDER_SUGGESTIONS,
    route: '/projects/2?tab=settings&section=local-folder',
    of: '[role="dialog"]:has([data-shot="desktop-link-folder"])',
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'Choose folder…' }).click();
      await page.getByTestId('desktop-link-folder-offers').waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'link-folder-dialog-mismatch',
    description: 'The same dialog once a folder picked by hand does not match the project',
    tags: ['desktop'],
    mode: 'desktop',
    link: null,
    folderCheck: MONOREPO_ROOT_CHECK,
    route: '/projects/2?tab=settings&section=local-folder',
    of: '[role="dialog"]:has([data-shot="desktop-link-folder"])',
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'Choose folder…' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByText('No folder of this project found on this machine').waitFor();
      await dialog.getByRole('button', { name: 'Choose folder…' }).click();
      await page.getByTestId('desktop-link-folder-check').waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'link-folder-dialog-mobile',
    description: 'The dialog with the folders found, at phone width',
    tags: ['desktop'],
    mode: 'desktop',
    link: null,
    folderSuggestions: LINK_FOLDER_SUGGESTIONS,
    viewport: { width: 375, height: 812 },
    route: '/projects/2?tab=settings&section=local-folder',
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'Choose folder…' }).click();
      await page.getByTestId('desktop-link-folder-offers').waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'edit-local-folder',
    description: 'Project settings: linked folder with setup checks (desktop shell)',
    tags: ['desktop'],
    mode: 'desktop',
    link: { path: READY_INSPECTION.path, exists: true },
    route: '/projects/2/edit#local-folder',
    of: '#local-folder',
    pad: 8,
    outputs: ['edit-local-folder-ready.png'],
    async run({ page, shoot }) {
      await page.getByRole('button', { name: 'Unlink' }).waitFor();
      await shoot('ready');
    },
  },
  {
    name: 'edit-local-folder-needs-setup',
    description: 'The same card when the folder is missing Piwi wiring',
    tags: ['desktop'],
    mode: 'desktop',
    link: { path: READY_INSPECTION.path, exists: true },
    inspection: {
      ...READY_INSPECTION,
      reporterInstalled: false,
      reporterConfigured: false,
      configuredProjectName: null,
    },
    route: '/projects/2/edit#local-folder',
    of: '#local-folder',
    pad: 8,
    async run({ page, shoot }) {
      await page.getByRole('button', { name: 'Unlink' }).waitFor();
      await shoot();
    },
  },
  {
    name: 'project-folder-card',
    description: 'Project page: compact linked-folder status card (desktop shell)',
    tags: ['desktop'],
    mode: 'desktop',
    link: { path: READY_INSPECTION.path, exists: true },
    route: '/projects/2',
    async run({ page, shoot, settle }) {
      await page.getByText(READY_INSPECTION.path).first().waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'import-previous-runs',
    description: 'After linking a folder, offer to import the runs already in it (desktop shell)',
    tags: ['desktop'],
    mode: 'desktop',
    link: null,
    importableRuns: [
      {
        path: `${READY_INSPECTION.path}/blob-report/report-1.zip`,
        name: 'report-1.zip',
        size: 2_412_000,
        kind: 'blob',
      },
      {
        path: `${READY_INSPECTION.path}/blob-report/report-2.zip`,
        name: 'report-2.zip',
        size: 1_968_000,
        kind: 'blob',
      },
      {
        path: `${READY_INSPECTION.path}/test-results/checkout-chromium/trace.zip`,
        name: 'trace.zip',
        size: 826_000,
        kind: 'trace',
      },
    ],
    route: '/projects/2?tab=settings&section=local-folder',
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'Choose folder…' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Choose folder…' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('heading', { name: 'Import previous runs' }).waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'import-runs-desktop',
    description: 'Import page: the browse button opens at the linked project folder (desktop shell)',
    tags: ['desktop'],
    mode: 'desktop',
    link: { path: READY_INSPECTION.path, exists: true },
    route: '/projects/2/import',
    async run({ page, shoot, settle }) {
      await page.getByText(`Opens in ${READY_INSPECTION.path}`).waitFor();
      await settle();
      await shoot();
    },
  },
  {
    name: 'notifications-settings',
    description: 'Notifications settings (auth off): SMTP status, channels, subscriptions; plus the project bell',
    route: '/settings/notifications',
    viewport: { width: 1280, height: 1250 },
    outputs: ['notifications-settings.png', 'notifications-settings-bell.png'],
    async run({ page, shoot, goto, settle }) {
      await shoot();
      await goto('/projects/1');
      await page.getByTitle('Notification subscriptions for this project').click();
      await page.getByText('Browser notifications').waitFor();
      await settle();
      await shoot('bell');
    },
  },
  {
    name: 'channel-form',
    description:
      'Notifications → Add channel: the Slack app steps with a checked URL, then that URL under Teams, then Slack with a bot token',
    tags: ['docs'],
    out: 'docs',
    route: '/settings/notifications',
    viewport: { width: 1280, height: 1100 },
    outputs: ['channel-form-slack.png'],
    async run({ page, shoot, settle }) {
      await page.getByRole('button', { name: 'Add channel' }).click();
      const form = page.locator('[data-shot="channel-form"]');
      await form.waitFor();
      const pick = async (label) => {
        await form.getByRole('combobox').first().click();
        await page.getByRole('option', { name: label, exact: true }).click();
      };
      await pick('Slack');
      await page.getByTestId('slack-webhook-url').fill('https://hooks.slack.com/services/T000/B000/XXXX');
      await settle();
      await shoot('slack', { of: '[data-shot="channel-form"]', pad: 12 });
      // The URL stays when the type changes, so Teams offers to switch back.
      await pick('Microsoft Teams webhook');
      await page.getByTestId('channel-url-check').waitFor();
      await settle();
      await shoot('teams', { of: '[data-shot="channel-form"]', pad: 12 });
      await pick('Slack');
      await form.getByRole('radio', { name: 'Bot token (Web API)' }).check();
      await page.getByTestId('slack-bot-token').fill('xoxb-0000-0000-screenshot');
      await page.getByTestId('slack-channel-id').fill('C0123456789');
      await settle();
      await shoot('slack-api', { of: '[data-shot="channel-form"]', pad: 12 });
    },
  },
  // ── Capabilities opt-out ─────────────────────────────────────────────────
  ...[
    { name: 'opt-in-capabilities', width: 1280 },
    { name: 'opt-in-capabilities-mobile', width: 390 },
  ].map(({ name, width }) => ({
    name,
    description: `Settings → Capabilities → Off until turned on: Run on my machine off, then on with Turn off, and the project's Capabilities listing it while it is on, at ${width} px`,
    async prepare({ base, request }) {
      await request.patch(`${base}/api/capabilities`, { data: { decisions: { 'machine-runs': null } } });
    },
    route: '/settings/capabilities',
    viewport: { width, height: 1600 },
    async run({ page, base, goto, shoot, settle }) {
      const card = page.locator('[data-shot="opt-in-capabilities"]');
      const turn = (decision) =>
        page.request.patch(`${base}/api/capabilities`, { data: { decisions: { 'machine-runs': decision } } });
      try {
        await card.waitFor({ timeout: 90000 });
        await card.scrollIntoViewIfNeeded();
        await settle();
        await shoot('off', { of: '[data-shot="opt-in-capabilities"]', pad: 12 });
        // The screenshot server runs with sign-in off, where Turn on is disabled: turn it on through the API.
        await turn('enabled');
        await goto('/settings/capabilities');
        await card.waitFor({ timeout: 90000 });
        await card.scrollIntoViewIfNeeded();
        await settle();
        await shoot('on', { of: '[data-shot="opt-in-capabilities"]', pad: 12 });
        await goto('/projects/1?tab=settings&section=capabilities');
        const project = page.locator('[data-shot="project-capabilities"]').first();
        await project.waitFor({ timeout: 90000 });
        await project.scrollIntoViewIfNeeded();
        await settle();
        await shoot('project', { of: '[data-shot="project-capabilities"]', pad: 12 });
      } finally {
        await turn(null);
      }
    },
  })),
  {
    name: 'setup-ladder-declined',
    description: 'Setup ladder grouped by state, with a declined capability folded under Declined',
    tags: ['docs'],
    out: 'docs',
    outputs: ['setup-ladder-declined-wide.png'],
    // Decline one instance capability so the folded Declined group appears.
    async prepare({ base, request }) {
      await request.patch(`${base}/api/capabilities`, { data: { decisions: { notifications: 'declined' } } });
    },
    route: '/settings/capabilities',
    viewport: { width: 1280, height: 4000 },
    async run({ page, shoot, settle }) {
      // Open the folded Declined group so the reconsider control shows.
      await page
        .getByRole('button', { name: /^Declined \(/ })
        .first()
        .click()
        .catch(() => {});
      await settle();
      await shoot('wide', { of: '[data-shot="setup-ladder"]', pad: 12 });
      await page.setViewportSize({ width: 400, height: 5200 });
      await settle();
      await shoot('narrow', { of: '[data-shot="setup-ladder"]', pad: 8 });
    },
  },
  ...[
    { name: 'extension-connect', width: 1280 },
    { name: 'extension-connect-mobile', width: 375 },
  ].map(({ name, width }) => ({
    name,
    description: `The page Piwi Picker opens to be allowed, with the connecting browser and its code, at ${width} px`,
    async prepare({ base, request }) {
      const res = await request.post(`${base}/api/extension/connect`, { data: { browser: 'Chrome', os: 'Windows' } });
      this.userCode = (await res.json()).userCode;
    },
    route: '/',
    viewport: { width, height: 900 },
    of: '[data-shot="extension-connect"]',
    async run({ shoot, settle, goto }) {
      await goto(`/extension/connect?code=${this.userCode}`);
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'mcp-oauth-consent', width: 1280 },
    { name: 'mcp-oauth-consent-mobile', width: 375 },
  ].map(({ name, width }) => ({
    name,
    description: `The consent page an MCP client's OAuth sign-in opens, with the client, where the answer goes and the account, at ${width} px. It exists with authentication on: pass --url of an auth-enabled server and PIWI_SCREENS_LOGIN=<username>:<password>`,
    async prepare({ base, request }) {
      await signInForScene({ base, request });
      const redirectUri = 'http://127.0.0.1:33418/callback';
      const client = await (
        await request.post(`${base}/oauth/register`, {
          data: { client_name: 'Claude Code (piwi)', redirect_uris: [redirectUri] },
        })
      ).json();
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
        state: 'screenshot',
      });
      const res = await request.get(`${base}/oauth/authorize?${query}`, { maxRedirects: 0 });
      this.consentPath = res.headers().location;
    },
    route: '/',
    viewport: { width, height: 900 },
    of: '[data-shot="mcp-oauth-consent"]',
    async run({ shoot, settle, goto }) {
      await goto(this.consentPath);
      await settle();
      await shoot();
    },
  })),
  {
    name: 'mcp-client-auth',
    description:
      'MCP page with authentication on: client setup signs in through OAuth, with the Use an API key switch. Pass --url of an auth-enabled server and PIWI_SCREENS_LOGIN=<username>:<password>',
    route: '/settings/mcp',
    viewport: { width: 1280, height: 1400 },
    of: '[data-shot="mcp-client-setup"]',
    pad: 12,
    prepare: signInForScene,
  },
  {
    name: 'evidence-fixtures-footer',
    description: 'Execution page evidence card for a project with no captured fixtures: the footer names them',
    tags: ['docs'],
    out: 'docs',
    outputs: ['evidence-fixtures-footer-wide.png'],
    // Seed a fixtures-free failing run so the footer (undecided) shows.
    async prepare({ base, request }) {
      await request.post(`${base}/api/test-runs/submit`, {
        data: {
          projectName: 'capability-demo-fixtures-free',
          status: 'failed',
          startTime: new Date().toISOString(),
          duration: 2000,
          totalTests: 1,
          passedTests: 0,
          failedTests: 1,
          skippedTests: 0,
          testCases: [
            {
              title: 'cart totals the line items',
              status: 'failed',
              duration: 800,
              location: 'tests/cart.spec.ts:8:3',
              error:
                'Error: expect(received).toBe(expected)\n\nExpected: 3\nReceived: 2\n    at tests/cart.spec.ts:8:20',
            },
          ],
        },
      });
      const { items } = await (await request.get(`${base}/api/projects`)).json();
      const project = items.find((p) => p.name === 'capability-demo-fixtures-free');
      const detail = await (await request.get(`${base}/api/projects/${project.id}`)).json();
      const run = await (await request.get(`${base}/api/test-runs/${detail.testRuns[0].id}`)).json();
      footerExecId = run.testCases.find((c) => c.status === 'failed').executionId;
    },
    route: '/',
    viewport: { width: 1280, height: 1400 },
    async run({ page, shoot, settle, goto }) {
      await goto(`/test-run-cases/${footerExecId}`);
      await settle();
      await shoot('wide', { of: '[data-shot="evidence-card"]', pad: 12 });
      await page.setViewportSize({ width: 400, height: 1600 });
      await settle();
      await shoot('narrow', { of: '[data-shot="evidence-card"]', pad: 8 });
    },
  },
  {
    name: 'run-changes-fallback',
    description:
      'Run Changes tab in a project that never passed: compared with the last failed run, the run picker open, then the run with no eligible baseline and the first run',
    prepare: prepareNeverGreenRuns,
    route: '/',
    viewport: { width: 1280, height: 1100 },
    async run({ page, shoot, settle, goto }) {
      await goto(`/test-runs/${neverGreenRuns.latest}?tab=changes`);
      await page.locator('[data-shot="run-changes-baseline"]').waitFor({ timeout: 60000 });
      await settle();
      await shoot('failed-baseline', { of: '[data-shot="run-changes"]', pad: 12 });
      await page.getByTitle('Compare against one earlier run').click();
      await page.getByRole('option').first().waitFor({ timeout: 15000 });
      await shoot('picker');
      await page.keyboard.press('Escape');

      await goto(`/test-runs/${neverGreenRuns.firstFailed}?tab=changes`);
      await page.locator('[data-shot="run-changes-empty"]').waitFor({ timeout: 60000 });
      await settle();
      await shoot('no-baseline', { of: '[data-shot="run-changes-empty"]', pad: 24 });

      await goto(`/test-runs/${neverGreenRuns.interrupted}?tab=changes`);
      await page.locator('[data-shot="run-changes-empty"]').waitFor({ timeout: 60000 });
      await settle();
      await shoot('first-run', { of: '[data-shot="run-changes-empty"]', pad: 24 });

      await page.setViewportSize({ width: 390, height: 1200 });
      await goto(`/test-runs/${neverGreenRuns.latest}?tab=changes`);
      await page.locator('[data-shot="run-changes-baseline"]').waitFor({ timeout: 60000 });
      await settle();
      await shoot('narrow', { of: '[data-shot="run-changes-baseline"]', pad: 8 });
    },
    outputs: [
      'run-changes-fallback-failed-baseline.png',
      'run-changes-fallback-picker.png',
      'run-changes-fallback-no-baseline.png',
      'run-changes-fallback-first-run.png',
      'run-changes-fallback-narrow.png',
    ],
  },

  // ── Demo guided tour (report artifacts) ──────────────────────────────────
  // The demo's tour, which `mode: 'tour'` switches on for the dev server: the
  // prompt a first visit gets, then the developer tour's first stop.
  ...[
    { name: 'demo-tour-prompt', viewport: { width: 1280, height: 860 } },
    { name: 'demo-tour-prompt-mobile', viewport: { width: 390, height: 844 } },
  ].map(({ name, viewport }) => ({
    name,
    description: `Guided tour: the prompt a first visit gets, over the home page, at ${viewport.width} px`,
    mode: 'tour',
    route: '/',
    viewport,
    async run({ page, shoot, settle }) {
      await waitForTourPrompt(page);
      await settle();
      await shoot();
    },
  })),
  ...[
    { name: 'demo-tour-stop', what: 'at 1280 px' },
    { name: 'demo-tour-stop-mobile', viewport: { width: 390, height: 844 }, what: 'at 390 px' },
    { name: 'demo-tour-stop-fr', language: 'Français', what: 'in French' },
    { name: 'demo-tour-stop-dark', colorScheme: 'dark', what: 'in dark mode' },
  ].map(({ name, viewport = { width: 1280, height: 860 }, language, colorScheme, what }) => ({
    name,
    description: `Guided tour: the developer tour's first stop, its popover over the failing execution, ${what}`,
    mode: 'tour',
    route: '/',
    viewport,
    colorScheme,
    async run({ page, shoot, settle }) {
      await startTourFromPrompt(page, { profile: 'developer', language });
      await settle();
      await shoot();
    },
  })),
  {
    name: 'demo-tour-way',
    description:
      'Guided tour: the QA tour pointing at the sidebar link it takes to its next stop, then that stop with the line saying where it is and its numbered points, at 1280 px',
    mode: 'tour',
    route: '/',
    viewport: { width: 1280, height: 860 },
    async run({ page, shoot, settle }) {
      await startTourFromPrompt(page, { profile: 'qa' });
      await page.locator('.driver-popover.piwi-guide[data-guide-settled] .driver-popover-next-btn').click();
      await page.locator('.piwi-guide-way').waitFor({ timeout: 30_000 });
      await shoot('pointing');
      await page
        .locator('.driver-popover.piwi-guide[data-guide-settled][data-guide-stop="flaky"]')
        .waitFor({ timeout: 60_000 });
      await settle();
      await shoot('points');
    },
  },
  {
    name: 'demo-tour-walk',
    description:
      'Guided tour: every stop of every role’s tour at 1280 px, one image per stop; the demo banner’s stops, which a dev server has no banner for, are left out',
    mode: 'tour',
    route: '/',
    viewport: { width: 1280, height: 860 },
    async run({ page, shoot, settle, goto }) {
      await waitForTourPrompt(page);
      const profiles = await page
        .locator('[data-testid^="tour-profile-"]')
        .evaluateAll((cards) => cards.map((card) => card.dataset.testid.replace('tour-profile-', '')));
      for (const profile of profiles) {
        // A started tour is never asked about again: forget it, so the next visit gets the prompt.
        await page.evaluate(() => localStorage.removeItem('piwi-demo-tour'));
        await goto('/');
        await startTourFromPrompt(page, { profile });
        await walkTourStops(page, async ({ id, anchor }) => {
          if (!anchor) {
            console.log(`   ${profile}/${id}: left out, its anchor is in the demo banner`);
            return;
          }
          await settle();
          await shoot(`${profile}-${id}`);
        });
      }
    },
  },
];

/** Output basename for a scene, before any `shoot()` label. */
function sceneFile(scene) {
  return scene.file ?? `${scene.name}.png`;
}

/** Every file a scene writes — what `--check` matches the docs directory against. */
function sceneOutputs(scene) {
  if (scene.outputs) return scene.outputs;
  const base = sceneFile(scene).replace(/\.png$/, '');
  return scene.annotate ? [`${base}.png`, `${base}-annotated.png`] : [`${base}.png`];
}

function outDirFor(scene, override) {
  if (override) return override;
  return OUT_TARGETS[scene.out ?? 'screens'];
}

/**
 * Serve the demo's suspect lines of cluster 5 and of its execution `modalNeverOpens`, and the
 * What changed of `clusterId` (cluster 5 or another of its project) with the
 * demo's canned changes, to the page.
 */
async function serveSuspectLinesScene(page, clusterId = SUSPECT_SCENE_CLUSTER.id) {
  await page.route(`**/api/failure-clusters/${SUSPECT_SCENE_CLUSTER.id}/suspect-lines`, (route) =>
    route.fulfill({ json: SUSPECT_SCENE_CLUSTER.answer }),
  );
  await page.route(`**/api/test-run-cases/${SUSPECT_SCENE_EXECUTION.id}/suspect-lines`, (route) =>
    route.fulfill({ json: SUSPECT_SCENE_EXECUTION.answer }),
  );
  await page.route(
    (url) => url.pathname === `/api/failure-clusters/${clusterId}/context`,
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: withSceneChanges(await response.json(), clusterId) });
    },
  );
}

/**
 * Open the order-dependent flake's failed attempt on its Source tab, with the
 * demo's source of the flake's files served, and unfold the preferences
 * endpoints in the comparison with the last passing run.
 */
async function openDivergenceScene(page, goto, settle) {
  await page.route(
    (url) => url.pathname === `/api/projects/${ORDER_SCENE.projectId}/source`,
    (route) => {
      const url = new URL(route.request().url());
      const source = orderSceneSource(url.searchParams.get('path'), url.searchParams.get('blob'));
      return source
        ? route.fulfill({ json: source })
        : route.fulfill({ status: 404, json: { message: 'Source not available' } });
    },
  );
  await goto(`/test-run-cases/${ORDER_SCENE.executionId}?evidence=source`);
  const part = page.locator('[data-shot="execution-coverage-divergence"]');
  await part.waitFor({ timeout: 60_000 });
  await part.getByRole('button', { name: `Show what each run ran in ${ORDER_SCENE.path}` }).click();
  await part.locator('[data-coverage-source] [data-executed]').first().waitFor({ timeout: 30_000 });
  await settle();
}

/** Open the order-dependent flake's test page and wait for its Path variation card's explanation. */
async function openPathVariationScene(page, goto, settle) {
  await goto(`/test-cases/${ORDER_SCENE.testCaseId}`);
  await page.locator('[data-shot="test-path-variation"] [data-testid="path-variation-explanation"]').waitFor({
    timeout: 60_000,
  });
  await settle();
}

/**
 * Open the project's flaky tests, reach the toggle's Quarantine button by
 * `hover` or `focus`, and wait for its coverage-loss preview; returns the clip
 * around the button's row and the preview.
 */
async function openQuarantineLossScene(page, goto, settle, reach) {
  await goto(`/projects/${ORDER_SCENE.projectId}?tab=flaky-tests`);
  const row = page
    .locator('[data-shot="flaky-table"] [data-tour="flaky-test-row"]')
    .filter({ hasText: 'toggles dark mode' })
    .first();
  await row.waitFor({ timeout: 60_000 });
  await settle();
  const button = row.getByRole('button', { name: 'Quarantine', exact: true });
  if (reach === 'focus') await button.focus();
  else await button.hover();
  const preview = page.locator('[data-shot="coverage-loss-preview"]').first();
  await preview.waitFor({ timeout: 30_000 });
  await page.waitForTimeout(300);
  const boxes = [await row.boundingBox(), await preview.boundingBox()];
  const viewport = page.viewportSize();
  const x = Math.max(0, Math.min(...boxes.map((b) => b.x)) - 12);
  const y = Math.max(0, Math.min(...boxes.map((b) => b.y)) - 24);
  const right = Math.min(viewport.width, Math.max(...boxes.map((b) => b.x + b.width)) + 12);
  const bottom = Math.min(viewport.height, Math.max(...boxes.map((b) => b.y + b.height)) + 24);
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * The Uncovered changes section of a pull request that changed seven files
 * across two tickets, three of which no test reaches, with the head commit's
 * patch coverage: the bytes `renderChangeCoverage` posts.
 */
async function uncoveredChangesMarkdown() {
  const { renderChangeCoverage } = await import('../shared/pr-feedback.ts');
  return renderChangeCoverage(
    {
      projectId: 4,
      prNumber: 7,
      changeTimeGaps: 2,
      fileReach: true,
      totalFiles: 7,
      uncoveredFiles: 3,
      reachedFiles: 4,
      notCounted: { notObservable: 1, outOfScope: 2, deleted: 0 },
      ticketCount: 2,
      windowRuns: 30,
      patchCoverage: {
        commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
        changedLines: 41,
        executedLines: 34,
        unitLines: 28,
        e2eLines: 19,
        undeterminedLines: 0,
        suites: [
          { name: 'unit-front', kind: 'unit', executedLines: 22 },
          { name: 'unit-back', kind: 'unit', executedLines: 6 },
          { name: 'e2e', kind: 'e2e', executedLines: 19 },
        ],
        areas: [
          { name: 'front', changedLines: 30, executedLines: 28 },
          { name: 'back', changedLines: 11, executedLines: 6 },
        ],
        files: 6,
      },
      tickets: [
        {
          ticket: 'PROJ-418',
          files: [
            {
              filePath: 'server/api/orders/[id].patch.ts',
              additions: 41,
              deletions: 3,
              reach: 'unreached',
              gapId: 31,
            },
            {
              filePath: 'server/utils/order-status.ts',
              additions: 12,
              deletions: 4,
              reach: 'unreached',
              lines: { changed: 5, ran: 0, undetermined: 0, notRun: [[14, 18]] },
              gapId: 32,
            },
            {
              filePath: 'app/pages/orders/[id].vue',
              additions: 9,
              deletions: 2,
              reach: 'reached',
              lines: { changed: 9, ran: 7, undetermined: 0, notRun: [[31, 32]] },
            },
            {
              filePath: 'server/api/orders/index.get.ts',
              additions: 6,
              deletions: 1,
              reach: 'reached',
              lines: {
                changed: 6,
                ran: 4,
                undetermined: 0,
                notRun: [
                  [18, 18],
                  [24, 24],
                ],
              },
            },
          ],
        },
        {
          ticket: 'PROJ-421',
          files: [
            {
              filePath: 'app/components/RefundDialog.vue',
              additions: 28,
              deletions: 0,
              reach: 'unreached',
              gapId: 33,
            },
          ],
        },
      ],
    },
    'https://piwi.example.com',
  );
}

/** The pull-request comment of a run with a new regression, a failure that predates the change, a flake and a fix. */
async function prSummaryMarkdown() {
  const { buildPrComment } = await import('../shared/pr-feedback.ts');
  const site = 'https://piwi.example.com';
  return buildPrComment({
    runId: 412,
    runUrl: `${site}/test-runs/412`,
    projectName: 'checkout',
    status: 'failed',
    totalTests: 248,
    passedTests: 245,
    failedTests: 2,
    flakyTests: 1,
    durationMs: 6 * 60_000 + 12_000,
    newRegressions: [
      {
        title: 'pays by card',
        filePath: 'tests/checkout.spec.ts',
        headline: "Test timed out after 30 s while clicking getByRole('button', { name: 'Pay' })",
        errorExcerpt: null,
        executionId: 9031,
        clusterId: 12,
        clusterSignature: 'checkout Pay click times out',
        suggestedLocator: "getByRole('button', { name: 'Pay now' })",
        owner: '@checkout-team',
      },
    ],
    preExisting: [
      {
        title: 'exports the monthly report as CSV',
        filePath: 'tests/admin/reports.spec.ts',
        headline: "expect(locator).toHaveText(expected) failed on getByTestId('row-count')",
        errorExcerpt: null,
        executionId: 9044,
        clusterId: 9,
        issue: { key: 'DEMO-42', url: 'https://acme.atlassian.net/browse/DEMO-42' },
      },
    ],
    flaky: [
      {
        title: 'applies a discount code',
        filePath: 'tests/cart.spec.ts',
        errorExcerpt: 'Timeout 5000ms exceeded waiting for getByTestId("cart-total")',
        executionId: 9050,
        flakyOnDefaultBranch: { branch: 'main', flakinessScore: 20 },
      },
    ],
    newClusters: [{ id: 12, signature: 'checkout Pay click times out', caseCount: 1 }],
    fixedClusters: [
      {
        id: 7,
        label: 'Users table shows 50 rows instead of 25',
        testCount: 2,
        verification: 'diagnosis-verified',
        timeToResolutionMs: 26 * 3_600_000,
      },
    ],
    wastedMinutes: 4.5,
    hasBaseline: true,
  });
}

/** The body of an auto-heal pull request replacing two broken locators. */
async function healPrMarkdown() {
  const { buildHealPrBody } = await import('../shared/heal-pr.ts');
  const edit = {
    filePath: 'tests/checkout.spec.ts',
    line: 42,
    oldLine: "  await page.getByRole('button', { name: 'Pay' }).click();",
    newLine: "  await page.getByRole('button', { name: 'Pay now' }).click();",
    failingLocator: "getByRole('button', { name: 'Pay' })",
    suggestedLocator: "getByRole('button', { name: 'Pay now' })",
    score: 95,
    source: 'diff-rename',
    pickedByUser: false,
    clusterId: 12,
    executionId: 9031,
    testTitle: 'pays by card',
    owner: '@checkout-team',
  };
  return buildHealPrBody(
    {
      repositoryUrl: 'https://github.com/acme/shop',
      provider: 'github',
      baseBranch: 'main',
      baseSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      branch: 'piwi/heal/12-5f3a9c1e',
      commitMessage: 'test: heal broken locators',
      title: 'test: heal broken locators',
      draft: true,
      verifyCommand: 'npx playwright test "tests/checkout.spec.ts" "tests/account.spec.ts"',
      edits: [
        edit,
        {
          ...edit,
          filePath: 'tests/account.spec.ts',
          line: 18,
          oldLine: "  await page.getByLabel('E-mail').fill(user.email);",
          newLine: "  await page.getByTestId('email-input').fill(user.email);",
          failingLocator: "getByLabel('E-mail')",
          suggestedLocator: "getByTestId('email-input')",
          score: 100,
          source: 'prior-run',
          clusterId: 13,
          executionId: 9060,
          testTitle: 'updates the email address',
          owner: '@accounts',
        },
      ],
    },
    'https://piwi.example.com',
  );
}

/**
 * A comment's Markdown as a code host shows it: rendered with `marked`, a
 * line break kept as one, in a bordered card under its author line, in the
 * hosts' system font stack. The
 * emoji become drawn circles, since the capture browser may have no emoji font.
 */
async function prCommentPage(markdown) {
  const { marked } = await import('marked');
  const body = marked
    .parse(markdown, { gfm: true, breaks: true })
    .replaceAll('🟣', '<span class="emoji" role="img" aria-label="purple circle"></span>');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
  body { width: fit-content; margin: 0; padding: 24px; background: #fff; color: #1f2328;
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Inter, sans-serif; }
  .comment { display: flex; gap: 16px; width: 760px; }
  .avatar { flex: none; width: 40px; height: 40px; border-radius: 50%; background: #10b981; color: #fff;
    display: grid; place-items: center; font-weight: 600; font-size: 18px; }
  .card { flex: 1; min-width: 0; border: 1px solid #d1d9e0; border-radius: 6px; }
  .head { padding: 8px 16px; background: #f6f8fa; border-bottom: 1px solid #d1d9e0;
    border-radius: 6px 6px 0 0; color: #59636e; }
  .head strong { color: #1f2328; }
  .badge { margin-left: 6px; padding: 0 6px; border: 1px solid #d1d9e0; border-radius: 2em; font-size: 12px; }
  .body { padding: 16px; }
  .body > :first-child { margin-top: 0; }
  .body > :last-child { margin-bottom: 0; }
  h4 { margin: 0 0 16px; font-size: 1em; font-weight: 600; }
  p, ul { margin: 0 0 16px; }
  ul { padding-left: 2em; }
  li + li { margin-top: 4px; }
  code { padding: 0.2em 0.4em; border-radius: 6px; background: rgba(129, 139, 152, 0.12); font-size: 85%;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, 'DejaVu Sans Mono', monospace; }
  h3 { margin: 0 0 16px; font-size: 1.15em; font-weight: 600; }
  table { margin: 0 0 16px; border-collapse: collapse; }
  th, td { padding: 6px 13px; border: 1px solid #d1d9e0; text-align: left; }
  th { font-weight: 600; }
  details { margin: 0 0 16px; }
  summary { cursor: pointer; }
  pre { margin: 0 0 16px; padding: 16px; border-radius: 6px; background: #f6f8fa; overflow: auto; }
  pre code { padding: 0; background: none; }
  a { color: #0969da; text-decoration: none; }
  .emoji { display: inline-block; width: 1em; height: 1em; border-radius: 50%; background: #a371f7;
    vertical-align: -0.125em; }
</style></head><body>
  <div class="comment" data-shot="pr-comment">
    <div class="avatar" aria-hidden="true">P</div>
    <div class="card">
      <div class="head"><strong>piwi-dashboard</strong><span class="badge">bot</span> commented 2 minutes ago</div>
      <div class="body">${body}</div>
    </div>
  </div>
</body></html>`;
}

/** Serve the demo's sources of the web dashboard's covered server files, by blob. */
async function serveCoverageSceneSource(page) {
  await page.route(
    (url) => url.pathname === `/api/projects/${COVERAGE_SCENE_PROJECT}/source`,
    (route) => {
      const url = new URL(route.request().url());
      const source = coverageSceneSource(url.searchParams.get('path'), url.searchParams.get('blob'));
      return source
        ? route.fulfill({ json: source })
        : route.fulfill({ status: 404, json: { message: 'Source not available' } });
    },
  );
}

/**
 * Open the users endpoints' coverage page with the demo's source served and
 * line 37 selected: the one line a single test of the three ran.
 */
async function openFileCoverageScene(page, goto, settle) {
  await serveCoverageSceneSource(page);
  await goto(`/projects/${COVERAGE_SCENE_PROJECT}/coverage?file=api/Users/UsersEndpoints.cs&line=37`);
  const view = page.locator('[data-shot="coverage-file"]');
  await view.locator('[data-coverage-source] [data-line="37"][data-selected]').waitFor({ timeout: 60_000 });
  await view.locator('[data-coverage-test]').first().waitFor({ timeout: 30_000 });
  await settle();
}

/**
 * Open `usersTablePageSize` on its Source tab with the demo's suspect lines and
 * sources served, and unfold the users endpoints to their source.
 */
async function openCoverageScene(page, goto, settle) {
  await page.route(`**/api/test-run-cases/${COVERAGE_SCENE_EXECUTION}/suspect-lines`, (route) =>
    route.fulfill({ json: COVERAGE_SCENE_SUSPECT_LINES }),
  );
  await serveCoverageSceneSource(page);
  await goto(`/test-run-cases/${COVERAGE_SCENE_EXECUTION}?evidence=source`);
  const section = page.locator('[data-shot="execution-coverage"]');
  await section.locator('[data-coverage-mark="suspect"]').waitFor({ timeout: 60_000 });
  await section.getByRole('button', { name: 'Show the source of api/Users/UsersEndpoints.cs' }).click();
  await section.locator('[data-coverage-source] [data-not-executed]').first().waitFor({ timeout: 30_000 });
  await settle();
}

/** Attributes the region capture puts on the page, and takes off again. */
const REGION_ATTR = 'data-shot-region';
const KEEP_ATTR = 'data-shot-keep';

/**
 * Mark the nearest common ancestor of `selectors`, and the ancestor's children
 * that lead to one of them. Returns how many targets were resolved.
 *
 * A region is captured by screenshotting that ancestor with its other children
 * hidden, rather than by clipping the viewport: the dashboard scrolls inside a
 * panel instead of moving the document, so `locator.screenshot()` — which
 * scrolls the element into view and stitches one taller than the viewport — is
 * the only primitive that reliably gets the whole thing.
 */
function markRegion({ selectors, regionAttr, keepAttr }) {
  const targets = selectors.map((s) => document.querySelector(s));
  const missing = selectors.filter((_, i) => !targets[i]);
  if (missing.length > 0) return { missing };

  const ancestorsOf = (el) => {
    const chain = [];
    for (let n = el; n; n = n.parentElement) chain.push(n);
    return chain;
  };
  const chains = targets.map(ancestorsOf);
  const common = chains[0].find((candidate) => chains.every((chain) => chain.includes(candidate)));
  // The common ancestor of a single target is the target itself; step up so the
  // capture has somewhere to put the padding.
  const region = targets.length === 1 ? (common.parentElement ?? common) : common;

  region.setAttribute(regionAttr, '');
  for (const child of region.children) {
    if (targets.some((t) => child === t || child.contains(t))) child.setAttribute(keepAttr, '');
  }
  // A grid item stretches to its row's height by default, which is what leaves
  // blank space under a shortened region. `align-self` fixes that, but in a
  // flex column the same property works on the horizontal axis and would
  // narrow the capture instead — so it is applied only for grid parents.
  const parentDisplay = region.parentElement ? getComputedStyle(region.parentElement).display : '';
  return { missing: [], gridParent: parentDisplay === 'grid' || parentDisplay === 'inline-grid' };
}

function unmarkRegion({ regionAttr, keepAttr }) {
  for (const el of document.querySelectorAll(`[${regionAttr}]`)) el.removeAttribute(regionAttr);
  for (const el of document.querySelectorAll(`[${keepAttr}]`)) el.removeAttribute(keepAttr);
}

/**
 * Fail when the capture target is taller than the viewport.
 *
 * An element screenshot of something that does not fit comes back the full
 * height of the element with everything past the viewport left blank, which
 * looks like a page that simply ends — the quiet kind of wrong this harness is
 * meant to rule out. The message names the viewport that would work.
 */
async function assertFitsViewport(page, locator, sceneName, what) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error(`${what} has no bounding box — is it visible?`);
  const viewport = page.viewportSize();
  if (box.height <= viewport.height) return;
  throw new Error(
    `${what} is ${Math.ceil(box.height)}px tall and does not fit the ` +
      `${viewport.width}×${viewport.height} viewport — give scene "${sceneName}" ` +
      `viewport: { width: ${viewport.width}, height: ${Math.ceil(box.height) + 40} }`,
  );
}

/**
 * CSS applied for the capture only: hide everything in the region that is not
 * on the way to a target, and turn `pad` into the region's own padding so the
 * image gets breathing room outside the elements' borders.
 */
function regionStyle(pad, { gridParent = false } = {}) {
  const heightResets = 'height: auto !important; min-height: 0 !important; max-height: none !important;';
  return [
    `[${REGION_ATTR}] > *:not([${KEEP_ATTR}]) { display: none !important; }`,
    // Height resets shrink the region to what the hiding left behind; without
    // them a container stretched to fill its panel hands the capture its own
    // trailing blank space.
    `[${REGION_ATTR}] { padding: ${pad}px !important; margin: 0 !important; ${heightResets} }`,
    gridParent ? `[${REGION_ATTR}] { align-self: start !important; }` : '',
    `[${REGION_ATTR}] > [${KEEP_ATTR}] { ${heightResets} }`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Levenshtein distance, for suggesting what the user meant by an unknown scene. */
function editDistance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
    }
  }
  return rows[a.length][b.length];
}

function nearestScenes(name) {
  return SCENES.map((s) => ({ name: s.name, d: editDistance(name, s.name) }))
    .filter((s) => s.d <= Math.max(3, Math.floor(name.length / 2)) || s.name.includes(name))
    .sort((a, b) => a.d - b.d)
    .slice(0, 3)
    .map((s) => s.name);
}

function listScenes() {
  const width = Math.max(...SCENES.map((s) => s.name.length));
  for (const scene of SCENES) {
    const tags = (scene.tags ?? []).join(',') || '—';
    const dir = scene.out ?? 'screens';
    console.log(`${scene.name.padEnd(width)}  ${sceneMode(scene).padEnd(7)} [${tags}]  ${scene.description}`);
    console.log(`${' '.repeat(width)}  → ${dir}/${sceneOutputs(scene).join(', ')}`);
  }
}

/**
 * Check the committed docs illustrations against the scene registry: every docs
 * scene must have its image on disk, and every image must have a scene (or be a
 * documented product of the marketing pipeline).
 */
function checkDocsImages() {
  const docsScenes = SCENES.filter((s) => (s.out ?? 'screens') === 'docs');
  const produced = new Map();
  for (const scene of docsScenes) {
    for (const file of sceneOutputs(scene)) produced.set(file, scene.name);
  }

  const onDisk = existsSync(DOCS_SHOTS_DIR) ? readdirSync(DOCS_SHOTS_DIR).filter((f) => f.endsWith('.png')) : [];

  const external = (file) =>
    EXTERNAL_DOCS_IMAGES.has(file) || EXTERNAL_DOCS_IMAGE_PREFIXES.some((prefix) => file.startsWith(prefix));
  const missing = [...produced.entries()].filter(([file]) => !onDisk.includes(file));
  const orphans = onDisk.filter((f) => !produced.has(f) && !external(f));
  const staleAllowlist = [...EXTERNAL_DOCS_IMAGES].filter((f) => !onDisk.includes(f));

  for (const [file, scene] of missing) {
    console.error(`missing: ${file} — scene "${scene}" produces it, but it is not committed`);
  }
  for (const file of orphans) {
    console.error(`orphan:  ${file} — no scene produces it; add one, or list it in EXTERNAL_DOCS_IMAGES`);
  }
  for (const file of staleAllowlist) {
    console.error(`stale:   ${file} — listed in EXTERNAL_DOCS_IMAGES but no longer on disk`);
  }

  const problems = missing.length + orphans.length + staleAllowlist.length;
  if (problems === 0) {
    console.log(
      `All good: ${produced.size} image(s) from ${docsScenes.length} scene(s), ` +
        `${onDisk.filter(external).length} from the other pipelines.`,
    );
    return true;
  }
  console.error(`\n${problems} problem(s) in ${DOCS_SHOTS_DIR}`);
  return false;
}

function parseArgs(argv) {
  const flags = {
    scenes: [],
    tag: null,
    url: null,
    out: null,
    freezeNow: null,
    list: false,
    check: false,
    route: null,
    width: null,
    height: null,
    expand: false,
    name: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list') flags.list = true;
    else if (arg === '--check') flags.check = true;
    else if (arg === '--tag') flags.tag = argv[++i];
    else if (arg === '--url') flags.url = argv[++i];
    else if (arg === '--out') flags.out = resolve(process.cwd(), argv[++i]);
    else if (arg === '--freeze-now') flags.freezeNow = argv[++i];
    else if (arg === '--route') flags.route = argv[++i];
    else if (arg === '--width') flags.width = Number(argv[++i]);
    else if (arg === '--height') flags.height = Number(argv[++i]);
    else if (arg === '--expand') flags.expand = true;
    else if (arg === '--name') flags.name = argv[++i];
    else if (arg.startsWith('--')) throw new Error(`unknown flag: ${arg}`);
    else flags.scenes.push(arg);
  }
  return flags;
}

/**
 * The one-off scene behind `--route`: one page, captured like a registered
 * scene but never listed and never checked against the docs images.
 */
function adHocScene(flags) {
  if (!flags.route.startsWith('/')) throw new Error(`--route needs an absolute path, got "${flags.route}"`);
  for (const [flag, value] of [
    ['--width', flags.width],
    ['--height', flags.height],
  ]) {
    if (value != null && !(Number.isInteger(value) && value > 0)) throw new Error(`${flag} needs a positive integer`);
  }
  const slug =
    flags.route
      .replace(/^\//, '')
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-|-$/g, '') || 'home';
  return {
    name: flags.name ?? `route-${slug}`,
    route: flags.route,
    viewport: { width: flags.width ?? DEFAULT_VIEWPORT.width, height: flags.height ?? DEFAULT_VIEWPORT.height },
    expandAll: flags.expand,
    out: 'screens',
  };
}

function selectScenes(flags) {
  const badMode = SCENES.filter((s) => s.mode != null && !MODES.includes(s.mode));
  if (badMode.length) {
    throw new Error(
      `scene(s) with an unknown mode: ${badMode.map((s) => `${s.name} (${s.mode})`).join(', ')} — use one of ${MODES.join(', ')}`,
    );
  }
  const unknown = flags.scenes.filter((w) => !SCENES.some((s) => s.name === w));
  if (unknown.length) {
    const hints = unknown
      .map((u) => {
        const near = nearestScenes(u);
        return near.length ? `${u} (did you mean ${near.join(', ')}?)` : u;
      })
      .join('; ');
    throw new Error(`unknown scene(s): ${hints} — see --list`);
  }
  let scenes = flags.scenes.length ? SCENES.filter((s) => flags.scenes.includes(s.name)) : SCENES;
  if (flags.tag) {
    scenes = scenes.filter((s) => (s.tags ?? []).includes(flags.tag));
    if (scenes.length === 0) {
      const known = [...new Set(SCENES.flatMap((s) => s.tags ?? []))].join(', ');
      throw new Error(`no scenes tagged "${flags.tag}" — known tags: ${known}`);
    }
  }
  return scenes;
}

/** Run one scene in its own context; returns the number of images written. */
async function captureScene(browser, scene, { base, outDir, freezeNow }) {
  const context = await browser.newContext({
    viewport: scene.viewport ?? DEFAULT_VIEWPORT,
    colorScheme: scene.colorScheme,
    deviceScaleFactor: scene.deviceScaleFactor,
  });
  if (freezeNow) await context.clock.setFixedTime(freezeNow);
  if (sceneMode(scene) === 'desktop') await context.addInitScript(bridgeScript(scene));
  if (!scene.pickerHint) await context.addInitScript(() => localStorage.setItem('piwi-picker-hint-dismissed', 'true'));
  const page = await context.newPage();
  // A dev server compiles routes on first hit — well past the 30s default.
  page.setDefaultNavigationTimeout(90_000);

  const settle = (opts = {}) => settlePage(page, { charts: scene.charts, ...opts });

  const goto = async (path) => {
    await page.goto(`${base}${path}`, { waitUntil: 'domcontentloaded' });
    await waitForHydration(page);
    await settle();
  };

  /** Unfold a collapsible section, and fail loudly if it has no toggle to click. */
  const expand = async (selector) => {
    const toggle = page.locator(`${selector} [role="button"][aria-expanded]`).first();
    await toggle.waitFor({ state: 'visible', timeout: 20_000 });
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    await page
      .locator(`${selector} [role="button"][aria-expanded="true"]`)
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });
    await settle();
  };

  /**
   * Unfold every collapsed section on the page. Each click shrinks the set of
   * folded toggles (and may reveal new ones), so the first match is clicked
   * until none is left, with a ceiling so a toggle that never flips cannot
   * loop forever.
   */
  const expandAll = async () => {
    const folded = page.locator('main [role="button"][aria-expanded="false"]');
    for (let i = 0; i < 40 && (await folded.count()) > 0; i++) {
      await folded.first().click();
      await page.waitForTimeout(100);
    }
    await settle();
  };

  /**
   * Open a tab by its visible name and assert it really opened. A renamed or
   * removed tab then fails here instead of capturing whatever screen was
   * already on display.
   */
  const openTab = async (name, { panel } = {}) => {
    const tab = page.getByRole('tab', { name }).first();
    await tab.waitFor({ state: 'visible', timeout: 20_000 });
    await tab.click();
    await page.getByRole('tab', { name, selected: true }).first().waitFor({ timeout: 10_000 });
    if (panel) await page.locator(panel).first().waitFor({ state: 'visible', timeout: 20_000 });
    await settle();
  };

  // Annotations are drawn inside whatever the scene captures, so they stay in
  // register with the content when the capture scrolls to it.
  const annotationHost = typeof scene.of === 'string' ? scene.of : null;
  const annotate = (shapes, opts = {}) => drawAnnotations(page, shapes, { container: annotationHost, ...opts });
  const clear = () => clearAnnotations(page);

  /** Take one screenshot of whatever the scene targets, as a buffer: of the scene's page, or of `opts.page` (a popup). */
  const capture = async (opts = {}) => {
    const { of: ofOpt, pad: padOpt, page: other, ...pwOpts } = opts;
    if (other) return other.screenshot({ animations: 'disabled', caret: 'hide', ...pwOpts });
    const of = ofOpt ?? scene.of;
    const pad = padOpt ?? scene.pad ?? 0;
    const common = { animations: 'disabled', caret: 'hide', ...pwOpts };

    if (of && !pad && !Array.isArray(of)) {
      const target = page.locator(of).first();
      await assertFitsViewport(page, target, scene.name, of);
      return target.screenshot(common);
    }
    if (of) {
      const selectors = Array.isArray(of) ? of : [of];
      const { missing, gridParent } = await page.evaluate(markRegion, {
        selectors,
        regionAttr: REGION_ATTR,
        keepAttr: KEEP_ATTR,
      });
      if (missing.length > 0) throw new Error(`capture target(s) not found: ${missing.join(', ')}`);
      // Applied as a real stylesheet rather than screenshot's `style` option so
      // the region can be measured in its captured shape before shooting it.
      const styleTag = await page.addStyleTag({ content: regionStyle(pad, { gridParent }) });
      const region = page.locator(`[${REGION_ATTR}]`);
      try {
        await assertFitsViewport(page, region, scene.name, selectors.join(' + '));
        return await region.screenshot(common);
      } finally {
        await styleTag.evaluate((node) => node.remove());
        await page.evaluate(unmarkRegion, { regionAttr: REGION_ATTR, keepAttr: KEEP_ATTR });
      }
    }
    return page.screenshot(common);
  };

  /** Store a theme preference and reload so the app boots already in it. */
  const setColorMode = async (mode) => {
    await page.evaluate(
      ([key, value]) => {
        document.cookie = `${key}=${value}; path=/; max-age=31536000; samesite=lax`;
      },
      [COLOR_MODE_COOKIE, mode],
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForHydration(page);
    await settle();
  };

  let written = 0;
  const shoot = async (label, opts = {}) => {
    const stem = sceneFile(scene).replace(/\.png$/, '');
    const name = `${stem}${label ? `-${label}` : ''}.png`;
    // A docs scene publishes only the shots its `outputs` lists; the others are report material.
    const published = scene.out !== 'docs' || !scene.outputs || scene.outputs.includes(name);
    const file = join(published ? outDir : OUT_TARGETS.screens, name);

    let image;
    if (scene.split) {
      await setColorMode('light');
      const light = await capture(opts);
      await setColorMode('dark');
      const dark = await capture(opts);
      image = await compositeSplit(light, dark);
    } else {
      image = await capture(opts);
    }

    // Resizing re-encodes anyway, so pay for the palette here: a dashboard
    // screenshot is mostly flat fills and quantizes to a third of the bytes
    // with no visible loss. Scenes that skip this keep Playwright's own bytes.
    if (scene.outputWidth) {
      image = await sharp(image)
        .resize({ width: scene.outputWidth })
        .png({ palette: true, compressionLevel: 9 })
        .toBuffer();
    }
    writeFileSync(file, image);
    written++;
    console.log(`-> ${file.replace(`${APP_DIR}/`, '').replace(`${APP_DIR}`, '')}`);
  };

  try {
    if (scene.prepare) await scene.prepare({ base, request: context.request });
    await goto(scene.route ?? '/');
    for (const selector of scene.expand ?? []) await expand(selector);
    if (scene.expandAll) await expandAll();
    if (scene.run) {
      await scene.run({ page, base, shoot, goto, settle, openTab, expand, annotate, clear });
    }
    // A declarative scene captures itself; one with `run` has already shot what
    // it wanted, unless it only set up the page for a declarative capture.
    if (!scene.run) await shoot();
    if (scene.annotate) {
      await annotate(scene.annotate);
      await shoot('annotated');
      await clear();
    }
    return written;
  } finally {
    await context.close();
  }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));

  if (flags.list) {
    listScenes();
    return;
  }
  if (flags.check) {
    if (!checkDocsImages()) process.exit(1);
    return;
  }

  const scenes = flags.route ? [adHocScene(flags)] : selectScenes(flags);
  const freezeNow = flags.freezeNow ? new Date(flags.freezeNow) : null;
  if (freezeNow && Number.isNaN(freezeNow.getTime())) {
    throw new Error(`--freeze-now needs an ISO timestamp, got "${flags.freezeNow}"`);
  }

  for (const scene of scenes) mkdirSync(outDirFor(scene, flags.out), { recursive: true });
  mkdirSync(OUT_TARGETS.screens, { recursive: true });
  const browser = await chromium.launch({
    executablePath: resolveChromium(),
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  // Each mode needs a differently-configured server, so each mode present in
  // the run gets its own; --url drives whatever is already there.
  const byMode = MODES.map((mode) => [mode, scenes.filter((s) => sceneMode(s) === mode)]).filter(
    ([, group]) => group.length > 0,
  );

  const failures = [];
  let written = 0;
  try {
    for (const [mode, group] of byMode) {
      const server = flags.url
        ? { base: flags.url, stop: () => {} }
        : mode === 'demo'
          ? await startBuiltDemo()
          : await startServer({ mode, env: SCENE_SERVER_ENV });
      try {
        for (const scene of group) {
          try {
            written += await captureScene(browser, scene, {
              base: server.base,
              outDir: outDirFor(scene, flags.out),
              freezeNow,
            });
          } catch (err) {
            failures.push(scene.name);
            console.error(`scene ${scene.name} failed: ${err.message}`);
          }
        }
      } finally {
        server.stop();
        if (!flags.url) await waitForPortFree(server.base);
      }
    }
  } finally {
    await browser.close();
  }

  if (failures.length) throw new Error(`scenes failed: ${failures.join(', ')}`);
  console.log(`All done! ${written} image(s) from ${scenes.length} scene(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

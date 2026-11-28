import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { WIRE_VERSION } from '@piwitests/core/wire-version';
import { createGlobalSetup } from '../src/public/global-setup.js';
import { PiwiDashboardReporter } from '../src/public/reporter.js';
import { getReporterVersion } from '../src/internal/support/reporter-version.js';
import { getSetupFilePath } from '../src/internal/support/setup-file.js';
import {
  fakeConfig,
  fakeResult,
  fakeSuite,
  fakeTestCase,
  jsonRes,
  startServer,
  textRes,
  type FakeServer,
} from './_helpers.js';

/**
 * What a run of this reporter sends a dashboard, each request naming the wire version: four tests (passed, failed with
 * an error, flaky after a retry, skipped), in a batch, streamed from `/start`, and streamed from the global setup's
 * `/setup` and `/begin`, as `wrapConfig` runs it. With `PIWI_RECORD_WIRE_PAYLOADS=1`, the requests are written as the
 * payloads of this wire version (`apps/application/tests/fixtures/wire/v<n>/`), which the dashboard's
 * `wire-payloads.test.ts` replays against its ingest routes: record them once per wire version, format them
 * (`npm run app:format` in `apps/application`), and never record them again.
 */

const RUN_ID = 41;
const SETUP_TOKEN = 'recorded-setup-token';
const STREAM_TOKEN = 'recorded-stream-token';
const PROJECT = 'wire-payloads';
const FIXTURES = path.resolve(__dirname, '../../../apps/application/tests/fixtures/wire', `v${WIRE_VERSION}`);

interface Recorded {
  method: string;
  path: string;
  wire: string | null;
  runToken: string | null;
  body: unknown;
}

let server: FakeServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  fs.rmSync(getSetupFilePath(PROJECT), { force: true });
  vi.restoreAllMocks();
});

/** A dashboard that takes a run in a batch or streamed, and records each request. */
async function dashboard(): Promise<{ url: string; recorded: Recorded[] }> {
  const recorded: Recorded[] = [];
  server = await startServer((req, res) => {
    const json = /application\/json/.test(String(req.headers['content-type'] ?? ''));
    recorded.push({
      method: req.method,
      path: req.url,
      wire: (req.headers['piwi-wire'] as string | undefined) ?? null,
      runToken: (req.headers['x-piwi-run-token'] as string | undefined) ?? null,
      body: json && req.body ? JSON.parse(req.body) : null,
    });
    if (req.url === '/api/test-runs/submit') jsonRes(res, 200, { runId: RUN_ID, projectId: 1 });
    else if (req.url === '/api/test-runs/start') jsonRes(res, 200, { runId: RUN_ID, streamToken: STREAM_TOKEN });
    else if (req.url === '/api/test-runs/setup') jsonRes(res, 200, { runId: RUN_ID, setupToken: SETUP_TOKEN });
    else if (req.url === `/api/test-runs/${RUN_ID}/begin`) {
      jsonRes(res, 200, { runId: RUN_ID, streamToken: STREAM_TOKEN });
    } else if (req.url === `/api/test-runs/${RUN_ID}/events` || req.url === `/api/test-runs/${RUN_ID}/finish`) {
      jsonRes(res, 200, {});
    } else textRes(res, 404, 'nope');
  });
  return { url: server.url, recorded };
}

/**
 * Runs four tests through a reporter: passed, failed, flaky after one retry, and skipped. With `globalSetup`, the
 * global setup registers the run first, as `wrapConfig` has it.
 */
async function run(url: string, streaming: boolean, globalSetup = false): Promise<void> {
  // The suite's config sits in the working directory, so a test's location reads from there.
  const configFile = path.join(process.cwd(), 'playwright.config.ts');
  const options = {
    serverUrl: url,
    projectName: PROJECT,
    uploadReport: false,
    uploadTraces: false,
    liveFileUploads: false,
    sampleAriaOnPass: false,
  };
  if (globalSetup) {
    await createGlobalSetup(options)({ reporter: [['@piwitests/reporter', {}]], configFile });
  }
  const reporter = new PiwiDashboardReporter({
    ...options,
    streaming,
    captureResources: false,
    collectScmInfo: false,
    streamingBatchDelay: 20,
    streamingBatchSize: 2,
  });
  const suite = fakeSuite();
  const file = path.join(process.cwd(), 'tests', 'checkout.spec.ts');
  const test = (id: string, title: string, line: number, retries: number) => ({
    ...fakeTestCase({ id, title, parent: suite, file, line }),
    retries,
  });
  const passes = test('t-passes', 'adds an item to the cart', 3, 0);
  const fails = test('t-fails', 'applies a coupon', 9, 0);
  const flaky = test('t-flaky', 'shows the total', 15, 1);
  const skipped = test('t-skipped', 'pays with a card', 21, 0);
  suite.allTests = () => [passes, fails, flaky, skipped];
  const error = {
    message: 'Error: expect(received).toBe(expected)\n\nExpected: "10%"\nReceived: "0%"',
    stack: `Error: expect(received).toBe(expected)\n    at ${file}:11:30`,
    location: { file, line: 11, column: 30 },
  };

  reporter.onBegin(fakeConfig({ configFile }), suite);
  const end = (testCase: unknown, result: Record<string, unknown>) => {
    const full = { ...fakeResult(result as never), errors: result.error ? [result.error] : [] };
    reporter.onTestBegin(testCase as never, full);
    reporter.onTestEnd(testCase as never, full);
  };
  end(passes, { status: 'passed', duration: 120 });
  end(fails, { status: 'failed', duration: 340, error });
  end(flaky, { status: 'failed', duration: 210, error, retry: 0 });
  end(flaky, { status: 'passed', duration: 190, retry: 1 });
  end(skipped, { status: 'skipped', duration: 0 });
  await reporter.onEnd({ status: 'failed' } as never);
}

/** Fields that name the machine that recorded the payloads, each written as a value that names none. */
const NEUTRAL: Record<string, unknown> = {
  hostname: 'runner',
  cpuModel: 'Example CPU',
  memoryBytes: 8_589_934_592,
  os: 'linux',
  instanceId: '0123456789abcdef',
  piwiRunRef: 'local-recorded',
};

/** The requests that carry a run, with the run's id and tokens as placeholders and the machine named by nothing. */
function payloads(recorded: Recorded[]): Array<Omit<Recorded, 'wire'>> {
  const text = JSON.stringify(
    recorded
      .filter((request) => request.method === 'POST' && request.path.startsWith('/api/test-runs/'))
      .map(({ wire: _wire, ...request }) => request),
  );
  return JSON.parse(
    text
      .replaceAll(`/api/test-runs/${RUN_ID}/`, '/api/test-runs/{{runId}}/')
      .replaceAll(SETUP_TOKEN, '{{setupToken}}')
      .replaceAll(STREAM_TOKEN, '{{streamToken}}')
      .replaceAll(JSON.stringify(process.cwd()).slice(1, -1), '/repo'),
    (key, value: unknown) =>
      key in NEUTRAL && (typeof value === 'string' || typeof value === 'number') ? NEUTRAL[key] : value,
  ) as Array<Omit<Recorded, 'wire'>>;
}

function write(name: string, requests: Array<Omit<Recorded, 'wire'>>): void {
  if (process.env.PIWI_RECORD_WIRE_PAYLOADS !== '1') return;
  fs.mkdirSync(FIXTURES, { recursive: true });
  const fixture = { wireVersion: WIRE_VERSION, reporterVersion: getReporterVersion(), requests };
  fs.writeFileSync(path.join(FIXTURES, `${name}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
}

/** The error text each failed attempt carries. */
function failedErrors(requests: Array<Omit<Recorded, 'wire'>>): unknown[] {
  return requests
    .flatMap((request) => (request.body as { testCases?: Array<{ status: string; error?: unknown }> }).testCases ?? [])
    .filter((testCase) => testCase.status === 'failed')
    .map((testCase) => testCase.error);
}

describe('what a run sends a dashboard', () => {
  it('in a batch: one submit holding each attempt of the four tests, naming the wire version', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dash = await dashboard();
    await run(dash.url, false);
    expect(dash.recorded.every((request) => request.wire === String(WIRE_VERSION))).toBe(true);
    const sent = payloads(dash.recorded);
    expect(sent.map((request) => request.path)).toEqual(['/api/test-runs/submit']);
    const { testCases } = sent[0]!.body as { testCases: Array<{ title: string; location: string }> };
    // Each attempt is an entry of its own: the flaky test's two included.
    expect(testCases.map((testCase) => testCase.title).sort()).toEqual([
      'adds an item to the cart',
      'applies a coupon',
      'pays with a card',
      'shows the total',
      'shows the total',
    ]);
    expect(testCases[0]!.location).toMatch(/^tests\/checkout\.spec\.ts:\d+:\d+$/);
    expect(failedErrors(sent).every((error) => typeof error === 'string' && error.includes('toBe(expected)'))).toBe(
      true,
    );
    write('batch', sent);
  });

  it('streamed from /start: the tests in events, then a finish, each naming the wire version', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dash = await dashboard();
    await run(dash.url, true);
    expect(dash.recorded.every((request) => request.wire === String(WIRE_VERSION))).toBe(true);
    const sent = payloads(dash.recorded);
    const paths = sent.map((request) => request.path);
    expect(paths[0]).toBe('/api/test-runs/start');
    expect(paths[paths.length - 1]).toBe('/api/test-runs/{{runId}}/finish');
    expect(paths.filter((p) => p === '/api/test-runs/{{runId}}/events').length).toBeGreaterThan(0);
    expect(failedErrors(sent).length).toBeGreaterThan(0);
    write('stream', sent);
  });

  it('streamed from the global setup: /setup, /begin, the events, then a finish', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dash = await dashboard();
    await run(dash.url, true, true);
    expect(dash.recorded.every((request) => request.wire === String(WIRE_VERSION))).toBe(true);
    const sent = payloads(dash.recorded);
    const paths = sent.map((request) => request.path);
    expect(paths.slice(0, 2)).toEqual(['/api/test-runs/setup', '/api/test-runs/{{runId}}/begin']);
    expect(paths[paths.length - 1]).toBe('/api/test-runs/{{runId}}/finish');
    write('setup', sent);
  });
});

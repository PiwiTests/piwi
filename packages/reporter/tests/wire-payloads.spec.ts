import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { WIRE_VERSION } from '@piwitests/core/wire-version';
import { PiwiDashboardReporter } from '../src/public/reporter.js';
import { getReporterVersion } from '../src/internal/support/reporter-version.js';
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
 * What a run of this reporter sends a dashboard, in a batch and streamed: four tests (passed, failed, flaky after a
 * retry, skipped), each request naming the wire version. With `PIWI_RECORD_WIRE_PAYLOADS=1`, the requests are written
 * as the payloads of this wire version (`apps/application/tests/fixtures/wire/v<n>/`), which the dashboard's
 * `wire-payloads.test.ts` replays against its ingest routes: record them once per wire version, format them
 * (`npm run app:format` in `apps/application`), and never record them again.
 */

const RUN_ID = 41;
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
    else if (req.url === `/api/test-runs/${RUN_ID}/events` || req.url === `/api/test-runs/${RUN_ID}/finish`) {
      jsonRes(res, 200, {});
    } else textRes(res, 404, 'nope');
  });
  return { url: server.url, recorded };
}

/** Runs four tests through a reporter: passed, failed, flaky after one retry, and skipped. */
async function run(url: string, streaming: boolean): Promise<void> {
  const reporter = new PiwiDashboardReporter({
    serverUrl: url,
    projectName: PROJECT,
    streaming,
    uploadReport: false,
    uploadTraces: false,
    liveFileUploads: false,
    captureResources: false,
    collectScmInfo: false,
    streamingBatchDelay: 20,
    streamingBatchSize: 2,
  });
  const suite = fakeSuite();
  const test = (id: string, title: string, line: number, retries: number) => ({
    ...fakeTestCase({ id, title, parent: suite, file: '/repo/tests/checkout.spec.ts', line }),
    retries,
  });
  const passes = test('t-passes', 'adds an item to the cart', 3, 0);
  const fails = test('t-fails', 'applies a coupon', 9, 0);
  const flaky = test('t-flaky', 'shows the total', 15, 1);
  const skipped = test('t-skipped', 'pays with a card', 21, 0);
  suite.allTests = () => [passes, fails, flaky, skipped];
  const error = {
    message: 'Error: expect(received).toBe(expected)\n\nExpected: "10%"\nReceived: "0%"',
    stack: 'Error: expect(received).toBe(expected)\n    at /repo/tests/checkout.spec.ts:11:30',
  };

  reporter.onBegin(fakeConfig(), suite);
  const end = (testCase: unknown, result: Record<string, unknown>) => {
    const full = fakeResult(result as never);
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

/** The requests that carry a run, with the run's id and stream token as placeholders. */
function payloads(recorded: Recorded[]): Array<Omit<Recorded, 'wire'>> {
  const text = JSON.stringify(
    recorded
      .filter((request) => request.method === 'POST' && request.path.startsWith('/api/test-runs/'))
      .map(({ wire: _wire, ...request }) => request),
  );
  // What names the machine that recorded them is replaced, so the payloads name none.
  const neutral: Record<string, string> = { hostname: 'runner', cpuModel: 'Example CPU' };
  return JSON.parse(
    text
      .replaceAll(`/api/test-runs/${RUN_ID}/`, '/api/test-runs/{{runId}}/')
      .replaceAll(STREAM_TOKEN, '{{streamToken}}')
      .replaceAll(JSON.stringify(process.cwd()).slice(1, -1), '/repo'),
    (key, value: unknown) => (key in neutral && typeof value === 'string' ? neutral[key] : value),
  ) as Array<Omit<Recorded, 'wire'>>;
}

function write(name: string, requests: Array<Omit<Recorded, 'wire'>>): void {
  if (process.env.PIWI_RECORD_WIRE_PAYLOADS !== '1') return;
  fs.mkdirSync(FIXTURES, { recursive: true });
  const fixture = { wireVersion: WIRE_VERSION, reporterVersion: getReporterVersion(), requests };
  fs.writeFileSync(path.join(FIXTURES, `${name}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
}

describe('what a run sends a dashboard', () => {
  it('in a batch: one submit holding each attempt of the four tests, naming the wire version', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dash = await dashboard();
    await run(dash.url, false);
    expect(dash.recorded.every((request) => request.wire === String(WIRE_VERSION))).toBe(true);
    const sent = payloads(dash.recorded);
    expect(sent.map((request) => request.path)).toEqual(['/api/test-runs/submit']);
    const { testCases } = sent[0]!.body as { testCases: Array<{ title: string }> };
    // Each attempt is an entry of its own: the flaky test's two included.
    expect(testCases.map((testCase) => testCase.title).sort()).toEqual([
      'adds an item to the cart',
      'applies a coupon',
      'pays with a card',
      'shows the total',
      'shows the total',
    ]);
    write('batch', sent);
  });

  it('streamed: a start, the tests in events, then a finish, each naming the wire version', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dash = await dashboard();
    await run(dash.url, true);
    expect(dash.recorded.every((request) => request.wire === String(WIRE_VERSION))).toBe(true);
    const sent = payloads(dash.recorded);
    const paths = sent.map((request) => request.path);
    expect(paths[0]).toBe('/api/test-runs/start');
    expect(paths[paths.length - 1]).toBe('/api/test-runs/{{runId}}/finish');
    expect(paths.filter((p) => p === '/api/test-runs/{{runId}}/events').length).toBeGreaterThan(0);
    write('stream', sent);
  });
});

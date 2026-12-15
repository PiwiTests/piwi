import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatRecordChannel } from '@piwitests/core/ide-recorder';
import { parseRunToHub, runChannelReader, type HubToRun, type RunToHub } from '@piwitests/core/run-channel';
import { startServer, type FakeServer, withoutCi } from './_helpers.js';

/**
 * `piwi.waitForPerson`, in real Playwright runs through the built package. A fake service on the socket the run names
 * says it shows a wait for a person (`person`): one test waits until the service says Done, one until its `until`
 * shows past the test's own timeout, which the wait holds, one past its own timeout, which fails it, and one the test
 * never awaits ends with the test, the next test's wait going on as usual; each wait is a
 * step named by its text, said to the service with its credentials hidden, and counted as time stood stopped. Under CI
 * the same call fails at once with its text.
 */

const pkgRoot = path.join(import.meta.dirname, '..');
const dist = path.join(pkgRoot, 'dist', 'index.js');
const project = path.join(pkgRoot, 'tests', `.run-person-${process.pid}`);
const REF = 'ed-9e450a11';
const TOKEN = 'run-person-token-0123456789';
const requireHere = createRequire(import.meta.url);
/** How long the service waits before it says Done. */
const DONE_AFTER_MS = 1500;

/** A page that shows `Signed in` 4 s after it loads: longer than the test's own timeout. */
const PAGE = `<!doctype html><meta charset="utf-8"><h1>Waiting</h1>
<script>setTimeout(() => { document.querySelector('h1').textContent = 'Signed in'; }, 4000);</script>`;

const SPEC = (base: string) => `const { test, expect } = require('../fixture.cjs');
test('done', async ({ piwi }) => {
  await piwi.waitForPerson('Approve the login on the phone');
});
test('until', async ({ page, piwi }) => {
  await page.goto('${base}/');
  await piwi.waitForPerson('Type the code sent to the phone', { until: page.getByText('Signed in') });
  await expect(page.locator('h1')).toHaveText('Signed in');
});
test('forgotten', async ({ piwi }) => {
  void piwi.waitForPerson('Forgotten wait').catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 300));
});
test('late', async ({ piwi }) => {
  await piwi.waitForPerson('Paste Bearer abcdefghijklmnop1234 in the field', { timeout: 1000 });
});
`;

const RESULTS_REPORTER = `const fs = require('node:fs');
module.exports = class {
  constructor(options) { this.file = options.outputFile; this.tests = []; }
  onTestEnd(test, result) {
    this.tests.push({
      title: test.title,
      status: result.status,
      error: result.error ? result.error.message : null,
      steps: result.steps.map((step) => step.title),
    });
  }
  onEnd() { fs.writeFileSync(this.file, JSON.stringify(this.tests)); }
};
`;

interface Result {
  title: string;
  status: string;
  error: string | null;
  steps: string[];
}

let server: FakeServer;
let hub: net.Server;
let folder = '';
let socketPath = '';
const heard: RunToHub[] = [];
let tests: Result[] = [];
let output = '';
let ciTests: Result[] = [];
let ciOutput = '';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  fs.writeFileSync(path.join(project, file), text);
}

/** Runs the suite with `env` on top of the process's, the tests `grep` matches; the results and the output. */
async function run(env: NodeJS.ProcessEnv, grep?: string): Promise<{ tests: Result[]; output: string }> {
  const results = path.join(project, 'results.json');
  fs.rmSync(results, { force: true });
  const output = await new Promise<string>((resolve) => {
    execFile(
      process.execPath,
      [requireHere.resolve('@playwright/test/cli'), 'test', ...(grep ? ['-g', grep] : [])],
      { cwd: project, env, timeout: 90_000 },
      (_error, stdout, stderr) => resolve(`${stdout}\n${stderr}`),
    );
  });
  return { tests: fs.existsSync(results) ? JSON.parse(fs.readFileSync(results, 'utf8')) : [], output };
}

beforeAll(async () => {
  if (!fs.existsSync(dist)) throw new Error(`${dist} is missing: run \`npm run reporter:build\` before this spec`);
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-run-person-'));
  socketPath = path.join(folder, 'channel.sock');
  hub = net.createServer((connection) => {
    connection.on('error', () => connection.destroy());
    const send = (message: HubToRun) => connection.write(`${JSON.stringify(message)}\n`);
    connection.on(
      'data',
      runChannelReader(
        (line) => {
          const message = parseRunToHub(line);
          if (!message) return;
          heard.push(message);
          if (message.type === 'run-attach') send({ type: 'person' });
          // Done for the first test's wait alone, a moment after it began.
          if (message.type === 'person' && message.text?.startsWith('Approve')) {
            const { testId } = message;
            void sleep(DONE_AFTER_MS).then(() => send({ type: 'person-done', testId }));
          }
        },
        () => undefined,
        () => connection.destroy(),
      ),
    );
  });
  await new Promise<void>((resolve) => hub.listen(socketPath, resolve));
  server = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  });
  write('tests/person.spec.cjs', SPEC(server.url));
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
  timeout: 3000,
  workers: 1,
  reporter: [['./results-reporter.cjs', { outputFile: 'results.json' }]],
  use: { headless: true },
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
  ({ tests, output } = await run(env));
  ({ tests: ciTests, output: ciOutput } = await run({ ...env, CI: '1' }, 'done'));
}, 180_000);

afterAll(async () => {
  fs.rmSync(project, { recursive: true, force: true });
  await new Promise<void>((resolve) => hub?.close(() => resolve()));
  if (folder) fs.rmSync(folder, { recursive: true, force: true });
  await server?.close();
});

describe('piwi.waitForPerson', () => {
  it('waits until the person says Done, or its until shows, past the test timeout, and fails past its own', () => {
    expect(
      tests.map((t) => [t.title, t.status]),
      output,
    ).toEqual([
      ['done', 'passed'],
      ['until', 'passed'],
      ['forgotten', 'passed'],
      ['late', 'failed'],
    ]);
    expect(tests[3]?.error).toContain(
      'Nobody ended the wait for a person within 1 s: Paste Bearer abcdefghijklmnop1234 in the field',
    );
  });

  it('is a step of the test, named by its text', () => {
    expect(tests[0]?.steps).toContain('Wait for a person: Approve the login on the phone');
    expect(tests[1]?.steps).toContain('Wait for a person: Type the code sent to the phone');
  });

  it('tells the service what the person is asked, credentials hidden, and when the wait ends', () => {
    const persons = heard.filter((m): m is Extract<RunToHub, { type: 'person' }> => m.type === 'person');
    expect(persons.map((m) => m.text)).toEqual([
      'Approve the login on the phone',
      null,
      'Type the code sent to the phone',
      null,
      'Forgotten wait',
      null,
      'Paste <hidden> in the field',
      null,
    ]);
  });

  it('counts the wait as time the test stood stopped', () => {
    const ends = heard.filter((m): m is Extract<RunToHub, { type: 'test-end' }> => m.type === 'test-end');
    expect(ends[0]?.pausedMs).toBeGreaterThanOrEqual(DONE_AFTER_MS - 100);
    expect(ends[1]?.pausedMs).toBeGreaterThanOrEqual(2500);
  });

  it('fails at once with its text under CI', () => {
    expect(
      ciTests.map((t) => [t.title, t.status]),
      ciOutput,
    ).toEqual([['done', 'failed']]);
    expect(ciTests[0]?.error).toContain(
      'The test waits for a person, and nobody can help it in CI: Approve the login on the phone',
    );
  });
});

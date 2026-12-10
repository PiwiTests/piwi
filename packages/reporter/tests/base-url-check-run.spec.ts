import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLAYWRIGHT_VERSION, jsonRes, playwrightAtLeast, startServer, withoutCi, type FakeServer } from './_helpers.js';

/**
 * Real Playwright runs through the built package with `checkBaseUrl`, on the projects of a setup project, its teardown,
 * a project that depends on the setup and one that does not. The global setup probes no project the command line's file
 * filters leave with no test file, nor what only such a project needs: a run of `tests/api/` passes with the e2e
 * project's app down, on every Playwright, unless a global setup of the user's runs after the check, which may write
 * a test file the filter matches. Where Playwright calls `preprocess` (1.62 and later), the global setup checks
 * the top-level projects alone and the reporter the dependency and teardown projects of the projects that hold a test;
 * below 1.62, the global setup checks them all. A run either stage stops runs no test and shows on the dashboard as a
 * failed run with the check's message, as any run that stops before its tests does; a run with no test to run reports
 * as usual. A project with a `webServer` of its own (1.66 and later) is checked by the reporter alone, once Playwright
 * has started its server.
 */

const pkgRoot = path.join(import.meta.dirname, '..');
const dist = path.join(pkgRoot, 'dist', 'index.js');
// Inside the package, so the suite resolves the same @playwright/test as the built reporter.
const project = path.join(pkgRoot, 'tests', `.base-url-check-run-${process.pid}`);

let server: FakeServer;
/**
 * Base URLs nothing listens on: the teardown project's unless `ADMIN_UP` is set, the api project's when `API_DOWN` is,
 * and the e2e project's when `E2E_DOWN` is.
 */
let adminUrl = '';
let apiDownUrl = '';
let e2eDownUrl = '';
/** The base URL of the `local` project (`OWN_SERVER`), served by its own `webServer` once Playwright starts it. */
let localUrl = '';

async function closedPortUrl(): Promise<string> {
  const listener = net.createServer();
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address() as net.AddressInfo;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return `http://127.0.0.1:${port}/`;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  fs.writeFileSync(path.join(project, file), text);
}

let runCount = 0;

/** Run the suite with `args`: its exit code and output. */
async function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number; output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('PIWI_')) delete env[key];
  withoutCi(env);
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        createRequire(import.meta.url).resolve('@playwright/test/cli'),
        'test',
        '--output',
        `test-results-${++runCount}`,
        ...args,
      ],
      { cwd: project, env: { ...env, ...extraEnv }, timeout: 120_000 },
      (error, stdout, stderr) =>
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, output: `${stdout}\n${stderr}` }),
    );
  });
}

/** The requests since `from` that register, begin, start, finish or send a run, by route. */
function runRequests(from: number): Record<string, number> {
  const counts: Record<string, number> = { setup: 0, begin: 0, start: 0, finish: 0, submit: 0, upload: 0 };
  for (const req of server.requests.slice(from)) {
    const route = /^\/api\/test-runs\/(?:\d+\/)?(setup|begin|start|finish|submit|upload)(?:[/?]|$)/.exec(req.url)?.[1];
    if (route) counts[route]!++;
  }
  return counts;
}

/** The run errors the run that ended since `from` reported, each message's first line. */
function reportedErrors(from: number): string[] {
  const finish = server.requests.slice(from).find((req) => /^\/api\/test-runs\/\d+\/finish/.test(req.url));
  const errors = finish
    ? ((JSON.parse(finish.body) as { runErrors?: Array<{ message: string }> }).runErrors ?? [])
    : [];
  return errors.map((error) => error.message.split('\n')[0]!);
}

const STOPPED = '[Piwi Dashboard] The app under test did not answer, so no test ran:';

describe(`the base URL check of a real run (${PLAYWRIGHT_VERSION})`, () => {
  beforeAll(async () => {
    if (!fs.existsSync(dist)) throw new Error(`${dist} is missing: run \`npm run reporter:build\` before this spec`);
    adminUrl = await closedPortUrl();
    apiDownUrl = await closedPortUrl();
    e2eDownUrl = await closedPortUrl();
    localUrl = await closedPortUrl();
    server = await startServer((req, res) => {
      if (req.url === '/api/test-runs/setup') return jsonRes(res, 200, { runId: 1, setupToken: 't' });
      if (req.url === '/api/test-runs/1/begin') return jsonRes(res, 200, { runId: 1, streamToken: 's' });
      if (req.url === '/api/test-runs/start') return jsonRes(res, 200, { runId: 2, streamToken: 's' });
      if (req.url.startsWith('/api/')) return jsonRes(res, 200, { runId: 3 });
      // The app under test of the projects whose base URL answers.
      return jsonRes(res, 404, {});
    });
    const up = JSON.stringify(`${server.url}/`);
    write('tests/setup/seed.setup.ts', `import { test } from '@playwright/test';\ntest('seeds', () => {});\n`);
    write('tests/setup/clean.teardown.ts', `import { test } from '@playwright/test';\ntest('cleans', () => {});\n`);
    write('tests/e2e/shop.spec.ts', `import { test } from '@playwright/test';\ntest('buys', () => {});\n`);
    write('tests/api/orders.spec.ts', `import { test } from '@playwright/test';\ntest('lists orders', () => {});\n`);
    write('tests/local/home.spec.ts', `import { test } from '@playwright/test';\ntest('opens home', () => {});\n`);
    write(
      'serve.cjs',
      `require('node:http').createServer((req, res) => res.end('ok')).listen(Number(process.argv[2]), '127.0.0.1');\n`,
    );
    // A global setup of the user's that writes a test the filter `tests/api/` matches into the e2e project.
    write(
      'late-spec.setup.cjs',
      `const fs = require('node:fs');
module.exports = () => {
  fs.mkdirSync('tests/e2e/tests/api', { recursive: true });
  fs.writeFileSync('tests/e2e/tests/api/late.spec.ts', "import { test } from '@playwright/test';\\ntest('arrives late', () => {});\\n");
};
`,
    );
    write(
      'playwright.config.cjs',
      `const { defineConfig } = require('@playwright/test');
const { wrapConfig } = require(${JSON.stringify(dist)});
module.exports = wrapConfig(
  defineConfig({
    workers: 1,
    reporter: 'list',
    globalSetup: process.env.LATE_SPEC ? './late-spec.setup.cjs' : undefined,
    projects: [
      { name: 'setup', testMatch: /seed\\.setup\\.ts/, teardown: 'cleanup', use: { baseURL: ${up} } },
      { name: 'cleanup', testMatch: /clean\\.teardown\\.ts/, default: false, use: { baseURL: process.env.ADMIN_UP ? ${up} : ${JSON.stringify(adminUrl)} } },
      { name: 'e2e', testDir: './tests/e2e', dependencies: ['setup'], use: { baseURL: process.env.E2E_DOWN ? ${JSON.stringify(e2eDownUrl)} : ${up} } },
      { name: 'api', testDir: './tests/api', use: { baseURL: process.env.API_DOWN ? ${JSON.stringify(apiDownUrl)} : ${up} } },
      ...(process.env.OWN_SERVER
        ? [{ name: 'local', testDir: './tests/local', webServer: { command: 'node serve.cjs ${new URL(localUrl).port}', url: ${JSON.stringify(localUrl)} }, use: { baseURL: ${JSON.stringify(localUrl)} } }]
        : []),
    ],
  }),
  {
    serverUrl: ${JSON.stringify(server.url)},
    apiKey: 'pd_test',
    projectName: 'base-url-run',
    checkBaseUrl: true,
    uploadTraces: false,
    uploadReport: false,
    captureResources: false,
    collectEnvironmentInfo: false,
    uploadManifest: false,
    sampleAriaOnPass: false,
  },
);
`,
    );
  }, 30_000);

  afterAll(async () => {
    await server?.close();
    fs.rmSync(project, { recursive: true, force: true });
  });

  it.skipIf(!playwrightAtLeast('1.62.0'))(
    'probes no project the run does not run: a run of tests/api/ passes with the teardown’s app down',
    async () => {
      const from = server.requests.length;
      const { code, output } = await run(['tests/api/']);
      expect(output).not.toContain('did not answer');
      expect(output).toContain('1 passed');
      expect(code, output).toBe(0);
      expect(runRequests(from)).toMatchObject({ setup: 1, begin: 1, start: 0, finish: 1, submit: 0, upload: 0 });
    },
    120_000,
  );

  it('probes no project the file filters leave with no test file: a run of tests/api/ passes with the e2e app down', async () => {
    const from = server.requests.length;
    const { code, output } = await run(['tests/api/'], { E2E_DOWN: '1' });
    expect(output).not.toContain('did not answer');
    expect(output).toContain('1 passed');
    expect(code, output).toBe(0);
    expect(runRequests(from)).toMatchObject({ setup: 1, begin: 1, finish: 1 });
    // A filter is a regular expression Playwright matches against each file's path: `shop` runs the e2e project.
    const stopped = await run(['shop'], { E2E_DOWN: '1', ADMIN_UP: '1' });
    expect(stopped.output).toContain(STOPPED);
    expect(stopped.output).toContain(`${e2eDownUrl} (e2e): connect ECONNREFUSED`);
    expect(stopped.code).toBe(1);
  }, 120_000);

  it('rules out no project where another global setup runs after its check, which may write a test file', async () => {
    const from = server.requests.length;
    try {
      const { code, output } = await run(['tests/api/'], { E2E_DOWN: '1', ADMIN_UP: '1', LATE_SPEC: '1' });
      expect(output).toContain(STOPPED);
      expect(output).toContain(`${e2eDownUrl} (e2e): connect ECONNREFUSED`);
      expect(code).toBe(1);
      // The global setup stopped it, before registering it.
      expect(runRequests(from)).toMatchObject({ setup: 0, start: 1, finish: 1 });
    } finally {
      fs.rmSync(path.join(project, 'tests', 'e2e', 'tests'), { recursive: true, force: true });
    }
  }, 120_000);

  it.skipIf(playwrightAtLeast('1.62.0'))(
    'checks the teardown of a selected project in the global setup where Playwright calls no preprocess',
    async () => {
      const from = server.requests.length;
      const { code, output } = await run(['tests/e2e/']);
      expect(output).toContain(STOPPED);
      expect(output).toContain(`${adminUrl} (cleanup): connect ECONNREFUSED`);
      expect(code).toBe(1);
      expect(runRequests(from)).toMatchObject({ setup: 0, start: 1, finish: 1 });
    },
    120_000,
  );

  it('reports a run with no test to run: an empty shard, and a run that passes with none', async () => {
    for (const args of [
      ['tests/api/', '--shard=2/2'],
      ['--grep', 'no such test', '--pass-with-no-tests'],
    ]) {
      const from = server.requests.length;
      const { code, output } = await run(args, { ADMIN_UP: '1' });
      expect(code, output).toBe(0);
      expect(runRequests(from), args.join(' ')).toMatchObject({ setup: 1, begin: 1, finish: 1 });
    }
  }, 120_000);

  it.skipIf(!playwrightAtLeast('1.66.0'))(
    'checks a project with a web server of its own once Playwright has started it',
    async () => {
      const from = server.requests.length;
      const { code, output } = await run(['--project=local'], { OWN_SERVER: '1' });
      expect(output).not.toContain('did not answer');
      expect(output).toContain('1 passed');
      expect(code, output).toBe(0);
      expect(runRequests(from)).toMatchObject({ setup: 1, begin: 1, start: 0, finish: 1, submit: 0, upload: 0 });
    },
    120_000,
  );

  it('stops a run whose top-level project’s app is down in the global setup, before registering it', async () => {
    const from = server.requests.length;
    const { code, output } = await run(['tests/api/'], { API_DOWN: '1' });
    expect(output).toContain(STOPPED);
    expect(output).toContain(`${apiDownUrl} (api): connect ECONNREFUSED`);
    expect(output).not.toMatch(/\d+ passed/);
    expect(code).toBe(1);
    // The run shows on the dashboard as a failed run, with the check's message.
    expect(runRequests(from)).toEqual({ setup: 0, begin: 0, start: 1, finish: 1, submit: 0, upload: 0 });
    expect(reportedErrors(from)).toContain(`Error: ${STOPPED}`);
  }, 120_000);

  it.skipIf(!playwrightAtLeast('1.62.0'))(
    'stops a run whose dependency’s teardown has its app down in preprocess',
    async () => {
      const from = server.requests.length;
      const { code, output } = await run(['tests/e2e/']);
      expect(output).toContain(STOPPED);
      expect(output).toContain(`${adminUrl} (cleanup): connect ECONNREFUSED`);
      expect(output).not.toContain(`${server.url}/ (`);
      expect(output).not.toMatch(/\d+ passed/);
      expect(code).toBe(1);
      // The run the global setup registered before the second stage shows as a failed run, with the check's message.
      expect(runRequests(from)).toEqual({ setup: 1, begin: 1, start: 0, finish: 1, submit: 0, upload: 0 });
      expect(reportedErrors(from)).toContain(`Error: ${STOPPED}`);
    },
    120_000,
  );
});

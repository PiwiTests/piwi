import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLAYWRIGHT_VERSION, jsonRes, playwrightAtLeast, startServer, withoutCi, type FakeServer } from './_helpers.js';

/**
 * Real Playwright runs through the built package with `checkBaseUrl` (Playwright 1.62 and later, where the reporter's
 * `preprocess` checks): only the projects the run runs are checked, so a run of `tests/api/` never probes the base URL
 * of a setup project, its teardown or the project that depends on it; a base URL of a project the run runs that does
 * not answer stops the run before any test, and the run is registered only once the check passed.
 */

const pkgRoot = path.join(import.meta.dirname, '..');
const dist = path.join(pkgRoot, 'dist', 'index.js');
// Inside the package, so the suite resolves the same @playwright/test as the built reporter.
const project = path.join(pkgRoot, 'tests', `.base-url-check-run-${process.pid}`);

let server: FakeServer;
/** Base URLs nothing listens on. */
let adminUrl = '';
let shopUrl = '';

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
async function run(args: string[]): Promise<{ code: number; output: string }> {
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
      { cwd: project, env, timeout: 120_000 },
      (error, stdout, stderr) =>
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, output: `${stdout}\n${stderr}` }),
    );
  });
}

function registrations(from: number): number {
  return server.requests.slice(from).filter((req) => req.url === '/api/test-runs/setup').length;
}

describe.skipIf(!playwrightAtLeast('1.62.0'))(`the base URL check of a real run (${PLAYWRIGHT_VERSION})`, () => {
  beforeAll(async () => {
    if (!fs.existsSync(dist)) throw new Error(`${dist} is missing: run \`npm run reporter:build\` before this spec`);
    adminUrl = await closedPortUrl();
    shopUrl = await closedPortUrl();
    server = await startServer((req, res) => {
      if (req.url === '/api/test-runs/setup') return jsonRes(res, 200, { runId: 1, setupToken: 't' });
      if (req.url === '/api/test-runs/1/begin') return jsonRes(res, 200, { runId: 1, streamToken: 's' });
      if (req.url.startsWith('/api/')) return jsonRes(res, 200, {});
      // The app under test of the projects whose base URL answers.
      return jsonRes(res, 404, {});
    });
    write('tests/setup/seed.setup.ts', `import { test } from '@playwright/test';\ntest('seeds', () => {});\n`);
    write('tests/setup/clean.teardown.ts', `import { test } from '@playwright/test';\ntest('cleans', () => {});\n`);
    write('tests/e2e/shop.spec.ts', `import { test } from '@playwright/test';\ntest('buys', () => {});\n`);
    write('tests/api/orders.spec.ts', `import { test } from '@playwright/test';\ntest('lists orders', () => {});\n`);
    write(
      'playwright.config.cjs',
      `const { defineConfig } = require('@playwright/test');
const { wrapConfig } = require(${JSON.stringify(dist)});
module.exports = wrapConfig(
  defineConfig({
    workers: 1,
    reporter: 'list',
    projects: [
      { name: 'setup', testMatch: /seed\\.setup\\.ts/, teardown: 'cleanup', use: { baseURL: ${JSON.stringify(server.url + '/')} } },
      { name: 'cleanup', testMatch: /clean\\.teardown\\.ts/, default: false, use: { baseURL: ${JSON.stringify(adminUrl)} } },
      { name: 'e2e', testDir: './tests/e2e', dependencies: ['setup'], use: { baseURL: ${JSON.stringify(shopUrl)} } },
      { name: 'api', testDir: './tests/api', use: { baseURL: ${JSON.stringify(server.url + '/')} } },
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

  it('checks only the projects that hold a test after the filters, then registers the run', async () => {
    const from = server.requests.length;
    const { code, output } = await run(['tests/api/']);
    expect(output).not.toContain('did not answer');
    expect(output).toContain('lists orders');
    expect(output).toContain('1 passed');
    expect(code, output).toBe(0);
    expect(registrations(from)).toBe(1);
  }, 120_000);

  it('stops a run whose projects use a base URL that does not answer, before any test and any registration', async () => {
    const from = server.requests.length;
    const { code, output } = await run([]);
    expect(output).toContain('[Piwi Dashboard] The app under test did not answer, so no test ran:');
    expect(output).toContain(`${adminUrl} (cleanup): connect ECONNREFUSED`);
    expect(output).toContain(`${shopUrl} (e2e): connect ECONNREFUSED`);
    expect(output).not.toContain(`${server.url}/ (`);
    expect(output).not.toMatch(/\d+ passed/);
    expect(code).toBe(1);
    expect(registrations(from)).toBe(0);
  }, 120_000);
});

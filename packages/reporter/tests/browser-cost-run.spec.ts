import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserServer, BrowserType } from '@playwright/test';
import { formatRecordChannel, lineReader } from '@piwitests/core/ide-recorder';
import { parseRunToHub, type RunToHub } from '@piwitests/core/run-channel';
import { withoutCi } from './_helpers.js';

/**
 * A worker whose Chromium is a browser server on this machine (`connectOptions` to a loopback address) tells its run's
 * hub what that browser's processes cost, once a second (`browser-cost`), in a real Playwright run through the built
 * package; a worker that launches its own Chromium, which the run's process tree counts, tells none. A fake editor
 * service on the socket the run names hears each worker's connection apart.
 */

const pkgRoot = path.join(import.meta.dirname, '..');
const dist = path.join(pkgRoot, 'dist', 'index.js');
const project = path.join(pkgRoot, 'tests', `.browser-cost-${process.pid}`);
const REF = 'ed-b0c0b0c0';
const TOKEN = 'browser-cost-token-0123456789';
const requireHere = createRequire(import.meta.url);

/** A test that keeps its page's main thread busy for a while, so the browser's processes use CPU. */
const SPEC = `const { test, expect } = require('@playwright/test');
test('busy', async ({ page }) => {
  await page.goto('data:text/html,<p>Busy</p>');
  await page.evaluate(() => { const end = Date.now() + 3000; while (Date.now() < end) Math.sqrt(Math.random()); });
  expect(await page.evaluate(() => typeof window.__piwiProbeElement)).toBe('function');
});
`;

let hub: net.Server;
let browserServer: BrowserServer;
let folder = '';
let output = '';
let server = '';
/** What each worker connection said, in order. */
const connections: RunToHub[][] = [];

beforeAll(async () => {
  if (!fs.existsSync(dist)) throw new Error(`${dist} is missing: run \`npm run reporter:build\` before this spec`);
  const { chromium } = requireHere('@playwright/test') as { chromium: BrowserType };
  browserServer = await chromium.launchServer();
  const endpoint = new URL(browserServer.wsEndpoint());
  server = `${endpoint.hostname}:${endpoint.port}`;
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-browser-cost-'));
  const socketPath = path.join(folder, 'channel.sock');
  hub = net.createServer((connection) => {
    const heard: RunToHub[] = [];
    connections.push(heard);
    connection.setEncoding('utf8');
    connection.on('error', () => connection.destroy());
    connection.on(
      'data',
      lineReader(
        (line) => {
          const message = parseRunToHub(line);
          if (message) heard.push(message);
        },
        () => connection.destroy(),
      ),
    );
  });
  await new Promise<void>((resolve) => hub.listen(socketPath, resolve));
  fs.mkdirSync(path.join(project, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(project, 'tests', 'busy.spec.cjs'), SPEC);
  fs.writeFileSync(
    path.join(project, 'playwright.config.cjs'),
    `const { defineConfig } = require('@playwright/test');
const { wrapConfig } = require(${JSON.stringify(dist)});
const wrapped = wrapConfig(defineConfig({
  testDir: './tests',
  outputDir: './test-results',
  timeout: 20000,
  workers: 1,
  projects: [
    { name: 'connected', use: { connectOptions: { wsEndpoint: ${JSON.stringify(browserServer.wsEndpoint())} } } },
    { name: 'launched', use: { headless: true } },
  ],
}));
module.exports = { ...wrapped, globalSetup: undefined, reporter: 'line' };
`,
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIWI_RUN_CHANNEL: formatRecordChannel({ path: socketPath, token: TOKEN }),
    PIWI_ORIGIN: 'editor',
    PIWI_ORIGIN_REF: REF,
  };
  for (const name of Object.keys(env)) {
    if (name.startsWith('PIWI_') && !['PIWI_RUN_CHANNEL', 'PIWI_ORIGIN', 'PIWI_ORIGIN_REF'].includes(name)) {
      delete env[name];
    }
  }
  delete env.PWDEBUG;
  withoutCi(env);
  await new Promise<void>((resolve) => {
    execFile(
      process.execPath,
      [requireHere.resolve('@playwright/test/cli'), 'test'],
      { cwd: project, env, timeout: 60_000 },
      (_error, stdout, stderr) => {
        output = `${stdout}\n${stderr}`;
        resolve();
      },
    );
  });
}, 90_000);

afterAll(async () => {
  fs.rmSync(project, { recursive: true, force: true });
  await new Promise<void>((resolve) => hub?.close(() => resolve()));
  await browserServer?.close();
  if (folder) fs.rmSync(folder, { recursive: true, force: true });
});

/** What the worker of `projectName` said on its connection. */
function workerOf(projectName: string): RunToHub[] {
  const found = connections.find((heard) => heard.some((m) => m.type === 'test-begin' && m.project === projectName));
  expect(found, output).toBeDefined();
  return found!;
}

describe('the CPU of a Chromium a worker connects to', () => {
  it('is told once a second by a worker connected to a browser server on this machine', () => {
    const costs = workerOf('connected').filter(
      (m): m is Extract<RunToHub, { type: 'browser-cost' }> => m.type === 'browser-cost',
    );
    expect(costs.length, output).toBeGreaterThanOrEqual(2);
    for (const cost of costs) {
      expect(cost.server).toBe(server);
      expect(Number.isInteger(cost.pid)).toBe(true);
      expect(cost.pid).toBe(costs[0]!.pid);
    }
    expect(Math.max(...costs.map((cost) => cost.cpu))).toBeGreaterThan(0.1);
  });

  it('is not told by a worker that launches its own Chromium', () => {
    expect(workerOf('launched').some((m) => m.type === 'browser-cost')).toBe(false);
  });
});

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatRecordChannel, lineReader } from '@piwitests/core/ide-recorder';
import { parseRunToHub, type HubToRun, type RunToHub } from '@piwitests/core/run-channel';
import { startServer, type FakeServer, withoutCi } from './_helpers.js';

/**
 * The tests of `@playwright/test` get the capture fixtures in a run a hub follows, through `wrapConfig` alone, in a
 * real Playwright run through the built package, whichever way a spec imports `test`: by name, as the module itself,
 * from an ES module, through a file the config imports that extends it (its own `browser` too), merged with
 * `mergeTests`, and with the fixtures taken twice (`extendPiwiFixtures`, `test.extend(piwiFixtures)`), tests that
 * share a worker in Playwright's plan sharing it still. A test type without Playwright's browser fixtures runs as it
 * is. A fake editor service on the socket the run names hears the worker attach, each test begin once, and the
 * named-import spec's lane frames.
 */

const pkgRoot = path.join(import.meta.dirname, '..');
const dist = path.join(pkgRoot, 'dist', 'index.js');
const project = path.join(pkgRoot, 'tests', `.live-fixtures-${process.pid}`);
const REF = 'ed-11ve11ve';
const TOKEN = 'live-fixtures-token-0123456789';
const requireHere = createRequire(import.meta.url);

/** A test that holds the capture fixtures: the probe they install is in the page. */
const PROBED = (
  title: string,
  base: string,
  extra = '',
) => `test(${JSON.stringify(title)}, async ({ page${extra} }) => {
  await page.goto('${base}/');
  await page.waitForTimeout(${title === 'named' ? 800 : 100});
  expect(await page.evaluate(() => typeof window.__piwiProbeElement)).toBe('function');
});
`;

const SPECS = (base: string): Record<string, string> => ({
  'tests/named.spec.cjs': `const { test, expect } = require('@playwright/test');\n${PROBED('named', base)}`,
  'tests/module.spec.cjs': `const test = require('@playwright/test');\nconst { expect } = test;\n${PROBED('module', base)}`,
  'tests/esm.spec.mjs': `import { test, expect } from '@playwright/test';\n${PROBED('esm', base)}`,
  // A `test` made before the fixtures are given (the config imports its file), with test fixtures alone: it shares a
  // worker with the named spec in Playwright's plan.
  'tests/made-before.spec.cjs': `const { test } = require('../greeting.cjs');\nconst { expect } = require('@playwright/test');\n${PROBED('made before', base, ', greeting')}`,
  'tests/extended.spec.cjs': `const { test: base, expect } = require('@playwright/test');
const { piwiFixtures } = require(${JSON.stringify(dist)});
const test = base.extend(piwiFixtures);
${PROBED('extended', base, ', piwi')}`,
  'tests/helper.spec.cjs': `const { test: base, expect } = require('@playwright/test');
const { extendPiwiFixtures } = require(${JSON.stringify(dist)});
const test = extendPiwiFixtures(base);
${PROBED('helper', base, ', piwi')}`,
  // The documented forms side by side: a fixtures file's extendPiwiFixtures(test), and mergeTests with it.
  'tests/shared.spec.cjs': `const { test } = require('../piwi-fixtures.cjs');\nconst { expect } = require('@playwright/test');\n${PROBED('shared', base, ', piwi')}`,
  'tests/merged.spec.cjs': `const { mergeTests, expect } = require('@playwright/test');
const test = mergeTests(require('../a11y.cjs').test, require('../piwi-fixtures.cjs').test);
${PROBED('merged', base, ', a11y, piwi')}`,
  // A browser of the user's own, made in a file the config imports, alone and merged into a test made after.
  'tests/own-browser.spec.cjs': `const { test } = require('../own-browser.cjs');\nconst { expect } = require('@playwright/test');\n${PROBED('own browser', base)}`,
  'tests/own-browser-merged.spec.cjs': `const { test: base, mergeTests, expect } = require('@playwright/test');
const test = mergeTests(base.extend({ second: async ({}, use) => use(2) }), require('../own-browser.cjs').test);
${PROBED('own browser merged', base, ', second')}`,
  // A test type without Playwright's browser fixtures is left as it is.
  'tests/utility.spec.cjs': `const { _utilityTest: test, expect } = require('@playwright/test');
test('utility', async () => {
  expect(1).toBe(1);
});
`,
});

const GREETING = `const { test } = require('@playwright/test');
exports.test = test.extend({ greeting: async ({}, use) => use('hi') });
`;

const HELPER_FILES = (): Record<string, string> => ({
  'greeting.cjs': GREETING,
  'piwi-fixtures.cjs': `const { extendPiwiFixtures } = require(${JSON.stringify(dist)});
exports.test = extendPiwiFixtures(require('@playwright/test').test);
`,
  'a11y.cjs': `exports.test = require('@playwright/test').test.extend({ a11y: async ({}, use) => use('axe') });
`,
  'own-browser.cjs': `exports.test = require('@playwright/test').test.extend({
  browser: [async ({ browser }, use) => use(browser), { scope: 'worker' }],
});
`,
});

const RESULTS_REPORTER = `const fs = require('node:fs');
module.exports = class {
  constructor(options) { this.file = options.outputFile; this.tests = []; }
  onTestEnd(test, result) { this.tests.push({ title: test.title, status: result.status }); }
  onEnd() { fs.writeFileSync(this.file, JSON.stringify(this.tests)); }
};
`;

let server: FakeServer;
let hub: net.Server;
let folder = '';
const sockets: net.Socket[] = [];
const heard: RunToHub[] = [];
let tests: Array<{ title: string; status: string }> = [];
let output = '';

const send = (to: net.Socket, message: HubToRun) => to.write(`${JSON.stringify(message)}\n`);

const begun = (title: string) =>
  heard.filter(
    (m): m is Extract<RunToHub, { type: 'test-begin' }> =>
      m.type === 'test-begin' && m.title[m.title.length - 1] === title,
  );

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  fs.writeFileSync(path.join(project, file), text);
}

beforeAll(async () => {
  if (!fs.existsSync(dist)) throw new Error(`${dist} is missing: run \`npm run reporter:build\` before this spec`);
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-live-fixtures-'));
  const socketPath = path.join(folder, 'channel.sock');
  hub = net.createServer((connection) => {
    sockets.push(connection);
    connection.setEncoding('utf8');
    connection.on('error', () => connection.destroy());
    connection.on(
      'data',
      lineReader(
        (line) => {
          const message = parseRunToHub(line);
          if (!message) return;
          heard.push(message);
          if (message.type === 'run-attach')
            send(connection, { type: 'request', request: 1, what: 'view-lane', on: true });
        },
        () => connection.destroy(),
      ),
    );
  });
  await new Promise<void>((resolve) => hub.listen(socketPath, resolve));
  server = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><p>A page</p>');
  });
  for (const [file, text] of Object.entries(SPECS(server.url))) write(file, text);
  for (const [file, text] of Object.entries(HELPER_FILES())) write(file, text);
  write('results-reporter.cjs', RESULTS_REPORTER);
  write(
    'playwright.config.cjs',
    `const { defineConfig } = require('@playwright/test');
const { wrapConfig } = require(${JSON.stringify(dist)});
require('./greeting.cjs');
require('./own-browser.cjs');
const wrapped = wrapConfig(defineConfig({
  testDir: './tests',
  outputDir: './test-results',
  timeout: 15000,
  workers: 1,
  use: { headless: true },
}));
module.exports = { ...wrapped, globalSetup: undefined, reporter: [['./results-reporter.cjs', { outputFile: 'results.json' }]] };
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
  const results = path.join(project, 'results.json');
  tests = fs.existsSync(results) ? JSON.parse(fs.readFileSync(results, 'utf8')) : [];
}, 90_000);

afterAll(async () => {
  fs.rmSync(project, { recursive: true, force: true });
  for (const connection of sockets) connection.destroy();
  await new Promise<void>((resolve) => hub?.close(() => resolve()));
  if (folder) fs.rmSync(folder, { recursive: true, force: true });
  await server?.close();
});

/** The tests that hold the capture fixtures; `utility` runs without them. */
const TITLES = [
  'esm',
  'extended',
  'helper',
  'made before',
  'merged',
  'module',
  'named',
  'own browser',
  'own browser merged',
  'shared',
];

describe('the capture fixtures in a run a hub follows', () => {
  it('reach every test, whichever way its spec imports test', () => {
    expect(
      tests.sort((a, b) => a.title.localeCompare(b.title)),
      output,
    ).toEqual([...TITLES, 'utility'].sort().map((title) => ({ title, status: 'passed' })));
  });

  it('connect the worker to the hub, which hears each test begin once and the named spec’s lane', () => {
    expect(
      heard.some((m) => m.type === 'run-attach'),
      output,
    ).toBe(true);
    for (const title of TITLES) expect(begun(title), title).toHaveLength(1);
    const namedId = begun('named')[0]!.testId;
    expect(heard.some((m) => m.type === 'lane-frame' && m.test === namedId)).toBe(true);
  });
});

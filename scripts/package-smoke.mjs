#!/usr/bin/env node
// Smoke test for the npm packages, run the way a user runs them: installs the packed
// @piwitests/server, reporter, shards and turbo tarballs into a new project, starts the
// dashboard with `npx @piwitests/server`, runs a small Playwright suite through the
// reporter, then checks the run and the dashboard pages. It also gates and reports on that
// run with the reporter's CLI, runs a suite in two balanced shards, and one through
// `piwi-turbo`, then uploads a unit suite's coverage. CI packs the tarballs on Linux and runs this on Linux, macOS and Windows
// (`package-smoke` in .github/workflows/ci.yml).
//
// Usage:
//   node scripts/package-smoke.mjs <dir> [--playwright <release>] [--runtime <node|bun>]
//
// <dir> holds the four tarballs. The suite runs on the Playwright version the repository locks, or on the release
// `--playwright` names: `floor`, the oldest one the reporter supports, a dist-tag such as `latest`, or a version
// (scripts/playwright-floor.mjs); one older than balanced shards or than turbo's support leaves their part out. It
// runs on Node, or with `--runtime bun` through `bunx --bun playwright test`, so the runner, the reporter and the
// workers with the capture fixtures run on the Bun on the PATH; the server, the installs and the other commands stay
// on Node and npm. From the repository root, after building the application, the reporter, the shards and turbo, pack
// them into an existing <dir>:
//   npm pack --workspace @piwitests/server --workspace @piwitests/reporter --workspace @piwitests/turbo --pack-destination <dir>
//   npm pack ./packages/shards/dist --pack-destination <dir>
//
// The project lives in the OS temp directory, so nothing resolves from the workspace's
// node_modules: a file missing from a tarball fails here the way it fails for a user.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { playwrightRelease, rangeFloor } from './playwright-floor.mjs';

const PROJECT_NAME = 'package-smoke';
const SERVER_READY_TIMEOUT_MS = 180_000;
const RUN_SETTLED_TIMEOUT_MS = 60_000;
const ACTIVE_RUN_STATUSES = new Set(['initializing', 'running', 'finalizing']);
const isWindows = process.platform === 'win32';
const repoRoot = path.resolve(import.meta.dirname, '..');

const usage = `Usage:
  node scripts/package-smoke.mjs <dir holding the server, reporter, shards and turbo tarballs> [--playwright <floor|latest|next|x.y.z>] [--runtime <node|bun>]`;

/** The runtimes the suite runs on, and the command that runs it on each. */
const RUNTIMES = {
  node: { label: 'Node', command: 'npx', args: ['--no', '--', 'playwright', 'test'] },
  bun: { label: 'Bun', command: 'bunx', args: ['--bun', '--no-install', 'playwright', 'test'] },
};

// The suite: one passing, one failing and one skipped test. The capture fixtures load in
// the worker, and no test opens a page, so no browser is needed. The passing test checks
// that its worker runs on the runtime the smoke asked for.
const SPEC = `import { test as base, expect } from '@playwright/test';
import { piwiFixtures } from '@piwitests/reporter';

const test = base.extend(piwiFixtures);

test('passes', () => {
  expect(1 + 1).toBe(2);
  const runtime = typeof process.versions.bun === 'string' ? 'bun' : 'node';
  expect(runtime, 'the runtime the worker runs on').toBe(process.env.PACKAGE_SMOKE_RUNTIME);
});

test('fails on purpose', () => {
  expect(1 + 1, 'the package smoke test expects exactly this failure').toBe(3);
});

test.skip('is skipped', () => {});
`;

// Two suites of their own, each beside its config: the shards', split by the timings file its config names, and turbo's,
// whose test takes the package's fixtures. They open no page either.
const SHARDS_SPEC = `import { test } from '@playwright/test';

for (const title of ['one', 'two', 'three', 'four']) test(title, () => {});
`;
const TURBO_SPEC = `import { test, expect } from '@piwitests/turbo/test';

test('runs in a worker', () => {
  expect(process.env.TEST_WORKER_INDEX).toBeDefined();
});
`;

/** The oldest Playwright that balances shards, and the oldest one turbo's peer range admits. */
const SHARDS_FLOOR = '1.62.0';
const TURBO_FLOOR = rangeFloor(
  JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/turbo/package.json'), 'utf8')).peerDependencies[
    '@playwright/test'
  ],
);

const log = (message) => console.log(`[package-smoke] ${message}`);

function findTarball(dir, prefix) {
  const matches = fs.readdirSync(dir).filter((name) => name.startsWith(prefix) && name.endsWith('.tgz'));
  if (matches.length !== 1) throw new Error(`expected one ${prefix}*.tgz in ${dir}, found ${matches.length}`);
  return path.resolve(dir, matches[0]);
}

function lockedVersion(name) {
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
  const version = lock.packages[`node_modules/${name}`]?.version;
  if (!version) throw new Error(`${name} is not in package-lock.json`);
  return version;
}

function installedVersion(projectDir, name) {
  return JSON.parse(fs.readFileSync(path.join(projectDir, 'node_modules', name, 'package.json'), 'utf8')).version;
}

function writeProject(projectDir, serverUrl) {
  const files = {
    'package.json': JSON.stringify({ name: 'piwi-package-smoke', private: true, type: 'module' }, null, 2),
    'playwright.config.ts': `import { defineConfig } from '@playwright/test';
import { wrapConfig } from '@piwitests/reporter';

export default wrapConfig(defineConfig({ testDir: 'tests' }), {
  serverUrl: ${JSON.stringify(serverUrl)},
  projectName: ${JSON.stringify(PROJECT_NAME)},
  outputFile: 'piwi-run.json',
});
`,
    'tests/smoke.spec.ts': SPEC,
    'shards/playwright.config.ts': `import { defineConfig } from '@playwright/test';
import { wrapConfig } from '@piwitests/reporter';

export default wrapConfig(defineConfig({ testDir: '.', fullyParallel: true }), {
  enabled: false,
  balanceShards: 'strict',
  shardTimings: 'timings.json',
});
`,
    'shards/shards.spec.ts': SHARDS_SPEC,
    'turbo/playwright.config.ts': `import { defineConfig } from '@playwright/test';
import { withOptimizations } from '@piwitests/turbo';

export default withOptimizations(defineConfig({ testDir: '.' }), { preset: 'fast' });
`,
    'turbo/turbo.spec.ts': TURBO_SPEC,
  };
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(projectDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

// No PIWI_*, NUXT_* or NITRO_* setting from the calling shell reaches the server or the
// reporter, so the server always starts on a fresh SQLite database inside the project.
function cleanEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PIWI|NUXT|NITRO)_/i.test(key)));
  return { ...env, ...extra };
}

// The smoke run's results stay out of the CI job: no step outputs, job summary or
// annotation from the reporter's GitHub Actions integration.
function reporterEnv(runtime) {
  const env = cleanEnv({ PACKAGE_SMOKE_RUNTIME: runtime });
  delete env.GITHUB_ACTIONS;
  delete env.GITHUB_OUTPUT;
  delete env.GITHUB_STEP_SUMMARY;
  return env;
}

// Commands run through the shell so `npm` and `npx` resolve to their .cmd shims on Windows.
function commandLine(command, args) {
  return [command, ...args].map((part) => (/[\s"&|<>^]/.test(part) ? `"${part}"` : part)).join(' ');
}

function run(command, args, options) {
  const result = spawnSync(commandLine(command, args), { shell: true, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  return result;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function startServer(projectDir, port) {
  const child = spawn(commandLine('npx', ['--no', '--', '@piwitests/server']), {
    cwd: projectDir,
    env: cleanEnv({ PORT: String(port) }),
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Its own process group, so stopping it also stops the node process npx starts.
    detached: !isWindows,
  });
  for (const stream of [child.stdout, child.stderr]) {
    readline.createInterface({ input: stream }).on('line', (line) => console.log(`[server] ${line}`));
  }
  return child;
}

function killServer(child, signal = 'SIGTERM') {
  try {
    if (isWindows) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    else process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}

async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  killServer(child);
  // Unref'd, so the timer does not hold the process open once the server has stopped.
  const timedOut = await Promise.race([exited.then(() => false), delay(10_000, true, { ref: false })]);
  if (timedOut) killServer(child, 'SIGKILL');
}

// A `fetch failed` whose cause is one of these never reached the server's answer, so a GET is safe to ask again.
const CONNECTION_FAILURES = new Set(['ECONNRESET', 'ECONNREFUSED', 'UND_ERR_SOCKET']);

// Every request of the smoke is a GET, so one that fails at the connection is asked again: `attempts` times in all.
async function get(url, { timeoutMs = 30_000, attempts = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      if (attempt >= attempts || !CONNECTION_FAILURES.has(error.cause?.code)) throw error;
      log(`GET ${url} failed (${error.cause.code}), asking again`);
      await delay(500);
    }
  }
}

async function waitForServer(baseUrl, server) {
  const deadline = Date.now() + SERVER_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(`the server exited (code ${server.exitCode ?? server.signalCode}) before /api/health answered`);
    }
    const response = await get(`${baseUrl}/api/health`, { timeoutMs: 5_000, attempts: 1 }).catch(() => null);
    if (response?.ok) return;
    await delay(1_000);
  }
  throw new Error(`the server did not answer /api/health within ${SERVER_READY_TIMEOUT_MS / 1000}s`);
}

async function expectPage(url, what) {
  const response = await get(url);
  const body = await response.text();
  if (response.status !== 200 || !body.includes('<title>')) {
    throw new Error(`${what} (${url}) answered HTTP ${response.status} instead of a rendered page`);
  }
}

async function waitForSettledRun(baseUrl, runId) {
  const deadline = Date.now() + RUN_SETTLED_TIMEOUT_MS;
  let lastError = null;
  while (Date.now() < deadline) {
    let response;
    try {
      response = await get(`${baseUrl}/api/test-runs/${runId}`);
    } catch (error) {
      // The server can reset a connection while it is still storing the run's
      // files; the run is settling, so ask again rather than failing here.
      lastError = error;
      await delay(1_000);
      continue;
    }
    lastError = null;
    if (!response.ok) throw new Error(`GET /api/test-runs/${runId} answered HTTP ${response.status}`);
    const testRun = await response.json();
    if (!ACTIVE_RUN_STATUSES.has(testRun.status)) return testRun;
    await delay(1_000);
  }
  if (lastError) {
    throw new Error(
      `GET /api/test-runs/${runId} kept failing: ${lastError.message} (${lastError.cause ?? 'no cause'})`,
    );
  }
  throw new Error(`run ${runId} was still active after ${RUN_SETTLED_TIMEOUT_MS / 1000}s`);
}

function expectEqual(actual, expected, what) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

/** Whether a version is `floor` or later, its pre-releases included. */
function atLeast(version, floor) {
  const [a, b] = [version, floor].map((v) => v.split('-')[0].split('.').map(Number));
  const at = a.findIndex((part, i) => part !== b[i]);
  return at === -1 || a[at] > b[at];
}

/**
 * Runs a command of the project and returns what it printed; throws when it exits with another code than `status`.
 * After `--`, npx leaves the command's options to it: `npx --no <command> --help` prints npm's own help.
 */
function expectExit(projectDir, args, status, extraEnv = {}) {
  const result = run('npx', ['--no', '--', ...args], {
    cwd: projectDir,
    env: { ...reporterEnv('node'), ...extraEnv },
    stdio: 'pipe',
    encoding: 'utf8',
  });
  const output = `${result.stdout}${result.stderr}`;
  if (result.status !== status) {
    throw new Error(`npx ${args.join(' ')} exited with code ${result.status} instead of ${status}:\n${output}`);
  }
  return output;
}

// The commands a CI job runs after its tests, on the run the suite reported: it has one failed test.
function checkRunCommands(projectDir, baseUrl) {
  log('Gating and reporting on the run with the reporter CLI');
  const gate = ['@piwitests/reporter', 'gate', '--server-url', baseUrl, '--max-failed'];
  expectExit(projectDir, [...gate, '1'], 0);
  expectExit(projectDir, [...gate, '0'], 1);
  const report = ['@piwitests/reporter', 'report', '--server-url', baseUrl, '--project', PROJECT_NAME];
  const markdown = expectExit(projectDir, report, 0);
  if (!markdown.includes(PROJECT_NAME)) throw new Error(`piwi report does not name ${PROJECT_NAME}:\n${markdown}`);
}

// Two shards that split the suite with @piwitests/shards, `'strict'` failing one that cannot load it, then the check
// that they split it the same way. The first merge has no record to read and writes an empty timings file.
function checkShards(projectDir) {
  log('Running a suite in two balanced shards');
  const merge = ['@piwitests/reporter', 'shards', 'merge'];
  expectExit(projectDir, [...merge, 'tests', '--out', 'shards/timings.json'], 0);
  for (const shard of ['1/2', '2/2']) {
    expectExit(projectDir, ['playwright', 'test', '--config', 'shards', `--shard=${shard}`], 0);
  }
  const next = 'shards/next-timings.json';
  expectExit(projectDir, [...merge, 'shards/piwi-shards', '--out', next, '--include-local', '--check'], 0);
  const { tests } = JSON.parse(fs.readFileSync(path.join(projectDir, next), 'utf8'));
  expectEqual(tests.length, 4, 'tests in the timings file the shards make');
}

// `piwi-turbo`: a first run that fills its caches, one that reads them, then runs on the warm daemon the first of them
// starts, until the runner it loads ahead takes one.
async function checkTurbo(projectDir) {
  log('Running a suite through piwi-turbo');
  const turbo = (...args) => {
    const output = expectExit(projectDir, ['piwi-turbo', ...args, '--config', 'turbo'], 0, { PIWI_TURBO_DEBUG: '1' });
    if (!output.includes('1 passed')) throw new Error(`piwi-turbo ${args.join(' ')} ran no test:\n${output}`);
    return output;
  };
  turbo('test');
  turbo('test');
  try {
    let output = turbo('--warm', 'test');
    for (let attempt = 1; !/warm runner \d+ runs the command/.test(output); attempt++) {
      if (attempt > 10) throw new Error(`no warm runner took a run:\n${output}`);
      await delay(1_000);
      output = turbo('--warm', 'test');
    }
  } finally {
    run('npx', ['--no', '--', 'piwi-turbo', '--warm-stop'], { cwd: projectDir });
  }
}

// The version of the runtime the suite runs on, which also checks that it is installed.
function runtimeVersion(runtime) {
  if (runtime === 'node') return process.versions.node;
  const result = run('bun', ['--version'], { stdio: 'pipe', encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`bun --version exited with code ${result.status}: is Bun on the PATH?`);
  return result.stdout.trim();
}

// `piwi coverage upload`, on a checkout with one commit: the report's path resolves to its tracked file, and the
// dashboard stores it. A report that names no file of the checkout exits 1.
async function checkCoverageUpload(projectDir, baseUrl, projectId) {
  log("Uploading a unit suite's coverage with the reporter CLI");
  const files = {
    'src/cart.js': 'export const total = (prices) => prices.reduce((sum, price) => sum + price, 0);\n',
    'coverage/lcov.info': 'TN:\nSF:src/cart.js\nDA:1,3\nLF:1\nLH:1\nend_of_record\n',
    'coverage/elsewhere.info': 'TN:\nSF:src/missing.js\nDA:1,3\nLF:1\nLH:1\nend_of_record\n',
  };
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(projectDir, name)), { recursive: true });
    fs.writeFileSync(path.join(projectDir, name), content);
  }
  const identity = ['-c', 'user.name=Package smoke', '-c', 'user.email=smoke@example.com', '-c', 'commit.gpgsign=false'];
  for (const args of [
    ['init', '--quiet', '--initial-branch=main'],
    ['add', 'src/cart.js'],
    [...identity, 'commit', '--quiet', '--message', 'cart'],
  ]) {
    const git = run('git', args, { cwd: projectDir });
    if (git.status !== 0) throw new Error(`git ${args.join(' ')} exited with code ${git.status}`);
  }

  const upload = ['@piwitests/reporter', 'coverage', 'upload'];
  const target = ['--suite', 'unit', '--server-url', baseUrl, '--project', PROJECT_NAME, '--branch', 'main'];
  expectExit(projectDir, [...upload, 'coverage/lcov.info', ...target], 0);
  expectExit(projectDir, [...upload, 'coverage/elsewhere.info', ...target], 1);
  const response = await get(`${baseUrl}/api/projects/${projectId}/coverage-reports`);
  const { items } = await response.json();
  expectEqual(items?.length, 1, 'coverage reports on the dashboard');
  expectEqual(items[0].suite, 'unit', 'the suite of the coverage report');
  expectEqual(items[0].files, 1, 'files of the coverage report');
}

async function smoke(tarballDir, projectDir, { playwright, runtime }, onServer) {
  const serverTarball = findTarball(tarballDir, 'piwitests-server-');
  const reporterTarball = findTarball(tarballDir, 'piwitests-reporter-');
  const shardsTarball = findTarball(tarballDir, 'piwitests-shards-');
  const turboTarball = findTarball(tarballDir, 'piwitests-turbo-');
  const playwrightVersion = playwright ? playwrightRelease(playwright) : lockedVersion('@playwright/test');
  const balancesShards = atLeast(playwrightVersion, SHARDS_FLOOR);
  const takesTurbo = atLeast(playwrightVersion, TURBO_FLOOR);
  const { label, command, args } = RUNTIMES[runtime];
  const suiteRuntime = `${label} ${runtimeVersion(runtime)}`;
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  log(`Project: ${projectDir}`);
  writeProject(projectDir, baseUrl);

  const packages = [serverTarball, reporterTarball, shardsTarball, ...(takesTurbo ? [turboTarball] : [])];
  log(`Installing ${packages.map((file) => path.basename(file)).join(', ')} and @playwright/test@${playwrightVersion}`);
  const install = run(
    'npm',
    ['install', '--no-audit', '--no-fund', ...packages, `@playwright/test@${playwrightVersion}`],
    { cwd: projectDir },
  );
  if (install.status !== 0) throw new Error(`npm install exited with code ${install.status}`);
  const serverVersion = installedVersion(projectDir, '@piwitests/server');
  const reporterVersion = installedVersion(projectDir, '@piwitests/reporter');

  log('Running the reporter CLI');
  const cli = expectExit(projectDir, ['@piwitests/reporter', '--version'], 0);
  expectEqual(cli.trim(), reporterVersion, 'the version the reporter CLI prints');

  log(`Starting the server with npx @piwitests/server on port ${port}`);
  const server = startServer(projectDir, port);
  onServer(server);
  await waitForServer(baseUrl, server);

  const version = await (await get(`${baseUrl}/api/version`)).json();
  expectEqual(version.appVersion, serverVersion, 'the version the server reports');
  await expectPage(`${baseUrl}/`, 'the home page');
  // The files route loads sharp, so a native binary missing for this platform answers 500.
  const files = await get(`${baseUrl}/api/files/${PROJECT_NAME}/missing.png`);
  if (files.status >= 500) throw new Error(`the files route answered HTTP ${files.status}; sharp may not load here`);

  log(`Running the Playwright suite through the reporter on ${suiteRuntime}`);
  const tests = run(command, args, { cwd: projectDir, env: reporterEnv(runtime) });
  expectEqual(tests.status, 1, 'the playwright test exit code (the suite has one failing test)');

  const output = JSON.parse(fs.readFileSync(path.join(projectDir, 'piwi-run.json'), 'utf8'));
  const testRun = await waitForSettledRun(baseUrl, output.runId);
  expectEqual(testRun.passedTests, 1, 'passed tests in the run');
  expectEqual(testRun.failedTests, 1, 'failed tests in the run');
  expectEqual(testRun.skippedTests, 1, 'skipped tests in the run');
  expectEqual(testRun.reporterVersion, reporterVersion, 'the reporter version the run records');
  await expectPage(output.runUrl, 'the run page');

  checkRunCommands(projectDir, baseUrl);
  if (balancesShards) checkShards(projectDir);
  if (takesTurbo) await checkTurbo(projectDir);
  await checkCoverageUpload(projectDir, baseUrl, testRun.projectId);

  if (!fs.existsSync(path.join(projectDir, '.data', 'piwi.db'))) {
    throw new Error('the server did not create .data/piwi.db in the directory it was started from');
  }
  log(
    `Passed: server ${serverVersion} and reporter ${reporterVersion} with Playwright ${playwrightVersion} on ${process.platform}, Node ${process.version}${runtime === 'node' ? '' : `, the suite on ${suiteRuntime}`}`,
  );
}

function readArgs() {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { playwright: { type: 'string' }, runtime: { type: 'string', default: 'node' } },
    });
    if (positionals.length !== 1 || !Object.hasOwn(RUNTIMES, values.runtime)) return null;
    return { tarballDir: positionals[0], playwright: values.playwright, runtime: values.runtime };
  } catch {
    return null;
  }
}

async function main() {
  const args = readArgs();
  if (!args) {
    console.error(usage);
    return 2;
  }
  const { tarballDir, ...suite } = args;

  // The real path: the temp directory is a short 8.3 name on Windows runners and a
  // symlink on macOS, neither of which a project directory usually is.
  const projectDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'piwi-smoke-'));
  let server = null;
  process.once('SIGINT', () => {
    if (server) killServer(server, 'SIGKILL');
    process.exit(130);
  });

  try {
    await smoke(tarballDir, projectDir, suite, (started) => (server = started));
  } catch (error) {
    console.error(`[package-smoke] FAILED: ${error.message}`);
    if (error.cause) console.error(`[package-smoke] Cause: ${error.cause}`);
    if (server) console.error(`[package-smoke] Server exit code: ${server.exitCode ?? 'still running'}`);
    log(`Left the project at ${projectDir}`);
    return 1;
  } finally {
    if (server) await stopServer(server);
  }
  try {
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch (error) {
    log(`Could not remove ${projectDir}: ${error.message}`);
  }
  return 0;
}

process.exitCode = await main();

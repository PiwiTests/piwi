import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SetupStep } from '../src/types/wire.js';
import { PLAYWRIGHT_VERSION, jsonRes, startServer, withoutCi, type FakeServer } from './_helpers.js';

/**
 * Real Playwright runs through the built package with a global setup, a global teardown and a reporter listed before
 * Piwi's, each of which takes a time the run sends to the dashboard. The bounds of each phase rest on the order
 * Playwright runs them in, which no unit test sees.
 */

const pkgRoot = path.join(import.meta.dirname, '..');
const dist = path.join(pkgRoot, 'dist', 'index.js');
// Inside the package, so the suite resolves the same @playwright/test as the built reporter.
const project = path.join(pkgRoot, 'tests', `.run-phases-run-${process.pid}`);

let server: FakeServer;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  fs.writeFileSync(path.join(project, file), text);
}

/** Run the suite and return its exit code, its output and the steps outside its tests the dashboard was sent. */
async function run(
  extraEnv: NodeJS.ProcessEnv = {},
  args: string[] = [],
): Promise<{ code: number; output: string; steps: SetupStep[]; duration: number }> {
  const from = server.requests.length;
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('PIWI_')) delete env[key];
  withoutCi(env);
  const { code, output } = await new Promise<{ code: number; output: string }>((resolve) => {
    execFile(
      process.execPath,
      [createRequire(import.meta.url).resolve('@playwright/test/cli'), 'test', ...args],
      { cwd: project, env: { ...env, PIWI_DASHBOARD_URL: server.url, ...extraEnv }, timeout: 120_000 },
      (error, stdout, stderr) =>
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, output: `${stdout}\n${stderr}` }),
    );
  });
  const finish = server.requests.slice(from).find((req) => /^\/api\/test-runs\/\d+\/finish/.test(req.url));
  const body = finish ? (JSON.parse(finish.body) as { setupSteps?: SetupStep[]; duration: number }) : null;
  return { code, output, steps: body?.setupSteps ?? [], duration: body?.duration ?? -1 };
}

const named = (steps: SetupStep[], title: string) => {
  const found = steps.find((step) => step.title === title);
  if (!found) throw new Error(`no step “${title}” in ${JSON.stringify(steps)}`);
  return found;
};

describe(`the phases of a real run (${PLAYWRIGHT_VERSION})`, () => {
  beforeAll(async () => {
    if (!fs.existsSync(dist)) throw new Error(`${dist} is missing: run \`npm run reporter:build\` before this spec`);
    server = await startServer((req, res) => {
      if (req.url === '/api/test-runs/setup') return jsonRes(res, 200, { runId: 1, setupToken: 't' });
      return jsonRes(res, 200, { runId: 1, streamToken: 's' });
    });
    const piwi = JSON.stringify(dist);
    const wait = 'const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));';
    write(
      'playwright.config.cjs',
      `const { wrapConfig } = require(${piwi});
const reporter = [['./slow-reporter.cjs'], [${piwi}, { projectName: 'phases' }]];
module.exports = process.env.BARE ? { testDir: './tests', globalSetup: './own.setup.cjs', reporter } : wrapConfig(
  {
    testDir: './tests',
    workers: 1,
    globalTimeout: Number(process.env.GLOBAL_TIMEOUT ?? 0),
    globalSetup: process.env.NO_GLOBALS ? undefined : ['./setup.cjs', './second.setup.cjs'],
    globalTeardown: process.env.NO_GLOBALS ? undefined : './teardown.cjs',
    reporter,
  },
  { projectName: 'phases', collectEnvironmentInfo: false },
);`,
    );
    write(
      'setup.cjs',
      `const { piwiStep } = require(${piwi}); ${wait}
module.exports = async () => {
  await piwiStep('Seed database', () => wait(300));
  if (process.env.SETUP_FAILS) throw new Error('no database');
  return () => piwiStep('Drop database', () => wait(200));
};`,
    );
    write(
      'second.setup.cjs',
      `${wait}
module.exports = async () => {
  await wait(200);
  if (process.env.SECOND_FAILS) throw new Error('no user');
};`,
    );
    write(
      'own.setup.cjs',
      `const { createGlobalSetup } = require(${piwi}); ${wait}
module.exports = createGlobalSetup({}, async () => {
  await wait(300);
  return async () => {
    await wait(100);
    throw new Error('still in use');
  };
});`,
    );
    write(
      'teardown.cjs',
      `const { piwiStep } = require(${piwi}); ${wait}
module.exports = async () => {
  await wait(250);
  if (process.env.GLOBAL_TIMEOUT) await piwiStep('Stop the server', () => wait(60_000));
  if (process.env.TEARDOWN_FAILS) throw new Error('teardown broke');
};`,
    );
    write(
      'slow-reporter.cjs',
      `const { piwiStep } = require(${piwi}); ${wait}
module.exports = class {
  async onEnd() {
    if (!process.env.NO_GLOBALS) await piwiStep('Write the coverage report', () => wait(350));
  }
};`,
    );
    write(
      'tests/one.spec.cjs',
      `const { test } = require('@playwright/test');
test('one', async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });`,
    );
  }, 60_000);
  afterAll(async () => {
    await server?.close();
    fs.rmSync(project, { recursive: true, force: true });
  });

  it('sends how long the setups, the tests, the teardowns and the other reporter took', async () => {
    const { code, output, steps, duration } = await run();
    expect(code, output).toBe(0);
    expect(steps.map((step) => [step.category, step.phase, step.title, step.status])).toEqual([
      ['phase', 'setup', 'Global setup', 'passed'],
      ['step', 'setup', 'Seed database', 'passed'],
      ['phase', 'tests', 'Tests', 'passed'],
      ['phase', 'teardown', 'Global teardown', 'passed'],
      ['step', 'teardown', 'Drop database', 'passed'],
      ['phase', 'reporters', 'Other reporters', 'passed'],
      ['step', 'reporters', 'Write the coverage report', 'passed'],
    ]);
    // Timers may fire a millisecond early.
    expect(named(steps, 'Global setup').duration).toBeGreaterThanOrEqual(495);
    expect(named(steps, 'Seed database').duration).toBeGreaterThanOrEqual(298);
    expect(named(steps, 'Tests').duration).toBeGreaterThanOrEqual(99);
    expect(named(steps, 'Global teardown').duration).toBeGreaterThanOrEqual(445);
    expect(named(steps, 'Drop database').duration).toBeGreaterThanOrEqual(198);
    expect(named(steps, 'Other reporters').duration).toBeGreaterThanOrEqual(345);
    // Each phase begins once the one before it ended.
    const phases = steps.filter((step) => step.category === 'phase');
    for (let i = 1; i < phases.length; i++) {
      const before = phases[i - 1]!;
      expect(phases[i]!.startedAt).toBeGreaterThanOrEqual(before.startedAt + before.duration - 2);
    }
    // The run's own duration starts at its tests, whatever its setup took.
    const tests = named(steps, 'Tests');
    const end = named(steps, 'Other reporters');
    expect(Math.abs(end.startedAt + end.duration - tests.startedAt - duration)).toBeLessThan(400);
  }, 120_000);

  it('ends a global setup that throws where the teardown begins', async () => {
    const { code, output, steps } = await run({ SECOND_FAILS: '1' });
    expect(code, output).toBe(1);
    const setup = named(steps, 'Global setup');
    const teardown = named(steps, 'Global teardown');
    expect(setup).toMatchObject({ phase: 'setup', status: 'failed' });
    expect(setup.duration).toBeGreaterThanOrEqual(495);
    expect(setup.startedAt + setup.duration).toBeLessThanOrEqual(teardown.startedAt + 2);
    expect(named(steps, 'Drop database')).toMatchObject({ phase: 'teardown', status: 'passed' });
    expect(teardown).toMatchObject({ phase: 'teardown', status: 'passed' });
    expect(teardown.duration).toBeGreaterThanOrEqual(445);
    expect(steps.some((step) => step.phase === 'tests')).toBe(false);
  }, 120_000);

  it('tells a teardown that throws after a global setup that throws', async () => {
    const { code, output, steps } = await run({ SETUP_FAILS: '1', TEARDOWN_FAILS: '1' });
    expect(code, output).toBe(1);
    expect(named(steps, 'Global setup').status).toBe('failed');
    expect(named(steps, 'Global setup').duration).toBeGreaterThanOrEqual(298);
    expect(named(steps, 'Global teardown')).toMatchObject({ phase: 'teardown', status: 'failed' });
  }, 120_000);

  it('runs a teardown the global timeout stops to the end of the run, with the step it hung in', async () => {
    const { code, output, steps } = await run({ GLOBAL_TIMEOUT: '8000' });
    expect(code, output).toBe(1);
    const teardown = named(steps, 'Global teardown');
    const hung = named(steps, 'Stop the server');
    expect(teardown).toMatchObject({ phase: 'teardown', status: 'failed' });
    expect(hung).toMatchObject({ phase: 'teardown', status: 'failed' });
    expect(hung.duration).toBeGreaterThan(0);
    expect(teardown.startedAt + teardown.duration - named(steps, 'Global setup').startedAt).toBeGreaterThan(7_000);
  }, 120_000);

  it('times the setup of createGlobalSetup in a config that is not wrapped, and the teardown that throws', async () => {
    const { code, output, steps } = await run({ BARE: '1' });
    expect(code, output).toBe(1);
    expect(named(steps, 'Global setup')).toMatchObject({ phase: 'setup', status: 'passed' });
    expect(named(steps, 'Global setup').duration).toBeGreaterThanOrEqual(298);
    expect(named(steps, 'Global teardown')).toMatchObject({ phase: 'teardown', status: 'failed' });
    expect(named(steps, 'Global teardown').duration).toBeGreaterThanOrEqual(98);
  }, 120_000);

  it('shows a global teardown that throws as failed', async () => {
    const { code, output, steps } = await run({ TEARDOWN_FAILS: '1' });
    expect(code, output).toBe(1);
    expect(named(steps, 'Global teardown')).toMatchObject({ phase: 'teardown', status: 'failed' });
    expect(named(steps, 'Global setup').status).toBe('passed');
    expect(named(steps, 'Tests').status).toBe('passed');
  }, 120_000);

  it('names the shard the phases ran in', async () => {
    const { code, output, steps } = await run({}, ['--shard=1/2']);
    expect(code, output).toBe(0);
    expect(steps.map((step) => step.shardIndex)).toEqual(steps.map(() => 1));
    expect(steps.length).toBeGreaterThan(0);
  }, 120_000);

  it('sends no phase for a run with no global setup, teardown or slow reporter', async () => {
    const { code, output, steps } = await run({ NO_GLOBALS: '1' });
    expect(code, output).toBe(0);
    expect(steps).toEqual([]);
  }, 120_000);
});

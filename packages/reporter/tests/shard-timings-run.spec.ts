import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runShardsMerge } from '../src/cli/shards.js';
import { PLAYWRIGHT_VERSION, playwrightAtLeast, withoutCi } from './_helpers.js';

/**
 * Real Playwright runs through the built package with no dashboard, on the shards a timings file balances
 * (`shardTimings`, Playwright 1.62 and later): each shard's record, the first timings file built from them, every
 * shard computing the same split from it with `@piwitests/shards`, and Playwright's split when there is no file yet
 * or one that cannot be read.
 */

const pkgRoot = path.join(import.meta.dirname, '..');
const dist = path.join(pkgRoot, 'dist', 'index.js');
// Inside the repository, so the suite resolves the built reporter's @playwright/test and the workspace's
// @piwitests/shards.
const project = path.join(pkgRoot, 'tests', `.shard-timings-run-${process.pid}`);
const timingsPath = path.join(project, 'timings.json');

const SPECS: Record<string, string> = {
  'tests/setup.spec.ts': `import { test } from '@playwright/test';
test('seeds', () => {});
`,
  'tests/shop.spec.ts': `import { test } from '@playwright/test';
test.describe.serial('checkout', () => {
  test('adds', () => {});
  test('pays', () => {});
});
test('browses', () => {});
`,
  'tests/account.spec.ts': `import { test } from '@playwright/test';
test.describe.configure({ mode: 'parallel' });
test('logs in', () => {});
test('logs out', () => {});
test('resets', () => {});
test('renames', () => {});
`,
};

/** The tests the chromium project runs, as `title` (setup's run apart). */
const CHROMIUM = ['adds', 'pays', 'browses', 'logs in', 'logs out', 'resets', 'renames'];

/** Each test the run ended, as the run's own reporter saw it. */
const DUMP_REPORTER = `const fs = require('node:fs');
module.exports = class {
  constructor(options) { this.file = options.outputFile; this.tests = []; }
  onTestEnd(test, result) {
    this.tests.push({ project: test.parent.project().name, title: test.title, status: result.status });
  }
  onEnd() { fs.writeFileSync(this.file, JSON.stringify(this.tests)); }
};
`;

interface Ended {
  project: string;
  title: string;
  status: string;
}

interface RecordTest {
  project: string | null;
  file: string;
  suitePath?: string[];
  title: string;
  status: string;
  durationMs: number;
  retries: number;
}

interface ShardRecord {
  kind: string;
  version: number;
  shardIndex: number;
  shardTotal: number;
  split: Record<string, unknown> | null;
  status: string;
  startedAt: string;
  endedAt: string;
  tests: RecordTest[];
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  fs.writeFileSync(path.join(project, file), text);
}

let runCount = 0;

/** Run the suite with `args`; the tests each project ended and the run's output. */
async function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ tests: Ended[]; output: string }> {
  const name = `run-${++runCount}`;
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  for (const key of Object.keys(env)) {
    if (key.startsWith('PIWI_') && !(key in extraEnv)) delete env[key];
  }
  withoutCi(env);
  const output = await new Promise<string>((resolve) => {
    execFile(
      process.execPath,
      [
        createRequire(import.meta.url).resolve('@playwright/test/cli'),
        'test',
        '--output',
        `test-results-${name}`,
        ...args,
      ],
      { cwd: project, env: { ...env, DUMP_FILE: `${name}.json` }, timeout: 120_000 },
      (_error, stdout, stderr) => resolve(`${stdout}\n${stderr}`),
    );
  });
  const file = path.join(project, `${name}.json`);
  const tests = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Ended[]) : [];
  return { tests, output };
}

/** Both shards of the run, one after the other. */
async function runShards(extraEnv: NodeJS.ProcessEnv) {
  fs.rmSync(path.join(project, 'piwi-shards'), { recursive: true, force: true });
  const first = await run(['--shard=1/2'], extraEnv);
  const second = await run(['--shard=2/2'], extraEnv);
  return { first, second };
}

/** The chromium tests a run ran (not skipped), sorted. */
function ran(tests: Ended[]): string[] {
  return tests
    .filter((test) => test.project === 'chromium' && test.status !== 'skipped')
    .map((test) => test.title)
    .sort();
}

function readRecord(index: number): ShardRecord {
  return JSON.parse(fs.readFileSync(path.join(project, 'piwi-shards', `shard-${index}-of-2.json`), 'utf8'));
}

describe.skipIf(!playwrightAtLeast('1.62.0'))(`shards balanced by a timings file (${PLAYWRIGHT_VERSION})`, () => {
  beforeAll(() => {
    if (!fs.existsSync(dist)) throw new Error(`${dist} is missing: run \`npm run reporter:build\` before this spec`);
    const shards = createRequire(import.meta.url).resolve('@piwitests/shards');
    if (!fs.existsSync(shards)) throw new Error(`${shards} is missing: run \`npm run shards:build\` before this spec`);
    for (const [file, text] of Object.entries(SPECS)) write(file, text);
    write('dump-reporter.cjs', DUMP_REPORTER);
    write(
      'playwright.config.ts',
      `import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests',
  workers: 1,
  reporter: [
    [${JSON.stringify(dist)}, {
      balanceShards: process.env.BALANCE === 'strict' ? 'strict' : true,
      shardTimings: 'timings.json',
      uploadTraces: false,
      uploadReport: false,
      captureResources: false,
      collectEnvironmentInfo: false,
      uploadManifest: false,
      sampleAriaOnPass: false,
    }],
    ['./dump-reporter.cjs', { outputFile: process.env.DUMP_FILE }],
  ],
  projects: [
    { name: 'setup', testMatch: /setup\\.spec\\.ts/ },
    { name: 'chromium', testIgnore: /setup\\.spec\\.ts/, dependencies: ['setup'] },
  ],
});
`,
    );
  }, 30_000);

  afterAll(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  it('lets Playwright split a run with no timings file yet, strict or not, each shard writing its record', async () => {
    fs.rmSync(timingsPath, { force: true });
    for (const balance of ['1', 'strict']) {
      const { first, second } = await runShards({ BALANCE: balance });
      expect(first.output).toContain(`No timings file at ${timingsPath} yet: Playwright splits this run`);
      expect([...ran(first.tests), ...ran(second.tests)].sort(), first.output).toEqual([...CHROMIUM].sort());
      const records = [readRecord(1), readRecord(2)];
      for (const [index, record] of records.entries()) {
        expect(record).toMatchObject({
          kind: 'shard-record',
          version: 1,
          shardIndex: index + 1,
          shardTotal: 2,
          split: { kind: 'playwright', reason: 'no timings file yet' },
          status: 'passed',
        });
        expect(Date.parse(record.endedAt)).toBeGreaterThanOrEqual(Date.parse(record.startedAt));
      }
      // Each record names the chromium tests its shard ran, and no setup test.
      expect(records[0]!.tests.map((test) => test.title).sort()).toEqual(ran(first.tests));
      expect(records[1]!.tests.map((test) => test.title).sort()).toEqual(ran(second.tests));
      const pays = [...records[0]!.tests, ...records[1]!.tests].find((test) => test.title === 'pays');
      expect(pays).toMatchObject({
        project: 'chromium',
        file: 'tests/shop.spec.ts',
        suitePath: ['checkout'],
        status: 'passed',
        retries: 0,
      });
    }

    // `piwi shards merge` builds a timings file from those records that @piwitests/shards reads, every test in it.
    const merged = path.join(project, 'merged.json');
    const quiet = { log: () => {}, error: () => {} };
    const args = {
      folder: path.join(project, 'piwi-shards'),
      out: merged,
      previous: null,
      check: true,
      includeLocal: true,
    };
    expect(runShardsMerge(args, {}, new Date(), quiet)).toBe(0);
    const shards = createRequire(import.meta.url)('@piwitests/shards') as {
      readTimingsFile(value: unknown): { tests: Array<{ title: string; durationsMs: number[] }> } | null;
    };
    const timings = shards.readTimingsFile(JSON.parse(fs.readFileSync(merged, 'utf8')));
    expect(timings?.tests.map((test) => test.title).sort()).toEqual([...CHROMIUM].sort());
    expect(timings?.tests.every((test) => test.durationsMs.length === 1)).toBe(true);
  }, 240_000);

  it('splits every shard the same way from the timings file, with no dashboard', async () => {
    // One slow test, the rest quick: the slow one's shard runs it alone.
    const weight = (title: string) => (title === 'logs in' ? 60_000 : 1_000);
    const tests = [...readRecord(1).tests, ...readRecord(2).tests].map((test) => ({
      project: test.project,
      file: test.file,
      suitePath: test.suitePath ?? [],
      title: test.title,
      durationsMs: [weight(test.title)],
      retried: 0,
      lastSeen: '2026-12-05',
    }));
    fs.writeFileSync(timingsPath, JSON.stringify({ kind: 'timings', version: 1, tests }));

    const { first, second } = await runShards({ BALANCE: 'strict' });
    expect(first.output).toContain('as the timings file balanced them');
    expect([...ran(first.tests), ...ran(second.tests)].sort(), `${first.output}\n${second.output}`).toEqual(
      [...CHROMIUM].sort(),
    );
    const alone = ran(first.tests).includes('logs in') ? first : second;
    expect(ran(alone.tests)).toEqual(['logs in']);

    const [one, two] = [readRecord(1).split!, readRecord(2).split!];
    expect(one).toMatchObject({ kind: 'balanced', source: 'timings', listed: CHROMIUM.length });
    expect(one.kept as number).toBe(ran(first.tests).length);
    expect(two.kept as number).toBe(ran(second.tests).length);
    expect(one.listingHash).toBe(two.listingHash);
    expect(one.splitHash).toBe(two.splitHash);
    expect(one.timingsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(one.timingsHash).toBe(two.timingsHash);
  }, 240_000);

  it('lets Playwright split the run from a file it cannot read, and fails a strict shard before any test', async () => {
    fs.writeFileSync(timingsPath, JSON.stringify({ kind: 'timings', version: 99, tests: [] }));
    const plain = await runShards({ BALANCE: '1' });
    expect(plain.first.output).toContain('is not a timings file this version of @piwitests/shards reads');
    expect(plain.first.output).toContain('Playwright splits this run.');
    expect([...ran(plain.first.tests), ...ran(plain.second.tests)].sort()).toEqual([...CHROMIUM].sort());
    expect(readRecord(1).split).toMatchObject({
      kind: 'playwright',
      reason: expect.stringContaining('the timings file did not split it'),
    });

    const strict = await run(['--shard=1/2'], { BALANCE: 'strict' });
    expect(strict.output).toMatch(/Could not balance the shards \(.+\), and balanceShards is 'strict'\./);
    expect(strict.tests).toEqual([]);
  }, 240_000);
});

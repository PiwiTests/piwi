import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { expect, test } from '@playwright/test';
import type { LeversEnv } from './cli-project/levers.config';

// What a lever changes in a real run, against the same tests on `@playwright/test`'s `test`.

const project = join(__dirname, 'cli-project');

/** What the JSON reporter writes, as far as these tests read it. */
interface Attempt {
  status: string;
  attachments: Array<{ name: string; path?: string }>;
  stdout: Array<{ text: string }>;
}
interface Suite {
  suites?: Suite[];
  specs?: Array<{ title: string; tests: Array<{ results: Attempt[] }> }>;
}

/** Runs the project's tests of `file`, on turbo's `test` when `preset` is given (`''` for none), else on stock's. */
function run(file: string, preset: string | undefined, env: LeversEnv & { PIWI_TURBO?: string } = {}) {
  const inherited = Object.entries(process.env).filter(
    ([key]) => !/^(TEST_|PW_|PWTEST|PLAYWRIGHT(?!_BROWSERS_PATH$)|PIWI_|LEVERS_)/.test(key),
  );
  const outputDir = test.info().outputPath(preset ?? 'stock');
  const cli = require.resolve('@playwright/test/cli');
  const args = [cli, 'test', file, '--config=levers.config.ts', '--reporter=json'];
  const { stdout, stderr } = spawnSync(process.execPath, args, {
    cwd: project,
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...Object.fromEntries(inherited), LEVERS_PRESET: preset, LEVERS_OUTPUT: outputDir, ...env },
  });
  const report = JSON.parse(stdout) as Suite & { errors: unknown[] };
  expect(report.errors, stderr).toEqual([]);
  const results: Array<Attempt & { title: string }> = [];
  const collect = (suite: Suite) => {
    for (const { title, tests } of suite.specs ?? [])
      for (const attempt of tests.flatMap((each) => each.results)) results.push({ ...attempt, title });
    suite.suites?.forEach(collect);
  };
  collect(report);
  return {
    statuses: Object.fromEntries(results.map(({ title, status }) => [title, status])),
    printed: results.flatMap((result) => result.stdout.map(({ text }) => text)).join(''),
    /** Each test's screenshots: the file in the output folder, and a hash of the image. */
    screenshots: Object.fromEntries(
      results.map(({ title, attachments }) => [
        title,
        attachments
          .filter(({ name }) => name === 'screenshot')
          .map(({ path }) => {
            expect(path && relative(outputDir, path), 'a screenshot is a file in the output folder').not.toMatch(
              /^\.\./,
            );
            return `${basename(path!)} ${createHash('sha1').update(readFileSync(path!)).digest('hex')}`;
          })
          .sort(),
      ]),
    ),
  };
}

test.describe('failureScreenshots', () => {
  const use = { LEVERS_USE: JSON.stringify({ screenshot: 'only-on-failure' }) };

  test('keeps the screenshots stock Playwright keeps, and takes none of a passing test', () => {
    test.setTimeout(120_000);
    const stock = run('screenshots.check.ts', undefined, use);
    expect(stock.printed).toContain('screenshot of a passing test');
    const kept = Object.entries(stock.screenshots).map(([title, files]) => [title, files.length]);
    expect(Object.fromEntries(kept)).toEqual({
      passes: 0,
      'fails with two pages open': 2,
      'fails on a page of its own': 1,
      'closes a page of its own, then fails': 2,
      'is expected to fail, and passes': 1,
      'fails before the hook cleans its page up': 1,
      'ends well': 1,
    });
    for (const preset of ['safe', 'fast']) {
      const turbo = run('screenshots.check.ts', preset, use);
      expect(turbo.statuses, preset).toEqual(stock.statuses);
      expect(turbo.screenshots, preset).toEqual(stock.screenshots);
      expect(turbo.printed, preset).not.toContain('screenshot of a passing test');
    }
  });

  test('screenshots a failed test of a config that takes none, when named', () => {
    const named = run('screenshots.check.ts', '', { LEVERS_OPTIONS: JSON.stringify({ failureScreenshots: true }) });
    expect(named.screenshots['fails with two pages open']).toHaveLength(2);
    expect(named.screenshots.passes).toHaveLength(0);
    expect(named.printed).not.toContain('screenshot of a passing test');
  });
});

test.describe('context reuse', () => {
  test("is Playwright's own option too, and gets turbo's reset however it was asked for", () => {
    test.setTimeout(120_000);
    // The test server of UI mode and the editors asks for it with `_optionContextReuseMode`.
    for (const use of [{ reuseContext: true }, { _optionContextReuseMode: 'when-possible' }]) {
      const reused = run('reuse.check.ts', '', { LEVERS_USE: JSON.stringify(use) });
      expect(reused.printed, JSON.stringify(use)).toContain('same context: true');
      expect(reused.statuses, JSON.stringify(use)).toEqual({
        'leaves the context offline': 'passed',
        'starts online': 'passed',
      });
    }
    expect(run('reuse.check.ts', '').printed).toContain('same context: false');
  });
});

test('reducedMotion reaches a project with context options of its own', () => {
  const env = { LEVERS_PROJECT_USE: JSON.stringify({ contextOptions: { locale: 'fr-FR' } }) };
  expect(run('motion.check.ts', 'fast', env).printed).toContain('reduced motion: true, locale: fr-FR');
  const own = { LEVERS_PROJECT_USE: JSON.stringify({ contextOptions: { reducedMotion: 'no-preference' } }) };
  expect(run('motion.check.ts', 'fast', own).printed).toContain('reduced motion: false');
});

test('PIWI_TURBO=0 runs the tests as stock Playwright does, whatever the config asks of the fixtures', () => {
  test.setTimeout(120_000);
  const use = { reuseContextWithReset: true, fastReset: true, instantAnimations: true, screenshot: 'only-on-failure' };
  const env = { LEVERS_USE: JSON.stringify(use) };
  const on = run('reuse.check.ts', 'max', env);
  expect(on.printed).toContain('same context: true');
  const off = { ...env, PIWI_TURBO: '0' };
  expect(run('reuse.check.ts', 'max', off).printed).toContain('same context: false');
  expect(run('motion.check.ts', 'max', off).printed).toContain('reduced motion: false');
  expect(run('screenshots.check.ts', 'max', off).printed).toContain('screenshot of a passing test');
});

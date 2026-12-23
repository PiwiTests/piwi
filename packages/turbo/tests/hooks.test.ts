import { expect, test } from 'vitest';
import { checkVersion, sourceOf } from '../src/hooks/playwright';
import { validIntervals } from '../src/hooks/retries';
import { TESTED_VERSIONS } from '../src/versions';

test('accepts only tested Playwright versions, unless told otherwise', () => {
  expect(() => checkVersion(TESTED_VERSIONS[0]!)).not.toThrow();
  expect(() => checkVersion('1.0.0')).toThrow(/tested with playwright-core .* and 1\.0\.0 is installed/);
  expect(() => checkVersion('1.0.0', true)).not.toThrow();
});

test('accepts retry intervals only as a non-empty list of milliseconds', () => {
  expect(validIntervals([10, 20])).toEqual([10, 20]);
  expect(validIntervals(undefined)).toBeUndefined();
  for (const bad of [[], [-1], ['10'], 50, [Number.NaN]]) expect(() => validIntervals(bad)).toThrow(/retryIntervals/);
});

test('reads a shape without the numbers a bundler adds to a variable', () => {
  const builds = ['progress', 'progress2', 'progress13'].map(
    (name) => `async reset(${name}) { await this.tab2.goto(${name}, "x1", [20, 50]); send({ arg: arg2, ${name} }); }`,
  );
  const shapes = new Set(builds.map(sourceOf));
  expect([...shapes]).toEqual([
    'async reset(progress) { await this.tab2.goto(progress, "x", [20, 50]); send({ arg, progress }); }',
  ]);
});

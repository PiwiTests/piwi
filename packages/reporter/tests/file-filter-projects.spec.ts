import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  fileFilterReader,
  playwrightFileMatching,
  runsOtherGlobalSetups,
  testCommandFileFilters,
  type PlaywrightFileMatching,
} from '../src/internal/support/file-filter-projects.js';

/**
 * The projects a `playwright test` command line's file filters leave with no test file, read with the installed
 * Playwright's own readers over a real folder: a filter is a regular expression matched against each file's absolute
 * path, case-insensitive and anywhere in it, its `:line` cut off, and a file counts only when it has a test file's
 * extension, the project's `testMatch` takes it and its `testIgnore` does not. Nothing is ruled out where that is not
 * certain: another command, a command line that does not read one way (a `--`, short options run together, an option
 * Playwright's table does not hold, a value that could be a filter), watch mode, a Playwright without the readers, a
 * project whose `testDir` or `testMatch` is unknown, a `.js` file that names a source map, and a walk past its bounds.
 * A run with a global setup beside Piwi's rules out nothing either.
 */

const DEFAULT_MATCH = '**/*.@(spec|test).?(c|m)[jt]s?(x)';
const PW = ['node', '/app/node_modules/.bin/playwright', 'test'];

let root = '';

function write(file: string, text = ''): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

function project(name: string, testDir: string, more: Record<string, unknown> = {}) {
  return { name, testDir: path.join(root, testDir), testMatch: DEFAULT_MATCH, testIgnore: [], ...more };
}

/** The names of the projects `args`, given to `playwright test`, leave with no test file. */
function emptyUnder(
  projects: Array<ReturnType<typeof project>>,
  args: string[],
  options: Parameters<typeof fileFilterReader>[1] = {},
): string[] {
  const reader = fileFilterReader([...PW, ...args], { env: {}, ...options });
  return projects.filter((p) => reader?.leavesEmpty(p) && !reader.gaveUp).map((p) => p.name);
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-file-filters-'));
  write('tests/e2e/shop.spec.ts');
  write('tests/e2e/helpers.ts');
  write('tests/e2e/orders.spec.json');
  write('tests/api/orders.spec.ts');
  write('tests/api/node_modules/dep/vendored.spec.ts');
  write('tests/setup/seed.setup.ts');
  write('dist/compiled.spec.js', 'test();\n//# sourceMappingURL=compiled.spec.js.map\n');
  write('plain/plain.spec.js', 'test();\n');
  for (let i = 0; i < 30; i++) write(`many/folder-${i}/page.spec.ts`);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the projects the file filters leave with no test file', () => {
  const e2e = () => project('e2e', 'tests/e2e');
  const api = () => project('api', 'tests/api');

  it('finds Playwright’s own readers', () => {
    expect(playwrightFileMatching()).not.toBeNull();
  });

  it('rules out a project none of whose test files a filter matches', () => {
    expect(emptyUnder([e2e(), api()], ['tests/api/'])).toEqual(['e2e']);
    expect(emptyUnder([e2e(), api()], ['tests/e2e/shop.spec.ts:3'])).toEqual(['api']);
    expect(emptyUnder([e2e(), api()], ['tests/api/', 'shop'])).toEqual([]);
    expect(emptyUnder([e2e(), api()], ['--grep', 'shop', '-j', '2', '--project', 'e2e', 'api', '-x'])).toEqual([]);
    expect(emptyUnder([e2e(), api()], ['-c', 'pw.config.ts', '--shard=1/2', 'tests/api/', '--headed'])).toEqual([
      'e2e',
    ]);
  });

  it('reads a filter as a regular expression matched anywhere in the path, ignoring case', () => {
    expect(emptyUnder([e2e(), api()], ['ORDERS'])).toEqual(['e2e']);
    expect(emptyUnder([e2e(), api()], ['sh.p\\.spec\\.ts$'])).toEqual(['api']);
    expect(emptyUnder([e2e(), api()], ['/e2e\\/shop/'])).toEqual(['api']);
  });

  it('counts only the files the project takes: a test file’s extension, testMatch, testIgnore, none in node_modules', () => {
    // helpers.ts holds no test: testMatch leaves it out.
    expect(emptyUnder([e2e()], ['helpers'])).toEqual(['e2e']);
    // A testMatch that takes every file still takes none without a test file's extension.
    expect(emptyUnder([project('e2e', 'tests/e2e', { testMatch: /orders/ })], ['orders'])).toEqual(['e2e']);
    expect(emptyUnder([project('e2e', 'tests/e2e', { testIgnore: /shop/ })], ['sh.p\\.spec\\.ts$'])).toEqual(['e2e']);
    expect(emptyUnder([project('setup', 'tests', { testMatch: /seed\.setup\.ts/ })], ['tests/api/'])).toEqual([
      'setup',
    ]);
    expect(emptyUnder([api()], ['vendored'])).toEqual(['api']);
  });

  it('rules out a project whose testDir does not exist, which Playwright runs no test of', () => {
    expect(emptyUnder([project('gone', 'tests/gone')], ['tests/api/'])).toEqual(['gone']);
  });

  it('keeps a project a .js file of which names a source map, whose sources Playwright matches instead', () => {
    expect(emptyUnder([project('compiled', 'dist')], ['source-dir/'])).toEqual([]);
    expect(emptyUnder([project('plain', 'plain')], ['source-dir/'])).toEqual(['plain']);
  });

  it('walks a folder once, and gives up past its bounds, ruling out nothing', () => {
    const many = project('many', 'many');
    const reader = fileFilterReader([...PW, 'late'], { env: {} })!;
    expect(reader.leavesEmpty(many)).toBe(true);
    // A file written after the walk is not seen: each folder is walked once a run.
    write('many/late.spec.ts');
    try {
      expect(reader.leavesEmpty({ ...many, testIgnore: /never/ })).toBe(true);
    } finally {
      fs.rmSync(path.join(root, 'many', 'late.spec.ts'));
    }
    expect(emptyUnder([many], ['tests/api/'], { limits: { entries: 40, ms: 60_000 } })).toEqual([]);
    let clock = 0;
    const slow = fileFilterReader([...PW, 'tests/api/'], {
      env: {},
      limits: { entries: 1000, ms: 50 },
      now: () => (clock += 10),
    })!;
    expect(slow.leavesEmpty(many)).toBe(false);
    expect(slow.gaveUp).toBe(true);
    // Once a walk gave up, no project counts as ruled out.
    expect(slow.leavesEmpty(e2e())).toBe(false);
  });

  it('rules out nothing where it cannot be certain', () => {
    expect(emptyUnder([e2e(), api()], [])).toEqual([]);
    expect(emptyUnder([e2e(), api()], ['tests/api/'], { env: { PWTEST_WATCH: '1' } })).toEqual([]);
    expect(emptyUnder([project('e2e', 'tests/e2e', { testMatch: undefined })], ['tests/api/'])).toEqual([]);
    expect(emptyUnder([{ ...e2e(), testDir: 'tests/e2e' }], ['tests/api/'])).toEqual([]);
    expect(emptyUnder([e2e()], ['tests/api/'], { matching: null })).toEqual([]);
    // A filter that is no regular expression, which Playwright refuses.
    expect(emptyUnder([e2e()], ['tests/(api'])).toEqual([]);
    for (const command of ['test-server', 'run-test-mcp-server']) {
      expect(fileFilterReader(['node', 'playwright', command, 'tests/api/'], { env: {} })).toBeNull();
    }
  });

  it('rules out nothing for a command line that does not read one way', () => {
    // Playwright 1.65 passes what follows `--` to the tests, where 1.59 read it as filters.
    expect(emptyUnder([e2e(), api()], ['--', '--env', 'staging'])).toEqual([]);
    expect(emptyUnder([e2e(), api()], ['tests/api/', '--', 'orders'])).toEqual([]);
    // Short options run together, and an option outside Playwright's table: the arguments after them are not known.
    expect(emptyUnder([e2e(), api()], ['-xj', '4', 'tests/api/'])).toEqual([]);
    expect(emptyUnder([e2e(), api()], ['-j4', 'tests/api/'])).toEqual([]);
    expect(emptyUnder([e2e(), api()], ['--env', 'staging', 'tests/api/'])).toEqual([]);
    // An option whose value is optional, followed by what may be its value or a filter.
    expect(emptyUnder([e2e(), api()], ['--only-changed', 'tests/api/'])).toEqual([]);
    expect(emptyUnder([e2e(), api()], ['--project=api', 'tests/api/'])).toEqual([]);
    expect(emptyUnder([e2e(), api()], ['--grep', '-x', 'tests/api/'])).toEqual([]);
    expect(testCommandFileFilters(['node', 'playwright', '-c', 'pw.config.ts', 'test', 'tests/api/'])).toBeNull();
  });

  it('reads the filters of the test command alone, not the values of its options', () => {
    expect(testCommandFileFilters([...PW, '--grep', 'shop', '-c', 'pw.config.ts', 'tests/api/'])).toEqual([
      'tests/api/',
    ]);
    expect(testCommandFileFilters([...PW, '--only-changed', '--headed', 'tests/api/'])).toEqual(['tests/api/']);
    expect(testCommandFileFilters(['node', 'playwright', 'merge-reports', 'blob-report'])).toBeNull();
  });

  it('takes the readers it is given', () => {
    const matching: PlaywrightFileMatching = {
      parseLocationArg: (arg) => ({ file: arg }),
      forceRegExp: (pattern) => new RegExp(pattern),
      createFileMatcher: () => () => false,
    };
    expect(emptyUnder([e2e()], ['shop'], { matching })).toEqual(['e2e']);
  });
});

describe('the global setups of a run', () => {
  const internal = Symbol('configInternalSymbol');

  it('counts Playwright’s own list of them, and every other one when it cannot be read', () => {
    expect(runsOtherGlobalSetups({ [internal]: { globalSetups: ['/p/piwi.js'] } })).toBe(false);
    expect(runsOtherGlobalSetups({ [internal]: { globalSetups: ['/p/piwi.js', '/p/seed.ts'] } })).toBe(true);
    expect(runsOtherGlobalSetups({ globalSetup: '/p/piwi.js' })).toBe(true);
    expect(runsOtherGlobalSetups(null)).toBe(true);
  });
});

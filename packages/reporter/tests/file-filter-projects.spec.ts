import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  playwrightFileMatching,
  projectsFiltersLeaveEmpty,
  testCommandFileFilters,
} from '../src/internal/support/file-filter-projects.js';

/**
 * The projects a `playwright test` command line's file filters leave with no test file, read with the installed
 * Playwright's own readers over a real folder: a filter is a regular expression matched against each file's absolute
 * path, case-insensitive and anywhere in it, its `:line` cut off, and a file counts only when the project's `testMatch`
 * takes it and its `testIgnore` does not. Nothing is ruled out where that is not certain: another command, watch mode,
 * a Playwright without the readers, a project whose `testDir` or `testMatch` is unknown, and a `.js` file that names a
 * source map.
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
  env: NodeJS.ProcessEnv = {},
): string[] {
  return [...projectsFiltersLeaveEmpty(projects, [...PW, ...args], env)].map((p) => p.name);
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-file-filters-'));
  write('tests/e2e/shop.spec.ts');
  write('tests/e2e/helpers.ts');
  write('tests/api/orders.spec.ts');
  write('tests/api/node_modules/dep/vendored.spec.ts');
  write('tests/setup/seed.setup.ts');
  write('dist/compiled.spec.js', 'test();\n//# sourceMappingURL=compiled.spec.js.map\n');
  write('plain/plain.spec.js', 'test();\n');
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
  });

  it('reads a filter as a regular expression matched anywhere in the path, ignoring case', () => {
    expect(emptyUnder([e2e(), api()], ['ORDERS'])).toEqual(['e2e']);
    expect(emptyUnder([e2e(), api()], ['sh.p\\.spec\\.ts$'])).toEqual(['api']);
    expect(emptyUnder([e2e(), api()], ['/e2e\\/shop/'])).toEqual(['api']);
  });

  it('counts only the files the project takes: testMatch, testIgnore, and none in node_modules', () => {
    // helpers.ts holds no test: testMatch leaves it out.
    expect(emptyUnder([e2e()], ['helpers'])).toEqual(['e2e']);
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

  it('rules out nothing where it cannot be certain', () => {
    expect(emptyUnder([e2e(), api()], [])).toEqual([]);
    expect(emptyUnder([e2e(), api()], ['tests/api/'], { PWTEST_WATCH: '1' })).toEqual([]);
    expect(emptyUnder([project('e2e', 'tests/e2e', { testMatch: undefined })], ['tests/api/'])).toEqual([]);
    expect(emptyUnder([{ ...e2e(), testDir: 'tests/e2e' }], ['tests/api/'])).toEqual([]);
    expect([...projectsFiltersLeaveEmpty([e2e()], [...PW, 'tests/api/'], {}, null)]).toEqual([]);
    // A filter that is no regular expression, which Playwright refuses.
    expect(emptyUnder([e2e()], ['tests/(api'])).toEqual([]);
    for (const command of ['test-server', 'run-test-mcp-server']) {
      expect([...projectsFiltersLeaveEmpty([e2e()], ['node', 'playwright', command, 'tests/api/'], {})]).toEqual([]);
    }
  });

  it('reads the filters of the test command alone, not the values of its options', () => {
    expect(testCommandFileFilters([...PW, '--grep', 'shop', '-c', 'pw.config.ts', 'tests/api/'])).toEqual([
      'tests/api/',
    ]);
    expect(testCommandFileFilters(['node', 'playwright', 'merge-reports', 'blob-report'])).toBeNull();
  });
});

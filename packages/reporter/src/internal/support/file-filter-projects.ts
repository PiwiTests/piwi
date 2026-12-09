/**
 * The projects a `playwright test` command line's positional file filters (`playwright test tests/api/`) leave with no
 * test file, read before Playwright loads the test files: Piwi's global setup checks no base URL of theirs.
 *
 * The filters are read as Playwright reads them: each one, its `:line:column` cut off (`parseLocationArg`), is a
 * regular expression (`forceRegExp`) matched against a file's absolute path, with Playwright's own `createFileMatcher`;
 * a file Playwright would take is one under the project's `testDir` that its `testMatch` takes and its `testIgnore`
 * does not. These three come from the runner's own `playwright/lib/util`, so each version reads them its own way; a
 * Playwright without them rules out no project.
 *
 * A project is ruled out only when no file can match. The walk leaves out, as Playwright does, the files in a
 * `node_modules` folder and those reached through a link, and keeps the ones Playwright's `.gitignore` rules and test
 * file extensions leave out; a `.js` file that names a source map counts as a match, since Playwright matches the
 * filters against the sources the map names. Nothing is ruled out for another command than `test` (the test server,
 * the test MCP server), in watch mode (`PWTEST_WATCH`), whose filters change as it runs, nor for a project whose
 * `testDir` or `testMatch` this cannot read. The grep filters, `--last-failed`, `--only-changed` and `--test-list`
 * narrow the run further, and are not read here.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { resolvePlaywrightPackageJson } from '../capture/quiet-capture.js';
import { detectCliFileFilters } from './cli-filters.js';

/** The part of a Playwright project the walk reads. */
export interface FileFilterProject {
  testDir?: unknown;
  testMatch?: unknown;
  testIgnore?: unknown;
}

type FileMatcher = (file: string) => boolean;

/** Playwright's own readers of a file filter and of a project's `testMatch` and `testIgnore`. */
export interface PlaywrightFileMatching {
  parseLocationArg(arg: string): { file: string };
  forceRegExp(pattern: string): RegExp;
  createFileMatcher(patterns: unknown): FileMatcher;
}

/** Playwright's readers, found on first use; null when this Playwright offers none. */
let found: PlaywrightFileMatching | null | undefined;

/** Playwright's readers of file filters, from the runner's `playwright/lib/util`; null when it has none. */
export function playwrightFileMatching(): PlaywrightFileMatching | null {
  if (found !== undefined) return found;
  found = null;
  try {
    const playwright = resolvePlaywrightPackageJson();
    const util = playwright
      ? (createRequire(playwright)(path.join(path.dirname(playwright), 'lib', 'util.js')) as Record<string, unknown>)
      : null;
    if (
      typeof util?.parseLocationArg === 'function' &&
      typeof util.forceRegExp === 'function' &&
      typeof util.createFileMatcher === 'function'
    ) {
      found = util as unknown as PlaywrightFileMatching;
    }
  } catch {
    // A Playwright layout without them: every project stays.
  }
  return found;
}

/**
 * The file filters of a `playwright test` command line, or null for another command (the first argument that is not
 * an option names it).
 */
export function testCommandFileFilters(argv: readonly string[]): string[] | null {
  if (argv.slice(2).find((arg) => !arg.startsWith('-')) !== 'test') return null;
  return detectCliFileFilters([...argv]);
}

/** Whether a `.js` file names a source map, whose sources Playwright matches the filters against in its place. */
function namesSourceMap(file: string): boolean {
  try {
    return fs.readFileSync(file, 'utf8').includes('sourceMappingURL');
  } catch {
    return true;
  }
}

/**
 * The files under `testDir` but those in a `node_modules` folder and those reached through a link, as Playwright
 * walks it: none when it does not exist or is no folder, null when it cannot be read.
 */
function filesUnder(testDir: string): string[] | null {
  let root: fs.Stats;
  try {
    root = fs.statSync(testDir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
  if (!root.isDirectory()) return [];
  const files: string[] = [];
  const visit = (dir: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !visit(file)) return false;
      } else if (entry.isFile()) {
        files.push(file);
      }
    }
    return true;
  };
  return visit(testDir) ? files : null;
}

/**
 * The projects of `projects` that the file filters of the runner's command line (`argv`, `runnerArgv`) leave with no
 * test file, for certain; empty when the command line has none, or names another command than `test`.
 */
export function projectsFiltersLeaveEmpty<T extends FileFilterProject>(
  projects: readonly T[],
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  matching: PlaywrightFileMatching | null = playwrightFileMatching(),
): Set<T> {
  const empty = new Set<T>();
  const filters = testCommandFileFilters(argv);
  if (!filters?.length || env.PWTEST_WATCH || !matching) return empty;
  try {
    const filtered = matching.createFileMatcher(
      filters.map((filter) => matching.forceRegExp(matching.parseLocationArg(filter).file)),
    );
    const walked = new Map<string, string[] | null>();
    for (const project of projects) {
      const { testDir } = project;
      if (typeof testDir !== 'string' || !path.isAbsolute(testDir) || project.testMatch === undefined) continue;
      if (!walked.has(testDir)) walked.set(testDir, filesUnder(testDir));
      const files = walked.get(testDir);
      if (!files) continue;
      const testMatch = matching.createFileMatcher(project.testMatch);
      const testIgnore = matching.createFileMatcher(project.testIgnore ?? []);
      const matches = files.some(
        (file) =>
          !testIgnore(file) && testMatch(file) && (filtered(file) || (file.endsWith('.js') && namesSourceMap(file))),
      );
      if (!matches) empty.add(project);
    }
  } catch {
    // A filter or a pattern Playwright's readers refuse: every project stays.
    empty.clear();
  }
  return empty;
}

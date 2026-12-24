/**
 * Which projects a `playwright test` command line's positional file filters (`playwright test tests/api/`) leave with
 * no test file, read before Playwright loads the test files: Piwi's global setup checks no base URL of theirs.
 *
 * The filters are read as Playwright reads them: each one, its `:line:column` cut off (`parseLocationArg`), is a
 * regular expression (`forceRegExp`) matched against a file's absolute path, with Playwright's own `createFileMatcher`;
 * a file Playwright would take is one under the project's `testDir` with a test file's extension that its `testMatch`
 * takes and its `testIgnore` does not. These three come from the runner's own `playwright/lib/util`, so each version
 * reads them its own way; a Playwright without them rules out no project.
 *
 * A project is ruled out only when no file can match. The walk leaves out, as Playwright does, the files in a
 * `node_modules` folder and those reached through a link, and keeps the ones Playwright's `.gitignore` rules leave
 * out; a `.js` file that names a source map counts as a match, since Playwright matches the filters against the
 * sources the map names. Past `MAX_WALK_ENTRIES` entries or `MAX_WALK_MS` of walking, no project asked from then on is ruled out.
 *
 * Nothing is ruled out unless the whole command line reads one way: the `test` command first, then only options of
 * Playwright's table (`ARITY`), each taking its value as written, no `--` and no short options run together. Nor in
 * watch mode (`PWTEST_WATCH`), whose filters change as it runs, nor for a project whose `testDir` or `testMatch` this
 * cannot read; the caller rules out nothing either while a setup that runs after the walk may write test files. The
 * grep filters, `--last-failed`, `--only-changed` and `--test-list` narrow the run further, and are not read here.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { resolvePlaywrightPackageJson } from '../capture/quiet-capture.js';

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

/** The most files and folders the walks of a run visit, and how long they take at most, before nothing is ruled out. */
export const MAX_WALK_ENTRIES = 20_000;
export const MAX_WALK_MS = 1000;

/** The extensions of a test file, as Playwright collects them (`collectFilesForProject`). */
const TEST_EXTENSIONS = new Set([
  '.js',
  '.ts',
  '.mjs',
  '.mts',
  '.cjs',
  '.cts',
  '.jsx',
  '.tsx',
  '.mjsx',
  '.mtsx',
  '.cjsx',
  '.ctsx',
]);

/**
 * The options of `playwright test`, from Playwright 1.59 on: `value` takes the next argument, `optional` takes it
 * unless it is an option, `flag` takes none, `variadic` takes every argument up to the next option.
 */
const ARITY: ReadonlyMap<string, 'value' | 'optional' | 'flag' | 'variadic'> = new Map([
  ...[
    '--add-reporter',
    '--browser',
    '-c',
    '--config',
    '--global-timeout',
    '-g',
    '--grep',
    '-G',
    '--grep-invert',
    '--last-failed-file',
    '--max-failures',
    '--output',
    '--repeat-each',
    '--reporter',
    '--retries',
    '--run-agents',
    '--shard',
    '--test-list',
    '--test-list-invert',
    '--timeout',
    '--trace',
    '--tsconfig',
    '--ui-host',
    '--ui-port',
    '--update-source-method',
    '-j',
    '--workers',
  ].map((name) => [name, 'value'] as const),
  ...['--debug', '--only-changed', '--shuffle', '-u', '--update-snapshots'].map((name) => [name, 'optional'] as const),
  ...[
    '--fail-on-flaky-tests',
    '--forbid-only',
    '--fully-parallel',
    '--headed',
    '--ignore-snapshots',
    '--last-failed',
    '--list',
    '--no-deps',
    '--pass-with-no-tests',
    '--quiet',
    '--ui',
    '-x',
  ].map((name) => [name, 'flag'] as const),
  ['--project', 'variadic'],
]);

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
 * The file filters of a `playwright test` command line (`argv` holds the executable and the script first); null for
 * another command, and for one that does not read one way: an option outside `ARITY`, short options run together, a
 * `--`, a value that could be an option or a filter.
 */
export function testCommandFileFilters(argv: readonly string[]): string[] | null {
  const args = argv.slice(2);
  if (args[0] !== 'test') return null;
  const files: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('-')) {
      files.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const arity = ARITY.get(name);
    if (!arity || (!name.startsWith('--') && eq > 0)) return null;
    const next = args[i + 1];
    const takesNext = next !== undefined && !next.startsWith('-');
    if (arity === 'flag') {
      if (eq > 0) return null;
    } else if (arity === 'value') {
      if (eq > 0) continue;
      if (!takesNext) return null;
      i++;
    } else if (arity === 'optional') {
      // The next argument may be the option's value or a filter.
      if (eq < 0 && takesNext) return null;
    } else if (eq > 0) {
      // `--project=name` takes no more: an argument after it would be read either way.
      if (takesNext) return null;
    } else {
      if (!takesNext) return null;
      while (args[i + 1] !== undefined && !args[i + 1]!.startsWith('-')) i++;
    }
  }
  return files;
}

/** Whether a `.js` file names a source map, whose sources Playwright matches the filters against in its place. */
function namesSourceMap(file: string): boolean {
  try {
    return fs.readFileSync(file, 'utf8').includes('sourceMappingURL');
  } catch {
    return true;
  }
}

/** What the file filters of a run leave of each project. */
export interface FileFilterReader {
  /** Whether `project` holds no test file the filters match, for certain; false when it cannot tell. */
  leavesEmpty(project: FileFilterProject): boolean;
  /** Whether a walk went past `MAX_WALK_ENTRIES` or `MAX_WALK_MS`: no project asked from then on counts as ruled out. */
  readonly gaveUp: boolean;
}

/**
 * A reader of what the file filters of the runner's command line (`argv`, `runnerArgv`) leave of each project, which
 * walks a project's `testDir` as it is first asked about it; null when they can rule out none.
 */
export function fileFilterReader(
  argv: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    matching?: PlaywrightFileMatching | null;
    limits?: { entries: number; ms: number };
    now?: () => number;
  } = {},
): FileFilterReader | null {
  const filters = testCommandFileFilters(argv);
  const matching = options.matching === undefined ? playwrightFileMatching() : options.matching;
  if (!filters?.length || (options.env ?? process.env).PWTEST_WATCH || !matching) return null;
  let filtered: FileMatcher;
  try {
    filtered = matching.createFileMatcher(
      filters.map((filter) => matching.forceRegExp(matching.parseLocationArg(filter).file)),
    );
  } catch {
    // A filter Playwright refuses: it fails the run on it.
    return null;
  }
  const limits = options.limits ?? { entries: MAX_WALK_ENTRIES, ms: MAX_WALK_MS };
  const now = options.now ?? Date.now;
  let visited = 0;
  let walking = 0;
  let gaveUp = false;
  const walked = new Map<string, string[] | null>();
  const answers = new Map<FileFilterProject, boolean>();

  /** The files of `testDir` with a test file's extension; none when it does not exist, null when it cannot be read. */
  const testFilesUnder = (testDir: string): string[] | null => {
    let root: fs.Stats;
    try {
      root = fs.statSync(testDir);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
    }
    if (!root.isDirectory()) return [];
    const began = now();
    const files: string[] = [];
    const visit = (dir: string): boolean => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return false;
      }
      visited += entries.length;
      if (visited > limits.entries || walking + now() - began > limits.ms) {
        gaveUp = true;
        return false;
      }
      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules' && !visit(file)) return false;
        } else if (entry.isFile() && TEST_EXTENSIONS.has(path.extname(entry.name))) {
          files.push(file);
        }
      }
      return true;
    };
    const read = visit(testDir);
    walking += now() - began;
    return read ? files : null;
  };

  const leavesEmpty = (project: FileFilterProject): boolean => {
    const { testDir } = project;
    if (gaveUp || typeof testDir !== 'string' || !path.isAbsolute(testDir) || project.testMatch === undefined) {
      return false;
    }
    const known = answers.get(project);
    if (known !== undefined) return known;
    if (!walked.has(testDir)) walked.set(testDir, testFilesUnder(testDir));
    const files = walked.get(testDir);
    let empty = false;
    if (files && !gaveUp) {
      try {
        const testMatch = matching.createFileMatcher(project.testMatch);
        const testIgnore = matching.createFileMatcher(project.testIgnore ?? []);
        empty = !files.some(
          (file) =>
            !testIgnore(file) && testMatch(file) && (filtered(file) || (file.endsWith('.js') && namesSourceMap(file))),
        );
      } catch {
        // A pattern Playwright's readers refuse: the project stays.
      }
    }
    answers.set(project, empty);
    return empty;
  };

  return {
    leavesEmpty,
    get gaveUp() {
      return gaveUp;
    },
  };
}

/** Playwright's own record of a config, which holds what the config a global setup is handed leaves out. */
function internalConfig(config: object | null | undefined): { globalSetups?: unknown; globalTeardowns?: unknown } {
  const symbol =
    config && Object.getOwnPropertySymbols(config).find((key) => key.description === 'configInternalSymbol');
  return (symbol && (config as Record<symbol, object | undefined>)[symbol]) || {};
}

/**
 * Whether the run has a global setup beside the one running now, from Playwright's own list of them (the config's
 * `globalSetup` names the first alone); true when that list cannot be read.
 */
export function runsOtherGlobalSetups(config: object | null | undefined): boolean {
  const { globalSetups } = internalConfig(config);
  return !Array.isArray(globalSetups) || globalSetups.length > 1;
}

/** The files of the run's global setups and global teardowns, from Playwright's own lists; none it cannot read. */
export function globalModules(config: object | null | undefined): { setups: string[]; teardowns: string[] } {
  const files = (list: unknown) => (Array.isArray(list) ? list.filter((file) => typeof file === 'string') : []);
  const { globalSetups, globalTeardowns } = internalConfig(config);
  return { setups: files(globalSetups), teardowns: files(globalTeardowns) };
}

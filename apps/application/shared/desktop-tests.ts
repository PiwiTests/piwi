/**
 * Desktop build: the tests of a project's linked folder as the Runs window lists them (`GET /api/desktop/tests`), the
 * cases a run of some of them names (`POST /api/desktop/tests/run`) and the tests it watches (`PUT
 * /api/desktop/tests/watch`), each run again once a file its spec imports changes. The listing is Playwright's own
 * (`--list --reporter=json`, `listFolderTests` of `@piwitests/editor/json-listing`); a run starts in the main window as
 * a person's run, as an agent's does (`agent-run` on the desktop event stream).
 */
import type { JsonListedTest } from '@piwitests/editor/json-listing';

export type DesktopListedTest = JsonListedTest;

/** What the window hears of a linked folder's tests. */
export interface DesktopTestsAnswer {
  projectId: number;
  /**
   * The linked folder, absolute, which each test's spec is relative to, as the hub spells the folder of a run in it
   * (`HubSession.root`); null when the window could not read the answer.
   */
  folder: string | null;
  tests: DesktopListedTest[];
  /** What Playwright could not load, a line each. */
  errors: string[];
  /** Why the listing failed (no config, Playwright missing, a timeout); null when it did not. */
  error: string | null;
  /** When the listing ran (ISO 8601); null before one did. */
  listedAt: string | null;
}

/**
 * A test, a `describe` block or a spec a run names: its spec relative to the linked folder, the line it starts on
 * (from 1; the whole spec when null), the `describe` titles and title of a test (the run takes that test alone; null
 * for a block or a spec), and the project it runs in alone (null for those a run without `--project` runs).
 */
export interface DesktopRunCase {
  file: string;
  line: number | null;
  titles: string[] | null;
  project: string | null;
}

/** What a change made while a run of watch mode goes on does: waits for its end, or stops it. */
export type DesktopWatchBusy = 'queue' | 'stop';

/** What the window asks to run or to watch. */
export interface DesktopTestsBody {
  projectId: number;
  cases: DesktopRunCase[];
  /** A watch's answer to a change during its run; the one set before when absent. */
  busy?: DesktopWatchBusy;
}

/** The tests a project watches. */
export interface DesktopTestsWatch {
  projectId: number;
  cases: DesktopRunCase[];
  busy: DesktopWatchBusy;
  /** Why watching stopped (the folder went, the watcher failed); null while it watches or watches nothing. */
  error: string | null;
}

/** The most cases one run or one watch names. */
export const MAX_RUN_CASES = 500;

/** The longest spec path, title and project name a case carries, in characters. */
const MAX_TEXT = 4096;

/** The most `describe` titles and title a case names its test by. */
const MAX_TITLES = 64;

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= MAX_TEXT;

/** A case as a body carries it, checked field by field; null when it is not one. */
export function desktopRunCaseOf(value: unknown): DesktopRunCase | null {
  if (typeof value !== 'object' || value === null) return null;
  const { file, line, titles, project } = value as Record<string, unknown>;
  if (!isText(file) || file.startsWith('-') || file.split(/[\\/]/).includes('..') || /^([a-z]:)?[\\/]/i.test(file)) {
    return null;
  }
  if (line !== null && (!Number.isInteger(line) || (line as number) < 1)) return null;
  if (
    titles !== null &&
    !(Array.isArray(titles) && titles.length > 0 && titles.length <= MAX_TITLES && titles.every(isText))
  ) {
    return null;
  }
  if (project !== null && !(typeof project === 'string' && project.length <= MAX_TEXT)) return null;
  return {
    file,
    line: line as number | null,
    titles: titles as string[] | null,
    project: project as string | null,
  };
}

/** A run or watch body, checked field by field; null when it is not one. `empty` lets a watch name no case. */
export function desktopTestsBodyOf(value: unknown, { empty = false } = {}): DesktopTestsBody | null {
  if (typeof value !== 'object' || value === null) return null;
  const { projectId, cases, busy } = value as Record<string, unknown>;
  if (!Number.isInteger(projectId) || (projectId as number) < 1) return null;
  if (!Array.isArray(cases) || cases.length > MAX_RUN_CASES || (!empty && cases.length === 0)) return null;
  if (busy !== undefined && busy !== 'queue' && busy !== 'stop') return null;
  const read = cases.map(desktopRunCaseOf);
  if (read.some((c) => c === null)) return null;
  return { projectId: projectId as number, cases: read as DesktopRunCase[], ...(busy ? { busy } : {}) };
}

/** The key of a case: two cases of one key name the same tests. */
export function desktopRunCaseKey(c: DesktopRunCase): string {
  return JSON.stringify([c.file, c.line, c.titles, c.project]);
}

/** A run's title in the Local runs tray, from what it runs and how many times it runs each (`repeatEach`). */
export function desktopTestsRunTitle(cases: readonly DesktopRunCase[], watched: boolean, repeatEach = 1): string {
  const first = cases[0];
  const nodes = new Set(cases.map((c) => desktopRunCaseKey({ ...c, project: null }))).size;
  const projects = cases.length > nodes ? ` in ${cases.length} projects` : '';
  const what =
    nodes === 1 && first
      ? `${first.titles?.at(-1) ?? first.file.split('/').pop() ?? first.file}${projects}`
      : `${nodes} tests`;
  const times = repeatEach > 1 ? ` ×${repeatEach}` : '';
  return watched ? `On change: ${what}${times}` : `Runs window: ${what}${times}`;
}

/**
 * A test a project's results name failed last, or else flaky among its latest executions (`getProjectTestCases`'s
 * status): its spec as the results store it, its `describe` titles and title.
 */
export interface StoredTestTurn {
  filePath: string;
  titles: string[];
  status: 'failed' | 'flaky';
}

/** What a team instance answers a connected app of a project's tests that failed last or are flaky. */
export interface TeamTestHistory {
  tests: StoredTestTurn[];
  /**
   * The spec paths the instance stores that share a file name with one of `tests`, each test's own path included: a
   * spec stored under several folders is matched by its path alone (`storedTurnsOfFile`).
   */
  files: string[];
  /** The instance holds more such tests, or such specs, than it sent. */
  truncated: boolean;
}

/** The most tests a team instance sends, and a connected app reads, of one project's history. */
export const MAX_TEAM_HISTORY_TESTS = 2000;
/** The most spec paths a team instance sends, and a connected app reads, beside them. */
export const MAX_TEAM_HISTORY_FILES = 2000;

/** The file name of a spec path. */
export const specFileName = (filePath: string): string => filePath.slice(filePath.lastIndexOf('/') + 1);

/** A team instance's answer, checked field by field; null when it is not one. */
export function teamTestHistoryOf(value: unknown): TeamTestHistory | null {
  if (typeof value !== 'object' || value === null) return null;
  const { tests, files, truncated } = value as Record<string, unknown>;
  if (!Array.isArray(tests) || !Array.isArray(files)) return null;
  const read: StoredTestTurn[] = [];
  for (const entry of tests.slice(0, MAX_TEAM_HISTORY_TESTS)) {
    const { filePath, titles, status } = (entry ?? {}) as Record<string, unknown>;
    if (!isText(filePath) || (status !== 'failed' && status !== 'flaky')) continue;
    if (!Array.isArray(titles) || !titles.length || titles.length > MAX_TITLES) continue;
    if (!titles.every((t) => typeof t === 'string' && t.length <= MAX_TEXT)) continue;
    read.push({ filePath, titles: titles as string[], status });
  }
  const paths = new Set(files.slice(0, MAX_TEAM_HISTORY_FILES).filter(isText));
  for (const test of read) paths.add(test.filePath);
  return {
    tests: read,
    files: [...paths],
    truncated: truncated === true || tests.length > MAX_TEAM_HISTORY_TESTS || files.length > MAX_TEAM_HISTORY_FILES,
  };
}

/** Whether the stored spec path `stored` names the spec `file` of the linked folder: the same path, or one above it. */
const namesSpec = (stored: string, file: string) => stored === file || stored.endsWith(`/${file}`);

/**
 * The stored tests of the spec `file`, a path relative to the linked folder: those stored under that path or under a
 * folder above it, or, when the results store it under several such paths, under that path alone. `paths` lists the
 * spec paths the results store, when `rows` holds only some of their tests.
 */
export function storedTurnsOfFile<T extends { filePath: string }>(
  file: string,
  rows: readonly T[],
  paths: readonly string[] = [],
): T[] {
  const candidates = rows.filter((row) => namesSpec(row.filePath, file));
  const named = new Set(candidates.map((row) => row.filePath));
  for (const stored of paths) if (namesSpec(stored, file)) named.add(stored);
  return named.size > 1 ? candidates.filter((row) => row.filePath === file) : candidates;
}

/**
 * Desktop build: the tests of the folders linked to projects, for the Runs window's Tests panel, and watch mode.
 *  - **The listing** is Playwright's own, run in the linked folder with its Playwright and Node, one listing per folder
 *    at a time (`listFolderTests` of `@piwitests/editor/json-listing`), kept until the window asks again.
 *  - **A run** of some of its tests starts in the main window as a person's run, as an agent's does
 *    (`askWindowToStart`): the window holds the Local runs tray and the shell. A run asked from the panel holds its
 *    failures, one watch mode starts does not.
 *  - **Watch mode**: the tests a project watches run again once a file their spec reaches through its imports changes
 *    (`ImportGraph` of `@piwitests/editor/import-graph`), the changes of a moment gathered (`WATCH_SETTLE_MS`).
 *    A changed file of the application runs again the watched tests whose coverage reached it, from the project's
 *    code reach (`getCodeReachForFile`), each test alone. The tests a change runs go in turns, by the project's results
 *    here and on the team instance its folder is linked to (`watchOrder`, `desktopTeamHistory`): those holding a test whose last result failed, then those holding a test flaky among its latest
 *    executions, each run `MAX_REPEAT_EACH` times, then the rest, each turn a run of its own, one run at a time. A
 *    change while a run goes on joins the queued turn its results give its tests, and, when the watch says so
 *    (`busy: 'stop'`), stops that run, whose tests go back to their turn.
 *    The folder is watched while it has a watched test, its `node_modules`, `.git` and Playwright's outputs left out
 *    (on Linux, where a recursive watch watches every folder below, a watch of each other folder, `watchTree`).
 */
import { EventEmitter } from 'node:events';
import { readdirSync, statSync, watch as watchFolder, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { sameFilePath } from '@piwitests/core/locator-break';
import { ImportGraph } from '@piwitests/editor/import-graph';
import { listFolderTests } from '@piwitests/editor/json-listing';
import { linkedSpelling } from '@piwitests/editor/shell-runs';
import {
  MAX_RUN_CASES,
  desktopRunCaseKey,
  storedTurnsOfFile,
  desktopTestsRunTitle,
  type DesktopListedTest,
  type DesktopRunCase,
  type DesktopTestsAnswer,
  type DesktopTestsWatch,
  type DesktopWatchBusy,
  type TeamTestHistory,
} from '#shared/desktop-tests';
import { MAX_REPEAT_EACH } from '#shared/desktop-agent-runs';
import { UNATTENDED_RUN_SUFFIX } from '#shared/desktop-runs';
import type { DrizzleDB } from '#shared/handlers/db';
import { askWindowToStart } from './desktop-agent-runs';
import { desktopLinkedFolders } from './desktop-links';
import { storedTestsOfFile } from './test-turns';

/** How long changes settle before watch mode runs the tests they reach, in milliseconds. */
export const WATCH_SETTLE_MS = 400;

/** The changed files of one moment watch mode asks the coverage map about, at most. */
const MAX_REACH_FILES = 50;

/** The files the coverage map can name: the application's code and style sheets. */
const REACH_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|css|scss|sass|less)$/i;

/**
 * How long watch mode waits for the end of a run it started before it starts the next, in milliseconds: the window
 * that says a run ended can close or reload before it does.
 */
export const WATCH_RUN_STALE_MS = 30 * 60_000;

/**
 * How long a stop watch mode asked waits before it asks again, in milliseconds, and how many times it asks: the hub
 * refuses to stop a run whose reporter has not yet said it began, which takes Playwright's loading of the config.
 */
export const WATCH_STOP_RETRY_MS = 1000;
const WATCH_STOP_TRIES = 60;

/** How long the order of watch mode's turns waits for the team instance's results, in milliseconds. */
const TEAM_HISTORY_WAIT_MS = 3000;

/** The refs of the runs that ended lately, which a run watch mode is still starting can be. */
const ENDED_KEPT = 50;

/** The folders a change in is never a change of the suite. */
const IGNORED_FOLDERS = new Set(['node_modules', '.git', 'test-results', 'playwright-report', 'blob-report', '.piwi']);

/** What watch mode needs of a folder's watcher. */
export interface FolderWatcher {
  close(): void;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

/** What a project's watch holds. */
interface ProjectWatch {
  folder: string;
  cases: DesktopRunCase[];
  watcher: FolderWatcher | null;
  graph: ImportGraph;
  /** The files changed since the last run, absolute. */
  changed: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  /** The ref of the run watch mode started that still runs, `starting` while the window starts it; null for none. */
  running: string | null;
  /** That run's tests and their turn, which go back to it when a change stops the run. */
  runningTurn: { turn: WatchTurn; cases: DesktopRunCase[] } | null;
  /** A change asked to stop the run while the window started it: it stops once its ref is known. */
  stopAsked: boolean;
  /** Asks the hub again to stop the run, which it refused. */
  stopTimer: ReturnType<typeof setTimeout> | null;
  /** When that run was asked for (ms since the epoch). */
  runningSince: number;
  /** Lets the next turn go once that run has run `WATCH_RUN_STALE_MS` with no end said. */
  staleTimer: ReturnType<typeof setTimeout> | null;
  /** The cases to run once it ends, in turn by their results (`WATCH_TURNS`). */
  queued: Record<WatchTurn, Map<string, DesktopRunCase>>;
  error: string | null;
}

/** The turns of watch mode's tests, in the order they run: what a test's last results say of it. */
export const WATCH_TURNS = ['failed', 'flaky', 'rest'] as const;
export type WatchTurn = (typeof WATCH_TURNS)[number];

/** A test the project's results name failed last, or flaky among its latest executions: its spec and its title path. */
export interface TestHistory extends ReachedTest {
  status: 'failed' | 'flaky';
}

/**
 * The tests of `files`, specs of the linked folder, that the project's results name failed last or flaky, with the
 * team instance's when it answers within `TEAM_HISTORY_WAIT_MS` (its answer is kept for the next change).
 */
async function projectHistory(projectId: number, files: readonly string[]): Promise<TestHistory[]> {
  const { getDatabase } = await import('../database');
  const { desktopTeamHistory } = await import('./desktop-team-history');
  let waited: ReturnType<typeof setTimeout> | undefined;
  const team = Promise.race([
    desktopTeamHistory(projectId).catch(() => null),
    new Promise<null>((resolve) => {
      waited = setTimeout(() => resolve(null), TEAM_HISTORY_WAIT_MS);
      waited.unref?.();
    }),
  ]);
  const db = await getDatabase();
  const local = await testHistory(db, projectId, files);
  const answered = await team;
  clearTimeout(waited);
  return answered?.status === 'ok' ? [...local, ...teamHistoryOfFiles(files, answered.history)] : local;
}

/**
 * The tests of `files` that the project's results in `db` name failed last, or else flaky (`storedTurnOf`), each named
 * by the spec as `files` names it. A spec the results store under a folder above the linked one is the same spec,
 * unless they store it under several: then only the spec of the same path is (`storedTurnsOfFile`).
 */
export async function testHistory(db: DrizzleDB, projectId: number, files: readonly string[]): Promise<TestHistory[]> {
  const out: TestHistory[] = [];
  for (const file of files) {
    for (const { turn } of storedTurnsOfFile(file, await storedTestsOfFile(db, projectId, file))) {
      if (turn) out.push({ file, titles: turn.titles, status: turn.status });
    }
  }
  return out;
}

/** The team instance's tests that failed last or are flaky, of the specs `files`, named as `files` names them. */
export function teamHistoryOfFiles(
  files: readonly string[],
  history: Pick<TeamTestHistory, 'tests' | 'files'>,
): TestHistory[] {
  return files.flatMap((file) =>
    storedTurnsOfFile(file, history.tests, history.files).map((t) => ({ file, titles: t.titles, status: t.status })),
  );
}

/**
 * The turn of each case by the project's results (`history`): `failed` for one holding a test that failed last,
 * `flaky` for one holding a test flaky in its history, `rest` otherwise, read as `casesReached` reads the tests a case
 * holds.
 */
export function watchOrder(
  cases: readonly DesktopRunCase[],
  history: readonly TestHistory[],
  listed: readonly DesktopListedTest[] = [],
): Record<WatchTurn, DesktopRunCase[]> {
  const failed = history.filter((t) => t.status === 'failed');
  const flaky = history.filter((t) => t.status === 'flaky');
  const out: Record<WatchTurn, DesktopRunCase[]> = { failed: [], flaky: [], rest: [] };
  for (const c of cases) {
    if (casesReached([c], failed, listed).length) out.failed.push(c);
    else if (casesReached([c], flaky, listed).length) out.flaky.push(c);
    else out.rest.push(c);
  }
  return out;
}

/** A test whose coverage reached a file: its spec and its title path, describes first. */
export interface ReachedTest {
  file: string;
  titles: string[];
}

/** The tests of the project's coverage map that reached `file`, a path relative to the linked folder. */
async function coverageReach(projectId: number, file: string): Promise<ReachedTest[]> {
  const [{ getDatabase }, { getCodeReachForFile }] = await Promise.all([import('../database'), import('./code-reach')]);
  const { tests } = await getCodeReachForFile(await getDatabase(), projectId, file);
  return tests.map((t) => ({ file: t.file, titles: [...t.suite, t.title] }));
}

const sameTitles = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((title, i) => b[i] === title);

/**
 * The watched cases narrowed to the reached tests they hold: one case a test, its spec as the case names it, by its
 * titles and, from the folder's listing (`listed`), its line, in the case's project. A case of a test holds the tests
 * of its titles; one of a `describe` block (a line, no titles), the listed tests at or inside its line, and none
 * without a listing that says so; one of a spec, every test of the spec.
 */
export function casesReached(
  cases: readonly DesktopRunCase[],
  reached: readonly ReachedTest[],
  listed: readonly DesktopListedTest[] = [],
): DesktopRunCase[] {
  const out = new Map<string, DesktopRunCase>();
  for (const c of cases) {
    for (const t of reached) {
      if (!t.titles.length || !sameFilePath(c.file, t.file)) continue;
      if (c.titles && !c.titles.every((title, i) => t.titles[i] === title)) continue;
      const test = listed.find(
        (l) => sameFilePath(l.file, c.file) && sameTitles([...l.suites.map((s) => s.title), l.title], t.titles),
      );
      if (
        !c.titles &&
        c.line !== null &&
        !(test && (test.line === c.line || test.suites.some((s) => s.line === c.line)))
      ) {
        continue;
      }
      const narrowed: DesktopRunCase = { file: c.file, line: test?.line ?? null, titles: t.titles, project: c.project };
      out.set(desktopRunCaseKey(narrowed), narrowed);
    }
  }
  return [...out.values()];
}

/** What the tests module reaches outside: the linked folders, the window, the folder watcher, the coverage map. */
export interface DesktopTestsOptions {
  folders?: () => Array<{ id: number; path: string }>;
  list?: typeof listFolderTests;
  start?: typeof askWindowToStart;
  watch?: (folder: string, listener: (file: string | null) => void) => FolderWatcher;
  reach?: (projectId: number, file: string) => Promise<ReachedTest[]>;
  history?: (projectId: number, files: readonly string[]) => Promise<TestHistory[]>;
  stop?: (ref: string) => Promise<{ ok: boolean; message: string }>;
  settleMs?: number;
  stopRetryMs?: number;
  log?: (message: string) => void;
}

/** Whether `file` is `folder` or below it. */
function inside(folder: string, file: string): boolean {
  const relative = path.relative(folder, file);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** The ref of a run as the shell names it, without its unattended mark. */
const plainRef = (ref: string) =>
  ref.endsWith(UNATTENDED_RUN_SUFFIX) ? ref.slice(0, -UNATTENDED_RUN_SUFFIX.length) : ref;

/** Whether a change of `file` (relative to the watched folder) can change the suite. */
export function isSuiteChange(file: string): boolean {
  return !file.split(/[\\/]/).some((part) => IGNORED_FOLDERS.has(part));
}

/**
 * Watches `folder` and every folder below but those of `IGNORED_FOLDERS`, a new one as it appears; `listener` hears
 * each change, its file relative to `folder` (null when the system names none). Off Linux a recursive watch; on Linux,
 * whose recursive watch watches every folder below, a watch of each folder. A folder that cannot be watched is left out,
 * but for `folder` itself and the system's limit on watches (`ENOSPC`), which throw.
 */
export function watchTree(
  folder: string,
  listener: (file: string | null) => void,
  platform: NodeJS.Platform = process.platform,
): FolderWatcher {
  if (platform !== 'linux') {
    return watchFolder(folder, { recursive: true }, (_event, file) => listener(file ? String(file) : null));
  }
  const errors = new EventEmitter();
  const watchers = new Map<string, ReturnType<typeof watchFolder>>();
  const addTree = (dir: string): void => {
    if (watchers.has(dir)) return;
    let watcher: ReturnType<typeof watchFolder>;
    try {
      watcher = watchFolder(dir, (_event, name) => {
        if (!name) return listener(null);
        const file = path.join(dir, String(name));
        const relative = path.relative(folder, file);
        if (!isSuiteChange(relative)) return;
        try {
          if (statSync(file).isDirectory()) addTree(file);
        } catch {
          // Gone already.
        }
        listener(relative);
      });
    } catch (error) {
      if (dir === folder || (error as NodeJS.ErrnoException).code === 'ENOSPC') throw error;
      return;
    }
    watcher.on('error', (error) => {
      if (dir === folder) {
        errors.emit('error', error);
        return;
      }
      watcher.close();
      watchers.delete(dir);
    });
    watchers.set(dir, watcher);
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !IGNORED_FOLDERS.has(entry.name)) addTree(path.join(dir, entry.name));
    }
  };
  try {
    addTree(folder);
  } catch (error) {
    for (const watcher of watchers.values()) watcher.close();
    throw error;
  }
  return {
    close: () => {
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
    on: (event, handler) => errors.on(event, handler),
  };
}

export class DesktopTests {
  private readonly listings = new Map<number, { folder: string; answer: DesktopTestsAnswer }>();
  private readonly listing = new Map<number, Promise<DesktopTestsAnswer>>();
  private readonly watches = new Map<number, ProjectWatch>();
  /** What a change during a run does, per project, kept while the project watches nothing. */
  private readonly busyOf = new Map<number, DesktopWatchBusy>();
  private readonly endedRefs = new Set<string>();

  constructor(private readonly options: DesktopTestsOptions = {}) {}

  /** The folder linked to a project; null for none. */
  folderOf(projectId: number): string | null {
    const folders = this.options.folders?.() ?? desktopLinkedFolders();
    return folders.find((f) => f.id === projectId)?.path ?? null;
  }

  /**
   * A linked folder as the hub spells the folder of a run in it (`linkedSpelling`, a session's `root`): a folder
   * linked twice, through a symlink or in another letter case, takes the spelling of one of its links.
   */
  private hubSpelling(folder: string): string {
    return linkedSpelling(this.options.folders?.() ?? desktopLinkedFolders(), folder) ?? folder;
  }

  /** The project's tests as last listed, listed first when never, or again with `refresh`. */
  async tests(projectId: number, { refresh = false } = {}): Promise<DesktopTestsAnswer | null> {
    const folder = this.folderOf(projectId);
    if (!folder) return null;
    const kept = this.listings.get(projectId);
    if (kept && kept.folder === folder && !refresh) return kept.answer;
    let running = this.listing.get(projectId);
    if (!running) {
      running = this.listFolder(projectId, folder).finally(() => this.listing.delete(projectId));
      this.listing.set(projectId, running);
    }
    return running;
  }

  private async listFolder(projectId: number, folder: string): Promise<DesktopTestsAnswer> {
    const listedAt = new Date().toISOString();
    let answer: DesktopTestsAnswer;
    try {
      const { tests, errors } = await (this.options.list ?? listFolderTests)(folder);
      answer = { projectId, folder: this.hubSpelling(folder), tests, errors, error: null, listedAt };
    } catch (error) {
      answer = {
        projectId,
        folder: this.hubSpelling(folder),
        tests: [],
        errors: [],
        error: error instanceof Error ? error.message : String(error),
        listedAt,
      };
    }
    this.listings.set(projectId, { folder, answer });
    return answer;
  }

  /**
   * The first spec of `cases` that is no file of the project's linked folder, which Playwright would read as a pattern
   * of other specs; null when each is one.
   */
  missingSpec(projectId: number, cases: readonly DesktopRunCase[]): string | null {
    const folder = this.folderOf(projectId);
    if (!folder) return null;
    for (const c of cases) {
      const file = path.resolve(folder, c.file);
      if (!inside(folder, file)) return c.file;
      try {
        if (!statSync(file).isFile()) return c.file;
      } catch {
        return c.file;
      }
    }
    return null;
  }

  /**
   * Starts a run of `cases` in the main window, each `repeatEach` times: the ref the shell gave it, or why it did not
   * start.
   */
  run(projectId: number, cases: DesktopRunCase[], { watched = false, repeatEach = 1 } = {}) {
    const first = cases[0]!;
    return (this.options.start ?? askWindowToStart)({
      projectId,
      file: first.file,
      line: first.line,
      testTitle: first.titles,
      headed: false,
      hold: !watched,
      title: desktopTestsRunTitle(cases, watched, repeatEach),
      cases,
      ...(repeatEach > 1 ? { repeatEach } : {}),
    });
  }

  /** What a project watches. */
  watched(projectId: number): DesktopTestsWatch {
    const watch = this.watches.get(projectId);
    return {
      projectId,
      cases: watch ? [...watch.cases] : [],
      busy: this.busyOf.get(projectId) ?? 'queue',
      error: watch?.error ?? null,
    };
  }

  /**
   * Watches `cases` of a project in place of what it watched, answering a change during its run with `busy`, or as it
   * did: none stops watching its folder. A watch whose watcher failed watches again. Null without a folder.
   */
  watch(projectId: number, cases: DesktopRunCase[], busy?: DesktopWatchBusy): DesktopTestsWatch | null {
    const folder = this.folderOf(projectId);
    if (!folder) return null;
    if (busy) this.busyOf.set(projectId, busy);
    const unique = [...new Map(cases.map((c) => [desktopRunCaseKey(c), c])).values()];
    let watch = this.watches.get(projectId);
    if (!unique.length) {
      if (watch) this.stopWatching(projectId, watch);
      return this.watched(projectId);
    }
    if (watch && watch.folder !== folder) {
      this.stopWatching(projectId, watch);
      watch = undefined;
    }
    if (!watch) {
      watch = {
        folder,
        cases: [],
        watcher: null,
        graph: new ImportGraph(folder),
        changed: new Set(),
        timer: null,
        running: null,
        runningTurn: null,
        stopAsked: false,
        stopTimer: null,
        runningSince: 0,
        staleTimer: null,
        queued: { failed: new Map(), flaky: new Map(), rest: new Map() },
        error: null,
      };
      this.watches.set(projectId, watch);
      this.startWatcher(projectId, watch);
    } else if (!watch.watcher) {
      watch.error = null;
      this.startWatcher(projectId, watch);
    }
    watch.cases = unique;
    return this.watched(projectId);
  }

  /** A run the shell started ended: the run watch mode waited for lets the next one go. */
  ended(ref: string): void {
    const plain = plainRef(ref);
    this.endedRefs.add(plain);
    if (this.endedRefs.size > ENDED_KEPT) this.endedRefs.delete(this.endedRefs.values().next().value!);
    for (const [projectId, watch] of this.watches) {
      if (watch.running && plainRef(watch.running) === plain) this.runEnded(projectId, watch);
    }
  }

  /** Stops every watch: the server stops. */
  close(): void {
    for (const [projectId, watch] of [...this.watches]) this.stopWatching(projectId, watch);
  }

  /** The run watch mode waited for ended: the next turn of the tests gathered meanwhile runs. */
  private runEnded(projectId: number, watch: ProjectWatch) {
    watch.running = null;
    watch.runningTurn = null;
    watch.stopAsked = false;
    if (watch.staleTimer) clearTimeout(watch.staleTimer);
    watch.staleTimer = null;
    if (watch.stopTimer) clearTimeout(watch.stopTimer);
    watch.stopTimer = null;
    this.runNext(projectId, watch);
  }

  /** Starts the first turn of the queued tests, while no run watch mode started runs. */
  private runNext(projectId: number, watch: ProjectWatch) {
    if (watch.running) return;
    const turn = WATCH_TURNS.find((t) => watch.queued[t].size);
    if (!turn) return;
    const cases = [...watch.queued[turn].values()];
    watch.queued[turn].clear();
    void this.startWatched(projectId, watch, turn, cases);
  }

  private startWatcher(projectId: number, watch: ProjectWatch) {
    try {
      watch.watcher = (this.options.watch ?? watchTree)(watch.folder, (file) => {
        if (file && !isSuiteChange(file)) return;
        if (file) watch.changed.add(path.resolve(watch.folder, file));
        if (watch.timer) clearTimeout(watch.timer);
        watch.timer = setTimeout(() => void this.settle(projectId, watch), this.options.settleMs ?? WATCH_SETTLE_MS);
        watch.timer.unref?.();
      });
      watch.watcher.on?.('error', (error: Error) => this.watchFailed(projectId, watch, error));
    } catch (error) {
      this.watchFailed(projectId, watch, error);
    }
  }

  private watchFailed(projectId: number, watch: ProjectWatch, error: unknown) {
    watch.watcher?.close();
    watch.watcher = null;
    watch.error = `Piwi cannot watch ${watch.folder}: ${error instanceof Error ? error.message : String(error)}`;
    this.options.log?.(watch.error);
  }

  private stopWatching(projectId: number, watch: ProjectWatch) {
    watch.watcher?.close();
    if (watch.timer) clearTimeout(watch.timer);
    if (watch.staleTimer) clearTimeout(watch.staleTimer);
    if (watch.stopTimer) clearTimeout(watch.stopTimer);
    this.watches.delete(projectId);
  }

  /**
   * The changes settled: queues the watched tests whose spec reaches one, and those whose coverage reached one, each in
   * its turn, and starts the first turn while no run goes on.
   */
  private async settle(projectId: number, watch: ProjectWatch) {
    watch.timer = null;
    if (this.watches.get(projectId) !== watch) return;
    const changed = [...watch.changed];
    watch.changed.clear();
    if (!changed.length) return;
    const specs = [...new Set(watch.cases.map((c) => path.resolve(watch.folder, c.file)))];
    const affected = new Set(watch.graph.affected(specs, changed));
    const whole = watch.cases.filter((c) => affected.has(path.resolve(watch.folder, c.file)));
    const rest = watch.cases.filter((c) => !whole.includes(c));
    const reached = rest.length
      ? casesReached(
          rest,
          await this.reachedBy(projectId, watch, changed),
          this.listings.get(projectId)?.answer.tests ?? [],
        )
      : [];
    if (this.watches.get(projectId) !== watch) return;
    const cases = [...whole, ...reached].slice(0, MAX_RUN_CASES);
    if (!cases.length) return;
    const turns = watchOrder(
      cases,
      await this.historyOf(projectId, cases),
      this.listings.get(projectId)?.answer.tests ?? [],
    );
    if (this.watches.get(projectId) !== watch) return;
    for (const turn of WATCH_TURNS) {
      for (const c of turns[turn]) {
        const key = desktopRunCaseKey(c);
        for (const other of WATCH_TURNS) watch.queued[other].delete(key);
        if (watch.queued[turn].size < MAX_RUN_CASES) watch.queued[turn].set(key, c);
      }
    }
    if (watch.running && this.busyOf.get(projectId) === 'stop') this.stopRunning(projectId, watch);
    else this.runNext(projectId, watch);
  }

  /**
   * Stops the run watch mode started, for the changes that wait: its tests still watched go back to their turn, ahead
   * of the others of that turn, and the next turn goes once the run's end is said. A run the window still starts stops
   * once it has.
   */
  private stopRunning(projectId: number, watch: ProjectWatch) {
    const running = watch.running;
    if (!running) return;
    if (watch.runningTurn) {
      const { turn, cases } = watch.runningTurn;
      const queued = watch.queued[turn];
      const watched = new Set(watch.cases.map(desktopRunCaseKey));
      const back = new Map(cases.map((c) => [desktopRunCaseKey(c), c] as const).filter(([key]) => watched.has(key)));
      for (const [key, c] of queued) if (!back.has(key) && back.size < MAX_RUN_CASES) back.set(key, c);
      for (const other of WATCH_TURNS)
        if (other !== turn) for (const key of back.keys()) watch.queued[other].delete(key);
      watch.queued[turn] = back;
      watch.runningTurn = null;
    }
    if (running === 'starting') {
      watch.stopAsked = true;
      return;
    }
    if (watch.stopTimer) clearTimeout(watch.stopTimer);
    watch.stopTimer = null;
    this.askToStop(projectId, watch, running, 1);
  }

  /** Asks the hub to stop the run `ref`, again while it refuses and the run goes on, `WATCH_STOP_TRIES` times at most. */
  private askToStop(projectId: number, watch: ProjectWatch, ref: string, tries: number) {
    void this.stopRef(ref).then((said) => {
      if (said.ok || this.watches.get(projectId) !== watch || watch.running !== ref) return;
      if (tries >= WATCH_STOP_TRIES) {
        this.options.log?.(`Watch mode could not stop ${ref}: ${said.message}`);
        return;
      }
      watch.stopTimer = setTimeout(() => {
        watch.stopTimer = null;
        this.askToStop(projectId, watch, ref, tries + 1);
      }, this.options.stopRetryMs ?? WATCH_STOP_RETRY_MS);
      watch.stopTimer.unref?.();
    });
  }

  /** Stops the run `ref` as the window's Stop does. */
  private async stopRef(ref: string): Promise<{ ok: boolean; message: string }> {
    if (this.options.stop) return this.options.stop(ref);
    const { desktopRuns } = await import('./desktop-runs');
    const runs = await desktopRuns();
    return runs ? runs.stopRun(ref) : { ok: false, message: 'The desktop runs are not started.' };
  }

  /** What the project's results say of the specs of `cases`; nothing when they cannot say. */
  private async historyOf(projectId: number, cases: readonly DesktopRunCase[]): Promise<TestHistory[]> {
    const files = [...new Set(cases.map((c) => c.file))];
    try {
      return await (this.options.history ?? projectHistory)(projectId, files);
    } catch (error) {
      this.options.log?.(`The project's results could not order the tests to run: ${String(error)}`);
      return [];
    }
  }

  /** The tests the coverage map says reached the changed files of the application; none when it cannot say. */
  private async reachedBy(projectId: number, watch: ProjectWatch, changed: readonly string[]): Promise<ReachedTest[]> {
    const files = changed
      .filter((file) => REACH_FILE.test(file))
      .map((file) => path.relative(watch.folder, file).split(path.sep).join('/'))
      .filter((file) => file && !file.startsWith('..'))
      .slice(0, MAX_REACH_FILES);
    const reach = this.options.reach ?? coverageReach;
    const out: ReachedTest[] = [];
    for (const file of files) {
      try {
        out.push(...(await reach(projectId, file)));
      } catch (error) {
        this.options.log?.(`The coverage map could not say which tests reached ${file}: ${String(error)}`);
      }
    }
    return out;
  }

  private async startWatched(projectId: number, watch: ProjectWatch, turn: WatchTurn, cases: DesktopRunCase[]) {
    watch.running = 'starting';
    watch.runningTurn = { turn, cases };
    watch.stopAsked = false;
    watch.runningSince = Date.now();
    const answer = await this.run(projectId, cases, {
      watched: true,
      repeatEach: turn === 'flaky' ? MAX_REPEAT_EACH : 1,
    });
    if (this.watches.get(projectId) !== watch) return;
    if ('ref' in answer) {
      const ref = answer.ref;
      watch.running = ref;
      if (this.endedRefs.has(plainRef(ref))) return this.runEnded(projectId, watch);
      if (watch.stopAsked) {
        watch.stopAsked = false;
        this.stopRunning(projectId, watch);
      }
      const left = Math.max(0, watch.runningSince + WATCH_RUN_STALE_MS - Date.now());
      watch.staleTimer = setTimeout(() => {
        watch.staleTimer = null;
        if (this.watches.get(projectId) === watch && watch.running === ref) this.runEnded(projectId, watch);
      }, left);
      watch.staleTimer.unref?.();
      return;
    }
    // The other turns wait for the next change, which asks the window again.
    watch.running = null;
    watch.runningTurn = null;
    this.options.log?.(`Watch mode did not start a run: ${answer.refused}`);
  }
}

let shared: DesktopTests | null = null;

/** This server's tests module. */
export function desktopTests(): DesktopTests {
  shared ??= new DesktopTests({ log: (message) => console.warn(`[desktop-tests] ${message}`) });
  return shared;
}

/** Stops every watch of this server's tests module, if it has one: the server stops. */
export function closeDesktopTests(): void {
  shared?.close();
  shared = null;
}

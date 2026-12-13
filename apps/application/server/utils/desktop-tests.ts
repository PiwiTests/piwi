/**
 * Desktop build: the tests of the folders linked to projects, for the Runs window's Tests panel, and watch mode.
 *  - **The listing** is Playwright's own, run in the linked folder with its Playwright and Node, one listing per folder
 *    at a time (`listFolderTests` of `@piwitests/editor/json-listing`), kept until the window asks again.
 *  - **A run** of some of its tests starts in the main window as a person's run, as an agent's does
 *    (`askWindowToStart`): the window holds the Local runs tray and the shell. A run asked from the panel holds its
 *    failures, one watch mode starts does not.
 *  - **Watch mode**: the tests a project watches run again once a file their spec reaches through its imports changes
 *    (`ImportGraph` of `@piwitests/editor/import-graph`), the changes of a moment gathered (`WATCH_SETTLE_MS`). While a
 *    run watch mode started still runs, the next waits for its end, the tests of every change gathered into one run.
 *    A changed file of the application runs again the watched tests whose coverage reached it, from the project's
 *    code reach (`getCodeReachForFile`), each test alone.
 *    The folder is watched while it has a watched test, its `node_modules`, `.git` and Playwright's outputs left out.
 */
import { watch as watchFolder, type FSWatcher } from 'node:fs';
import * as path from 'node:path';
import { sameFilePath } from '@piwitests/core/locator-break';
import { ImportGraph } from '@piwitests/editor/import-graph';
import { listFolderTests } from '@piwitests/editor/json-listing';
import {
  MAX_RUN_CASES,
  desktopRunCaseKey,
  desktopTestsRunTitle,
  type DesktopRunCase,
  type DesktopTestsAnswer,
  type DesktopTestsWatch,
} from '#shared/desktop-tests';
import { UNATTENDED_RUN_SUFFIX } from '#shared/desktop-runs';
import { askWindowToStart } from './desktop-agent-runs';
import { desktopLinkedFolders } from './desktop-links';

/** How long changes settle before watch mode runs the tests they reach, in milliseconds. */
export const WATCH_SETTLE_MS = 400;

/** The changed files of one moment watch mode asks the coverage map about, at most. */
const MAX_REACH_FILES = 50;

/** The files the coverage map can name: the application's code and style sheets. */
const REACH_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|css|scss|sass|less)$/i;

/** The folders a change in is never a change of the suite. */
const IGNORED_FOLDERS = new Set(['node_modules', '.git', 'test-results', 'playwright-report', 'blob-report', '.piwi']);

/** What a project's watch holds. */
interface ProjectWatch {
  folder: string;
  cases: DesktopRunCase[];
  watcher: FSWatcher | null;
  graph: ImportGraph;
  /** The files changed since the last run, absolute. */
  changed: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  /** The ref of the run watch mode started that still runs; null for none. */
  running: string | null;
  /** The cases to run once it ends. */
  queued: Map<string, DesktopRunCase>;
  error: string | null;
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

/**
 * The watched cases narrowed to the reached tests they hold: one case a test, its spec as the case names it, by its
 * titles, in the case's project.
 */
export function casesReached(cases: readonly DesktopRunCase[], reached: readonly ReachedTest[]): DesktopRunCase[] {
  const out = new Map<string, DesktopRunCase>();
  for (const c of cases) {
    for (const t of reached) {
      if (!t.titles.length || !sameFilePath(c.file, t.file)) continue;
      if (c.titles && !c.titles.every((title, i) => t.titles[i] === title)) continue;
      const narrowed: DesktopRunCase = { file: c.file, line: null, titles: t.titles, project: c.project };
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
  watch?: (folder: string, listener: (file: string | null) => void) => FSWatcher;
  reach?: (projectId: number, file: string) => Promise<ReachedTest[]>;
  settleMs?: number;
  log?: (message: string) => void;
}

/** The ref of a run as the shell names it, without its unattended mark. */
const plainRef = (ref: string) =>
  ref.endsWith(UNATTENDED_RUN_SUFFIX) ? ref.slice(0, -UNATTENDED_RUN_SUFFIX.length) : ref;

/** Whether a change of `file` (relative to the watched folder) can change the suite. */
export function isSuiteChange(file: string): boolean {
  return !file.split(/[\\/]/).some((part) => IGNORED_FOLDERS.has(part));
}

const watchRecursively = (folder: string, listener: (file: string | null) => void) =>
  watchFolder(folder, { recursive: true }, (_event, file) => listener(file ? String(file) : null));

export class DesktopTests {
  private readonly listings = new Map<number, DesktopTestsAnswer>();
  private readonly listing = new Map<number, Promise<DesktopTestsAnswer>>();
  private readonly watches = new Map<number, ProjectWatch>();
  private readonly listeners = new Set<(watch: DesktopTestsWatch) => void>();

  constructor(private readonly options: DesktopTestsOptions = {}) {}

  /** The folder linked to a project; null for none. */
  folderOf(projectId: number): string | null {
    const folders = this.options.folders?.() ?? desktopLinkedFolders();
    return folders.find((f) => f.id === projectId)?.path ?? null;
  }

  /** The project's tests as last listed, listed first when never, or again with `refresh`. */
  async tests(projectId: number, { refresh = false } = {}): Promise<DesktopTestsAnswer | null> {
    const folder = this.folderOf(projectId);
    if (!folder) return null;
    const kept = this.listings.get(projectId);
    if (kept && !refresh) return kept;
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
      answer = { projectId, tests, errors, error: null, listedAt };
    } catch (error) {
      answer = {
        projectId,
        tests: [],
        errors: [],
        error: error instanceof Error ? error.message : String(error),
        listedAt,
      };
    }
    this.listings.set(projectId, answer);
    return answer;
  }

  /** Starts a run of `cases` in the main window: the ref the shell gave it, or why it did not start. */
  run(projectId: number, cases: DesktopRunCase[], { watched = false } = {}) {
    const first = cases[0]!;
    return (this.options.start ?? askWindowToStart)({
      projectId,
      file: first.file,
      line: first.line,
      testTitle: first.titles,
      headed: false,
      hold: !watched,
      title: desktopTestsRunTitle(cases, watched),
      cases,
    });
  }

  /** What a project watches. */
  watched(projectId: number): DesktopTestsWatch {
    const watch = this.watches.get(projectId);
    return { projectId, cases: watch ? [...watch.cases] : [], error: watch?.error ?? null };
  }

  /** Hears each change of what a project watches; returns the unsubscribe. */
  onWatch(listener: (watch: DesktopTestsWatch) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Watches `cases` of a project in place of what it watched: none stops watching its folder. Null without a folder. */
  watch(projectId: number, cases: DesktopRunCase[]): DesktopTestsWatch | null {
    const folder = this.folderOf(projectId);
    if (!folder) return null;
    const unique = [...new Map(cases.map((c) => [desktopRunCaseKey(c), c])).values()];
    let watch = this.watches.get(projectId);
    if (!unique.length) {
      if (watch) this.stopWatching(projectId, watch);
      return this.told(projectId);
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
        queued: new Map(),
        error: null,
      };
      this.watches.set(projectId, watch);
      this.startWatcher(projectId, watch);
    }
    watch.cases = unique;
    return this.told(projectId);
  }

  /** A run the shell started ended: the run watch mode waited for lets the next one go. */
  ended(ref: string): void {
    for (const [projectId, watch] of this.watches) {
      if (!watch.running || plainRef(watch.running) !== plainRef(ref)) continue;
      watch.running = null;
      if (watch.queued.size) {
        const cases = [...watch.queued.values()];
        watch.queued.clear();
        void this.startWatched(projectId, watch, cases);
      }
    }
  }

  /** Stops every watch: the server stops. */
  close(): void {
    for (const [projectId, watch] of [...this.watches]) this.stopWatching(projectId, watch);
  }

  private told(projectId: number): DesktopTestsWatch {
    const watch = this.watched(projectId);
    for (const listener of this.listeners) listener(watch);
    return watch;
  }

  private startWatcher(projectId: number, watch: ProjectWatch) {
    try {
      watch.watcher = (this.options.watch ?? watchRecursively)(watch.folder, (file) => {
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
    this.told(projectId);
  }

  private stopWatching(projectId: number, watch: ProjectWatch) {
    watch.watcher?.close();
    if (watch.timer) clearTimeout(watch.timer);
    this.watches.delete(projectId);
  }

  /**
   * The changes settled: runs the watched tests whose spec reaches one, and those whose coverage reached one, or queues
   * them behind the run going on.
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
    const reached = rest.length ? casesReached(rest, await this.reachedBy(projectId, watch, changed)) : [];
    if (this.watches.get(projectId) !== watch) return;
    const cases = [...whole, ...reached].slice(0, MAX_RUN_CASES);
    if (!cases.length) return;
    if (watch.running) {
      for (const c of cases) watch.queued.set(desktopRunCaseKey(c), c);
      return;
    }
    void this.startWatched(projectId, watch, cases);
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

  private async startWatched(projectId: number, watch: ProjectWatch, cases: DesktopRunCase[]) {
    watch.running = 'starting';
    const answer = await this.run(projectId, cases, { watched: true });
    if (this.watches.get(projectId) !== watch) return;
    if ('ref' in answer) {
      watch.running = answer.ref;
      return;
    }
    watch.running = null;
    this.options.log?.(`Watch mode did not start a run: ${answer.refused}`);
  }
}

let shared: DesktopTests | null = null;

/** This server's tests module. */
export function desktopTests(): DesktopTests {
  shared ??= new DesktopTests({ log: (message) => console.warn(`[desktop-tests] ${message}`) });
  return shared;
}

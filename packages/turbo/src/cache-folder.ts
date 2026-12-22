// Where @piwitests/turbo keeps what it caches between runs, and the check that no other user can write there: V8 runs
// what a code cache holds, and a screenshot assertion passes on what the match store holds.
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { notice } from './notice';
import { isCodeCacheFolder } from './startup-env';

/** This user's own folder in `temporary`: the warm daemons' files, and the caches of a run without `node_modules`. */
export function userFolder(temporary: string = tmpdir()): string {
  return join(temporary, `piwi-turbo-${process.getuid?.() ?? userInfo().username}`);
}

/** The cache folder of a run from `cwd`: `.cache/piwi-turbo` in the nearest `node_modules`, else `userFolder()`. */
export function cacheRoot(cwd: string, exists: (path: string) => boolean = existsSync): string {
  for (let folder = cwd; ; folder = dirname(folder)) {
    if (exists(join(folder, 'node_modules'))) return join(folder, 'node_modules', '.cache', 'piwi-turbo');
    if (dirname(folder) === folder) return userFolder();
  }
}

/**
 * This run's cache folder: `PIWI_TURBO_CACHE_DIR`, else, unset or empty, the one `cacheRoot` finds from the working
 * folder.
 */
export function defaultCacheRoot(): string {
  return resolve(process.env.PIWI_TURBO_CACHE_DIR || cacheRoot(process.cwd()));
}

const writableByOthers = (folder: string) => `other users can write to ${folder}`;

/**
 * Why turbo keeps nothing in `folder`, or `undefined` when it is a folder of this user's that no other user can write
 * to, and not a link. On Windows, where folders carry no such modes, only a link is refused: the temporary folder is
 * the user's own.
 */
export function folderProblem(folder: string): string | undefined {
  try {
    const stats = lstatSync(folder);
    if (!stats.isDirectory()) return `${folder} is ${stats.isSymbolicLink() ? 'a link' : 'not a folder'}`;
    if (!process.getuid) return undefined;
    if (stats.uid !== process.getuid()) return `${folder} belongs to another user`;
    return stats.mode & 0o022 ? writableByOthers(folder) : undefined;
  } catch (error) {
    return `${folder} cannot be read (${(error as NodeJS.ErrnoException).code})`;
  }
}

/** Creates `folder` for this user alone if needed; why turbo keeps nothing there, or `undefined` when it can. */
export function prepareFolder(folder: string): string | undefined {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  } catch (error) {
    // A file in its place is reported as one.
    if (!existsSync(folder)) return `${folder} cannot be created (${(error as NodeJS.ErrnoException).code})`;
  }
  return folderProblem(folder);
}

/** Whether no other user can enter `folder`: what the modes below it allow them does not matter then. */
function isPrivate(folder: string): boolean {
  return process.getuid !== undefined && (lstatSync(folder).mode & 0o077) === 0;
}

/** Why turbo keeps nothing in `name` of `root`, a folder with no problem of its own, or `undefined` when it can. */
function cacheProblem(root: string, name: string): string | undefined {
  const folder = join(root, name);
  const problem = folderProblem(folder);
  return problem === writableByOthers(folder) && isPrivate(root) ? undefined : problem;
}

/** The caches, each a folder of the cache folder, and the names turbo and Node give what they keep there. */
const CACHES = {
  compile: (name: string) => /^v\d+\.\d+\.\d+-/.test(name),
  code: isCodeCacheFolder,
  'early-browser': (name: string) => /^[0-9a-f]{16}\.json/.test(name),
  'screenshot-matches': (name: string) => /^[0-9a-f]{40}$/.test(name),
};
export type CacheName = keyof typeof CACHES;

/** Whether `PIWI_TURBO_CACHE=0` turns every cache off. */
export const cachesOff = () => process.env.PIWI_TURBO_CACHE === '0';

/**
 * The folder of one cache, created if needed, or `undefined` when nothing is kept: with `PIWI_TURBO_CACHE=0`, and with
 * a notice where another user could write what this one would run.
 */
export function cacheFolder(name: CacheName, root?: string): string | undefined {
  if (cachesOff()) return undefined;
  const parent = root ?? defaultCacheRoot();
  const folder = join(parent, name);
  let problem = prepareFolder(parent);
  if (!problem && prepareFolder(folder)) problem = cacheProblem(parent, name);
  if (!problem) return folder;
  notice('caches', `runs without its caches: ${problem}`);
  return undefined;
}

/** What each cache in `root` holds, by its path: nothing else there is measured or deleted. */
function* cacheEntries(root: string): Generator<{ cache: CacheName; path: string }> {
  for (const [cache, isEntry] of Object.entries(CACHES) as Array<[CacheName, (name: string) => boolean]>) {
    const folder = join(root, cache);
    if (cacheProblem(root, cache)) continue;
    for (const name of readdirSync(folder)) if (isEntry(name)) yield { cache, path: join(folder, name) };
  }
}

/** Why the caches of `root` that turbo keeps nothing in are off; one no run has made yet is not. */
export function cacheProblems(root: string): Partial<Record<CacheName, string>> {
  const problems = (Object.keys(CACHES) as CacheName[]).map((name) => [name, cacheProblem(root, name)] as const);
  return Object.fromEntries(problems.filter(([, problem]) => problem && !problem.endsWith('(ENOENT)')));
}

/** The files of a cache's entry, with their size and when they were written. */
function filesOf(path: string): Array<{ path: string; size: number; mtimeMs: number }> {
  try {
    const stats = lstatSync(path);
    if (!stats.isDirectory()) return [{ path, size: stats.size, mtimeMs: stats.mtimeMs }];
    return readdirSync(path).flatMap((name) => filesOf(join(path, name)));
  } catch {
    // Another run deleted it.
    return [];
  }
}

/** The bytes each cache in `root` takes. */
export function cacheSizes(root: string): Record<CacheName, number> {
  const sizes: Record<CacheName, number> = { compile: 0, code: 0, 'early-browser': 0, 'screenshot-matches': 0 };
  for (const { cache, path } of cacheEntries(root)) for (const { size } of filesOf(path)) sizes[cache] += size;
  return sizes;
}

/** Deletes what the caches in `root` hold; resolves to the bytes freed. */
export function clearCaches(root: string): number {
  let freed = 0;
  for (const { path } of cacheEntries(root)) {
    for (const { size } of filesOf(path)) freed += size;
    rmSync(path, { recursive: true, force: true });
  }
  return freed;
}

const DAY_MS = 24 * 60 * 60_000;
/** How long a cache keeps a file no run has written again: those of other versions, projects or baselines go. */
const KEPT_MS = 30 * DAY_MS;

/** Deletes the files the caches have kept for long, at most once a day, in the process that starts a run. */
export function evictOldCaches(now: number = Date.now()): void {
  if (cachesOff() || process.env.TEST_WORKER_INDEX !== undefined) return;
  const root = defaultCacheRoot();
  const stamp = join(root, 'last-eviction');
  try {
    if (folderProblem(root) || now - (statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0) < DAY_MS) return;
    writeFileSync(stamp, '');
    for (const { path } of cacheEntries(root))
      for (const file of filesOf(path)) if (now - file.mtimeMs > KEPT_MS) rmSync(file.path, { force: true });
  } catch {
    // The caches stay as they are until the next run.
  }
}

// Where @piwitests/turbo keeps what it caches between runs, and the check that no other user can write there: V8 runs
// what a code cache holds, and a screenshot assertion passes on what the match store holds.
import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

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

/** This run's cache folder: `PIWI_TURBO_CACHE_DIR`, else the one `cacheRoot` finds from the working folder. */
export function defaultCacheRoot(): string {
  const set = process.env.PIWI_TURBO_CACHE_DIR;
  return resolve(set ?? cacheRoot(process.cwd()));
}

/**
 * Creates `folder` for this user alone if needed; whether it is a folder of this user's that no other user can write
 * to, and not a link. On Windows, where folders carry no such modes, only a link is refused: the temporary folder is
 * the user's own.
 */
export function privateFolder(folder: string): boolean {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const stats = lstatSync(folder);
    if (!stats.isDirectory()) return false;
    if (!process.getuid) return true;
    return stats.uid === process.getuid() && (stats.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

import { opendir, stat } from 'fs/promises';
import { join } from 'path';

/** How many files are measured at once. */
const STAT_CONCURRENCY = 32;

/**
 * The bytes of every file under a folder, its subfolders included. Folders are read one entry at a time, so a folder
 * of millions of files is never held in memory, and up to `STAT_CONCURRENCY` files are measured at once. A folder
 * that cannot be read counts as empty, and a file that vanished or cannot be read counts as 0 bytes. Once `signal` is
 * aborted, the walk reads no further entry and answers the bytes counted so far.
 */
export async function getDirectorySize(dirPath: string, signal?: AbortSignal): Promise<number> {
  let totalSize = 0;
  const folders = [dirPath];
  const measuring = new Set<Promise<void>>();

  while (folders.length > 0 && !signal?.aborted) {
    const folder = folders.pop()!;
    try {
      for await (const entry of await opendir(folder)) {
        if (signal?.aborted) break;
        const fullPath = join(folder, entry.name);
        if (entry.isDirectory()) {
          folders.push(fullPath);
        } else if (entry.isFile()) {
          if (measuring.size >= STAT_CONCURRENCY) await Promise.race(measuring);
          const measure: Promise<void> = stat(fullPath).then(
            (stats) => {
              totalSize += stats.size;
            },
            () => {},
          );
          measuring.add(measure);
          void measure.finally(() => measuring.delete(measure));
        }
      }
    } catch (error) {
      console.error(`Error calculating directory size for ${folder}:`, error);
    }
  }

  await Promise.all(measuring);
  return totalSize;
}

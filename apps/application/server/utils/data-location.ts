import { resolve } from 'path';
import { getStorage } from '../storage';
import { localDeletions } from '../storage/local';
import { getDirectorySize } from './filesize';

/** Where the instance keeps its data, as the admin storage and stats routes report it. */
export interface DataLocation {
  /** The SQLite file's absolute path, or a label for PostgreSQL that names no credential. */
  databaseLocation: string;
  /** The storage folder's absolute path, or the S3 bucket's name. */
  storageLocation: string;
}

/** Where the database and the storage live. Reads no file. */
export function getDataLocation(): DataLocation {
  const databaseLocation = process.env.PIWI_DATABASE_URL
    ? 'PostgreSQL (external database)'
    : resolve(process.env.PIWI_DATABASE_PATH || '.data/piwi.db');
  const storageLocation =
    (process.env.PIWI_STORAGE_TYPE || 'local') === 's3'
      ? `S3 bucket: ${process.env.PIWI_S3_BUCKET || '(not set)'}`
      : resolve(process.env.PIWI_STORAGE_PATH || '.data/storage');

  return { databaseLocation, storageLocation };
}

/** How long a measure of the storage folder answers later requests that do not ask for a fresh one. */
export const SIZE_ON_DISK_MAX_AGE_MS = 5 * 60 * 1000;

/** The storage folder measured on disk, and when. */
export interface SizeOnDisk {
  bytes: number;
  /** When the walk ended (ISO). */
  measuredAt: string;
}

/** A walk of the storage folder, and the count of finished deletions when it began. */
interface Walk {
  root: string;
  deletions: number;
  stop: AbortController;
  /** The walk begun in its place after a deletion: its measure answers this walk's requests. */
  next: Walk | null;
  size: Promise<SizeOnDisk>;
}

/** The walk under way. */
let walk: Walk | null = null;
/** The last walk that ended, kept for `SIZE_ON_DISK_MAX_AGE_MS`. */
let measured: { root: string; deletions: number; size: SizeOnDisk; at: number } | null = null;

/**
 * Bytes under the storage folder, measured on disk; null for a remote store (S3) or storage that cannot be opened.
 * The size can exceed the tracked total when untracked files linger. Walking every file takes minutes on a folder of
 * millions, so only `GET /api/admin/storage/size-on-disk` asks for it, and a measure answers the requests of the next
 * `SIZE_ON_DISK_MAX_AGE_MS` unless one asks for a `fresh` measure. A request, `fresh` or not, waits for the walk
 * under way. Neither a measure nor a walk begun before a deletion answers a request made after it, so a measure asked
 * after a cleanup counts what the cleanup left: such a walk stops, and its requests wait for the one begun in its
 * place, so one walk at most runs at a time.
 */
export async function getStorageSizeOnDisk(options: { fresh?: boolean } = {}): Promise<SizeOnDisk | null> {
  let root: string | null;
  try {
    root = getStorage().localRoot();
  } catch {
    // An S3 configuration missing its bucket or region opens no storage: nothing to measure.
    root = null;
  }
  if (root === null) return null;

  const deletions = localDeletions();
  if (
    !options.fresh &&
    measured?.root === root &&
    measured.deletions === deletions &&
    Date.now() - measured.at < SIZE_ON_DISK_MAX_AGE_MS
  ) {
    return measured.size;
  }

  if (walk?.root !== root || walk.deletions !== deletions) {
    const previous = walk;
    walk = startWalk(root, deletions);
    if (previous) {
      previous.next = walk;
      previous.stop.abort();
    }
  }
  return walk.size;
}

function startWalk(root: string, deletions: number): Walk {
  const started: Walk = { root, deletions, stop: new AbortController(), next: null, size: null as never };
  started.size = getDirectorySize(root, started.stop.signal).then((bytes) => {
    if (started.next) return started.next.size;
    const at = Date.now();
    const size = { bytes, measuredAt: new Date(at).toISOString() };
    if (!measured || measured.root !== root || measured.deletions <= deletions) {
      measured = { root, deletions, size, at };
    }
    return size;
  });
  void started.size.finally(() => {
    if (walk === started) walk = null;
  });
  return started;
}

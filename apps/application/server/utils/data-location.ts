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

/** The walk of the storage folder under way, and the count of finished deletions when it began. */
let walk: { root: string; deletions: number; size: Promise<number> } | null = null;

/**
 * Bytes under the storage folder, measured on disk; null for a remote store (S3) or storage that cannot be opened.
 * The size can exceed the tracked total when untracked files linger. Walking every file takes minutes on a folder of
 * millions, so only `GET /api/admin/storage/size-on-disk` asks for it. A request waits for the walk under way unless a
 * deletion finished since it began, so a measure asked after a cleanup counts what the cleanup left.
 */
export async function getStorageSizeOnDisk(): Promise<number | null> {
  let root: string | null;
  try {
    root = getStorage().localRoot();
  } catch {
    // An S3 configuration missing its bucket or region opens no storage: nothing to measure.
    root = null;
  }
  if (root === null) return null;

  const deletions = localDeletions();
  if (walk?.root !== root || walk.deletions !== deletions) {
    const size: Promise<number> = getDirectorySize(root).finally(() => {
      if (walk?.size === size) walk = null;
    });
    walk = { root, deletions, size };
  }
  return walk.size;
}

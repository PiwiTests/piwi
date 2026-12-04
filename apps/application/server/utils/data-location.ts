import { resolve } from 'path';
import { getStorage } from '../storage';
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

/** The walk of each storage folder under way: requests that arrive during one wait for it, rather than walk again. */
const walks = new Map<string, Promise<number>>();

/**
 * Bytes under the storage folder, measured on disk; null for a remote store (S3) or storage that cannot be opened.
 * The size can exceed the tracked total when untracked files linger. Walking every file takes minutes on a folder of
 * millions, so only the storage analysis asks for it.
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

  let walk = walks.get(root);
  if (!walk) {
    walk = getDirectorySize(root).finally(() => walks.delete(root));
    walks.set(root, walk);
  }
  return walk;
}

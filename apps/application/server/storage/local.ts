import {
  readFile as fsReadFile,
  writeFile as fsWriteFile,
  mkdir as fsMkdir,
  existsSync,
  createReadStream,
  createWriteStream,
} from 'fs';
import { rm, stat } from 'fs/promises';
import { pipeline } from 'stream/promises';
import { once } from 'events';
import { join, dirname, resolve, relative, isAbsolute } from 'path';
import type { Readable } from 'stream';
import { promisify } from 'util';
import type { StorageAdapter } from './types';

const readFileAsync = promisify(fsReadFile);
const writeFileAsync = promisify(fsWriteFile);
const mkdirAsync = promisify(fsMkdir);

/** How many deletions under any local storage folder have finished since the server started. */
let deletions = 0;

/** The count of finished local deletions: a measure of the folder begun at a lower count may hold deleted files. */
export function localDeletions(): number {
  return deletions;
}

/**
 * Local file system storage adapter
 * Stores files in a local directory
 */
export class LocalStorageAdapter implements StorageAdapter {
  private readonly basePath: string;

  constructor(basePath: string) {
    this.basePath = basePath;
  }

  /**
   * Resolve a relative storage path and guarantee it stays inside `basePath`.
   * Throws on any path that would escape the storage root (e.g. a `..` sequence
   * from an untrusted archive entry), so traversal can never reach the disk.
   */
  private resolvePath(path: string): string {
    const fullPath = join(this.basePath, path);
    const rel = relative(resolve(this.basePath), resolve(fullPath));
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Storage path escapes the storage root: ${path}`);
    }
    return fullPath;
  }

  async writeFile(path: string, data: Buffer): Promise<void> {
    const fullPath = this.resolvePath(path);
    const dirPath = dirname(fullPath);

    // Ensure directory exists
    if (!existsSync(dirPath)) {
      await mkdirAsync(dirPath, { recursive: true });
    }

    await writeFileAsync(fullPath, data);
  }

  async writeFileFrom(path: string, sourcePath: string): Promise<void> {
    const fullPath = this.resolvePath(path);
    await mkdirAsync(dirname(fullPath), { recursive: true });
    await pipeline(createReadStream(sourcePath), createWriteStream(fullPath));
  }

  async readFile(path: string): Promise<Buffer> {
    const fullPath = this.resolvePath(path);
    return await readFileAsync(fullPath);
  }

  async readFileIfExists(path: string): Promise<Buffer | null> {
    try {
      return await readFileAsync(this.resolvePath(path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    }
  }

  async readStream(path: string, range?: { start: number; end: number }): Promise<Readable> {
    const stream = createReadStream(this.resolvePath(path), range && { start: range.start, end: range.end });
    // A missing file fails here, before the caller has answered anything.
    await once(stream, 'open');
    return stream;
  }

  /** Whether a regular file is stored at `path`; a directory is not one. */
  async exists(path: string): Promise<boolean> {
    const fullPath = this.resolvePath(path);
    try {
      return (await stat(fullPath)).isFile();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
  }

  async fileSize(path: string): Promise<number | null> {
    const fullPath = this.resolvePath(path);
    try {
      return (await stat(fullPath)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async mkdir(path: string): Promise<void> {
    const fullPath = this.resolvePath(path);
    if (!existsSync(fullPath)) {
      await mkdirAsync(fullPath, { recursive: true });
    }
  }

  localRoot(): string {
    return resolve(this.basePath);
  }

  async deleteFile(path: string): Promise<void> {
    const fullPath = this.resolvePath(path);
    try {
      await rm(fullPath, { force: true });
    } catch {
      // Ignore if it doesn't exist
    }
    deletions++;
  }

  async deleteDirectory(path: string): Promise<void> {
    const fullPath = this.resolvePath(path);
    try {
      if (existsSync(fullPath)) {
        await rm(fullPath, { recursive: true, force: true });
      }
    } finally {
      // A removal that failed part way may still have deleted files.
      deletions++;
    }
  }
}

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { LocalStorageAdapter } from '../../server/storage/local';
import { S3StorageAdapter } from '../../server/storage/s3';
import type { StorageAdapter } from '../../server/storage/types';

/**
 * `GET /api/admin/storage` measures the storage folder on disk for local storage, once for the requests that arrive
 * during a walk, and walks nothing on S3, whose `storageSizeOnDisk` is null. `GET /api/admin/stats` names where the
 * data lives and walks nothing.
 */

const state = vi.hoisted(() => ({ storage: null as StorageAdapter | null }));
vi.mock('../../server/storage', () => ({ getStorage: () => state.storage }));
vi.mock('../../server/database', () => ({ getDatabase: async () => null }));
vi.mock('../../server/utils/auth', () => ({ requireAuth: async () => ({}) }));
vi.mock('#shared/handlers/admin-storage', () => ({ getStorageAnalysis: async () => ({ trackedTotal: 7 }) }));
vi.mock('#shared/handlers/admin', () => ({ getAdminStats: async () => ({ projects: 2 }) }));
const walked = vi.hoisted(() => [] as string[]);
vi.mock('../../server/utils/filesize', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../server/utils/filesize')>();
  return {
    getDirectorySize: (path: string) => {
      walked.push(path);
      return real.getDirectorySize(path);
    },
  };
});

vi.stubGlobal('defineRouteMeta', () => {});
vi.stubGlobal('eventHandler', (handler: unknown) => handler);

type Answer = { storageSizeOnDisk?: number | null; storageLocation: string; databaseLocation: string };
type Route = (e: unknown) => Promise<Answer>;
const storageRoute = (await import('../../server/api/admin/storage.get')).default as unknown as Route;
const statsRoute = (await import('../../server/api/admin/stats.get')).default as unknown as Route;

const env = { ...process.env };
let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'piwi-data-location-'));
  walked.length = 0;
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
  process.env = { ...env };
});

function useLocalStorage() {
  process.env.PIWI_STORAGE_TYPE = 'local';
  process.env.PIWI_STORAGE_PATH = folder;
  state.storage = new LocalStorageAdapter(folder);
}

describe('GET /api/admin/storage', () => {
  test('measures every file of the local storage folder, its subfolders included', async () => {
    writeFileSync(join(folder, 'report.html'), 'x'.repeat(1234));
    mkdirSync(join(folder, 'project-1', 'trace-resources'), { recursive: true });
    for (let i = 0; i < 100; i++) writeFileSync(join(folder, 'project-1', 'trace-resources', `r${i}`), 'x'.repeat(10));
    useLocalStorage();

    const answer = await storageRoute({});

    expect(answer.storageSizeOnDisk).toBe(1234 + 100 * 10);
    expect(answer.storageLocation).toBe(resolve(folder));
    expect(answer).toMatchObject({ trackedTotal: 7 });
    expect(walked).toEqual([resolve(folder)]);
  });

  test('walks the folder once for the requests that arrive during a walk, and again for a later one', async () => {
    writeFileSync(join(folder, 'report.html'), 'x'.repeat(1234));
    useLocalStorage();

    const answers = await Promise.all([storageRoute({}), storageRoute({})]);

    expect(answers.map((a) => a.storageSizeOnDisk)).toEqual([1234, 1234]);
    expect(walked).toHaveLength(1);

    writeFileSync(join(folder, 'other.html'), 'x'.repeat(6));
    expect((await storageRoute({})).storageSizeOnDisk).toBe(1240);
    expect(walked).toHaveLength(2);
  });

  test('walks nothing on S3, and reports no size on disk', async () => {
    process.env.PIWI_STORAGE_TYPE = 's3';
    process.env.PIWI_S3_BUCKET = 'evidence';
    state.storage = new S3StorageAdapter({ bucket: 'evidence', region: 'eu-west-3' });

    const answer = await storageRoute({});

    expect(answer.storageSizeOnDisk).toBeNull();
    expect(answer.storageLocation).toBe('S3 bucket: evidence');
    expect(walked).toEqual([]);
  });
});

describe('GET /api/admin/stats', () => {
  test('names where the data lives and walks nothing', async () => {
    writeFileSync(join(folder, 'report.html'), 'x'.repeat(1234));
    useLocalStorage();
    process.env.PIWI_DATABASE_PATH = join(folder, 'piwi.db');

    const answer = await statsRoute({});

    expect(answer).toMatchObject({ projects: 2 });
    expect(answer.storageLocation).toBe(resolve(folder));
    expect(answer.databaseLocation).toBe(resolve(folder, 'piwi.db'));
    expect(answer).not.toHaveProperty('storageSizeOnDisk');
    expect(walked).toEqual([]);
  });
});

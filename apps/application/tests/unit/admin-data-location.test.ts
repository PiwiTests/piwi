import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { LocalStorageAdapter } from '../../server/storage/local';
import { S3StorageAdapter } from '../../server/storage/s3';
import type { StorageAdapter } from '../../server/storage/types';

/**
 * `GET /api/admin/storage/size-on-disk` measures the storage folder on disk for local storage, once for the requests
 * that arrive during a walk and for those of the next 5 minutes, unless one asks for a fresh measure or a stored file
 * was deleted since the walk began, and walks nothing on S3, whose `storageSizeOnDisk` is null. `GET /api/admin/storage` and `GET /api/admin/stats` name where the data lives and walk
 * nothing.
 */

const state = vi.hoisted(() => ({
  storage: null as StorageAdapter | null,
  dialect: 'postgres' as 'sqlite' | 'postgres',
}));
vi.mock('../../server/storage', () => ({ getStorage: () => state.storage }));
vi.mock('../../server/database', () => ({ getDatabase: async () => null, getDialect: () => state.dialect }));
const SPACE = vi.hoisted(() => ({ fileBytes: 8192, freeBytes: 4096, autoVacuum: 'none' }));
vi.mock('../../server/utils/database-space', () => ({ readDatabaseSpace: async () => SPACE }));
vi.mock('../../server/utils/auth', () => ({ requireAuth: async () => ({}) }));
vi.mock('#shared/handlers/admin-storage', () => ({ getStorageAnalysis: async () => ({ trackedTotal: 7 }) }));
vi.mock('#shared/handlers/admin', () => ({ getAdminStats: async () => ({ projects: 2 }) }));
const walked = vi.hoisted(() => [] as string[]);
const signals = vi.hoisted(() => [] as (AbortSignal | undefined)[]);
/** While set, a walk waits for it before it reads the folder. */
const hold = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock('../../server/utils/filesize', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../server/utils/filesize')>();
  return {
    getDirectorySize: async (path: string, signal?: AbortSignal) => {
      walked.push(path);
      signals.push(signal);
      if (hold.gate) await hold.gate;
      return real.getDirectorySize(path, signal);
    },
  };
});

vi.stubGlobal('defineRouteMeta', () => {});
vi.stubGlobal('eventHandler', (handler: unknown) => handler);
vi.stubGlobal('getQuery', (event: { query?: Record<string, string> }) => event.query ?? {});

type Answer = {
  storageSizeOnDisk?: number | null;
  measuredAt?: string | null;
  storageLocation: string;
  databaseLocation: string;
  database?: unknown;
};
type Route = (e: unknown) => Promise<Answer>;
const storageRoute = (await import('../../server/api/admin/storage.get')).default as unknown as Route;
const sizeOnDiskRoute = (await import('../../server/api/admin/storage/size-on-disk.get')).default as unknown as Route;
const statsRoute = (await import('../../server/api/admin/stats.get')).default as unknown as Route;

const env = { ...process.env };
let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'piwi-data-location-'));
  walked.length = 0;
  signals.length = 0;
  hold.gate = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
  process.env = { ...env };
  state.dialect = 'postgres';
});

function useLocalStorage() {
  process.env.PIWI_STORAGE_TYPE = 'local';
  process.env.PIWI_STORAGE_PATH = folder;
  state.storage = new LocalStorageAdapter(folder);
}

describe('GET /api/admin/storage', () => {
  test('names where the data lives and walks nothing', async () => {
    writeFileSync(join(folder, 'report.html'), 'x'.repeat(1234));
    useLocalStorage();

    const answer = await storageRoute({});

    expect(answer.storageLocation).toBe(resolve(folder));
    expect(answer).toMatchObject({ trackedTotal: 7 });
    expect(answer).not.toHaveProperty('storageSizeOnDisk');
    expect(walked).toEqual([]);
  });

  test('reports the SQLite file and its free pages, and nothing on PostgreSQL', async () => {
    useLocalStorage();
    expect((await storageRoute({})).database).toBeNull();
    state.dialect = 'sqlite';
    expect((await storageRoute({})).database).toEqual(SPACE);
  });
});

describe('GET /api/admin/storage/size-on-disk', () => {
  test('measures every file of the local storage folder, its subfolders included', async () => {
    writeFileSync(join(folder, 'report.html'), 'x'.repeat(1234));
    mkdirSync(join(folder, 'project-1', 'trace-resources'), { recursive: true });
    for (let i = 0; i < 100; i++) writeFileSync(join(folder, 'project-1', 'trace-resources', `r${i}`), 'x'.repeat(10));
    useLocalStorage();

    expect((await sizeOnDiskRoute({})).storageSizeOnDisk).toBe(1234 + 100 * 10);
    expect(walked).toEqual([resolve(folder)]);
  });

  test('walks the folder once for the requests that arrive during a walk', async () => {
    writeFileSync(join(folder, 'report.html'), 'x'.repeat(1234));
    useLocalStorage();

    const answers = await Promise.all([sizeOnDiskRoute({}), sizeOnDiskRoute({})]);

    expect(answers.map((a) => a.storageSizeOnDisk)).toEqual([1234, 1234]);
    expect(answers[0]!.measuredAt).toEqual(expect.any(String));
    expect(walked).toHaveLength(1);
  });

  test('answers the measure of the last 5 minutes, and walks again when it is older or asked fresh', async () => {
    writeFileSync(join(folder, 'report.html'), 'x'.repeat(1234));
    useLocalStorage();
    const first = await sizeOnDiskRoute({});

    writeFileSync(join(folder, 'other.html'), 'x'.repeat(6));
    expect(await sizeOnDiskRoute({})).toEqual(first);
    expect(walked).toHaveLength(1);

    expect((await sizeOnDiskRoute({ query: { fresh: 'true' } })).storageSizeOnDisk).toBe(1240);
    expect(walked).toHaveLength(2);

    writeFileSync(join(folder, 'third.html'), 'x'.repeat(10));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 60 * 1000 - 1000);
    expect((await sizeOnDiskRoute({})).storageSizeOnDisk).toBe(1240);
    expect(walked).toHaveLength(2);

    clock.mockReturnValue(now + 5 * 60 * 1000);
    expect((await sizeOnDiskRoute({})).storageSizeOnDisk).toBe(1250);
    expect(walked).toHaveLength(3);
  });

  test('stops a walk begun before a deletion, and answers its requests with the walk begun after it', async () => {
    writeFileSync(join(folder, 'report.html'), 'x'.repeat(1234));
    writeFileSync(join(folder, 'old.html'), 'x'.repeat(6));
    useLocalStorage();
    let open!: () => void;
    hold.gate = new Promise((resolve) => (open = resolve));

    const before = sizeOnDiskRoute({});
    await state.storage!.deleteFile('old.html');
    const after = sizeOnDiskRoute({});
    open();

    expect((await after).storageSizeOnDisk).toBe(1234);
    expect((await before).storageSizeOnDisk).toBe(1234);
    expect(walked).toHaveLength(2);
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
  });

  test('measures afresh after a deletion instead of answering the measure taken before it', async () => {
    writeFileSync(join(folder, 'report.html'), 'x'.repeat(1234));
    writeFileSync(join(folder, 'old.html'), 'x'.repeat(6));
    useLocalStorage();
    expect((await sizeOnDiskRoute({})).storageSizeOnDisk).toBe(1240);

    await state.storage!.deleteFile('old.html');

    expect((await sizeOnDiskRoute({})).storageSizeOnDisk).toBe(1234);
    expect(walked).toHaveLength(2);
  });

  test('walks nothing on S3, and reports no size on disk', async () => {
    process.env.PIWI_STORAGE_TYPE = 's3';
    process.env.PIWI_S3_BUCKET = 'evidence';
    state.storage = new S3StorageAdapter({ bucket: 'evidence', region: 'eu-west-3' });

    expect(await sizeOnDiskRoute({})).toEqual({ storageSizeOnDisk: null, measuredAt: null });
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

import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';
import { createHash } from 'node:crypto';
import { buildBlobReport, buildTraceArchive } from '../utils/blob-report-fixture';

/**
 * The server's import of one archive, read from its file: a file it cannot store fails the import, which leaves no run,
 * and a trace imported on its own is stored from its file under its own hash.
 */

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db }));

delete process.env.PIWI_DATABASE_URL;
delete process.env.PIWI_AUTH_ENABLED;

const storageDir = mkdtempSync(join(tmpdir(), 'piwi-import-archive-'));
process.env.PIWI_STORAGE_PATH = storageDir;
const { resetStorage } = await import('../../server/storage');
const { LocalStorageAdapter } = await import('../../server/storage/local');
resetStorage();
const { importArchive, importLocalArchive } = await import('../../server/utils/import-archive');
const { testCaseCache } = await import('../../server/utils/test-case-cache');
const { testSuiteCache } = await import('../../server/utils/test-suite-cache');

let db: TempDb;
let close: () => Promise<void>;

const archiveDir = mkdtempSync(join(tmpdir(), 'piwi-import-archives-'));

/** An archive written to a file, as the routes hand the import one. */
function archiveFile(filename: string, data: Buffer): { filename: string; path: string } {
  const path = join(archiveDir, filename);
  writeFileSync(path, data);
  return { filename, path };
}

const archive = archiveFile(
  'report.zip',
  buildBlobReport({
    tests: [
      {
        testId: 'pays',
        title: 'pays',
        attempts: [{ status: 'passed', attachments: [{ name: 'screenshot', contentType: 'image/png', body: 'png' }] }],
      },
    ],
  }),
);

beforeEach(async () => {
  ({ db, close } = await openTempDb());
  state.db = db;
  // Each test's database and storage start empty: forget the test cases a previous one stored.
  testCaseCache.invalidate(1);
  testSuiteCache.invalidate(1);
  rmSync(storageDir, { recursive: true, force: true });
  mkdirSync(storageDir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});
afterAll(() => {
  rmSync(storageDir, { recursive: true, force: true });
  rmSync(archiveDir, { recursive: true, force: true });
});

describe('importArchive', () => {
  test('fails when it cannot store a file, leaving no run, and imports in full once storage recovers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const write = vi
      .spyOn(LocalStorageAdapter.prototype, 'writeFile')
      .mockRejectedValue(new Error('ENOSPC: no space left on device'));

    await expect(importArchive({ user: null, projectName: 'shop', archive })).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(await db.select().from(schema.testRuns)).toEqual([]);
    expect(await db.select().from(schema.files)).toEqual([]);

    write.mockRestore();
    const retry = await importArchive({ user: null, projectName: 'shop', archive });
    expect(retry).toMatchObject({ status: 'imported', attachmentCount: 1 });
  });

  test('stores a trace imported on its own from its file, under its own hash, and recognizes it again', async () => {
    const bytes = buildTraceArchive();
    const trace = archiveFile('trace.zip', bytes);
    // The trace goes to the store from its file: the Blob it is handed over as is never read into memory.
    const readWhole = vi.spyOn(Blob.prototype, 'arrayBuffer');

    const first = await importArchive({ user: null, projectName: 'shop', archive: trace });
    expect(readWhole).not.toHaveBeenCalled();
    expect(first).toMatchObject({ status: 'imported', totalTests: 1 });
    const blobs = await db.select().from(schema.traceBlobs);
    expect(blobs).toEqual([
      expect.objectContaining({ hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }),
    ]);
    expect(existsSync(join(storageDir, blobs[0]!.path))).toBe(true);

    const again = await importArchive({ user: null, projectName: 'shop', archive: trace });
    expect(again).toMatchObject({ status: 'duplicate', runId: first.runId });
  });

  test('imports a file of this machine from a private copy, removed after, so a change to the file mid-import changes nothing', async () => {
    const bytes = buildTraceArchive();
    const local = archiveFile('local-trace.zip', bytes);
    const copies = () => readdirSync(tmpdir()).filter((name) => name.startsWith('piwi-local-import-'));
    const before = copies();
    // The owner rewrites the file as the import hashes what it reads, which is its copy.
    const blobs = await import('../../server/utils/trace-blobs');
    const hash = blobs.sha256File;
    const hashed = vi.spyOn(blobs, 'sha256File').mockImplementationOnce(async (path) => {
      expect(path).not.toBe(local.path);
      writeFileSync(local.path, Buffer.from('rewritten'));
      return hash(path);
    });

    const result = await importLocalArchive({ user: null, projectName: 'shop', archive: local });
    expect(hashed).toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'imported', totalTests: 1 });
    const [blob] = await db.select().from(schema.traceBlobs);
    expect(blob).toMatchObject({ hash: createHash('sha256').update(bytes).digest('hex') });
    expect(copies()).toEqual(before);
  });

  test('refuses a trace larger than an import reads with 413, not as a storage failure', async () => {
    const { ZipLimitError } = await import('../../server/utils/trace-zip');
    const blobs = await import('../../server/utils/trace-blobs');
    vi.spyOn(blobs, 'upsertTraceFileAt').mockRejectedValue(new ZipLimitError('ZIP entries declare more than 1 GiB'));
    await expect(
      importArchive({ user: null, projectName: 'shop', archive: archiveFile('huge-trace.zip', buildTraceArchive()) }),
    ).rejects.toMatchObject({ statusCode: 413, message: expect.stringContaining('too large to import') });
  });

  test('answers 400 for a file that is not a ZIP, and 400 for an empty one', async () => {
    await expect(
      importArchive({ user: null, projectName: 'shop', archive: archiveFile('notes.zip', Buffer.from('not a zip')) }),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('Not a readable ZIP archive') });
    await expect(
      importArchive({ user: null, projectName: 'shop', archive: archiveFile('empty.zip', Buffer.alloc(0)) }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  test('removes the files it stored for a run it discards', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const archiveWithTrace = archiveFile(
      'report-2.zip',
      buildBlobReport({
        tests: ['adds to cart', 'pays'].map((title, i) => ({
          testId: title,
          title,
          attempts: [
            {
              status: 'passed' as const,
              attachments: [
                ...(i === 0 ? [{ name: 'trace', contentType: 'application/zip', body: 'trace bytes' }] : []),
                { name: 'screenshot', contentType: 'image/png', body: `png ${i}` },
              ],
            },
          ],
        })),
      }),
    );
    // The second screenshot cannot be written: the first is already in the run's folder, the trace in the blobs.
    const write = LocalStorageAdapter.prototype.writeFile;
    let runWrites = 0;
    vi.spyOn(LocalStorageAdapter.prototype, 'writeFile').mockImplementation(async function (
      this: InstanceType<typeof LocalStorageAdapter>,
      path: string,
      data: Buffer,
    ) {
      if (/\/run-\d+\//.test(path) && ++runWrites === 2) throw new Error('EIO: i/o error');
      return write.call(this, path, data);
    });

    await expect(importArchive({ user: null, projectName: 'shop', archive: archiveWithTrace })).rejects.toMatchObject({
      statusCode: 503,
    });

    expect(runWrites).toBe(2);
    expect(await db.select().from(schema.testRuns)).toEqual([]);
    expect(await db.select().from(schema.traceBlobs)).toEqual([]);
    const [project] = await db.select().from(schema.projects);
    const projectDir = join(storageDir, `project-${project!.id}`);
    expect(readdirSync(projectDir).filter((name) => name.startsWith('run-'))).toEqual([]);
    expect(existsSync(join(projectDir, 'blobs')) ? readdirSync(join(projectDir, 'blobs')) : []).toEqual([]);
  });
});

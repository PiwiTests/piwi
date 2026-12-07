import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient, type Client } from '@libsql/client/sqlite3';
import { sql } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';

const dataDir = mkdtempSync(join(tmpdir(), 'piwi-sqlite-reclaim-'));
const dbPath = join(dataDir, 'piwi.db');
delete process.env.PIWI_DATABASE_URL;
process.env.PIWI_DATABASE_PATH = dbPath;
const { getDatabase } = await import('../../server/database');
const { reclaimSpace } = await import('../../server/utils/retention');

let db: Awaited<ReturnType<typeof getDatabase>>;
// Another process's connection to the same file, with a short busy timeout so
// a lock left behind fails the test quickly.
let other: Client;

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  db = await getDatabase();
  other = createClient({ url: pathToFileURL(dbPath).href, timeout: 200 });
});

afterAll(() => {
  other.close();
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

async function freePages() {
  const row = await db.get<{ freelist_count: number }>(sql`PRAGMA freelist_count`);
  return row!.freelist_count;
}

describe('reclaimSpace on SQLite', () => {
  test('frees every page and leaves no write lock behind', async () => {
    await db.run(sql`CREATE TABLE reclaim_probe (v TEXT)`);
    await db.run(sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
      INSERT INTO reclaim_probe (v) SELECT hex(randomblob(1000)) FROM n`);
    await db.run(sql`DELETE FROM reclaim_probe`);
    expect(await freePages()).toBeGreaterThan(1);

    expect(await reclaimSpace(db)).toEqual({ attempted: true, note: 'incremental vacuum completed' });
    expect(await freePages()).toBe(0);

    // Another connection writes without waiting for a lock, and sees what the
    // server writes next, so that write was committed.
    await other.execute("INSERT INTO reclaim_probe (v) VALUES ('other')");
    await db.insert(schema.projects).values({ name: 'after-reclaim' });
    const seen = await other.execute("SELECT count(*) AS n FROM projects WHERE name = 'after-reclaim'");
    expect(Number(seen.rows[0]!.n)).toBe(1);
  });

  test('frees the pages in steps, with a checkpoint after each', async () => {
    await db.run(sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400)
      INSERT INTO reclaim_probe (v) SELECT hex(randomblob(1000)) FROM n`);
    await db.run(sql`DELETE FROM reclaim_probe`);
    const pageSize = (await db.get<{ page_size: number }>(sql`PRAGMA page_size`))!.page_size;
    const free = await freePages();
    expect(free).toBeGreaterThan(20);

    // The size of the WAL as each step begins: the checkpoint after a step lets the next one write it over.
    const walSizes: number[] = [];
    const run = db.$client.executeMultiple.bind(db.$client);
    const vacuum = vi.spyOn(db.$client, 'executeMultiple').mockImplementation(async (statement) => {
      walSizes.push(statSync(`${dbPath}-wal`).size);
      return run(statement);
    });
    try {
      await reclaimSpace(db, { stepBytes: 10 * pageSize });
      expect(vacuum.mock.calls.map(([statement]) => statement)).toEqual(
        Array.from({ length: Math.ceil(free / 10) }, () => 'PRAGMA incremental_vacuum(10)'),
      );
    } finally {
      vacuum.mockRestore();
    }
    // A WAL frame is a page and its 24-byte header, after the 32-byte WAL header: a few frames at most, never all.
    expect(walSizes.length).toBeGreaterThan(2);
    expect(Math.max(...walSizes)).toBeLessThanOrEqual(32 + 8 * (pageSize + 24));
    expect(await freePages()).toBe(0);
    const [wal] = (await db.all<{ log: number }>(sql`PRAGMA wal_checkpoint`)) ?? [];
    expect(wal?.log).toBe(0);
  });
});

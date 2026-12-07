import { afterAll, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';

/**
 * The startup pass moving the stored steps (`moveInlineSteps` in `server/database/index.ts`), on the server's own
 * database file, opened twice: a start that finds nothing inline reclaims only when an earlier start had begun the
 * move, then records it finished.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'piwi-steps-move-'));
delete process.env.PIWI_DATABASE_URL;
process.env.PIWI_DATABASE_PATH = join(dataDir, 'piwi.db');

const logs: string[] = [];
vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void logs.push(args.join(' ')));

afterAll(() => {
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A start of the server on the database file: its connection, once the move has been recorded finished. */
async function start() {
  vi.resetModules();
  const { getDatabase } = await import('../../server/database');
  const { inlineStepsMoved } = await import('../../server/utils/execution-steps');
  const db = await getDatabase();
  await vi.waitFor(async () => expect(await inlineStepsMoved(db as never)).toBe(true), { timeout: 10_000 });
  return db;
}

async function freePages(db: Awaited<ReturnType<typeof start>>) {
  return (await db.get<{ n: number }>(sql`SELECT freelist_count AS n FROM pragma_freelist_count()`))!.n;
}

test('a start that finds nothing inline reclaims only after an earlier start began the move', async () => {
  let db = await start();
  expect(logs.filter((line) => line.includes('Space reclaimed after the move'))).toEqual([]);

  // An earlier start began the move, freed pages, and stopped before giving them back.
  await db.run(sql`CREATE TABLE freed (v TEXT)`);
  await db.run(sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
    INSERT INTO freed (v) SELECT hex(randomblob(1000)) FROM n`);
  await db.run(sql`DELETE FROM freed`);
  const { setAppSetting } = await import('../../server/utils/app-settings');
  const { INLINE_STEPS_MOVED_SETTING } = await import('../../server/utils/execution-steps');
  await setAppSetting(db as never, INLINE_STEPS_MOVED_SETTING, { startedAt: new Date().toISOString() });
  expect(await freePages(db)).toBeGreaterThan(100);
  db.$client.close();

  db = await start();
  expect(await freePages(db)).toBe(0);
  expect(logs.filter((line) => line.includes('Space reclaimed after the move'))).toHaveLength(1);
  db.$client.close();
});

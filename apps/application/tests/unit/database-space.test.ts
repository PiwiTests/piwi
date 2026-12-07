import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';

/**
 * The storage page's database space: the SQLite file's size, its free pages and its auto-vacuum mode
 * (`readDatabaseSpace`), and `POST /api/admin/database/compact` on PostgreSQL. The compaction of a SQLite database is
 * tested on the server's own connections, in `sqlite-reclaim-space.test.ts`.
 */

const state = vi.hoisted(() => ({ db: null as unknown, dialect: 'sqlite' as 'sqlite' | 'postgres' }));
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db, getDialect: () => state.dialect }));
vi.mock('../../server/utils/auth', () => ({ requireAuth: async () => ({}) }));
vi.stubGlobal('defineRouteMeta', () => {});
vi.stubGlobal('readBody', async (event: { body?: unknown }) => event.body);
vi.stubGlobal('eventHandler', (handler: unknown) => handler);
vi.stubGlobal('apiError', (e: { statusCode: number; message: string }) =>
  Object.assign(new Error(e.message), { statusCode: e.statusCode }),
);

const { readDatabaseSpace } = await import('../../server/utils/database-space');
const { setAppSetting } = await import('../../server/utils/app-settings');
const { INLINE_STEPS_MOVED_SETTING } = await import('../../server/utils/execution-steps');
const compactRoute = (await import('../../server/api/admin/database/compact.post')).default as unknown as (
  e: unknown,
) => Promise<{ freedBytes: number; database: Awaited<ReturnType<typeof readDatabaseSpace>> }>;
const cleanupRoute = (await import('../../server/api/admin/cleanup.delete')).default as unknown as (e: {
  body: unknown;
}) => Promise<{ deletedRuns: number; spaceReclaim: string }>;

let db: TempDb;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await openTempDb());
  state.db = db;
  state.dialect = 'sqlite';
  // A database created before Piwi turned auto-vacuum on, with the pages of deleted rows left free.
  await db.$client.executeMultiple('PRAGMA auto_vacuum = NONE; VACUUM');
  await db.run(sql`CREATE TABLE filler (v TEXT)`);
  for (let i = 0; i < 40; i++) await db.run(sql`INSERT INTO filler (v) VALUES (${'x'.repeat(20_000)})`);
  await db.run(sql`DELETE FROM filler`);
});

afterEach(async () => {
  await close();
});

describe('the database space', () => {
  test('reads the file size, the free pages and the auto-vacuum mode', async () => {
    const space = await readDatabaseSpace(db as never);
    expect(space.autoVacuum).toBe('none');
    expect(space.freeBytes).toBeGreaterThan(40 * 20_000);
    expect(space.fileBytes).toBeGreaterThan(space.freeBytes);
  });

  test('compacting answers 409 on PostgreSQL', async () => {
    state.dialect = 'postgres';
    await expect(compactRoute({})).rejects.toMatchObject({ statusCode: 409 });
  });

  test('compacting answers 409 while the stored steps are still moving', async () => {
    await expect(compactRoute({})).rejects.toMatchObject({ statusCode: 409, message: /still moving/ });
    await setAppSetting(db as never, INLINE_STEPS_MOVED_SETTING, { startedAt: new Date().toISOString() });
    await expect(compactRoute({})).rejects.toMatchObject({ statusCode: 409, message: /still moving/ });
    expect((await readDatabaseSpace(db as never)).autoVacuum).toBe('none');
  });

  test('a cleanup with a VACUUM answers 409, deleting nothing, while the stored steps are still moving', async () => {
    const [project] = await db.insert(schema.projects).values({ name: 'database-space' }).returning();
    await db.insert(schema.testRuns).values({
      projectId: project!.id,
      status: 'passed',
      startTime: new Date(Date.now() - 90 * 86_400_000),
      metadata: {},
      origin: 'ci',
    });
    const body = { olderThanDays: 30, vacuum: true };
    await expect(cleanupRoute({ body })).rejects.toMatchObject({ statusCode: 409, message: /still moving/ });
    expect(await db.$count(schema.testRuns)).toBe(1);

    await setAppSetting(db as never, INLINE_STEPS_MOVED_SETTING, new Date().toISOString());
    expect(await cleanupRoute({ body })).toMatchObject({ deletedRuns: 1, spaceReclaim: 'full VACUUM completed' });
    expect((await readDatabaseSpace(db as never)).autoVacuum).toBe('incremental');
  });
});

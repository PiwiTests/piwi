import { describe, expect, test } from 'vitest';
import initSqlJs, { type Database } from 'sql.js';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { exportOutsideTransaction, runDemoStatement, transactionOpen } from '~~/app/demo/db.client';

/** What the demo saves to IndexedDB, over a sql.js database driven through drizzle's `sqlite-proxy`, as the demo drives it. */

const SQL = await initSqlJs();

const items = sqliteTable('items', { id: integer('id').primaryKey(), name: text('name').notNull() });

function demoDatabase() {
  const database = new SQL.Database();
  database.run('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  const writes: string[] = [];
  const db = drizzle(async (sql, params, method) =>
    runDemoStatement(database, sql, params, method, () => writes.push(sql)),
  );
  return { database, db, writes };
}

function names(database: Database): unknown[] {
  return database.exec('SELECT name FROM items ORDER BY id')[0]?.values.map((row) => row[0]) ?? [];
}

describe('the demo persist', () => {
  test('sql.js export ends an open transaction, so its commit fails and its writes are lost', () => {
    const database = new SQL.Database();
    database.run('CREATE TABLE t (v INTEGER)');
    database.run('BEGIN');
    database.run('INSERT INTO t VALUES (1)');
    database.export();
    expect(() => database.run('COMMIT')).toThrow(/no transaction is active/);
    expect(database.exec('SELECT count(*) FROM t')[0]!.values).toEqual([[0]]);
  });

  test('tells an open transaction, and leaves it open with its writes', () => {
    const database = new SQL.Database();
    database.run('CREATE TABLE t (v INTEGER)');
    expect(transactionOpen(database)).toBe(false);
    database.run('BEGIN');
    database.run('INSERT INTO t VALUES (1)');
    expect(transactionOpen(database)).toBe(true);
    database.run('COMMIT');
    expect(transactionOpen(database)).toBe(false);
    expect(database.exec('SELECT count(*) FROM t')[0]!.values).toEqual([[1]]);
  });

  test('exports nothing while a transaction is open, and the transaction commits every write', async () => {
    const { database, db } = demoDatabase();
    const during: (Uint8Array | null)[] = [];
    await db.transaction(async (tx) => {
      await tx.insert(items).values({ id: 1, name: 'first' }).returning();
      during.push(exportOutsideTransaction(database));
      await tx.transaction(async (nested) => {
        await nested.insert(items).values({ id: 2, name: 'second' });
        during.push(exportOutsideTransaction(database));
      });
      during.push(exportOutsideTransaction(database));
    });
    expect(during).toEqual([null, null, null]);
    expect(names(database)).toEqual(['first', 'second']);
    const image = exportOutsideTransaction(database);
    expect(image).not.toBeNull();
    expect(names(new SQL.Database(image!))).toEqual(['first', 'second']);
  });

  test('a rolled-back transaction leaves the database to export', async () => {
    const { database, db } = demoDatabase();
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(items).values({ id: 1, name: 'dropped' }).returning();
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect(names(new SQL.Database(exportOutsideTransaction(database)!))).toEqual([]);
  });

  test('every write schedules a persist, whatever the method, and a read none', async () => {
    const { db, writes } = demoDatabase();
    await db.insert(items).values({ id: 1, name: 'run' });
    expect(writes).toHaveLength(1);
    expect(await db.insert(items).values({ id: 2, name: 'all' }).returning({ id: items.id })).toEqual([{ id: 2 }]);
    expect(writes).toHaveLength(2);
    await db.update(items).set({ name: 'renamed' }).where(eq(items.id, 2)).returning().values();
    expect(writes).toHaveLength(3);
    await db.delete(items).where(eq(items.id, 1)).returning();
    expect(writes).toHaveLength(4);
    expect(await db.select().from(items)).toEqual([{ id: 2, name: 'renamed' }]);
    await db.select({ id: items.id }).from(items).values();
    expect(writes).toHaveLength(4);
  });
});

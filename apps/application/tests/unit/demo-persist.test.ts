import { describe, expect, test } from 'vitest';
import initSqlJs, { type Database } from 'sql.js';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import {
  exportOutsideTransaction,
  mainKeyword,
  mayWrite,
  runDemoStatement,
  transactionOpen,
} from '~~/app/demo/db.client';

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
    const named = db.$with('named').as(db.select().from(items));
    expect(await db.with(named).select().from(named)).toEqual([{ id: 2, name: 'renamed' }]);
    expect(writes).toHaveLength(4);
    expect(await db.insert(items).values({ id: 3, name: 'get' }).returning().get()).toEqual({ id: 3, name: 'get' });
    expect(writes).toHaveLength(5);
  });

  test('get answers one row, or none', async () => {
    const { db } = demoDatabase();
    await db.insert(items).values([
      { id: 1, name: 'first' },
      { id: 2, name: 'second' },
    ]);
    expect(await db.select().from(items).orderBy(items.id).get()).toEqual({ id: 1, name: 'first' });
    expect(await db.select({ name: items.name }).from(items).where(eq(items.id, 2)).get()).toEqual({ name: 'second' });
    expect(await db.select().from(items).where(eq(items.id, 9)).get()).toBeUndefined();
  });

  test('tells a read from a write past comments and a WITH clause', () => {
    const reads = [
      'select 1',
      '  /* a note */ -- a line\n SELECT * FROM items',
      'values (1), (2)',
      'with "named" as (select * from "items") select * from "named"',
      'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 3) SELECT x FROM n',
      'with "a" as (select \'insert ( \'\' delete\' as v), [update] as (select 1) select * from "a"',
      'with "a" as materialized (select 1) select * from "a"',
    ];
    const writes = [
      'insert into "items" values (1, \'x\') returning *',
      '/* select */ update "items" set "name" = \'y\'',
      'delete from "items" returning "id"',
      'replace into "items" values (1, \'z\')',
      'with "gone" as (select "id" from "items" where "id" > 1) delete from "items" where "id" in "gone" returning "id"',
      'with "a" (v) as (select 1) insert into "items" select v, \'w\' from "a"',
      'create table "t" ("v" integer)',
      'pragma user_version = 2',
    ];
    expect(reads.filter(mayWrite)).toEqual([]);
    expect(writes.filter((sql) => !mayWrite(sql))).toEqual([]);
    expect(mainKeyword('with "a" as (select 1) update "items" set "name" = \'u\'')).toBe('update');
    expect(mainKeyword('-- only a comment')).toBe('');
  });

  test('a write still stepping holds a transaction: the probe says so and leaves no transaction of its own', () => {
    const database = new SQL.Database();
    database.run('CREATE TABLE t (v INTEGER)');
    database.run('INSERT INTO t VALUES (1), (2)');
    const stepping = database.prepare('UPDATE t SET v = v + 10 RETURNING v');
    expect(stepping.step()).toBe(true);
    expect(transactionOpen(database)).toBe(true);
    while (stepping.step());
    stepping.free();
    expect(transactionOpen(database)).toBe(false);
    database.run('BEGIN');
    database.run('INSERT INTO t VALUES (3)');
    database.run('COMMIT');
    expect(database.exec('SELECT count(*) FROM t')[0]!.values).toEqual([[3]]);
  });
});

import { describe, expect, test } from 'vitest';
import initSqlJs, { type Database } from 'sql.js';
import { vacuumOutsideTransaction } from '~~/app/demo/db.client';

/** The demo's compaction on a sql.js database: it waits for a transaction open in it to end. */

const SQL = await initSqlJs();

function databaseWithFreePages(): Database {
  const database = new SQL.Database();
  database.run('CREATE TABLE filler (v TEXT)');
  for (let i = 0; i < 40; i++) database.run('INSERT INTO filler (v) VALUES (?)', ['x'.repeat(20_000)]);
  database.run('DELETE FROM filler');
  return database;
}

function pragma(database: Database, name: string): unknown {
  return database.exec(`PRAGMA ${name}`)[0]!.values[0]![0];
}

describe('vacuumOutsideTransaction', () => {
  test('gives the free pages back, turns incremental auto-vacuum on and returns the size before', async () => {
    const database = databaseWithFreePages();
    const fileBytes = () => (pragma(database, 'page_count') as number) * (pragma(database, 'page_size') as number);
    const size = fileBytes();
    expect(pragma(database, 'freelist_count')).toBeGreaterThan(100);
    expect(await vacuumOutsideTransaction(database)).toBe(size);
    expect(pragma(database, 'freelist_count')).toBe(0);
    expect(pragma(database, 'auto_vacuum')).toBe(2);
    expect(fileBytes()).toBeLessThan(size);
  });

  test('waits for a transaction open in the database to end, and returns the size once it has', async () => {
    const database = databaseWithFreePages();
    const size = (pragma(database, 'page_count') as number) * (pragma(database, 'page_size') as number);
    database.run('BEGIN');
    // Pages the transaction adds and then rolls back are not in the size returned.
    for (let i = 0; i < 60; i++) database.run('INSERT INTO filler (v) VALUES (?)', ['y'.repeat(20_000)]);
    setTimeout(() => {
      database.run('ROLLBACK');
      database.run('BEGIN');
      database.run("INSERT INTO filler (v) VALUES ('kept')");
      setTimeout(() => database.run('COMMIT'), 30);
    }, 60);
    expect(await vacuumOutsideTransaction(database, 2000)).toBe(size);
    expect(pragma(database, 'freelist_count')).toBe(0);
    expect(database.exec('SELECT v FROM filler')[0]!.values).toEqual([['kept']]);
  });

  test('fails at once on any other error', async () => {
    const database = databaseWithFreePages();
    database.close();
    const started = Date.now();
    await expect(vacuumOutsideTransaction(database, 2000)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(500);
  });

  test('fails once the transaction outlasts the wait', async () => {
    const database = databaseWithFreePages();
    database.run('BEGIN');
    await expect(vacuumOutsideTransaction(database, 50)).rejects.toThrow(/within a transaction/);
  });
});

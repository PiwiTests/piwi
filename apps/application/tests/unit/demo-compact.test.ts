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
  test('gives the free pages back and turns incremental auto-vacuum on', async () => {
    const database = databaseWithFreePages();
    expect(pragma(database, 'freelist_count')).toBeGreaterThan(100);
    await vacuumOutsideTransaction(database);
    expect(pragma(database, 'freelist_count')).toBe(0);
    expect(pragma(database, 'auto_vacuum')).toBe(2);
  });

  test('waits for a transaction open in the database to end', async () => {
    const database = databaseWithFreePages();
    database.run('BEGIN');
    database.run("INSERT INTO filler (v) VALUES ('kept')");
    setTimeout(() => database.run('COMMIT'), 60);
    await vacuumOutsideTransaction(database, 2000);
    expect(pragma(database, 'freelist_count')).toBe(0);
    expect(database.exec('SELECT v FROM filler')[0]!.values).toEqual([['kept']]);
  });

  test('fails once the transaction outlasts the wait', async () => {
    const database = databaseWithFreePages();
    database.run('BEGIN');
    await expect(vacuumOutsideTransaction(database, 50)).rejects.toThrow(/within a transaction/);
  });
});

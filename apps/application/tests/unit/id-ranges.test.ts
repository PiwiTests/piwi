import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { openTempDb, type TempDb } from './temp-db';
import * as schema from '../../server/database/schema.sqlite';
import { idRanges } from '#shared/handlers/id-ranges';

describe('idRanges', () => {
  let db: TempDb;
  let close: () => Promise<void>;
  beforeEach(async () => {
    ({ db, close } = await openTempDb());
  });
  afterEach(() => close());

  const store = (...ids: number[]) =>
    db.insert(schema.files).values(ids.map((id) => ({ id, type: 'video', path: `project-1/${id}.webm` })));

  /** The ids each range holds, `between` run after the first one. */
  async function walk(between?: () => Promise<unknown>) {
    const ranges: number[][] = [];
    for await (const range of idRanges(db, schema.files)) {
      ranges.push((await db.select({ id: schema.files.id }).from(schema.files).where(range)).map((row) => row.id));
      if (ranges.length === 1) await between?.();
    }
    return ranges;
  }

  test('visits every row once, one range for each stretch of ids that holds any', async () => {
    expect(await walk()).toEqual([]);
    await store(3, 10_002, 10_003, 20_002, 20_000_000);
    expect(await walk()).toEqual([[3, 10_002], [10_003, 20_002], [20_000_000]]);
  });

  test('lets what waits run between two ranges', async () => {
    await store(1, 20_000, 40_000);
    const order: string[] = [];
    for await (const range of idRanges(db, schema.files)) {
      order.push(`range of ${(await db.select().from(schema.files).where(range))[0]!.id}`);
      setTimeout(() => order.push('another request'), 0);
    }
    expect(order.slice(0, 5)).toEqual([
      'range of 1',
      'another request',
      'range of 20000',
      'another request',
      'range of 40000',
    ]);
  });

  test('leaves out a row inserted once the walk has begun, and goes on past one deleted', async () => {
    await store(1, 15_000, 30_000);
    expect(
      await walk(async () => {
        await db.delete(schema.files);
        await store(15_001, 30_000, 30_001);
      }),
    ).toEqual([[1], [15_001], [30_000]]);
  });
});

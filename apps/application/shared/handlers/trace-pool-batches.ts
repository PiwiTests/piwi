import { and, inArray, sql } from 'drizzle-orm';
import { traceResources } from '../../server/database/schema';
import type { DrizzleDB } from './db';
import { idRanges, letOthersRun } from './id-ranges';

/** How many pool resources one statement deletes, with the links that cascade from them. */
const POOL_BATCH = 250;

/** `ids` a batch at a time, the server's other requests running between two. */
export async function* poolBatches(ids: number[]): AsyncGenerator<number[]> {
  for (let i = 0; i < ids.length; i += POOL_BATCH) {
    if (i > 0) await letOthersRun();
    yield ids.slice(i, i + POOL_BATCH);
  }
}

/**
 * The ids of a project's pool resources, a batch at a time, in the order of the ids: rows stored together share their
 * pages, so a delete in that order writes few of them.
 */
export async function* projectPoolBatches(db: DrizzleDB, projectId: number): AsyncGenerator<number[]> {
  for await (const range of idRanges(db, traceResources)) {
    const rows = await db
      .select({ id: traceResources.id })
      .from(traceResources)
      // `+` keeps SQLite off the index on the project, which it would walk whole for each range.
      .where(and(range, sql`+${traceResources.projectId} = ${projectId}`));
    yield* poolBatches(rows.map((row) => row.id));
  }
}

/**
 * Deletes the rows of a project's trace pool, with their links to the blobs. One statement over millions of rows, as
 * the cascade of the project's own delete, holds every other request until it ends, on SQLite.
 */
export async function deleteProjectPoolRows(db: DrizzleDB, projectId: number): Promise<void> {
  for await (const ids of projectPoolBatches(db, projectId)) {
    await db.delete(traceResources).where(inArray(traceResources.id, ids));
  }
}

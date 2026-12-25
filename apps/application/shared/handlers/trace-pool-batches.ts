import { and, inArray, sql } from 'drizzle-orm';
import { traceBlobResources, traceBlobs, traceResources } from '../../server/database/schema';
import type { DrizzleDB } from './db';
import { idRanges, letOthersRun } from './id-ranges';

/** How many pool resources one statement deletes, with the links that cascade from them. */
const POOL_BATCH = 250;

/** How many blobs' links one statement deletes: a trace links up to thousands of resources. */
const LINKS_BATCH = 5;

/** `ids` a batch at a time, the server's other requests running between two. */
export async function* poolBatches(ids: number[], size = POOL_BATCH): AsyncGenerator<number[]> {
  for (let i = 0; i < ids.length; i += size) {
    if (i > 0) await letOthersRun();
    yield ids.slice(i, i + size);
  }
}

/** The ids of a project's rows in one of the pool's tables, a batch at a time, in their order. */
async function* projectBatches(
  db: DrizzleDB,
  table: typeof traceBlobs | typeof traceResources,
  projectId: number,
  size?: number,
): AsyncGenerator<number[]> {
  for await (const range of idRanges(db, table)) {
    const rows = await db
      .select({ id: table.id })
      .from(table)
      // `+` keeps SQLite off the index on the project, which it would walk whole for each range.
      .where(and(range, sql`+${table.projectId} = ${projectId}`));
    yield* poolBatches(
      rows.map((row) => row.id),
      size,
    );
  }
}

/**
 * The ids of a project's pool resources, a batch at a time, in the order of the ids: rows stored together share their
 * pages, so a delete in that order writes few of them.
 */
export const projectPoolBatches = (db: DrizzleDB, projectId: number) => projectBatches(db, traceResources, projectId);

/**
 * Deletes the rows of a project's trace pool, a batch to a statement: the links of its blobs, then its resources. The
 * links go first because every blob may link the same resource, whose own delete would then take them all at once.
 */
export async function deleteProjectPoolRows(db: DrizzleDB, projectId: number): Promise<void> {
  for await (const ids of projectBatches(db, traceBlobs, projectId, LINKS_BATCH)) {
    await db.delete(traceBlobResources).where(inArray(traceBlobResources.blobId, ids));
  }
  for await (const ids of projectPoolBatches(db, projectId)) {
    await db.delete(traceResources).where(inArray(traceResources.id, ids));
  }
}

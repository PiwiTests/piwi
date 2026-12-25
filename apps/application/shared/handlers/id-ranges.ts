import { and, asc, desc, gte, lt, lte, type SQL } from 'drizzle-orm';
import type { files, traceBlobs, traceResources } from '../../server/database/schema';
import type { DrizzleDB } from './db';

/** How many ids one range spans: a statement over one takes a few milliseconds, whatever the table's size. */
const RANGE_IDS = 10_000;

/**
 * Lets the requests that wait run. SQLite's statements run on the server's only thread, and awaiting one after the other
 * gives way to no request.
 */
export function letOthersRun(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * The conditions that split a table into ranges of its ids, in order, each to run in a statement of its own: one
 * statement over millions of rows holds every other request until it ends, on SQLite. The other requests run between
 * two ranges. Each range starts at a row, so ids long deleted cost nothing, and a row inserted once the walk has begun
 * is not visited.
 */
export async function* idRanges(
  db: DrizzleDB,
  table: typeof files | typeof traceBlobs | typeof traceResources,
): AsyncGenerator<SQL> {
  const [last] = await db.select({ id: table.id }).from(table).orderBy(desc(table.id)).limit(1);
  for (let from = 0, walked = false; last; walked = true) {
    if (walked) await letOthersRun();
    const [first] = await db
      .select({ id: table.id })
      .from(table)
      .where(and(gte(table.id, from), lte(table.id, last.id)))
      .orderBy(asc(table.id))
      .limit(1);
    if (!first) return;
    from = first.id + RANGE_IDS;
    yield and(gte(table.id, first.id), lt(table.id, Math.min(from, last.id + 1)))!;
  }
}

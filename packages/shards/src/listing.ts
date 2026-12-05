/**
 * A sharded run's listing split between its shards. The listing is the one a shard's reporter makes before Playwright
 * shards the run: its tests in a stable order, each with its Playwright project, file, describe path, title,
 * repetition, locks, the group Playwright runs it in and whether it is skipped. Each test weighs what its caller
 * recorded (the dashboard's durations, or a timings file's); a skipped test weighs nothing, and one with no weight the
 * median of the others (`partitionTestsIntoShards`).
 */
import { partitionTestsIntoShards, type ShardableTest } from './split';

/** One test of a listing. */
export interface ListingTest {
  /** Its Playwright project's name; null for a test without one. */
  project: string | null;
  /** Its file, relative to the folder of the Playwright config, POSIX separators. */
  file: string;
  suitePath?: string[];
  title: string;
  repeatEachIndex?: number;
  locks?: string[];
  /** The group Playwright runs it in, shared with the tests that must stay in its shard; none for no group. */
  group?: number | null;
  /** Whether Playwright skips it without running it. */
  skipped?: boolean;
}

/** A listing's split. */
export interface ListingSplit {
  /** The shard (from 1) of each listed test, in the listing's order. */
  shards: number[];
  /** The summed weight of each shard's tests, in ms, a test with no weight counting none. */
  durationsMs: number[];
}

/** The separator a describe path is joined with to order tests, as the dashboard stores it. */
const SUITE_PATH_SEP = '\x1f';

/** Split `listing` between `shardTotal` shards, test `i` weighing `weights[i]` ms (null: no recorded weight). */
export function splitWeightedListing(
  listing: readonly ListingTest[],
  weights: ReadonlyArray<number | null>,
  shardTotal: number,
): ListingSplit {
  const rows: ShardableTest[] = listing.map((test, index) => ({
    id: index,
    filePath: test.file,
    suitePath: (test.suitePath ?? []).join(SUITE_PATH_SEP),
    title: test.title,
    avgDurationMs: test.skipped ? 0 : (weights[index] ?? null),
    locks: test.locks ?? [],
    ...(test.group != null ? { group: test.group } : {}),
  }));
  const shards = Array.from({ length: rows.length }, () => 0);
  const durationsMs = Array.from({ length: Math.max(shardTotal, 0) }, () => 0);
  partitionTestsIntoShards(rows, shardTotal).forEach((bucket, shardIndex) => {
    for (const row of bucket) {
      shards[row.id] = shardIndex + 1;
      durationsMs[shardIndex] = (durationsMs[shardIndex] ?? 0) + (row.avgDurationMs ?? 0);
    }
  });
  return { shards, durationsMs };
}

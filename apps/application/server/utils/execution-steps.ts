/**
 * An execution's recorded steps: the one place that reads, writes and encodes them.
 *
 * Steps are stored in `test_runs_case_steps`, one row per execution, as their JSON text compressed with gzip. Executions
 * stored before that table existed keep their steps in the inline `test_runs_cases.steps` column: a reader takes the
 * row of the steps table when there is one, else the inline value. Nothing else reads either column
 * (`tests/unit/execution-steps-access.test.ts`).
 *
 * The codec is the web streams API (`CompressionStream`, `DecompressionStream`), which Node and the demo's service
 * worker both have, so the server and the demo write the same bytes.
 *
 * Shared by the server and the demo mirror.
 */
import { and, desc, eq, getTableColumns, inArray, lt, sql } from 'drizzle-orm';
import type { DrizzleDB } from '#shared/handlers/db';
import { testRunsCases, testRunsCaseSteps } from '../database/schema';
import { getAppSetting, setAppSetting } from './app-settings';
import { runCaseKey, type RunCaseKey } from './inserted-run-cases';

/** What an execution's steps hold once decoded: the JSON the reporter sent, capped at ingest, or null. */
export type StoredSteps = (typeof testRunsCases.$inferSelect)['steps'];

const ID_BATCH_SIZE = 500;
const WRITE_BATCH_SIZE = 200;
/** Each open gzip stream holds about 256 KB of zlib state, so a batch is encoded this many at a time. */
const ENCODE_CONCURRENCY = 8;
const DECODE_CONCURRENCY = 16;
/** Milliseconds between two batches of the move, so requests and ingests take the write lock in between. */
const MOVE_PAUSE_MS = 5;
/** The most inline JSON, in bytes, one batch of the move reads at once: a larger execution moves alone. */
const MOVE_BATCH_BYTES = 8 * 1024 * 1024;

/**
 * The app setting of the move of the inline steps: `{ startedAt }`, the date of its first write, while it is under
 * way, then the date it finished, a string.
 */
export const INLINE_STEPS_MOVED_SETTING = 'execution_steps_moved_at';

function* batches<T>(items: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

/** `fn` over every item, at most `limit` at a time, results in the items' order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** gzip data starts with these two bytes; a later codec is told apart by its own. */
function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** JSON text as the steps table stores it: gzip-compressed. */
async function encodeText(json: string): Promise<Uint8Array> {
  const stream = new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** An execution's steps as the steps table stores them: their JSON text, gzip-compressed. */
export function encodeSteps(steps: unknown): Promise<Uint8Array> {
  return encodeText(JSON.stringify(steps));
}

/** The steps a row of the steps table holds. */
export async function decodeSteps(bytes: Uint8Array): Promise<StoredSteps> {
  if (!isGzip(bytes)) throw new Error('Stored steps are not gzip data');
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text()) as StoredSteps;
}

/**
 * The steps of each execution named, by id: the steps table's row when there is one, else the inline column. An id
 * with neither maps to null; an id that names no execution is left out.
 */
export async function readExecutionSteps(
  db: DrizzleDB,
  executionIds: readonly number[],
): Promise<Map<number, StoredSteps>> {
  const out = new Map<number, StoredSteps>();
  const ids = [...new Set(executionIds)];
  for (const batch of batches(ids, ID_BATCH_SIZE)) {
    const rows = await db
      .select({
        id: testRunsCases.id,
        packed: testRunsCaseSteps.steps,
        // The inline value is read only for an execution the steps table has no row for.
        inline: sql`CASE WHEN ${testRunsCaseSteps.executionId} IS NULL THEN ${testRunsCases.steps} END`.mapWith(
          testRunsCases.steps,
        ),
      })
      .from(testRunsCases)
      .leftJoin(testRunsCaseSteps, eq(testRunsCaseSteps.executionId, testRunsCases.id))
      .where(inArray(testRunsCases.id, batch));
    const decoded = await mapLimited(rows, DECODE_CONCURRENCY, async (row) =>
      row.packed ? decodeSteps(row.packed) : (row.inline ?? null),
    );
    rows.forEach((row, i) => out.set(row.id, decoded[i] ?? null));
  }
  return out;
}

/**
 * True for an execution with steps, in either place. The subquery names `test_runs_cases` by its table name, so the
 * query must not alias it.
 */
export const hasStepsSql = sql<boolean>`(${testRunsCases.steps} IS NOT NULL OR EXISTS (SELECT 1 FROM test_runs_case_steps WHERE test_runs_case_steps.execution_id = test_runs_cases.id))`;

/** One execution's steps, or null. */
export async function readStepsOf(db: DrizzleDB, executionId: number): Promise<StoredSteps> {
  return (await readExecutionSteps(db, [executionId])).get(executionId) ?? null;
}

const { steps: _inlineSteps, ...columnsWithoutSteps } = getTableColumns(testRunsCases);

/** Every column of `test_runs_cases` but the inline steps: what a select of a whole execution names. */
export const executionColumns = columnsWithoutSteps;

/** A whole execution: its columns and its steps, or undefined when no execution has the id. */
export async function readExecution(db: DrizzleDB, id: number): Promise<typeof testRunsCases.$inferSelect | undefined> {
  const [row] = await db.select(executionColumns).from(testRunsCases).where(eq(testRunsCases.id, id));
  if (!row) return undefined;
  return { ...row, steps: await readStepsOf(db, id) };
}

/**
 * Stores encoded steps, replacing an execution's row when it has one. Its inline value is left as it is: the row
 * wins over it for every reader.
 */
export async function saveExecutionSteps(
  db: DrizzleDB,
  rows: ReadonlyArray<{ executionId: number; steps: Uint8Array }>,
): Promise<void> {
  for (const batch of batches(rows, WRITE_BATCH_SIZE)) {
    await db
      .insert(testRunsCaseSteps)
      .values(batch.map((r) => ({ executionId: r.executionId, steps: r.steps })))
      .onConflictDoUpdate({ target: testRunsCaseSteps.executionId, set: { steps: sql`excluded.steps` } });
  }
}

/**
 * Stores the steps of a batch's executions of one run that have none yet: those its insert has just created, and those
 * an earlier request stored without reaching its steps, so a batch sent again repairs them. Each row is found by the
 * unique `(run, case, repeat, retries, browser)` key; a row with no steps, an execution stored with inline steps and
 * one that already has a row of the steps table are left alone. Only the steps written are encoded.
 */
export async function saveBatchSteps(
  db: DrizzleDB,
  testRunId: number,
  rows: ReadonlyArray<RunCaseKey & { steps: unknown }>,
): Promise<void> {
  const withSteps = rows.filter((row) => row.steps != null);
  if (withSteps.length === 0) return;
  const missing = new Map<string, number>();
  for (const tests of batches([...new Set(withSteps.map((row) => row.testCaseId))], ID_BATCH_SIZE)) {
    const stored = await db
      .select({
        id: testRunsCases.id,
        testCaseId: testRunsCases.testCaseId,
        repeatEachIndex: testRunsCases.repeatEachIndex,
        retries: testRunsCases.retries,
        browserName: testRunsCases.browserName,
      })
      .from(testRunsCases)
      .leftJoin(testRunsCaseSteps, eq(testRunsCaseSteps.executionId, testRunsCases.id))
      .where(
        and(
          eq(testRunsCases.testRunId, testRunId),
          inArray(testRunsCases.testCaseId, tests),
          sql`${testRunsCaseSteps.executionId} IS NULL`,
          sql`${testRunsCases.steps} IS NULL`,
        ),
      );
    for (const row of stored) if (!missing.has(runCaseKey(row))) missing.set(runCaseKey(row), row.id);
  }
  const targets: Array<{ executionId: number; steps: unknown }> = [];
  for (const row of withSteps) {
    const key = runCaseKey(row);
    const executionId = missing.get(key);
    if (executionId === undefined) continue;
    missing.delete(key);
    targets.push({ executionId, steps: row.steps });
  }
  for (const batch of batches(targets, WRITE_BATCH_SIZE)) {
    const packed = await mapLimited(batch, ENCODE_CONCURRENCY, (target) => encodeSteps(target.steps));
    await db
      .insert(testRunsCaseSteps)
      .values(batch.map((target, k) => ({ executionId: target.executionId, steps: packed[k]! })))
      .onConflictDoNothing();
  }
}

/**
 * Deletes the steps of the executions of the runs named. The foreign key's cascade does it on the server; the demo's
 * database does not enforce foreign keys, so a path that deletes executions by hand calls this first.
 */
export async function deleteStepsOfRuns(db: DrizzleDB, runIds: readonly number[]): Promise<void> {
  for (const batch of batches([...new Set(runIds)], ID_BATCH_SIZE)) {
    await db
      .delete(testRunsCaseSteps)
      .where(
        inArray(
          testRunsCaseSteps.executionId,
          db.select({ id: testRunsCases.id }).from(testRunsCases).where(inArray(testRunsCases.testRunId, batch)),
        ),
      );
  }
}

/**
 * How a move of the inline steps went: the executions whose inline steps it cleared (one that already had a row of the
 * steps table keeps that row), and whether none is left inline.
 */
export interface InlineStepsMove {
  moved: number;
  finished: boolean;
}

/** The ids of `sizes`, in order, up to `budget` bytes in all: at least the first. */
function idsWithin(sizes: ReadonlyArray<{ id: number; bytes: number | null }>, budget: number): number[] {
  const ids: number[] = [];
  let total = 0;
  for (const { id, bytes } of sizes) {
    total += bytes ?? 0;
    if (ids.length > 0 && total > budget) break;
    ids.push(id);
  }
  return ids;
}

/**
 * Moves the steps stored in the inline column to the steps table, newest executions first, one batch at a time: up
 * to 200 executions and 8 MB of JSON, or one larger execution alone. A batch is compressed outside any transaction;
 * one short transaction then clears the inline values still there and stores a row for each execution it cleared,
 * keeping a row the steps table already has, which wins over the inline value for every reader. An execution deleted
 * meanwhile is skipped. The work left is in the data itself (an inline value that is not null has not moved), so a
 * move cut short, or stopped by `stopWhen` before a batch's write, resumes where it stopped. `beforeFirstWrite` runs
 * once, before the first batch's write. SQLite only (the server's and the demo's): `octet_length` takes no `jsonb`.
 */
export async function moveInlineSteps(
  db: DrizzleDB,
  options: {
    pauseMs?: number;
    batchBytes?: number;
    onBatch?: (moved: number) => void;
    stopWhen?: () => boolean | Promise<boolean>;
    beforeFirstWrite?: () => Promise<void>;
  } = {},
): Promise<InlineStepsMove> {
  const pauseMs = options.pauseMs ?? MOVE_PAUSE_MS;
  const batchBytes = options.batchBytes ?? MOVE_BATCH_BYTES;
  let cursor = Number.MAX_SAFE_INTEGER;
  let moved = 0;
  let wrote = false;
  for (;;) {
    // `octet_length` and the null check read the record's header, not the overflow pages holding the value.
    const sizes = await db
      .select({ id: testRunsCases.id, bytes: sql<number | null>`octet_length(${testRunsCases.steps})` })
      .from(testRunsCases)
      .where(and(lt(testRunsCases.id, cursor), sql`${testRunsCases.steps} IS NOT NULL`))
      .orderBy(desc(testRunsCases.id))
      .limit(WRITE_BATCH_SIZE);
    if (sizes.length === 0) return { moved, finished: true };
    const ids = idsWithin(sizes, batchBytes);
    cursor = ids[ids.length - 1]!;
    const rows = await db
      .select({ id: testRunsCases.id, json: sql<unknown>`${testRunsCases.steps}` })
      .from(testRunsCases)
      .where(and(inArray(testRunsCases.id, ids), sql`${testRunsCases.steps} IS NOT NULL`));
    const packed = await mapLimited(rows, ENCODE_CONCURRENCY, (row) =>
      encodeText(typeof row.json === 'string' ? row.json : JSON.stringify(row.json)),
    );
    const packedById = new Map(rows.map((row, i) => [row.id, packed[i]!]));
    if (await options.stopWhen?.()) return { moved, finished: false };
    if (packedById.size > 0) {
      if (!wrote) await options.beforeFirstWrite?.();
      wrote = true;
      moved += await db.transaction(async (tx) => {
        const cleared = await tx
          .update(testRunsCases)
          .set({ steps: null })
          .where(and(inArray(testRunsCases.id, [...packedById.keys()]), sql`${testRunsCases.steps} IS NOT NULL`))
          .returning({ id: testRunsCases.id });
        if (cleared.length === 0) return 0;
        await tx
          .insert(testRunsCaseSteps)
          .values(cleared.map(({ id }) => ({ executionId: id, steps: packedById.get(id)! })))
          .onConflictDoNothing();
        return cleared.length;
      });
    }
    options.onBatch?.(moved);
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
}

/** Whether the move of the inline steps has finished on this database. */
export async function inlineStepsMoved(db: DrizzleDB): Promise<boolean> {
  return typeof (await getAppSetting<unknown>(db, INLINE_STEPS_MOVED_SETTING)) === 'string';
}

/** How a call of {@link moveInlineStepsOnce} went. */
export interface InlineStepsMoveOnce extends InlineStepsMove {
  /** An earlier call had started the move: its batches freed space that may not have been given back. */
  resumed: boolean;
}

/**
 * {@link moveInlineSteps}, once per database: {@link INLINE_STEPS_MOVED_SETTING} records that it started, then that
 * it finished, and a call after it moves nothing. `whenFinished` runs once nothing is left inline, before the move is
 * recorded as finished, so a restart in between has the next call run it again, as `resumed`. Returns null when the
 * move had already finished.
 */
export async function moveInlineStepsOnce(
  db: DrizzleDB,
  options: Omit<NonNullable<Parameters<typeof moveInlineSteps>[1]>, 'beforeFirstWrite'> & {
    whenFinished?: (move: InlineStepsMoveOnce) => Promise<void>;
  } = {},
): Promise<InlineStepsMoveOnce | null> {
  const state = await getAppSetting<unknown>(db, INLINE_STEPS_MOVED_SETTING);
  if (typeof state === 'string') return null;
  const resumed = state != null;
  const { whenFinished, ...moveOptions } = options;
  const move = await moveInlineSteps(db, {
    ...moveOptions,
    beforeFirstWrite: resumed
      ? undefined
      : () => setAppSetting(db, INLINE_STEPS_MOVED_SETTING, { startedAt: new Date().toISOString() }),
  });
  const result = { ...move, resumed };
  if (!move.finished) return result;
  await whenFinished?.(result);
  await setAppSetting(db, INLINE_STEPS_MOVED_SETTING, new Date().toISOString());
  return result;
}

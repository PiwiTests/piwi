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
import { eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import type { DrizzleDB } from '#shared/handlers/db';
import { testRunsCases, testRunsCaseSteps } from '../database/schema';

/** What an execution's steps hold once decoded: the JSON the reporter sent, capped at ingest, or null. */
export type StoredSteps = (typeof testRunsCases.$inferSelect)['steps'];

const ID_BATCH_SIZE = 500;
const WRITE_BATCH_SIZE = 200;

function* batches<T>(items: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

/** gzip data starts with these two bytes; a later codec is told apart by its own. */
function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** An execution's steps as the steps table stores them: their JSON text, gzip-compressed. */
export async function encodeSteps(steps: unknown): Promise<Uint8Array> {
  const stream = new Blob([JSON.stringify(steps)]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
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
    const decoded = await Promise.all(rows.map((row) => (row.packed ? decodeSteps(row.packed) : (row.inline ?? null))));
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

/**
 * A whole execution: its columns and its steps (`steps: false` leaves them out, as null), or undefined when no
 * execution has the id.
 */
export async function readExecution(
  db: DrizzleDB,
  id: number,
  options: { steps?: boolean } = {},
): Promise<typeof testRunsCases.$inferSelect | undefined> {
  const [row] = await db.select(executionColumns).from(testRunsCases).where(eq(testRunsCases.id, id));
  if (!row) return undefined;
  return { ...row, steps: options.steps === false ? null : await readStepsOf(db, id) };
}

/** Each entry's steps encoded for the steps table, in order; null for an entry with none. */
export function packSteps(steps: readonly unknown[]): Promise<Array<Uint8Array | null>> {
  return Promise.all(steps.map((s) => (s == null ? null : encodeSteps(s))));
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
 * Stores the steps of executions just inserted: `packed[rowIndex]` is the encoded steps of the batch row each
 * inserted execution came from, as `packSteps` returned them.
 */
export async function saveInsertedSteps(
  db: DrizzleDB,
  inserted: ReadonlyArray<{ id: number; rowIndex: number }>,
  packed: ReadonlyArray<Uint8Array | null>,
): Promise<void> {
  const rows: Array<{ executionId: number; steps: Uint8Array }> = [];
  for (const r of inserted) {
    const steps = packed[r.rowIndex];
    if (steps) rows.push({ executionId: r.id, steps });
  }
  await saveExecutionSteps(db, rows);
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

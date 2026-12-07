import { beforeEach, describe, expect, test, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { migrateToLatest } from './temp-db';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set.
delete process.env.PIWI_DATABASE_URL;

// The feature-graph write runs after persistRunCases returns, off the request path: it has nothing to do here.
vi.mock('../../server/utils/graph-ingest', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../server/utils/graph-ingest')>();
  return { ...mod, ingestRunGraph: async () => {}, ingestRequestGraph: async () => {} };
});

const steps = await import('../../server/utils/execution-steps');
const { getAppSetting } = await import('../../server/utils/app-settings');
const { persistRunCases } = await import('../../server/utils/persist-run-cases');
const { getExecutionSteps } = await import('../../shared/handlers/test-cases');
const { testCaseCache } = await import('../../server/utils/test-case-cache');
const { testSuiteCache } = await import('../../server/utils/test-suite-cache');

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;
let projectId: number;
let runId: number;

const CLICK = [{ title: "Click getByRole('button', { name: 'Pay' })", category: 'pw:api', duration: 12, startTime: 1 }];
const FILL = [{ title: "Fill getByLabel('Card')", category: 'pw:api', duration: 30, startTime: 2 }];

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  const [project] = await db.insert(schema.projects).values({ name: 'execution-steps' }).returning();
  projectId = project!.id;
  testCaseCache.invalidate(projectId);
  testSuiteCache.invalidate(projectId);
  runId = await newRun();
});

async function newRun() {
  const [run] = await db
    .insert(schema.testRuns)
    .values({ projectId, status: 'running', startTime: new Date(), metadata: {}, origin: 'ci' })
    .returning();
  return run!.id;
}

/** Executions stored directly, one per entry: `inline` in the column of `test_runs_cases`, `packed` in the steps table. */
async function storeExecutions(entries: Array<{ inline?: unknown; packed?: unknown; run?: number }>) {
  const ids: number[] = [];
  for (const [i, entry] of entries.entries()) {
    const [tc] = await db
      .insert(schema.testCases)
      .values({ projectId, filePath: 'tests/checkout.spec.ts', title: `pays ${ids.length}-${i}-${Math.random()}` })
      .returning();
    const [row] = await db
      .insert(schema.testRunsCases)
      .values({ testRunId: entry.run ?? runId, testCaseId: tc!.id, status: 'passed', steps: entry.inline ?? null })
      .returning({ id: schema.testRunsCases.id });
    if (entry.packed !== undefined) {
      await steps.saveExecutionSteps(db as never, [
        { executionId: row!.id, steps: await steps.encodeSteps(entry.packed) },
      ]);
    }
    ids.push(row!.id);
  }
  return ids;
}

/** How many rows the steps table holds. */
async function stepRows(): Promise<number> {
  const [row] = (await db.all(sql`SELECT count(*) AS n FROM test_runs_case_steps`)) as Array<{ n: number }>;
  return Number(row?.n);
}

/** A passed execution of `title`, as a streamed `complete` event maps to. */
function passed(title: string, recorded: unknown) {
  return {
    title,
    filePath: 'tests/checkout.spec.ts',
    status: 'passed',
    retries: 0,
    line: 3,
    column: 1,
    duration: 100,
    steps: recorded,
    browser: { projectName: 'chromium' },
  };
}

describe('the steps codec', () => {
  test('stores the JSON text gzip-compressed and reads it back', async () => {
    const bytes = await steps.encodeSteps(CLICK);
    expect([bytes[0], bytes[1]]).toEqual([0x1f, 0x8b]);
    expect(await steps.decodeSteps(bytes)).toEqual(CLICK);
  });

  test('refuses bytes that are not gzip data', async () => {
    await expect(steps.decodeSteps(new TextEncoder().encode(JSON.stringify(CLICK)))).rejects.toThrow(/gzip/);
  });
});

describe('reading steps', () => {
  test('takes the steps table, then the inline column, and null with neither', async () => {
    const [both, packed, inline, none] = await storeExecutions([
      { inline: FILL, packed: CLICK },
      { packed: CLICK },
      { inline: FILL },
      {},
    ]);
    const read = await steps.readExecutionSteps(db as never, [both!, packed!, inline!, none!, 999_999]);
    expect(Object.fromEntries(read)).toEqual({ [both!]: CLICK, [packed!]: CLICK, [inline!]: FILL, [none!]: null });
    expect(await steps.readStepsOf(db as never, inline!)).toEqual(FILL);
    expect(await steps.readStepsOf(db as never, 999_999)).toBeNull();
  });

  test('a whole execution carries its steps', async () => {
    const [id] = await storeExecutions([{ packed: CLICK }]);
    expect(await steps.readExecution(db as never, id!)).toMatchObject({ id, status: 'passed', steps: CLICK });
    expect(await steps.readExecution(db as never, 999_999)).toBeUndefined();
    expect(steps.executionColumns).not.toHaveProperty('steps');
  });

  test('a handler reads them from either place', async () => {
    const [packed, inline] = await storeExecutions([{ packed: CLICK }, { inline: FILL }]);
    expect((await getExecutionSteps(db as never, packed!)).steps).toEqual(CLICK);
    expect((await getExecutionSteps(db as never, inline!)).steps).toEqual(FILL);
  });

  test('hasStepsSql finds the executions with steps in either place', async () => {
    const [packed, inline] = await storeExecutions([{ packed: CLICK }, { inline: FILL }, {}]);
    const rows = await db
      .select({ id: schema.testRunsCases.id })
      .from(schema.testRunsCases)
      .where(steps.hasStepsSql as never);
    expect(rows.map((r) => r.id).sort()).toEqual([packed, inline].sort());
  });
});

describe('writing steps', () => {
  test('a second save replaces the row', async () => {
    const [id] = await storeExecutions([{ packed: CLICK }]);
    await steps.saveExecutionSteps(db as never, [{ executionId: id!, steps: await steps.encodeSteps(FILL) }]);
    expect(await steps.readStepsOf(db as never, id!)).toEqual(FILL);
  });

  test('ingest writes them to the steps table only, once for a batch sent again', async () => {
    const batch = [passed('pays by card', CLICK), passed('pays later', [])];
    await persistRunCases(db as never, projectId, runId, batch as never);
    await persistRunCases(db as never, projectId, runId, batch as never);

    const rows = await db
      .select({ id: schema.testRunsCases.id, inline: schema.testRunsCases.steps })
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.testRunId, runId));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.inline === null)).toBe(true);
    expect(await stepRows()).toBe(2);
    const read = await steps.readExecutionSteps(
      db as never,
      rows.map((r) => r.id),
    );
    expect([...read.values()].sort((a, b) => (a as unknown[]).length - (b as unknown[]).length)).toEqual([[], CLICK]);
  });

  test('a batch sent again stores the steps a request that failed past its insert left out', async () => {
    const batch = [passed('pays by card', CLICK), passed('pays later', FILL)];
    await persistRunCases(db as never, projectId, runId, batch as never);
    await db.run(sql`DELETE FROM test_runs_case_steps`);
    await persistRunCases(db as never, projectId, runId, batch as never);

    const rows = await db
      .select({ id: schema.testRunsCases.id })
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.testRunId, runId));
    expect(rows).toHaveLength(2);
    const read = await steps.readExecutionSteps(
      db as never,
      rows.map((r) => r.id),
    );
    expect([...read.values()]).toEqual(expect.arrayContaining([CLICK, FILL]));
  });

  test('saveBatchSteps leaves an execution stored with inline steps, or with a row, as it is', async () => {
    const [inline, packed] = await storeExecutions([{ inline: FILL }, { packed: CLICK }]);
    const keys = await db
      .select({ id: schema.testRunsCases.id, testCaseId: schema.testRunsCases.testCaseId })
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.testRunId, runId));
    await steps.saveBatchSteps(
      db as never,
      runId,
      keys.map((k) => ({ testCaseId: k.testCaseId, steps: [{ title: 'other', category: 'pw:api', duration: 1 }] })),
    );
    expect(Object.fromEntries(await steps.readExecutionSteps(db as never, [inline!, packed!]))).toEqual({
      [inline!]: FILL,
      [packed!]: CLICK,
    });
    expect(await stepRows()).toBe(1);
  });

  test('an execution without steps gets no row', async () => {
    await persistRunCases(db as never, projectId, runId, [passed('pays nothing', undefined)] as never);
    expect(await stepRows()).toBe(0);
  });
});

describe('deleting steps', () => {
  test('deleteStepsOfRuns deletes the steps of the runs named alone', async () => {
    const otherRun = await newRun();
    const [mine, other] = await storeExecutions([{ packed: CLICK }, { packed: FILL, run: otherRun }]);
    await steps.deleteStepsOfRuns(db as never, [runId]);
    expect(Object.fromEntries(await steps.readExecutionSteps(db as never, [mine!, other!]))).toEqual({
      [mine!]: null,
      [other!]: FILL,
    });
  });

  test('deleting an execution deletes its steps through the foreign key', async () => {
    await db.run(sql`PRAGMA foreign_keys=ON`);
    const [id] = await storeExecutions([{ packed: CLICK }]);
    await db.delete(schema.testRunsCases).where(eq(schema.testRunsCases.id, id!));
    expect(await stepRows()).toBe(0);
  });
});

describe('moving the inline steps', () => {
  /** Each execution's inline value and whether the steps table has a row for it. */
  async function placesOf(ids: readonly number[]) {
    const rows = await db
      .select({ id: schema.testRunsCases.id, inline: schema.testRunsCases.steps })
      .from(schema.testRunsCases);
    const packed = new Set(
      (await db.select({ id: schema.testRunsCaseSteps.executionId }).from(schema.testRunsCaseSteps)).map((r) => r.id),
    );
    return ids.map((id) => ({ inline: rows.find((r) => r.id === id)?.inline ?? null, packed: packed.has(id) }));
  }

  test('moves each inline value to the steps table and clears the column', async () => {
    const [inline, both, none] = await storeExecutions([{ inline: FILL }, { inline: FILL, packed: CLICK }, {}]);
    expect(await steps.moveInlineSteps(db as never, { pauseMs: 0 })).toEqual({ moved: 2, finished: true });
    expect(await placesOf([inline!, both!, none!])).toEqual([
      { inline: null, packed: true },
      { inline: null, packed: true },
      { inline: null, packed: false },
    ]);
    // A row of the steps table wins over the inline value, so the move keeps it.
    expect(Object.fromEntries(await steps.readExecutionSteps(db as never, [inline!, both!, none!]))).toEqual({
      [inline!]: FILL,
      [both!]: CLICK,
      [none!]: null,
    });
  });

  test('moves every batch, newest executions first', async () => {
    const ids = await storeExecutions(
      Array.from({ length: 205 }, (_, i) => ({ inline: [{ ...FILL[0], duration: i }] })),
    );
    const counts: number[] = [];
    expect(await steps.moveInlineSteps(db as never, { pauseMs: 0, onBatch: (n) => counts.push(n) })).toEqual({
      moved: 205,
      finished: true,
    });
    expect(counts).toEqual([200, 205]);
    const read = await steps.readExecutionSteps(db as never, ids);
    expect(ids.map((id) => (read.get(id) as Array<{ duration: number }>)[0]!.duration)).toEqual(ids.map((_, i) => i));
  });

  test('a move cut short resumes where it stopped', async () => {
    const ids = await storeExecutions(Array.from({ length: 205 }, () => ({ inline: FILL })));
    // The newest 200 moved by an earlier start.
    await db.run(sql`UPDATE test_runs_cases SET steps = NULL WHERE id > ${ids[4]}`);
    expect(await steps.moveInlineSteps(db as never, { pauseMs: 0 })).toEqual({ moved: 5, finished: true });
  });

  test('stops before a batch when asked, and the next call moves the rest', async () => {
    await storeExecutions(Array.from({ length: 205 }, () => ({ inline: FILL })));
    let batches = 0;
    const stopWhen = () => batches > 0;
    const onBatch = () => batches++;
    const whenFinished = vi.fn(async () => {});
    const ids = await db.select({ id: schema.testRunsCases.id }).from(schema.testRunsCases);
    expect(await steps.moveInlineStepsOnce(db as never, { pauseMs: 0, onBatch, stopWhen, whenFinished })).toEqual({
      moved: 200,
      finished: false,
      resumed: false,
    });
    expect(whenFinished).not.toHaveBeenCalled();
    // The newest executions moved first: the five left inline are the oldest.
    const inline = await db
      .select({ id: schema.testRunsCases.id })
      .from(schema.testRunsCases)
      .where(sql`${schema.testRunsCases.steps} IS NOT NULL`);
    const oldest = ids
      .map((r) => r.id)
      .sort((a, b) => a - b)
      .slice(0, 5);
    expect(inline.map((r) => r.id).sort((a, b) => a - b)).toEqual(oldest);
    expect(await steps.moveInlineStepsOnce(db as never, { pauseMs: 0 })).toEqual({
      moved: 5,
      finished: true,
      resumed: true,
    });
  });

  test('skips an execution deleted between its batch read and its write', async () => {
    const [kept, deleted] = await storeExecutions([{ inline: FILL }, { inline: CLICK }]);
    // `stopWhen` runs between the compression and the write.
    const stopWhen = async () => {
      await db.delete(schema.testRunsCases).where(eq(schema.testRunsCases.id, deleted!));
      return false;
    };
    expect(await steps.moveInlineSteps(db as never, { pauseMs: 0, stopWhen })).toEqual({ moved: 1, finished: true });
    expect(await stepRows()).toBe(1);
    expect(await steps.readStepsOf(db as never, kept!)).toEqual(FILL);
  });

  test('runs once per database', async () => {
    await storeExecutions([{ inline: FILL }]);
    expect(await steps.moveInlineStepsOnce(db as never, { pauseMs: 0 })).toEqual({
      moved: 1,
      finished: true,
      resumed: false,
    });
    expect(await steps.inlineStepsMoved(db as never)).toBe(true);
    await storeExecutions([{ inline: CLICK }]);
    expect(await steps.moveInlineStepsOnce(db as never, { pauseMs: 0 })).toBeNull();
  });

  test('reads at most the batch budget of inline JSON at once, and a larger execution alone', async () => {
    const bytes = JSON.stringify(FILL).length;
    await storeExecutions([
      { inline: FILL },
      { inline: FILL },
      { inline: FILL },
      { inline: Array.from({ length: 4 }, () => FILL[0]) },
      { inline: FILL },
    ]);
    const counts: number[] = [];
    const move = await steps.moveInlineSteps(db as never, {
      pauseMs: 0,
      batchBytes: 2 * bytes,
      onBatch: (n) => counts.push(n),
    });
    expect(move).toEqual({ moved: 5, finished: true });
    // Newest first: the last execution and the larger one each fill a batch, then two fit together, then the first.
    expect(counts).toEqual([1, 2, 4, 5]);
  });

  test('records that the move started, and a later call that finds nothing left reports it resumed', async () => {
    await storeExecutions([{ inline: FILL }, { inline: CLICK }]);
    let batches = 0;
    expect(
      await steps.moveInlineStepsOnce(db as never, {
        pauseMs: 0,
        batchBytes: 1,
        onBatch: () => batches++,
        stopWhen: () => batches > 0,
      }),
    ).toEqual({ moved: 1, finished: false, resumed: false });
    expect(await steps.inlineStepsMoved(db as never)).toBe(false);
    expect(await getAppSetting(db as never, steps.INLINE_STEPS_MOVED_SETTING)).toEqual({
      startedAt: expect.any(String),
    });
    // The rest moves in a start that stops before recording the finish.
    expect(await steps.moveInlineSteps(db as never, { pauseMs: 0 })).toEqual({ moved: 1, finished: true });

    const finished: unknown[] = [];
    const whenFinished = async (move: unknown) => void finished.push(move);
    expect(await steps.moveInlineStepsOnce(db as never, { pauseMs: 0, whenFinished })).toEqual({
      moved: 0,
      finished: true,
      resumed: true,
    });
    expect(finished).toEqual([{ moved: 0, finished: true, resumed: true }]);
    expect(await steps.inlineStepsMoved(db as never)).toBe(true);
  });

  test('a database with nothing inline records the move finished without a start', async () => {
    const finished: unknown[] = [];
    const whenFinished = async (move: unknown) => {
      finished.push({ move, setting: await getAppSetting(db as never, steps.INLINE_STEPS_MOVED_SETTING) });
    };
    expect(await steps.moveInlineStepsOnce(db as never, { pauseMs: 0, whenFinished })).toEqual({
      moved: 0,
      finished: true,
      resumed: false,
    });
    expect(finished).toEqual([{ move: { moved: 0, finished: true, resumed: false }, setting: null }]);
    expect(await steps.inlineStepsMoved(db as never)).toBe(true);
  });

  test('a move whose finishing step fails is not recorded as finished, and the next call runs that step again', async () => {
    await storeExecutions([{ inline: FILL }]);
    const failing = async () => {
      throw new Error('reclaim failed');
    };
    await expect(steps.moveInlineStepsOnce(db as never, { pauseMs: 0, whenFinished: failing })).rejects.toThrow(
      'reclaim failed',
    );
    expect(await steps.inlineStepsMoved(db as never)).toBe(false);
    const finished: unknown[] = [];
    const whenFinished = async (move: unknown) => void finished.push(move);
    await steps.moveInlineStepsOnce(db as never, { pauseMs: 0, whenFinished });
    expect(finished).toEqual([{ moved: 0, finished: true, resumed: true }]);
    expect(await steps.inlineStepsMoved(db as never)).toBe(true);
  });
});

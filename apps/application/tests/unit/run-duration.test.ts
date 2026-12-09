import { beforeEach, describe, expect, test, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { apiError } from '../../server/utils/api-error';
import { durationStats } from '#shared/utils/stats';
import type { TestRunFinishPayload } from '#shared/types';
import { migrateToLatest } from './temp-db';

/**
 * A run's duration fits `test_runs.duration`, a 32-bit integer of milliseconds on PostgreSQL: `/finish` (the server's
 * and the demo's) and the batch routes hold a duration they are sent, and the one `/finish` measures for a run that
 * sent none, within it, and refuse one that is not a finite number with a 400. `run-duration-pg.test.ts` settles the
 * same runs on PostgreSQL.
 */

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the route modules (which import the barrel) are loaded.
delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db }));
vi.mock('../../app/demo/db.client', () => ({ getDemoDb: async () => state.db }));
const runFinalizeSideEffects = vi.fn(async (_db: unknown, _id: number, _run: unknown) => {});
vi.mock('../../server/utils/run-finalize-side-effects', () => ({ runFinalizeSideEffects }));

interface FakeEvent {
  body?: unknown;
  params?: Record<string, string>;
}

vi.stubGlobal('defineRouteMeta', () => {});
vi.stubGlobal('eventHandler', (handler: unknown) => handler);
vi.stubGlobal('readBody', async (event: FakeEvent) => event.body);
vi.stubGlobal('getRouterParam', (event: FakeEvent, name: string) => event.params?.[name]);
vi.stubGlobal('getRequestHeader', () => undefined);
vi.stubGlobal('apiError', apiError);
vi.stubGlobal('durationStats', durationStats);

type Handler = (event: FakeEvent) => Promise<{ success?: boolean; status?: string }>;
const finish = (await import('../../server/api/test-runs/[id]/finish.post')).default as unknown as Handler;
const { checkSubmitBody, checkUploadRun } = await import('../../server/utils/batch-payload');
const { MAX_RUN_DURATION_MS, finishedRunDuration } = await import('../../server/utils/run-duration');
const { apiSetupTestRun, apiBeginTestRun, apiFinishTestRun } = await import('../../app/demo/api/reporter');

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;

const DAY_MS = 24 * 60 * 60 * 1000;
const DURATION_RULE = 'must be a finite number of milliseconds';

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  state.db = db;
  runFinalizeSideEffects.mockClear();
  await db.insert(schema.projects).values({ id: 1, name: 'run-duration-project' });
});

async function insertRunningRun(startTime: Date): Promise<number> {
  const [run] = await db
    .insert(schema.testRuns)
    .values({ projectId: 1, status: 'running', startTime, streamToken: 'stream-token' })
    .returning({ id: schema.testRuns.id });
  return run!.id;
}

const runRow = async (id: number) => (await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, id)))[0]!;

const finishRun = (id: number, body: Record<string, unknown> = {}) =>
  finish({ params: { id: String(id) }, body: { streamToken: 'stream-token', status: 'passed', ...body } });

describe("the server's /finish", () => {
  test('settles a run without a duration that started 30 days earlier, its duration held to the column', async () => {
    const id = await insertRunningRun(new Date(Date.now() - 30 * DAY_MS));

    expect(await finishRun(id)).toMatchObject({ success: true, status: 'passed' });

    expect(await runRow(id)).toMatchObject({ status: 'passed', duration: MAX_RUN_DURATION_MS });
    expect(runFinalizeSideEffects).toHaveBeenCalledTimes(1);
  });

  test('measures a run without a duration from its start', async () => {
    const id = await insertRunningRun(new Date(Date.now() - 60_000));

    await finishRun(id);

    const { duration } = await runRow(id);
    expect(duration).toBeGreaterThanOrEqual(60_000);
    expect(duration).toBeLessThan(120_000);
  });

  test.each([
    ['negative, from a clock set back', -1500, 0],
    ['past the column', 3_000_000_000, MAX_RUN_DURATION_MS],
    ['not whole milliseconds', 1234.6, 1235],
  ])('settles a run whose duration is %s, its duration held to the column', async (_kind, duration, stored) => {
    const id = await insertRunningRun(new Date(Date.now() - 60_000));

    expect(await finishRun(id, { duration })).toMatchObject({ success: true, status: 'passed' });

    expect(await runRow(id)).toMatchObject({ status: 'passed', duration: stored });
  });

  test.each([
    ['not finite', Infinity],
    ['not a number', '5000'],
  ])('refuses a duration that is %s with a 400, the run left running', async (_kind, duration) => {
    const id = await insertRunningRun(new Date(Date.now() - 60_000));

    await expect(finishRun(id, { duration })).rejects.toMatchObject({
      statusCode: 400,
      message: `Invalid duration (${DURATION_RULE})`,
    });

    expect((await runRow(id)).status).toBe('running');
    expect(runFinalizeSideEffects).not.toHaveBeenCalled();
  });

  test('stores the largest duration the column holds as it is sent', async () => {
    const id = await insertRunningRun(new Date(Date.now() - 60_000));
    await finishRun(id, { duration: MAX_RUN_DURATION_MS });
    expect((await runRow(id)).duration).toBe(MAX_RUN_DURATION_MS);
  });

  test('stores the statistics of test durations past the column at its largest value', async () => {
    const id = await insertRunningRun(new Date(Date.now() - 60_000));

    await finishRun(id, { duration: 1000, durations: [3_000_000_000, 10] });

    expect(await runRow(id)).toMatchObject({
      p90TestDuration: MAX_RUN_DURATION_MS,
      p95TestDuration: MAX_RUN_DURATION_MS,
    });
  });
});

describe('the duration a finishing run stores', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');

  test('is the one sent, else the time since its start, from 0 to the largest the column holds', () => {
    expect(finishedRunDuration(500, new Date(now - 60_000), now)).toBe(500);
    expect(finishedRunDuration(-500, new Date(now - 60_000), now)).toBe(0);
    expect(finishedRunDuration(1e16, new Date(now - 60_000), now)).toBe(MAX_RUN_DURATION_MS);
    expect(finishedRunDuration(undefined, new Date(now - 60_000), now)).toBe(60_000);
    expect(finishedRunDuration(null, new Date(now - 30 * DAY_MS), now)).toBe(MAX_RUN_DURATION_MS);
    expect(finishedRunDuration(undefined, new Date(now + 60_000), now)).toBe(0);
    expect(finishedRunDuration(undefined, 'not a date', now)).toBeNull();
  });
});

describe('the batch routes', () => {
  const run = { projectName: 'run-duration-project', status: 'passed', startTime: '2026-12-01T00:00:00Z' };

  test('refuse a run duration that is not a finite number with a 400 naming the field', () => {
    expect(() => checkSubmitBody({ ...run, duration: Infinity })).toThrow(
      expect.objectContaining({ statusCode: 400, message: `Invalid duration (${DURATION_RULE})` }),
    );
    expect(() => checkUploadRun({ ...run, duration: '5' }, [])).toThrow(
      expect.objectContaining({ statusCode: 400, message: `Invalid testRun.duration (${DURATION_RULE})` }),
    );
  });

  test('take any other run duration, or none', () => {
    expect(() => checkSubmitBody({ ...run, duration: 3_000_000_000 })).not.toThrow();
    expect(() => checkSubmitBody({ ...run, duration: -5 })).not.toThrow();
    expect(() => checkSubmitBody({ ...run, duration: null })).not.toThrow();
    expect(() => checkUploadRun({ ...run }, [])).not.toThrow();
  });
});

describe("the demo's /finish", () => {
  async function beginDemoRun() {
    const body = { projectName: 'demo-run-duration', instanceId: 'ci-run-1' };
    const { runId, setupToken } = await apiSetupTestRun(body);
    const { streamToken } = await apiBeginTestRun(runId, { setupToken, totalTests: 1 });
    return { runId, streamToken };
  }
  const finishBody = (streamToken: string, extra: Partial<TestRunFinishPayload>): TestRunFinishPayload => ({
    streamToken,
    status: 'passed',
    duration: 1000,
    totalTests: 1,
    passedTests: 1,
    failedTests: 0,
    skippedTests: 0,
    flakyTests: 0,
    durations: [],
    ...extra,
  });

  test('refuses a duration that is not a number with a 400, the run left running', async () => {
    const { runId, streamToken } = await beginDemoRun();

    await expect(
      apiFinishTestRun(runId, finishBody(streamToken, { duration: 'soon' as unknown as number })),
    ).rejects.toMatchObject({ statusCode: 400, message: `Invalid duration (${DURATION_RULE})` });
    expect((await runRow(runId)).status).toBe('running');
  });

  test('holds a negative duration, from a clock set back, to the column', async () => {
    const { runId, streamToken } = await beginDemoRun();

    await apiFinishTestRun(runId, finishBody(streamToken, { duration: -1500 }));

    expect(await runRow(runId)).toMatchObject({ status: 'passed', duration: 0 });
  });

  test('holds the duration it measures for a run 30 days old to the column', async () => {
    const { runId, streamToken } = await beginDemoRun();
    await db
      .update(schema.testRuns)
      .set({ startTime: new Date(Date.now() - 30 * DAY_MS) })
      .where(eq(schema.testRuns.id, runId));

    await apiFinishTestRun(runId, finishBody(streamToken, { duration: undefined as unknown as number }));

    expect(await runRow(runId)).toMatchObject({ status: 'passed', duration: MAX_RUN_DURATION_MS });
  });
});

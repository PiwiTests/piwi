import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { apiError } from '../../server/utils/api-error';
import { durationStats } from '#shared/utils/stats';
import { migrateToLatest } from './temp-db';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the route modules (which import the barrel) load.
delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db }));
vi.mock('../../server/utils/auth', () => ({
  requireAuth: async () => ({ id: 0, role: 'administrator' }),
  isAuthEnabled: () => false,
}));
vi.mock('../../server/utils/run-finalize-side-effects', () => ({ runFinalizeSideEffects: vi.fn(async () => {}) }));

interface RouteEvent {
  params?: Record<string, string>;
  body: Record<string, unknown>;
}

vi.stubGlobal('defineRouteMeta', () => {});
vi.stubGlobal('eventHandler', (handler: unknown) => handler);
vi.stubGlobal('readBody', async (event: RouteEvent) => event.body);
vi.stubGlobal('getRouterParam', (event: RouteEvent, name: string) => event.params?.[name]);
vi.stubGlobal('getRequestHeader', () => undefined);
vi.stubGlobal('apiError', apiError);
vi.stubGlobal('durationStats', durationStats);

type Route = (event: RouteEvent) => Promise<Record<string, any>>;
const setup = (await import('../../server/api/test-runs/setup.post')).default as unknown as Route;
const start = (await import('../../server/api/test-runs/start.post')).default as unknown as Route;
const submit = (await import('../../server/api/test-runs/submit.post')).default as unknown as Route;
const begin = (await import('../../server/api/test-runs/[id]/begin.post')).default as unknown as Route;
const events = (await import('../../server/api/test-runs/[id]/events.post')).default as unknown as Route;
const finish = (await import('../../server/api/test-runs/[id]/finish.post')).default as unknown as Route;
const { runEventBus } = await import('../../server/utils/run-events');
const { MAX_RUN_DURATION_MS } = await import('../../server/utils/run-duration');
const { interruptStaleRuns } = await import('../../server/utils/stale-runs');
const { shardTokenDigest } = await import('../../server/utils/shard-tokens');
const { testCaseCache } = await import('../../server/utils/test-case-cache');
const { testSuiteCache } = await import('../../server/utils/test-suite-cache');
const { runFinalizeSideEffects } = await import('../../server/utils/run-finalize-side-effects');

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;

const PROJECT = 'sharded-setup';
const SHARDS = { instanceId: 'ci-run-7', shardTotal: 2 };
const METADATA = { scm: { branch: 'feature/pay', commit: 'abc123' } };

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  state.db = db;
  const [project] = await db.insert(schema.projects).values({ name: PROJECT }).returning();
  testCaseCache.invalidate(project!.id);
  testSuiteCache.invalidate(project!.id);
  vi.mocked(runFinalizeSideEffects).mockClear();
});

/** A shard's global setup: `/setup`, which hands back the run and a setup token. */
async function setupShard(shardIndex: number, shards = SHARDS): Promise<{ runId: number; setupToken: string }> {
  const res = await setup({ body: { projectName: PROJECT, ...shards, shardIndex } });
  return { runId: res.runId, setupToken: res.setupToken };
}

/** A shard's reporter starting: `/begin` with its setup token, which hands back a stream token. */
async function beginShard(runId: number, setupToken: string, shardIndex: number, shards = SHARDS): Promise<string> {
  const res = await begin({
    params: { id: String(runId) },
    body: { setupToken, totalTests: 1, metadata: METADATA, ...shards, shardIndex },
  });
  return res.streamToken;
}

async function streamCase(runId: number, streamToken: string, title: string, shardIndex: number) {
  await events({
    params: { id: String(runId) },
    body: {
      streamToken,
      testCases: [
        { type: 'complete', title, location: `tests/${title}.spec.ts:1:1`, status: 'passed', duration: 10, shardIndex },
      ],
    },
  });
}

async function finishShard(
  runId: number,
  streamToken: string,
  durations?: number[],
  shard: Record<string, unknown> = { duration: 1000 },
) {
  return finish({ params: { id: String(runId) }, body: { streamToken, status: 'passed', durations, ...shard } });
}

/** Every shard of a run set up and begun, with their stream tokens in shard order. */
async function beginAllShards(shardTotal = 2): Promise<{ runId: number; tokens: string[] }> {
  const shards = { ...SHARDS, shardTotal };
  const tokens: string[] = [];
  let runId = 0;
  for (let index = 1; index <= shardTotal; index++) {
    const shard = await setupShard(index, shards);
    runId = shard.runId;
    tokens.push(await beginShard(shard.runId, shard.setupToken, index, shards));
  }
  return { runId, tokens };
}

/** Run `fn` with the clock at `iso`, so a shard's end reaches the server then. */
async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

/** A shard's end as `/finish` reports it: its index, its start, its duration and its worker count. */
function shardEnd(shardIndex: number, startTime: string, duration: number, workers: number) {
  return { shardIndex, startTime, duration, metadata: { playwrightConfig: { actualWorkers: workers } } };
}

async function readRun(runId: number) {
  const [run] = await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, runId));
  return run!;
}

describe('every shard of a run goes through global setup', () => {
  test('a shard begins after another shard began the run', async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    expect(two.runId).toBe(one.runId);

    const tokenOne = await beginShard(one.runId, one.setupToken, 1);
    const tokenTwo = await beginShard(two.runId, two.setupToken, 2);
    expect(tokenTwo).not.toBe(tokenOne);
    // Each shard plans one test, so the run plans two.
    expect(await readRun(one.runId)).toMatchObject({ status: 'running', totalTests: 2 });

    await streamCase(one.runId, tokenOne, 'pays', 1);
    await streamCase(one.runId, tokenTwo, 'adds', 2);
    await finishShard(one.runId, tokenOne);
    await finishShard(one.runId, tokenTwo);

    expect(await readRun(one.runId)).toMatchObject({ status: 'passed', branch: 'feature/pay', passedTests: 2 });
  });

  test('a shard whose setup comes after another shard began joins the same run', async () => {
    const one = await setupShard(1);
    const tokenOne = await beginShard(one.runId, one.setupToken, 1);

    const two = await setupShard(2);
    expect(two.runId).toBe(one.runId);
    const tokenTwo = await beginShard(two.runId, two.setupToken, 2);

    await finishShard(one.runId, tokenOne);
    await finishShard(one.runId, tokenTwo);
    expect((await readRun(one.runId)).status).toBe('passed');
    expect(await db.select().from(schema.testRuns)).toHaveLength(1);
  });

  test('a shard begins from the token digests stored with the run when the server holds none in memory', async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    await beginShard(one.runId, one.setupToken, 1);

    runEventBus.clearRunState(one.runId);
    const tokenTwo = await beginShard(two.runId, two.setupToken, 2);
    await streamCase(one.runId, tokenTwo, 'adds', 2);
    expect((await readRun(one.runId)).passedTests).toBe(1);
  });

  test('the run metadata stores the digests of the tokens still in use next to what /begin sent', async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    const tokenOne = await beginShard(one.runId, one.setupToken, 1);

    const metadata = (await readRun(one.runId)).metadata as Record<string, unknown>;
    expect(metadata.scm).toEqual(METADATA.scm);
    expect(new Set(metadata.shardTokens as string[])).toEqual(
      new Set([shardTokenDigest(two.setupToken), shardTokenDigest(tokenOne)]),
    );

    const tokenTwo = await beginShard(two.runId, two.setupToken, 2);
    const joined = (await readRun(one.runId)).metadata as Record<string, unknown>;
    expect(new Set(joined.shardTokens as string[])).toEqual(
      new Set([shardTokenDigest(tokenOne), shardTokenDigest(tokenTwo)]),
    );
  });

  test('a setup token opens one /begin', async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    const tokenOne = await beginShard(one.runId, one.setupToken, 1);
    await beginShard(two.runId, two.setupToken, 2);

    for (const setupToken of [one.setupToken, two.setupToken]) {
      await expect(beginShard(one.runId, setupToken, 2)).rejects.toMatchObject({ statusCode: 403 });
      await expect(streamCase(one.runId, setupToken, 'adds', 2)).rejects.toMatchObject({ statusCode: 403 });
    }
    await streamCase(one.runId, tokenOne, 'pays', 1);
  });

  test('two shards that begin at once both stream on their own tokens', async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    const [tokenOne, tokenTwo] = await Promise.all([
      beginShard(one.runId, one.setupToken, 1),
      beginShard(two.runId, two.setupToken, 2),
    ]);

    await streamCase(one.runId, tokenOne, 'pays', 1);
    await streamCase(one.runId, tokenTwo, 'adds', 2);
    await finishShard(one.runId, tokenOne);
    await finishShard(one.runId, tokenTwo);
    expect(await readRun(one.runId)).toMatchObject({ status: 'passed', passedTests: 2 });
  });

  test('a setup token the run never issued is rejected, from memory and from its metadata', async () => {
    const one = await setupShard(1);
    await setupShard(2);
    await beginShard(one.runId, one.setupToken, 1);

    await expect(beginShard(one.runId, 'not-a-setup-token', 2)).rejects.toMatchObject({
      statusCode: 403,
      message: 'Invalid setup token',
    });

    runEventBus.clearRunState(one.runId);
    await expect(beginShard(one.runId, 'not-a-setup-token', 2)).rejects.toMatchObject({ statusCode: 403 });
  });

  test('a shard begins a run the stale-run sweep marked interrupted, and its events revive it', async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    await beginShard(one.runId, one.setupToken, 1);

    await db.update(schema.testRuns).set({ status: 'interrupted' }).where(eq(schema.testRuns.id, one.runId));
    runEventBus.cleanup(one.runId);

    const tokenTwo = await beginShard(two.runId, two.setupToken, 2);
    await streamCase(one.runId, tokenTwo, 'adds', 2);
    expect(await readRun(one.runId)).toMatchObject({ status: 'running', passedTests: 1 });
  });

  test('a shard joins only the run of shards as many as its own', async () => {
    const ofTwo = await setupShard(1, { ...SHARDS, shardTotal: 2 });
    const ofThree = await setupShard(1, { ...SHARDS, shardTotal: 3 });
    expect(ofThree.runId).not.toBe(ofTwo.runId);
    expect((await setupShard(2, { ...SHARDS, shardTotal: 3 })).runId).toBe(ofThree.runId);

    const started = await start({ body: { projectName: PROJECT, ...SHARDS, shardTotal: 4, shardIndex: 1 } });
    expect([ofTwo.runId, ofThree.runId]).not.toContain(started.runId);
    const submitted = await submit({
      body: {
        projectName: PROJECT,
        ...SHARDS,
        shardTotal: 5,
        shardIndex: 1,
        status: 'passed',
        startTime: '2026-10-31T23:00:00.000Z',
        testCases: [{ title: 'pays', location: 'tests/pays.spec.ts:1:1', status: 'passed' }],
      },
    });
    expect([ofTwo.runId, ofThree.runId, started.runId]).not.toContain(submitted.runId);
    expect((await readRun(ofTwo.runId)).status).toBe('initializing');
  });

  test('a cancelled run turns a shard away, so its reporter starts a new run', async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    await beginShard(one.runId, one.setupToken, 1);

    await db
      .update(schema.testRuns)
      .set({ status: 'cancelled', streamToken: null })
      .where(eq(schema.testRuns.id, one.runId));

    await expect(beginShard(two.runId, two.setupToken, 2)).rejects.toMatchObject({ statusCode: 409 });
    expect((await readRun(one.runId)).totalTests).toBe(1);
  });
});

describe('a run whose global setup takes long', () => {
  test('waits past the stale-run timeout for its reporter to begin it', async () => {
    const registered = await setup({ body: { projectName: PROJECT, instanceId: 'local-1' } });

    expect(await interruptStaleRuns(db, Date.now() + 10 * 60_000)).toEqual([]);
    const began = await begin({
      params: { id: String(registered.runId) },
      body: { setupToken: registered.setupToken },
    });

    expect(began.runId).toBe(registered.runId);
    expect((await readRun(registered.runId)).status).toBe('running');
    expect(await db.select().from(schema.testRuns)).toHaveLength(1);
  });

  test('stays running once begun, until the sweep after its first heartbeat would be due', async () => {
    const registered = await setup({ body: { projectName: PROJECT, instanceId: 'local-1' } });
    const beganAt = Date.now() + 10 * 60_000;
    await at(new Date(beganAt).toISOString(), () =>
      begin({ params: { id: String(registered.runId) }, body: { setupToken: registered.setupToken } }),
    );

    // The begun reporter has sent only `begin` events, which write nothing to the run.
    expect(await interruptStaleRuns(db, beganAt + 30_000)).toEqual([]);
    expect((await readRun(registered.runId)).status).toBe('running');
  });

  test('of a shard keeps its run waiting after the shards that began ended', async () => {
    const one = await setupShard(1);
    const tokenOne = await beginShard(one.runId, one.setupToken, 1);
    await finishShard(one.runId, tokenOne, [10], { duration: 60_000 });

    const two = await setupShard(2);
    expect(await interruptStaleRuns(db, Date.now() + 5 * 60_000)).toEqual([]);

    const tokenTwo = await beginShard(two.runId, two.setupToken, 2);
    await finishShard(one.runId, tokenTwo, [30], { duration: 30_000 });
    expect(await readRun(one.runId)).toMatchObject({ status: 'passed', shardsFinished: 2 });
  });

  test('of a shard keeps its run waiting while another shard runs it, until that shard begins', async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    await beginShard(two.runId, two.setupToken, 2);
    expect(await interruptStaleRuns(db, Date.now() + 5 * 60_000)).toEqual([]);

    await beginShard(one.runId, one.setupToken, 1);
    expect((await readRun(one.runId)).metadata).not.toHaveProperty('shardSetupTokens');
    // Both shards began: a run quiet past the timeout lost its reporters.
    expect(await interruptStaleRuns(db, Date.now() + 5 * 60_000)).toEqual([one.runId]);
  });

  test("of a shard that joins a run takes the branch and commit the run's first shard did not send", async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    const scm = { branch: 'feature/pay', commit: '9f2c4e1a7b' };
    await begin({
      params: { id: String(one.runId) },
      body: { setupToken: one.setupToken, totalTests: 1, ...SHARDS, shardIndex: 1 },
    });
    await begin({
      params: { id: String(two.runId) },
      body: { setupToken: two.setupToken, totalTests: 1, metadata: { scm }, ...SHARDS, shardIndex: 2 },
    });

    const run = await readRun(one.runId);
    expect(run).toMatchObject({ branch: 'feature/pay', commit: '9f2c4e1a7b', totalTests: 2 });
    expect((run.metadata as Record<string, unknown>).scm).toEqual(scm);
  });
});

describe('a run keeps only the digest of its main token', () => {
  test('setup, begin and events work from the stored digest, which is never a usable token', async () => {
    const started = await setup({ body: { projectName: PROJECT, instanceId: 'local-1' } });
    expect((await readRun(started.runId)).streamToken).toBe(shardTokenDigest(started.setupToken));

    const began = await begin({ params: { id: String(started.runId) }, body: { setupToken: started.setupToken } });
    const stored = (await readRun(started.runId)).streamToken!;
    expect(stored).toBe(shardTokenDigest(began.streamToken));

    // The server forgets the run, as after a restart: the stored digest still authenticates.
    runEventBus.clearRunState(started.runId);
    await streamCase(started.runId, began.streamToken, 'pays', 1);
    expect((await readRun(started.runId)).passedTests).toBe(1);

    await expect(
      events({ params: { id: String(started.runId) }, body: { streamToken: stored, testCases: [] } }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      finish({ params: { id: String(started.runId) }, body: { streamToken: stored, status: 'passed' } }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('shards that reach the server at once', () => {
  test('shards whose setups arrive together share one run, which keeps every setup token', async () => {
    const shards = await Promise.all(
      [1, 2, 3].map((i) => setup({ body: { projectName: PROJECT, ...SHARDS, shardTotal: 3, shardIndex: i } })),
    );

    expect(new Set(shards.map((s) => s.runId)).size).toBe(1);
    expect(await db.select().from(schema.testRuns)).toHaveLength(1);
    const metadata = (await readRun(shards[0]!.runId)).metadata as Record<string, unknown>;
    expect(new Set(metadata.shardTokens as string[])).toEqual(
      new Set(shards.map((s) => shardTokenDigest(s.setupToken))),
    );
  });

  test("shards whose starts arrive together share one run and plan every shard's tests", async () => {
    const shards = await Promise.all(
      [1, 2].map((i) => start({ body: { projectName: PROJECT, ...SHARDS, shardIndex: i, totalTests: 3 } })),
    );

    expect(shards[1]!.runId).toBe(shards[0]!.runId);
    expect(await readRun(shards[0]!.runId)).toMatchObject({ status: 'running', totalTests: 6 });
  });

  test("shards that begin together plan every shard's tests", async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    await Promise.all([beginShard(one.runId, one.setupToken, 1), beginShard(two.runId, two.setupToken, 2)]);
    expect(await readRun(one.runId)).toMatchObject({ status: 'running', totalTests: 2 });
  });

  test("the last two shards finishing together settle the run once, with every shard's durations", async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    const tokenOne = await beginShard(one.runId, one.setupToken, 1);
    const tokenTwo = await beginShard(two.runId, two.setupToken, 2);
    await streamCase(one.runId, tokenOne, 'pays', 1);
    await streamCase(one.runId, tokenTwo, 'adds', 2);

    await Promise.all([finishShard(one.runId, tokenOne, [10]), finishShard(one.runId, tokenTwo, [30])]);

    const run = await readRun(one.runId);
    expect(run).toMatchObject({ status: 'passed', shardsFinished: 2, passedTests: 2, avgTestDuration: 20 });
    expect((run.metadata as Record<string, unknown>).shardDurations).toEqual(expect.arrayContaining([10, 30]));
    expect(runFinalizeSideEffects).toHaveBeenCalledTimes(1);
  });

  test('a shard that finishes twice counts once, so the run waits for the other shard', async () => {
    const one = await setupShard(1);
    const two = await setupShard(2);
    const tokenOne = await beginShard(one.runId, one.setupToken, 1);
    const tokenTwo = await beginShard(two.runId, two.setupToken, 2);

    await finishShard(one.runId, tokenOne);
    // tokenOne is also the run's main stream token, so it still opens /finish.
    await expect(finishShard(one.runId, tokenOne)).resolves.toMatchObject({ status: 'running' });
    expect(await readRun(one.runId)).toMatchObject({ status: 'running', shardsFinished: 1 });
    expect(runFinalizeSideEffects).not.toHaveBeenCalled();

    await finishShard(one.runId, tokenTwo);
    expect(await readRun(one.runId)).toMatchObject({ status: 'passed', shardsFinished: 2 });
    expect(runFinalizeSideEffects).toHaveBeenCalledTimes(1);
  });
});

describe("a sharded run's status", () => {
  test.each([
    [['passed', 'timedout'], 'timedout'],
    [['interrupted', 'passed'], 'interrupted'],
    [['interrupted', 'timedout'], 'timedout'],
    [['timedout', 'failed'], 'failed'],
    [['passed', 'passed'], 'passed'],
  ])('settles from shards that reported %j as Playwright merges them: %s', async (statuses, settled) => {
    const { runId, tokens } = await beginAllShards();
    await streamCase(runId, tokens[0]!, 'pays', 1);
    await streamCase(runId, tokens[1]!, 'adds', 2);

    await finishShard(runId, tokens[0]!, [10], { duration: 1000, status: statuses[0] });
    await finishShard(runId, tokens[1]!, [30], { duration: 1000, status: statuses[1] });

    expect(await readRun(runId)).toMatchObject({ status: settled, passedTests: 2, failedTests: 0 });
    expect(vi.mocked(runFinalizeSideEffects).mock.calls[0]![2]).toMatchObject({ status: settled });
  });

  test('settles a batch-delivered run from the status each shard sent', async () => {
    const shard = (shardIndex: number, status: string) => ({
      projectName: PROJECT,
      ...SHARDS,
      shardIndex,
      status,
      startTime: '2026-10-31T23:00:00.000Z',
      totalTests: 1,
      passedTests: 1,
      testCases: [{ title: `test ${shardIndex}`, location: 'tests/a.spec.ts:1:1', status: 'passed', duration: 10 }],
    });

    const { runId } = await submit({ body: shard(1, 'interrupted') });
    await submit({ body: shard(2, 'passed') });

    expect(await readRun(runId)).toMatchObject({ status: 'interrupted', passedTests: 2 });
  });
});

describe("a sharded run's split check", () => {
  const balanced = (kept: number, listingHash = 'listing-a') => ({
    kind: 'balanced',
    source: 'dashboard',
    listingHash,
    splitHash: 'answer',
    listed: 2,
    kept,
  });

  test('adds a run error when the shards split the run differently, and keeps the split in each shard span', async () => {
    const { runId, tokens } = await beginAllShards();
    await streamCase(runId, tokens[0]!, 'pays', 1);
    await streamCase(runId, tokens[1]!, 'adds', 2);

    await finishShard(runId, tokens[0]!, [10], { duration: 1000, shardIndex: 1, split: balanced(1) });
    await finishShard(runId, tokens[1]!, [30], {
      duration: 1000,
      shardIndex: 2,
      split: { kind: 'playwright', reason: 'the dashboard did not split it: timeout' },
    });

    const run = await readRun(runId);
    expect(run.runErrors).toEqual([
      expect.objectContaining({
        message: expect.stringContaining(
          "shard 1 used the balanced split answer of listing listing-a, from the dashboard; shard 2 used Playwright's split",
        ),
      }),
    ]);
    const shards = (run.metadata as { shards: Array<{ split?: unknown }> }).shards;
    expect(shards.map((span) => span.split)).toEqual([balanced(1), expect.objectContaining({ kind: 'playwright' })]);
  });

  test('adds nothing when the shards kept the listing between them', async () => {
    const { runId, tokens } = await beginAllShards();
    await finishShard(runId, tokens[0]!, [10], { duration: 1000, split: balanced(1) });
    await finishShard(runId, tokens[1]!, [30], { duration: 1000, split: balanced(1) });

    expect((await readRun(runId)).runErrors ?? []).toEqual([]);
  });

  test('checks the shards of a batch-delivered run too', async () => {
    const shard = (shardIndex: number, split: unknown) => ({
      projectName: PROJECT,
      ...SHARDS,
      shardIndex,
      status: 'passed',
      split,
      startTime: '2026-10-31T23:00:00.000Z',
      totalTests: 1,
      passedTests: 1,
      testCases: [{ title: `test ${shardIndex}`, location: 'tests/a.spec.ts:1:1', status: 'passed', duration: 10 }],
    });

    const { runId } = await submit({ body: shard(1, balanced(1, 'one')) });
    await submit({ body: shard(2, balanced(1, 'two')) });

    expect((await readRun(runId)).runErrors).toEqual([
      expect.objectContaining({ message: expect.stringContaining('split differently') }),
    ]);
  });
});

describe("a sharded run's duration", () => {
  const spans = async (runId: number) => (await readRun(runId)).metadata as Record<string, unknown>;

  test("runs from the first shard's start to the last shard's end when the shards run one after another", async () => {
    const { runId, tokens } = await beginAllShards();

    await at('2026-11-01T02:42:29.000Z', () =>
      finishShard(runId, tokens[0]!, [10], shardEnd(1, '2026-10-31T23:00:59.000Z', 13_290_000, 1)),
    );
    expect(await readRun(runId)).toMatchObject({ status: 'running', duration: 13_290_000 });
    await at('2026-11-01T03:13:44.000Z', () =>
      finishShard(runId, tokens[1]!, [30], shardEnd(2, '2026-11-01T02:43:34.000Z', 1_810_000, 3)),
    );

    const run = await readRun(runId);
    expect(run).toMatchObject({ status: 'passed', duration: 15_165_000 });
    expect(run.startTime.toISOString()).toBe('2026-10-31T23:00:59.000Z');
    expect((await spans(runId)).shards).toEqual([
      {
        shardIndex: 1,
        startTime: '2026-10-31T23:00:59.000Z',
        endTime: '2026-11-01T02:42:29.000Z',
        duration: 13_290_000,
        workers: 1,
        status: 'passed',
      },
      {
        shardIndex: 2,
        startTime: '2026-11-01T02:43:34.000Z',
        endTime: '2026-11-01T03:13:44.000Z',
        duration: 1_810_000,
        workers: 3,
        status: 'passed',
      },
    ]);
  });

  test('waits for a shard that starts minutes after the others ended, and lasts until it ends', async () => {
    const one = await setupShard(1);
    const tokenOne = await beginShard(one.runId, one.setupToken, 1);
    await finishShard(one.runId, tokenOne, [10], { duration: 60_000 });

    // The stale-run sweep passes while no shard runs.
    expect(await interruptStaleRuns(db, Date.now() + 5 * 60_000)).toEqual([]);
    expect(await readRun(one.runId)).toMatchObject({ status: 'running', shardsFinished: 1 });

    const two = await setupShard(2);
    expect(two.runId).toBe(one.runId);
    const tokenTwo = await beginShard(two.runId, two.setupToken, 2);
    await finishShard(two.runId, tokenTwo, [30], { duration: 30_000 });

    expect(await readRun(one.runId)).toMatchObject({ status: 'passed', shardsFinished: 2 });
    expect(await db.select().from(schema.testRuns)).toHaveLength(1);
  });

  test("is the longest shard's when the shards start together and finish at once", async () => {
    const { runId, tokens } = await beginAllShards();

    await at('2026-10-31T23:00:08.000Z', () =>
      Promise.all([
        finishShard(runId, tokens[0]!, [10], shardEnd(1, '2026-10-31T23:00:00.000Z', 5_000, 2)),
        finishShard(runId, tokens[1]!, [30], shardEnd(2, '2026-10-31T23:00:00.000Z', 8_000, 2)),
      ]),
    );

    const run = await readRun(runId);
    expect(run).toMatchObject({ status: 'passed', duration: 8_000 });
    expect(run.startTime.toISOString()).toBe('2026-10-31T23:00:00.000Z');
    expect((await spans(runId)).shards).toHaveLength(2);
  });

  test('keeps every shard of a large run that finish at once', async () => {
    const { runId, tokens } = await beginAllShards(12);
    const minutes = (index: number) => (index === 9 ? 20 : index) * 60_000;

    await at('2026-10-31T23:20:00.000Z', () =>
      Promise.all(
        tokens.map((token, i) =>
          finishShard(runId, token, [10], shardEnd(i + 1, '2026-10-31T23:00:00.000Z', minutes(i + 1), 1)),
        ),
      ),
    );

    const run = await readRun(runId);
    expect(run).toMatchObject({ status: 'passed', shardsFinished: 12, duration: 1_200_000 });
    const metadata = await spans(runId);
    expect(
      (metadata.shards as Array<{ shardIndex: number }>).map((shard) => shard.shardIndex).sort((a, b) => a - b),
    ).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(metadata.shardTokens).toBeUndefined();
  });

  test('ends a shard that sends a start and no duration when its /finish arrives', async () => {
    const { runId, tokens } = await beginAllShards();

    await at('2026-10-31T23:01:00.000Z', () =>
      finishShard(runId, tokens[0]!, [10], { startTime: '2026-10-31T23:00:00.000Z', duration: 60_000 }),
    );
    await at('2026-10-31T23:01:31.000Z', () =>
      finishShard(runId, tokens[1]!, [30], { startTime: '2026-10-31T23:01:01.000Z' }),
    );

    expect(await readRun(runId)).toMatchObject({ duration: 91_000 });
    expect(((await spans(runId)).shards as unknown[])[1]).toMatchObject({
      startTime: '2026-10-31T23:01:01.000Z',
      endTime: '2026-10-31T23:01:31.000Z',
      duration: 30_000,
    });
  });

  test('ends a shard that sends no start when its /finish arrives', async () => {
    const { runId, tokens } = await beginAllShards();

    await at('2026-11-01T00:00:10.000Z', () => finishShard(runId, tokens[0]!, [10], { duration: 10_000 }));
    await at('2026-11-01T00:00:30.000Z', () => finishShard(runId, tokens[1]!, [30], { duration: 15_000 }));

    const run = await readRun(runId);
    expect(run.startTime.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    expect(run.duration).toBe(30_000);
  });

  test('places a shard whose clock is off by its arrival', async () => {
    const { runId, tokens } = await beginAllShards();

    await at('2026-10-31T23:01:00.000Z', () =>
      finishShard(runId, tokens[0]!, [10], { startTime: '1970-01-01T00:00:00.000Z', duration: 60_000 }),
    );
    await at('2026-10-31T23:01:30.000Z', () =>
      finishShard(runId, tokens[1]!, [30], { startTime: '2026-11-03T23:00:00.000Z', duration: 60_000 }),
    );

    const run = await readRun(runId);
    expect(run).toMatchObject({ duration: 90_000 });
    expect(run.startTime.toISOString()).toBe('2026-10-31T23:00:00.000Z');
    expect((await spans(runId)).shards).toMatchObject([
      { startTime: '2026-10-31T23:00:00.000Z', endTime: '2026-10-31T23:01:00.000Z' },
      { startTime: '2026-10-31T23:00:30.000Z', endTime: '2026-10-31T23:01:30.000Z' },
    ]);
  });

  test('keeps an out-of-range duration within what the duration column holds', async () => {
    const { runId, tokens } = await beginAllShards();

    await at('2026-10-31T23:01:00.000Z', () => finishShard(runId, tokens[0]!, [10], { duration: 60_000 }));
    await expect(
      at('2026-10-31T23:01:30.000Z', () =>
        finishShard(runId, tokens[1]!, [30], { startTime: '+275760-09-13T00:00:00.000Z', duration: 1e16 }),
      ),
    ).resolves.toMatchObject({ status: 'passed' });

    expect((await readRun(runId)).duration).toBe(MAX_RUN_DURATION_MS);
  });

  test('keeps the span of shards that ended a month apart within what the duration column holds', async () => {
    const { runId, tokens } = await beginAllShards();

    await at('2026-10-01T23:01:00.000Z', () => finishShard(runId, tokens[0]!, [10], { duration: 60_000 }));
    await at('2026-10-31T23:01:30.000Z', () => finishShard(runId, tokens[1]!, [30], { duration: 60_000 }));

    expect((await readRun(runId)).duration).toBe(MAX_RUN_DURATION_MS);
  });

  test('refuses a shard duration that is not a number with a 400, the shard still running', async () => {
    const { runId, tokens } = await beginAllShards();

    await expect(finishShard(runId, tokens[1]!, [30], { duration: 'soon' })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invalid duration (must be a finite number of milliseconds)',
    });

    expect(await readRun(runId)).toMatchObject({ status: 'running', shardsFinished: 0 });
  });
});

describe('a sharded run delivered by batch submissions', () => {
  const shardBody = (
    shardIndex: number,
    title: string,
    status: 'passed' | 'failed',
    startTime = '2026-10-31T23:00:00.000Z',
  ) => ({
    projectName: PROJECT,
    ...SHARDS,
    shardIndex,
    status,
    startTime,
    duration: 1000 * shardIndex,
    totalTests: 1,
    passedTests: status === 'passed' ? 1 : 0,
    failedTests: status === 'failed' ? 1 : 0,
    testCases: [{ title, location: `tests/${title}.spec.ts:1:1`, status, duration: 10 * shardIndex }],
  });

  test('every shard joins one run, which the last shard settles from all their executions', async () => {
    const one = await at('2026-10-31T23:00:01.000Z', () => submit({ body: shardBody(1, 'pays', 'failed') }));
    expect(await readRun(one.runId)).toMatchObject({ status: 'running', shardsFinished: 1 });
    expect(runFinalizeSideEffects).not.toHaveBeenCalled();

    const two = await at('2026-10-31T23:00:02.000Z', () => submit({ body: shardBody(2, 'adds', 'passed') }));
    expect(two.runId).toBe(one.runId);
    expect(await db.select().from(schema.testRuns)).toHaveLength(1);
    expect(await readRun(one.runId)).toMatchObject({
      status: 'failed',
      shardsFinished: 2,
      totalTests: 2,
      passedTests: 1,
      failedTests: 1,
      duration: 2000,
      avgTestDuration: 15,
    });
    expect(runFinalizeSideEffects).toHaveBeenCalledTimes(1);
  });

  test("a shard that started first but arrives last moves the run's start back to its own", async () => {
    const two = await at('2026-10-31T23:00:12.000Z', () =>
      submit({ body: shardBody(2, 'adds', 'passed', '2026-10-31T23:00:10.000Z') }),
    );
    await at('2026-10-31T23:00:13.000Z', () =>
      submit({ body: shardBody(1, 'pays', 'passed', '2026-10-31T23:00:00.000Z') }),
    );

    const run = await readRun(two.runId);
    expect(run).toMatchObject({ status: 'passed', duration: 12_000 });
    expect(run.startTime.toISOString()).toBe('2026-10-31T23:00:00.000Z');
  });

  test('shards submitted together join one run and settle it once', async () => {
    const shards = await Promise.all([
      submit({ body: shardBody(1, 'pays', 'passed') }),
      submit({ body: shardBody(2, 'adds', 'passed') }),
    ]);

    expect(shards[1]!.runId).toBe(shards[0]!.runId);
    expect(await readRun(shards[0]!.runId)).toMatchObject({ status: 'passed', passedTests: 2 });
    expect(runFinalizeSideEffects).toHaveBeenCalledTimes(1);
  });
});

describe("a sharded run's suite setup steps", () => {
  /** The `beforeAll` hook one shard ran on its worker 0. */
  const hookOf = (shardIndex: number) => ({
    title: `beforeAll hook of shard ${shardIndex}`,
    category: 'hook',
    startedAt: 1_793_000_000_000 + shardIndex,
    duration: 1200,
    status: 'passed',
    workerIndex: 0,
  });

  test("are stored from a shard's /finish", async () => {
    const setupSteps = [
      { title: 'beforeAll hook', category: 'hook', startedAt: 1_793_000_000_000, duration: 1200, status: 'passed' },
    ];
    const { runId, tokens } = await beginAllShards();

    await finishShard(runId, tokens[0]!, [10], { duration: 1000, setupSteps });

    expect((await readRun(runId)).setupSteps).toEqual(setupSteps);
  });

  test("are every shard's, from shards that finish one after another or at once", async () => {
    const { runId, tokens } = await beginAllShards(3);

    await finishShard(runId, tokens[0]!, [10], { duration: 1000, setupSteps: [hookOf(1)] });
    await Promise.all([
      finishShard(runId, tokens[1]!, [20], { duration: 1000, setupSteps: [hookOf(2)] }),
      finishShard(runId, tokens[2]!, [30], { duration: 1000, setupSteps: [hookOf(3)] }),
    ]);

    const run = await readRun(runId);
    expect(run.status).toBe('passed');
    expect(run.setupSteps).toHaveLength(3);
    expect(run.setupSteps).toEqual(expect.arrayContaining([hookOf(1), hookOf(2), hookOf(3)]));
  });

  test('are added once from a /finish sent again', async () => {
    const { runId, tokens } = await beginAllShards();

    // The first shard's token is also the run's main stream token, so it still opens /finish.
    await finishShard(runId, tokens[0]!, [10], { duration: 1000, setupSteps: [hookOf(1)] });
    await finishShard(runId, tokens[0]!, [10], { duration: 1000, setupSteps: [hookOf(1)] });

    expect((await readRun(runId)).setupSteps).toEqual([hookOf(1)]);
  });
});

describe('a shard that reports its end twice', () => {
  test('counts once when its /finish answer was lost and its batch upload follows', async () => {
    const { runId, tokens } = await beginAllShards();
    await streamCase(runId, tokens[0]!, 'pays', 1);
    await finishShard(runId, tokens[0]!, [10], { shardIndex: 1, duration: 1000 });

    // The reporter of shard 1 never saw the answer, and falls back to the batch rung.
    await submit({
      body: {
        projectName: PROJECT,
        ...SHARDS,
        shardIndex: 1,
        status: 'passed',
        startTime: '2026-10-31T23:00:00.000Z',
        totalTests: 1,
        passedTests: 1,
        testCases: [
          { title: 'pays', location: 'tests/pays.spec.ts:1:1', status: 'passed', duration: 10, shardIndex: 1 },
        ],
      },
    });
    expect(await readRun(runId)).toMatchObject({ status: 'running', shardsFinished: 1 });
    expect(runFinalizeSideEffects).not.toHaveBeenCalled();

    await streamCase(runId, tokens[1]!, 'adds', 2);
    await finishShard(runId, tokens[1]!, [30], { shardIndex: 2, duration: 1000 });
    expect(await readRun(runId)).toMatchObject({ status: 'passed', shardsFinished: 2, passedTests: 2 });
    expect(runFinalizeSideEffects).toHaveBeenCalledTimes(1);
  });
});

describe('a batch delivery repeated under its delivery key', () => {
  const delivery = (deliveryKey: string, extra: Record<string, unknown> = {}) => ({
    projectName: PROJECT,
    status: 'passed',
    startTime: new Date().toISOString(),
    totalTests: 1,
    passedTests: 1,
    deliveryKey,
    testCases: [{ title: 'pays', location: 'tests/pays.spec.ts:1:1', status: 'passed', duration: 10 }],
    ...extra,
  });

  test('answers with the run its first delivery stored, sent again or at once', async () => {
    const key = 'c0ffee00-0000-4000-8000-000000000001';
    const [first, second] = await Promise.all([submit({ body: delivery(key) }), submit({ body: delivery(key) })]);
    const third = await submit({ body: delivery(key) });

    expect(second.runId).toBe(first.runId);
    expect(third).toMatchObject({ runId: first.runId, duplicate: true });
    expect(await db.select().from(schema.testRuns)).toHaveLength(1);
    expect(await db.select().from(schema.testRunsCases)).toHaveLength(1);
    expect(runFinalizeSideEffects).toHaveBeenCalledTimes(1);
  });

  test('counts a shard of a batch run once', async () => {
    const shard = (key: string, shardIndex: number) => delivery(key, { ...SHARDS, shardIndex });
    const one = await submit({ body: shard('shard-one-delivery-key', 1) });
    await submit({ body: shard('shard-one-delivery-key', 1) });
    expect(await readRun(one.runId)).toMatchObject({ status: 'running', shardsFinished: 1 });

    await submit({ body: shard('shard-two-delivery-key', 2) });
    expect(await readRun(one.runId)).toMatchObject({ status: 'passed', shardsFinished: 2 });
  });

  test('a delivery with another key, or none, stores a run of its own', async () => {
    await submit({ body: delivery('first-delivery-key-0001') });
    await submit({ body: delivery('second-delivery-key-0002') });
    await submit({ body: delivery('short') });
    expect(await db.select().from(schema.testRuns)).toHaveLength(3);
  });
});

describe("a run's live view key", () => {
  test('goes to a run of a project with the live view on, asked for, and never from the desktop app, which says why', async () => {
    await db.update(schema.projects).set({ liveView: true }).where(eq(schema.projects.name, PROJECT));
    const asked = await setup({ body: { projectName: PROJECT, instanceId: 'dev-1', liveView: true } });
    expect(asked.liveView?.key).toMatch(/^pdl_/);
    expect((await setup({ body: { projectName: PROJECT, instanceId: 'dev-2' } })).liveView).toBeUndefined();
    vi.stubEnv('PIWI_DESKTOP_TOKEN', ['pd', 'desktop'].join('_'));
    try {
      const local = await setup({ body: { projectName: PROJECT, instanceId: 'dev-3', liveView: true } });
      expect(local.liveView).toEqual({ refused: 'local' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('is kept with its run as its digest alone, one for each shard that set the run up', async () => {
    await db.update(schema.projects).set({ liveView: true }).where(eq(schema.projects.name, PROJECT));
    const one = await setup({ body: { projectName: PROJECT, ...SHARDS, shardIndex: 1, liveView: true } });
    const two = await setup({ body: { projectName: PROJECT, ...SHARDS, shardIndex: 2, liveView: true } });
    expect(two.runId).toBe(one.runId);
    const digestOf = (key: string) => createHash('sha256').update(key).digest('hex');
    const run = await readRun(one.runId);
    expect(run.liveViewKeyDigests).toEqual([digestOf(one.liveView.key), digestOf(two.liveView.key)]);
    expect(JSON.stringify(run)).not.toContain(one.liveView.key);
    expect(JSON.stringify(run)).not.toContain(two.liveView.key);
    // A run that asked for none keeps none.
    const plain = await setup({ body: { projectName: PROJECT, instanceId: 'dev-4' } });
    expect((await readRun(plain.runId)).liveViewKeyDigests).toBeNull();
  });
});

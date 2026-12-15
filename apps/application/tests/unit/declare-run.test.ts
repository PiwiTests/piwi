import { beforeEach, describe, expect, test, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { apiError } from '../../server/utils/api-error';
import { migrateToLatest } from './temp-db';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the route modules (which import the barrel) load.
delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db, getDialect: () => 'sqlite' }));
vi.mock('../../server/utils/auth', () => ({
  requireAuth: async () => ({ id: 0, role: 'administrator' }),
  isAuthEnabled: () => false,
}));
vi.mock('../../server/utils/run-finalize-side-effects', () => ({ runFinalizeSideEffects: vi.fn(async () => {}) }));

vi.stubGlobal('defineRouteMeta', () => {});
vi.stubGlobal('eventHandler', (handler: unknown) => handler);
vi.stubGlobal('readBody', async (event: { body: unknown }) => event.body);
vi.stubGlobal('getRequestHeader', () => undefined);
vi.stubGlobal('apiError', apiError);

type Route = (event: unknown) => Promise<Record<string, any>>;
const declare = (await import('../../server/api/test-runs/declare.post')).default as unknown as Route;
const { runFinalizeSideEffects } = await import('../../server/utils/run-finalize-side-effects');

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;
let projectId: number;

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  state.db = db;
  const [project] = await db.insert(schema.projects).values({ name: 'declare-run' }).returning();
  projectId = project!.id;
  vi.mocked(runFinalizeSideEffects).mockClear();
});

const send = (body: Record<string, unknown>) => declare({ body });

describe('POST /api/test-runs/declare', () => {
  test('records a failed run with no tests, its reason kept by the server', async () => {
    const answer = await send({
      projectName: 'declare-run',
      reason: 'npm ci failed',
      suite: 'smoke',
      instanceId: 'job-1',
      metadata: { scm: { branch: 'feature', commit: 'a'.repeat(40) }, declared: { reason: 'sent by the client' } },
    });
    expect(answer).toMatchObject({ declared: true, projectId });

    const [run] = await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, answer.runId));
    expect(run).toMatchObject({ status: 'failed', totalTests: 0, isFullRun: 0, instanceId: 'job-1' });
    expect(run!.metadata).toMatchObject({
      suite: 'smoke',
      declared: { reason: 'npm ci failed' },
      scm: { branch: 'feature' },
    });
    expect(runFinalizeSideEffects).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runFinalizeSideEffects).mock.calls[0]![2]).toMatchObject({ status: 'failed', isFullRun: 0 });
  });

  test('records nothing when the job’s tests already reported a run', async () => {
    const [reported] = await db
      .insert(schema.testRuns)
      .values({ projectId, status: 'failed', startTime: new Date(), instanceId: 'job-2' })
      .returning();
    const answer = await send({
      projectName: 'declare-run',
      reason: 'x',
      instanceId: 'job-2',
      shardedInstanceId: 'other',
    });
    expect(answer).toMatchObject({ declared: false, runId: reported!.id });
    expect(runFinalizeSideEffects).not.toHaveBeenCalled();
  });

  test('records it when the job’s only run was cancelled, or is a day old', async () => {
    await db.insert(schema.testRuns).values([
      { projectId, status: 'cancelled', startTime: new Date(), instanceId: 'job-3' },
      { projectId, status: 'passed', startTime: new Date(Date.now() - 25 * 3_600_000), instanceId: 'job-3' },
    ]);
    expect(await send({ projectName: 'declare-run', reason: 'x', instanceId: 'job-3' })).toMatchObject({
      declared: true,
    });
  });

  test('a second declare of the same job records nothing', async () => {
    const first = await send({ projectName: 'declare-run', reason: 'x', instanceId: 'job-4' });
    expect(await send({ projectName: 'declare-run', reason: 'x', instanceId: 'job-4' })).toMatchObject({
      declared: false,
      runId: first.runId,
    });
  });

  test('stores the reason with its secrets hidden, wherever the run shows it', async () => {
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789AB';
    const answer = await send({ projectName: 'declare-run', reason: `npm ci failed: 401 token ${token}` });
    const [run] = await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, answer.runId));
    const reason = (run!.metadata as { declared: { reason: string } }).declared.reason;
    expect(reason).toContain('npm ci failed');
    expect(reason).not.toContain(token);
    expect(JSON.stringify(run!.runErrors)).not.toContain(token);
  });

  test('takes the pipeline’s id for a sharded run alone', async () => {
    await db
      .insert(schema.testRuns)
      .values({ projectId, status: 'passed', startTime: new Date(), instanceId: 'pipeline-5', shardTotal: 1 });
    const body = { projectName: 'declare-run', reason: 'x', instanceId: 'job-5', shardedInstanceId: 'pipeline-5' };
    const declared = await send(body);
    expect(declared).toMatchObject({ declared: true });

    const [sharded] = await db
      .insert(schema.testRuns)
      .values({ projectId, status: 'running', startTime: new Date(), instanceId: 'pipeline-6', shardTotal: 4 })
      .returning();
    expect(await send({ ...body, instanceId: 'job-6', shardedInstanceId: 'pipeline-6' })).toMatchObject({
      declared: false,
      runId: sharded!.id,
    });
  });

  test('records it when the job’s run is of another suite or another commit', async () => {
    await db.insert(schema.testRuns).values([
      { projectId, status: 'failed', startTime: new Date(), instanceId: 'job-7', metadata: { suite: 'full' } },
      {
        projectId,
        status: 'failed',
        startTime: new Date(),
        instanceId: 'job-8',
        metadata: { scm: { commit: 'b'.repeat(40) } },
      },
    ]);
    expect(await send({ projectName: 'declare-run', reason: 'x', suite: 'smoke', instanceId: 'job-7' })).toMatchObject({
      declared: true,
    });
    const commit = { scm: { commit: 'a'.repeat(40) } };
    expect(
      await send({ projectName: 'declare-run', reason: 'x', instanceId: 'job-8', metadata: commit }),
    ).toMatchObject({ declared: true });
  });

  test('takes the place of the job’s run that its global setup registered and that never began', async () => {
    const [setUp] = await db
      .insert(schema.testRuns)
      .values({
        projectId,
        status: 'initializing',
        startTime: new Date(),
        instanceId: 'job-9',
        metadata: { scm: { branch: 'feature' } },
      })
      .returning();
    const metadata = { scm: { branch: 'feature', commit: 'a'.repeat(40) } };
    expect(await send({ projectName: 'declare-run', reason: 'x', instanceId: 'job-9', metadata })).toMatchObject({
      declared: true,
    });
    const [run] = await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, setUp!.id));
    expect(run!.status).toBe('cancelled');
  });

  test('leaves alone a run still in its global setup on another branch', async () => {
    const [setUp] = await db
      .insert(schema.testRuns)
      .values({
        projectId,
        status: 'initializing',
        startTime: new Date(),
        instanceId: 'job-10',
        metadata: { scm: { branch: 'other' } },
      })
      .returning();
    const metadata = { scm: { branch: 'feature' } };
    await send({ projectName: 'declare-run', reason: 'x', instanceId: 'job-10', metadata });
    const [run] = await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, setUp!.id));
    expect(run!.status).toBe('initializing');
  });

  test('refuses a missing reason or project, and an unknown status', async () => {
    await expect(send({ projectName: 'declare-run' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(send({ reason: 'x' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(send({ projectName: 'declare-run', reason: 'x', status: 'passed' })).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});

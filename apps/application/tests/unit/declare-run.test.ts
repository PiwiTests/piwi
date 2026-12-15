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
      instanceIds: ['job-1'],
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
    const answer = await send({ projectName: 'declare-run', reason: 'x', instanceIds: ['other', 'job-2'] });
    expect(answer).toMatchObject({ declared: false, runId: reported!.id });
    expect(runFinalizeSideEffects).not.toHaveBeenCalled();
  });

  test('records it when the job’s only run was cancelled, or is a day old', async () => {
    await db.insert(schema.testRuns).values([
      { projectId, status: 'cancelled', startTime: new Date(), instanceId: 'job-3' },
      { projectId, status: 'passed', startTime: new Date(Date.now() - 25 * 3_600_000), instanceId: 'job-3' },
    ]);
    expect(await send({ projectName: 'declare-run', reason: 'x', instanceIds: ['job-3'] })).toMatchObject({
      declared: true,
    });
  });

  test('a second declare of the same job records nothing', async () => {
    const first = await send({ projectName: 'declare-run', reason: 'x', instanceIds: ['job-4'] });
    expect(await send({ projectName: 'declare-run', reason: 'x', instanceIds: ['job-4'] })).toMatchObject({
      declared: false,
      runId: first.runId,
    });
  });

  test('refuses a missing reason or project, and an unknown status', async () => {
    await expect(send({ projectName: 'declare-run' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(send({ reason: 'x' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(send({ projectName: 'declare-run', reason: 'x', status: 'passed' })).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});

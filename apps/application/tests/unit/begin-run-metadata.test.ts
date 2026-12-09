import { beforeEach, describe, expect, test, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { apiError } from '../../server/utils/api-error';
import { migrateToLatest } from './temp-db';

/**
 * `/begin` of a run that is not sharded, the server's and the demo's, builds the metadata it writes from the run as
 * stored at the write, so what another request recorded between its read and its write stays (here the ingest health
 * a trigger writes as `/begin` cancels the instance's other run), and keeps the branch `/setup` stored.
 */

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the route modules (which import the barrel) load.
delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db }));
vi.mock('../../app/demo/db.client', () => ({ getDemoDb: async () => state.db }));
vi.mock('../../server/utils/auth', () => ({
  requireAuth: async () => ({ id: 0, role: 'administrator' }),
  isAuthEnabled: () => false,
}));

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

type Route = (event: RouteEvent) => Promise<Record<string, any>>;
const setup = (await import('../../server/api/test-runs/setup.post')).default as unknown as Route;
const begin = (await import('../../server/api/test-runs/[id]/begin.post')).default as unknown as Route;
const { apiSetupTestRun, apiBeginTestRun } = await import('../../app/demo/api/reporter');

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;

const PROJECT = 'begin-run-metadata';
const INSTANCE = 'ci-run-12';
const CI_SETUP = { piwiOrigin: { kind: 'ci' }, scm: { branch: 'feature/login' } };
const BEGIN_METADATA = { piwiOrigin: { kind: 'ci' }, ci: { provider: 'GitHub Actions' }, scm: { commit: 'abc1234' } };

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  state.db = db;
});

const runRow = async (id: number) => (await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, id)))[0]!;

/**
 * Another run of the run's instance, still running, whose cancel by `/begin` writes ingest health to the run's
 * metadata: a write that lands after `/begin` read the run and before it writes it.
 */
async function writeWhileBeginning(runId: number): Promise<void> {
  const [run] = await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, runId));
  const [other] = await db
    .insert(schema.testRuns)
    .values({ projectId: run!.projectId, instanceId: INSTANCE, status: 'running', startTime: new Date() })
    .returning({ id: schema.testRuns.id });
  await db.run(
    sql.raw(`CREATE TRIGGER write_ingest_health AFTER UPDATE OF status ON test_runs
      WHEN NEW.id = ${other!.id} AND NEW.status = 'cancelled'
      BEGIN
        UPDATE test_runs SET metadata = json_set(coalesce(metadata, '{}'), '$.ingestHealth', json('{"tracesSkipped":1}'))
        WHERE id = ${runId};
      END`),
  );
}

describe.each([
  [
    'the server',
    async (metadata: Record<string, unknown>) => {
      const { runId, setupToken } = await setup({ body: { projectName: PROJECT, instanceId: INSTANCE, metadata } });
      return { runId, setupToken: setupToken as string };
    },
    (runId: number, setupToken: string, metadata?: Record<string, unknown>) =>
      begin({ params: { id: String(runId) }, body: { setupToken, totalTests: 1, metadata } }),
  ],
  [
    'the demo',
    async (metadata: Record<string, unknown>) =>
      apiSetupTestRun({ projectName: PROJECT, instanceId: INSTANCE, metadata }),
    (runId: number, setupToken: string, metadata?: Record<string, unknown>) =>
      apiBeginTestRun(runId, { setupToken, totalTests: 1, metadata }),
  ],
])("%s's /begin of a run that is not sharded", (_side, setupRun, beginRun) => {
  test('keeps what another request wrote to the run between its read and its write', async () => {
    const { runId, setupToken } = await setupRun(CI_SETUP);
    await writeWhileBeginning(runId);

    await beginRun(runId, setupToken, BEGIN_METADATA);

    expect(await runRow(runId)).toMatchObject({
      status: 'running',
      origin: 'ci',
      commit: 'abc1234',
      metadata: { ...BEGIN_METADATA, ingestHealth: { tracesSkipped: 1 } },
    });
  });

  test('shows the branch the setup named from the setup on, and keeps it when the begin names none', async () => {
    const { runId, setupToken } = await setupRun(CI_SETUP);
    expect(await runRow(runId)).toMatchObject({ status: 'initializing', branch: 'feature/login' });

    await beginRun(runId, setupToken, BEGIN_METADATA);

    expect(await runRow(runId)).toMatchObject({ status: 'running', branch: 'feature/login' });
  });

  test('takes the branch the begin names', async () => {
    const { runId, setupToken } = await setupRun(CI_SETUP);

    await beginRun(runId, setupToken, { ...BEGIN_METADATA, scm: { branch: 'feature/signup' } });

    expect((await runRow(runId)).branch).toBe('feature/signup');
  });

  test('leaves the metadata the setup stored, and what was written meanwhile, when the begin sends none', async () => {
    const { runId, setupToken } = await setupRun(CI_SETUP);
    await writeWhileBeginning(runId);

    await beginRun(runId, setupToken);

    expect(await runRow(runId)).toMatchObject({
      status: 'running',
      branch: 'feature/login',
      metadata: { ...CI_SETUP, ingestHealth: { tracesSkipped: 1 } },
    });
  });
});

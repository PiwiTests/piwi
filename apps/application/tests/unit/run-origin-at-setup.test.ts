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
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db }));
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
const { readShardSetupTokens, shardTokenDigest } = await import('../../server/utils/shard-tokens');

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;

const PROJECT = 'run-origin-at-setup';
/** What the reporter sends at its global setup in a CI job (`PIWI_ORIGIN=ci`, or `CI=true`). */
const CI_SETUP = { piwiOrigin: { kind: 'ci' } };

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  state.db = db;
});

const runRow = async (id: number) => (await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, id)))[0]!;

describe('the origin of a run registered by its global setup', () => {
  test('a CI run reads as CI right after /setup, and still after its /begin', async () => {
    const { runId, setupToken } = await setup({ body: { projectName: PROJECT, metadata: CI_SETUP } });

    expect(await runRow(runId)).toMatchObject({ status: 'initializing', origin: 'ci', metadata: CI_SETUP });

    await begin({
      params: { id: String(runId) },
      body: { setupToken, totalTests: 1, metadata: { ...CI_SETUP, ci: { provider: 'GitHub Actions' } } },
    });
    expect(await runRow(runId)).toMatchObject({ status: 'running', origin: 'ci' });
  });

  test('a run whose setup names its CI build reads as CI', async () => {
    const { runId } = await setup({ body: { projectName: PROJECT, metadata: { ci: { provider: 'Jenkins' } } } });

    expect((await runRow(runId)).origin).toBe('ci');
  });

  test("a sharded CI run reads as CI from its first shard's /setup, its shard tokens kept", async () => {
    const shard = { instanceId: 'ci-run-7', shardTotal: 2 };
    const first = await setup({ body: { projectName: PROJECT, ...shard, shardIndex: 1, metadata: CI_SETUP } });
    const second = await setup({ body: { projectName: PROJECT, ...shard, shardIndex: 2, metadata: CI_SETUP } });

    expect(second.runId).toBe(first.runId);
    const run = await runRow(first.runId);
    expect(run.origin).toBe('ci');
    expect(run.metadata).toMatchObject(CI_SETUP);
    expect(readShardSetupTokens(run.metadata)).toEqual(
      expect.arrayContaining([shardTokenDigest(first.setupToken), shardTokenDigest(second.setupToken)]),
    );
  });

  test('a run whose setup sends no metadata reads as local until its /begin', async () => {
    const { runId } = await setup({ body: { projectName: PROJECT } });

    expect(await runRow(runId)).toMatchObject({ origin: 'local', metadata: null });
  });

  test('a setup never names the run a requested one', async () => {
    const { runId } = await setup({ body: { projectName: PROJECT, metadata: { piwiOrigin: { kind: 'request' } } } });

    expect((await runRow(runId)).origin).toBe('local');
  });
});

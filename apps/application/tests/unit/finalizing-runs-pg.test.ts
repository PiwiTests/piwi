import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { fileURLToPath } from 'node:url';

/**
 * Settling a `finalizing` run on PostgreSQL keeps what other requests write to its metadata at the same time, as
 * `recordIngestHealth` does for a `case-files` upload of the run. Runs against `PIWI_POSTGRES_TEST_URL`, in a
 * database of its own.
 */

const postgresUrl = process.env.PIWI_POSTGRES_TEST_URL;
const databaseName = `piwi_finalizing_runs_${process.pid}`;
// The schema barrel picks the PostgreSQL schema at import time.
if (postgresUrl) {
  const url = new URL(postgresUrl);
  url.pathname = `/${databaseName}`;
  process.env.PIWI_DATABASE_URL = url.toString();
}

const runFinalizeSideEffects = vi.fn(async (_db: unknown, _id: number, _run: unknown) => {});
vi.mock('../../server/utils/run-finalize-side-effects', () => ({ runFinalizeSideEffects }));

describe.skipIf(!postgresUrl)('settling a finalizing run on PostgreSQL', async () => {
  const { default: postgres } = await import('postgres');
  const { drizzle } = await import('drizzle-orm/postgres-js');
  const { migrate } = await import('drizzle-orm/postgres-js/migrator');
  const { eq } = await import('drizzle-orm');
  const schema = await import('../../server/database/schema.pg');
  const { settleFinalizingRun, withPendingStatus } = await import('../../server/utils/finalizing-runs');
  const { recordIngestHealth } = await import('../../server/utils/ingest-health');
  const { settleStaleFinalizingRuns } = await import('../../server/utils/stale-runs');

  const admin = postgres(postgresUrl!, { onnotice: () => {}, max: 1 });
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let projectId: number;

  beforeAll(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.unsafe(`CREATE DATABASE ${databaseName}`);
    client = postgres(process.env.PIWI_DATABASE_URL!, { onnotice: () => {}, max: 4 });
    db = drizzle(client, { schema });
    await migrate(db, {
      migrationsFolder: fileURLToPath(new URL('../../server/database/migrations-pg', import.meta.url)),
    });
    const [project] = await db.insert(schema.projects).values({ name: 'finalizing-runs-pg' }).returning();
    projectId = project!.id;
  });

  afterAll(async () => {
    await client?.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.end();
  });

  const insertFinalizingRun = async () => {
    const [run] = await db
      .insert(schema.testRuns)
      .values({
        projectId,
        status: 'finalizing',
        startTime: new Date('2026-09-30T08:55:00Z'),
        updatedAt: new Date('2026-09-30T09:00:00Z'),
        streamToken: 'stream-token',
        metadata: withPendingStatus({ baseUrl: 'https://app.test' }, 'failed'),
      })
      .returning({ id: schema.testRuns.id });
    return run!.id;
  };
  const runRow = async (id: number) => (await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, id)))[0]!;

  test('the stale-run sweep keeps what another session wrote between its read and its settle', async () => {
    const id = await insertFinalizingRun();
    const other = postgres(process.env.PIWI_DATABASE_URL!, { onnotice: () => {}, max: 1 });
    try {
      // Another session writes the run's ingest health and holds the row until the sweep's write waits on it.
      const sweep = await other.begin(async (tx) => {
        await tx`UPDATE test_runs SET metadata = metadata || '{"ingestHealth":{"tracesSkipped":1}}'::jsonb WHERE id = ${id}`;
        const started = settleStaleFinalizingRuns(db as never, Date.now() + 24 * 60 * 60 * 1000);
        for (let i = 0; i < 200; i++) {
          const [waiting] = await client<{ count: number }[]>`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE 'update "test_runs"%'`;
          if (waiting!.count > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return { started };
      });

      expect(await sweep.started).toEqual([id]);
    } finally {
      await other.end();
    }

    const row = await runRow(id);
    expect(row.status).toBe('failed');
    expect(row.streamToken).toBeNull();
    expect(row.metadata).toEqual({ baseUrl: 'https://app.test', ingestHealth: { tracesSkipped: 1 } });
    expect(runFinalizeSideEffects).toHaveBeenCalledTimes(1);
  });

  test('settles once when two settles and the ingest health writes run at the same time', async () => {
    runFinalizeSideEffects.mockClear();
    const id = await insertFinalizingRun();

    const results = await Promise.all([
      settleFinalizingRun(db as never, { id, projectId }),
      ...Array.from({ length: 6 }, () => recordIngestHealth(db as never, id, { tracesSkipped: 1 })),
      settleFinalizingRun(db as never, { id, projectId }),
    ]);

    const row = await runRow(id);
    expect(row.status).toBe('failed');
    expect(row.metadata).toEqual({ baseUrl: 'https://app.test', ingestHealth: { tracesSkipped: 6 } });
    expect([results[0], results.at(-1)].filter((status) => status !== null)).toEqual(['failed']);
    expect(runFinalizeSideEffects).toHaveBeenCalledTimes(1);
  });
});

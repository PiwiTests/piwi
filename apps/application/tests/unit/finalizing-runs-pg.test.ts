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

  test('keeps the ingest health recorded while it settles, and settles once', async () => {
    const [run] = await db
      .insert(schema.testRuns)
      .values({
        projectId,
        status: 'finalizing',
        startTime: new Date('2026-09-30T08:55:00Z'),
        streamToken: 'stream-token',
        metadata: withPendingStatus({ baseUrl: 'https://app.test' }, 'failed'),
      })
      .returning({ id: schema.testRuns.id });
    const id = run!.id;
    await recordIngestHealth(db as never, id, { tracesSkipped: 1 });

    const results = await Promise.all([
      settleFinalizingRun(db as never, { id, projectId }),
      ...Array.from({ length: 5 }, () => recordIngestHealth(db as never, id, { tracesSkipped: 1 })),
      settleFinalizingRun(db as never, { id, projectId }),
    ]);

    const [row] = await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, id));
    expect(row!.status).toBe('failed');
    expect(row!.streamToken).toBeNull();
    expect(row!.metadata).toEqual({ baseUrl: 'https://app.test', ingestHealth: { tracesSkipped: 6 } });
    expect([results[0], results.at(-1)].filter((status) => status !== null)).toEqual(['failed']);
    expect(runFinalizeSideEffects).toHaveBeenCalledTimes(1);
  });
});

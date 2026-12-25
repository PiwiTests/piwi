import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The storage quota's running total on PostgreSQL: the statement triggers add each statement's rows at once, and a
 * run's update of its results row by row, spread over the sessions' slots, and the total always agrees with what
 * Settings → Storage counts plus the runs' results, also when sessions write at the same time and when a statement
 * deletes many rows. Runs against `PIWI_POSTGRES_TEST_URL`, in a database of its own.
 */

// Freeing a pool deletes its project's folders: never those of the instance this machine runs.
vi.mock('../../server/storage', () => ({
  getStorage: () => ({ deleteFile: async () => {}, deleteDirectory: async () => {} }),
}));

const postgresUrl = process.env.PIWI_POSTGRES_TEST_URL;
const databaseName = `piwi_storage_quota_${process.pid}`;
// The schema barrel picks the PostgreSQL schema at import time.
if (postgresUrl) {
  const url = new URL(postgresUrl);
  url.pathname = `/${databaseName}`;
  process.env.PIWI_DATABASE_URL = url.toString();
}

describe.skipIf(!postgresUrl)('the storage total on PostgreSQL', async () => {
  const { default: postgres } = await import('postgres');
  const { drizzle } = await import('drizzle-orm/postgres-js');
  const { migrate } = await import('drizzle-orm/postgres-js/migrator');
  const { and, eq, ne, sql } = await import('drizzle-orm');
  const schema = await import('../../server/database/schema.pg');
  const { reconcileStorageTotal, reconcileTraceResourceDays, storageUsedBytes } =
    await import('../../server/utils/storage-quota');
  const { reclaimOrphanTraceResources } = await import('../../server/utils/delete-run-files');
  const { deleteProjectData } = await import('#shared/handlers/projects');
  const { getStorageAnalysis } = await import('#shared/handlers/admin-storage');

  const admin = postgres(postgresUrl!, { onnotice: () => {}, max: 1 });
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let projectId: number;

  const used = () => storageUsedBytes(db as never);
  const counted = async () => {
    const [results] = await db
      .select({ bytes: sql<number>`coalesce(sum(${schema.testRuns.resultsBytes}), 0)` })
      .from(schema.testRuns);
    return (await getStorageAnalysis(db as never)).totalBytes + Number(results!.bytes);
  };

  beforeAll(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.unsafe(`CREATE DATABASE ${databaseName}`);
    client = postgres(process.env.PIWI_DATABASE_URL!, { onnotice: () => {}, max: 4 });
    db = drizzle(client, { schema });
    await migrate(db, {
      migrationsFolder: fileURLToPath(new URL('../../server/database/migrations-pg', import.meta.url)),
    });
    const [project] = await db.insert(schema.projects).values({ name: 'storage-quota' }).returning();
    projectId = project!.id;
  });

  afterAll(async () => {
    await client?.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.end();
  });

  test('has one slot per session spread, starting at nothing', async () => {
    expect(await db.select().from(schema.storageTotals)).toHaveLength(16);
    expect(await used()).toBe(0);
  });

  test('has a trigger for each write of every table it counts, after the latest migration', async () => {
    const triggers = await client<{ name: string; table: string; level: string; columns: string[] }[]>`
      SELECT t.tgname AS name, t.tgrelid::regclass::text AS table,
        CASE WHEN t.tgtype & 1 = 1 THEN 'row' ELSE 'statement' END AS level,
        array(SELECT a.attname FROM unnest(t.tgattr) AS k JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = k)::text[] AS columns
      FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname LIKE 'storage_totals_%' ORDER BY t.tgname`;
    const statementTriggers = (table: string) =>
      ['delete', 'insert', 'update'].map((write) => ({
        name: `storage_totals_${table}_${write}`,
        table,
        level: 'statement',
        columns: [],
      }));
    expect(triggers).toEqual([
      ...statementTriggers('files'),
      { name: 'storage_totals_test_runs_delete', table: 'test_runs', level: 'statement', columns: [] },
      { name: 'storage_totals_test_runs_insert', table: 'test_runs', level: 'statement', columns: [] },
      // Only an update of a run's results runs it, row by row.
      { name: 'storage_totals_test_runs_update', table: 'test_runs', level: 'row', columns: ['results_bytes'] },
      ...statementTriggers('trace_blobs'),
      ...statementTriggers('trace_resources'),
    ]);
  });

  test('follows inserts, updates and deletes of the three tables, many rows to a statement', async () => {
    const [blob] = await db
      .insert(schema.traceBlobs)
      .values({ projectId, hash: 'a'.repeat(64), path: 'project-1/blobs/a.zip', size: 5000, storedSize: 1200 })
      .returning();
    await db.insert(schema.traceResources).values([
      { projectId, name: 'r1', path: 'project-1/trace-resources/r1', size: 40 },
      { projectId, name: 'r2', path: 'project-1/trace-resources/r2', size: 60 },
    ]);
    await db.insert(schema.files).values([
      ...Array.from({ length: 500 }, (_, index) => ({
        type: 'screenshot',
        path: `project-1/${index}.png`,
        size: 10,
      })),
      { type: 'trace', path: 'project-1/t.zip', size: 5000, blobId: blob!.id },
    ]);
    expect(await used()).toBe(1200 + 100 + 5000);
    expect(await used()).toBe(await counted());

    await db.update(schema.files).set({ size: 20 }).where(eq(schema.files.type, 'screenshot'));
    await db.update(schema.traceBlobs).set({ storedSize: null }).where(eq(schema.traceBlobs.id, blob!.id));
    expect(await used()).toBe(5000 + 100 + 10000);
    expect(await used()).toBe(await counted());

    await db.delete(schema.files).where(eq(schema.files.type, 'screenshot'));
    expect(await used()).toBe(5000 + 100);
    expect(await used()).toBe(await counted());
  });

  test("follows the runs' results, many runs to a statement, and leaves other run updates alone", async () => {
    const before = await used();
    const runs = await db
      .insert(schema.testRuns)
      .values(
        Array.from({ length: 20 }, (_, index) => ({
          projectId,
          status: 'running',
          startTime: new Date(),
          resultsBytes: index * 10,
        })),
      )
      .returning({ id: schema.testRuns.id });
    expect(await used()).toBe(before + 1900);

    await db
      .update(schema.testRuns)
      .set({ resultsBytes: sql`${schema.testRuns.resultsBytes} + 5` })
      .where(eq(schema.testRuns.id, runs[0]!.id));
    await db.update(schema.testRuns).set({ passedTests: 2 });
    expect(await used()).toBe(before + 1905);
    await db.update(schema.testRuns).set({ resultsBytes: sql`${schema.testRuns.resultsBytes} + 1` });
    await db.update(schema.testRuns).set({ resultsBytes: sql`${schema.testRuns.resultsBytes}` });
    expect(await used()).toBe(before + 1925);
    expect(await used()).toBe(await counted());

    await db.delete(schema.testRuns);
    expect(await used()).toBe(before);
    expect(await used()).toBe(await counted());
  });

  test('agrees with the tables when sessions write at the same time', async () => {
    await Promise.all(
      Array.from({ length: 4 }, (_, session) =>
        db.transaction(async (tx) => {
          for (let index = 0; index < 25; index++) {
            await tx
              .insert(schema.files)
              .values({ type: 'video', path: `project-1/${session}-${index}.webm`, size: 7 });
          }
        }),
      ),
    );
    expect(await used()).toBe(await counted());
  });

  test('keeps a write in flight while it is recounted', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let inserted!: () => void;
    const insertedOnce = new Promise<void>((resolve) => (inserted = resolve));
    const writer = db.transaction(async (tx) => {
      await tx.insert(schema.files).values({ type: 'video', path: 'project-1/in-flight.webm', size: 1000 });
      inserted();
      await held;
    });
    await insertedOnce;
    const recount = reconcileStorageTotal(db as never);
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await writer;
    await recount;
    expect(await used()).toBe(await counted());
  });

  test('keeps its triggers through a second run of their migrations, and makes missing slots again', async () => {
    for (const name of [
      '0200_storage_total_triggers.sql',
      '0202_storage_total_results.sql',
      '0203_storage_total_results_rows.sql',
      '0215_trace_resource_day_triggers.sql',
    ]) {
      const migration = readFileSync(
        fileURLToPath(new URL(`../../server/database/migrations-pg/${name}`, import.meta.url)),
        'utf8',
      );
      for (const statement of migration.split('--> statement-breakpoint')) await client.unsafe(statement);
    }
    await db.delete(schema.storageTotals).where(ne(schema.storageTotals.slot, 0));
    await reconcileStorageTotal(db as never);
    expect(await db.select().from(schema.storageTotals)).toHaveLength(16);
    await db.insert(schema.files).values({ type: 'video', path: 'project-1/after.webm', size: 3 });
    await db.insert(schema.testRuns).values({ projectId, status: 'passed', startTime: new Date(), resultsBytes: 9 });
    expect(await used()).toBe(await counted());
  });

  test('is recounted from the tables', async () => {
    await db.update(schema.storageTotals).set({ bytes: 99 });
    expect(await reconcileStorageTotal(db as never)).toBe(await counted());
    expect((await db.select().from(schema.storageTotals)).filter((slot) => slot.bytes !== 0)).toHaveLength(1);
  });

  describe('the pool by project and day', () => {
    const DAY = 86_400_000;
    const resource = (owner: number, name: string, day: number, size: number, ms = 0) => ({
      projectId: owner,
      name,
      path: `project-${owner}/trace-resources/${name}`,
      size,
      createdAt: new Date(day * DAY + ms),
    });
    const newProject = async (name: string) =>
      (await db.insert(schema.projects).values({ name }).returning({ id: schema.projects.id }))[0]!.id;
    const daysOf = async (owner: number) =>
      (await db.select().from(schema.traceResourceDays).where(eq(schema.traceResourceDays.projectId, owner)))
        .map(({ day, bytes }) => [day, bytes])
        .sort((a, b) => a[0]! - b[0]!);

    test('follows every write and delete of the resources, a whole UTC day at a time', async () => {
      const owner = await newProject('pool-days');
      await db
        .insert(schema.traceResources)
        .values([
          resource(owner, 'a', 20_000, 10),
          resource(owner, 'b', 20_000, 5, DAY - 1000),
          resource(owner, 'c', 20_001, 7),
        ]);
      await db
        .insert(schema.traceResources)
        .values([resource(owner, 'a', 20_001, 100), resource(owner, 'e', 20_001, 2)])
        .onConflictDoNothing();
      expect(await daysOf(owner)).toEqual([
        [20_000, 15],
        [20_001, 9],
      ]);
      await db
        .update(schema.traceResources)
        .set({ size: 6, createdAt: new Date(20_001 * DAY) })
        .where(and(eq(schema.traceResources.projectId, owner), eq(schema.traceResources.name, 'b')));
      expect(await daysOf(owner)).toEqual([
        [20_000, 10],
        [20_001, 15],
      ]);
      expect(await used()).toBe(await counted());

      // Its delete takes the resources and the days together, in whichever order the foreign keys fire.
      await db.delete(schema.projects).where(eq(schema.projects.id, owner));
      expect(await daysOf(owner)).toEqual([]);
      expect(await used()).toBe(await counted());
    });

    test('a run with a trace that arrives while its project is deleted goes with it', async () => {
      const owner = await newProject('pool-late-run');
      await db
        .insert(schema.traceResources)
        .values(Array.from({ length: 600 }, (_, i) => resource(owner, `r${i}`, 20_000, 1)));
      let late: Promise<unknown> | undefined;
      await deleteProjectData(db as never, owner, ({ phase }) => {
        if (phase !== 'project') return;
        late = (async () => {
          const [run] = await db
            .insert(schema.testRuns)
            .values({ projectId: owner, status: 'passed', startTime: new Date() })
            .returning();
          const [blob] = await db
            .insert(schema.traceBlobs)
            .values({ projectId: owner, hash: 'c'.repeat(64), path: 'c.zip', size: 5 })
            .returning();
          await db.insert(schema.files).values({ testRunId: run!.id, type: 'trace', path: 'c.zip', blobId: blob!.id });
        })();
      });
      await late;
      expect(await db.select().from(schema.projects).where(eq(schema.projects.id, owner))).toEqual([]);
      expect(await used()).toBe(await counted());
    });

    test('keeps every session’s writes on the same days, deletes included', async () => {
      const owner = await newProject('pool-sessions');
      await db
        .insert(schema.traceResources)
        .values(Array.from({ length: 40 }, (_, i) => resource(owner, `old-${i}`, 20_000 + (i % 4), 1)));
      await Promise.all(
        Array.from({ length: 8 }, async (_, session) => {
          for (let i = 0; i < 10; i++) {
            const day = 20_000 + ((session + i) % 4);
            await db
              .insert(schema.traceResources)
              .values([resource(owner, `${session}-${i}-x`, day, 3), resource(owner, `${session}-${i}-y`, 20_003, 2)]);
            await db
              .delete(schema.traceResources)
              .where(
                and(
                  eq(schema.traceResources.projectId, owner),
                  eq(schema.traceResources.name, `old-${session * 5 + (i % 5)}`),
                ),
              );
          }
        }),
      );
      const byDay = new Map<number, number>();
      for (const row of await db
        .select()
        .from(schema.traceResources)
        .where(eq(schema.traceResources.projectId, owner))) {
        const day = Math.floor(row.createdAt.getTime() / DAY);
        byDay.set(day, (byDay.get(day) ?? 0) + row.size);
      }
      expect(await daysOf(owner)).toEqual([...byDay].sort((a, b) => a[0] - b[0]));
    });

    test('counts a resource another server stores while the migrations run', async () => {
      const statements = (name: string) =>
        readFileSync(
          fileURLToPath(new URL(`../../server/database/migrations-pg/${name}`, import.meta.url)),
          'utf8',
        ).split('--> statement-breakpoint');
      const owner = await newProject('pool-days-migrated');
      await db.insert(schema.traceResources).values(resource(owner, 'a', 20_000, 10));
      for (const event of ['insert', 'update', 'delete'])
        await client.unsafe(`DROP TRIGGER "trace_resource_days_${event}" ON "trace_resources"`);
      await db.delete(schema.traceResourceDays);

      const [fill, ...triggers] = statements('0215_trace_resource_day_triggers.sql');
      await client.begin(async (migration) => {
        await migration.unsafe(fill!);
        await db
          .insert(schema.traceResources)
          .values([resource(owner, 'b', 20_000, 5), resource(owner, 'c', 20_001, 7)]);
        for (const statement of [...triggers, ...statements('0216_trace_resource_days_recount.sql')])
          await migration.unsafe(statement);
      });
      expect(await daysOf(owner)).toEqual([
        [20_000, 15],
        [20_001, 7],
      ]);
      await db.insert(schema.traceResources).values(resource(owner, 'd', 20_001, 1));
      expect(await daysOf(owner)).toEqual([
        [20_000, 15],
        [20_001, 8],
      ]);
    });

    test('is recounted from the resources, by one recount or two, and freed with the ones no trace references', async () => {
      const owner = await newProject('pool-recount');
      await db
        .insert(schema.traceResources)
        .values([resource(owner, 'a', 20_000, 10), resource(owner, 'b', 20_001, 5)]);
      expect(await reconcileTraceResourceDays(db as never)).toBe(0);
      await db
        .update(schema.traceResourceDays)
        .set({ bytes: 99 })
        .where(and(eq(schema.traceResourceDays.projectId, owner), eq(schema.traceResourceDays.day, 20_000)));
      expect(await reconcileTraceResourceDays(db as never)).toBe(1);
      expect(await daysOf(owner)).toEqual([
        [20_000, 10],
        [20_001, 5],
      ]);

      // Two recounts at once correct each day once.
      await db.delete(schema.traceResourceDays).where(eq(schema.traceResourceDays.projectId, owner));
      await Promise.all([reconcileTraceResourceDays(db as never), reconcileTraceResourceDays(db as never)]);
      expect(await daysOf(owner)).toEqual([
        [20_000, 10],
        [20_001, 5],
      ]);

      expect(await reclaimOrphanTraceResources(db as never)).toBeGreaterThanOrEqual(2);
      expect((await daysOf(owner)).filter(([, bytes]) => bytes !== 0)).toEqual([]);
      expect(await used()).toBe(await counted());
    });
  });
});

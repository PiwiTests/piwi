import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { fileURLToPath } from 'node:url';

/**
 * `/finish` and the imports settle a run on PostgreSQL, whose `test_runs.duration` and duration statistics are 32-bit
 * integers of milliseconds, whatever its age and whatever durations it is sent. Runs against `PIWI_POSTGRES_TEST_URL`,
 * in a database of its own.
 */

const postgresUrl = process.env.PIWI_POSTGRES_TEST_URL;
const databaseName = `piwi_run_duration_${process.pid}`;
// The schema barrel picks the PostgreSQL schema at import time.
if (postgresUrl) {
  const url = new URL(postgresUrl);
  url.pathname = `/${databaseName}`;
  process.env.PIWI_DATABASE_URL = url.toString();
}

const runFinalizeSideEffects = vi.fn(async (_db: unknown, _id: number, _run: unknown) => {});
vi.mock('../../server/utils/run-finalize-side-effects', () => ({ runFinalizeSideEffects }));
const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db }));

interface FakeEvent {
  body: unknown;
  params: Record<string, string>;
}
vi.stubGlobal('defineRouteMeta', () => {});
vi.stubGlobal('eventHandler', (handler: unknown) => handler);
vi.stubGlobal('readBody', async (event: FakeEvent) => event.body);
vi.stubGlobal('getRouterParam', (event: FakeEvent, name: string) => event.params[name]);
vi.stubGlobal('getRequestHeader', () => undefined);

describe.skipIf(!postgresUrl)('the duration of a run finished on PostgreSQL', async () => {
  const { default: postgres } = await import('postgres');
  const { drizzle } = await import('drizzle-orm/postgres-js');
  const { migrate } = await import('drizzle-orm/postgres-js/migrator');
  const { eq } = await import('drizzle-orm');
  const schema = await import('../../server/database/schema.pg');
  const { apiError } = await import('../../server/utils/api-error');
  const { durationStats } = await import('#shared/utils/stats');
  const { MAX_RUN_DURATION_MS } = await import('../../server/utils/run-duration');
  vi.stubGlobal('apiError', apiError);
  vi.stubGlobal('durationStats', durationStats);
  const finish = (await import('../../server/api/test-runs/[id]/finish.post')).default as unknown as (
    event: FakeEvent,
  ) => Promise<{ status?: string }>;

  const admin = postgres(postgresUrl!, { onnotice: () => {}, max: 1 });
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let projectId: number;

  beforeAll(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.unsafe(`CREATE DATABASE ${databaseName}`);
    client = postgres(process.env.PIWI_DATABASE_URL!, { onnotice: () => {}, max: 4 });
    db = drizzle(client, { schema });
    state.db = db;
    await migrate(db, {
      migrationsFolder: fileURLToPath(new URL('../../server/database/migrations-pg', import.meta.url)),
    });
    const [project] = await db.insert(schema.projects).values({ name: 'run-duration-pg' }).returning();
    projectId = project!.id;
  });

  afterAll(async () => {
    await client?.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.end();
  });

  const DAY_MS = 24 * 60 * 60 * 1000;
  const insertRunningRun = async (startTime: Date) => {
    const [run] = await db
      .insert(schema.testRuns)
      .values({ projectId, status: 'running', startTime, streamToken: 'stream-token' })
      .returning({ id: schema.testRuns.id });
    return run!.id;
  };
  const runRow = async (id: number) => (await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, id)))[0]!;
  const finishRun = (id: number, body: Record<string, unknown> = {}) =>
    finish({ params: { id: String(id) }, body: { streamToken: 'stream-token', status: 'passed', ...body } });

  test.each([
    ['settles', false],
    ['holds for its reports', true],
  ])('%s a run without a duration that started 30 days earlier', async (_name, hasPendingUploads) => {
    const id = await insertRunningRun(new Date(Date.now() - 30 * DAY_MS));

    await finishRun(id, { hasPendingUploads });

    expect(await runRow(id)).toMatchObject({
      status: hasPendingUploads ? 'finalizing' : 'passed',
      duration: MAX_RUN_DURATION_MS,
    });
  });

  test('settles a run whose test durations are past the column and not whole milliseconds', async () => {
    const id = await insertRunningRun(new Date(Date.now() - 60_000));

    await finishRun(id, { duration: 1500.5, durations: [3_000_000_000, 12.4, 40.7] });

    expect(await runRow(id)).toMatchObject({
      status: 'passed',
      duration: 1501,
      p95TestDuration: MAX_RUN_DURATION_MS,
    });
  });

  test.each([
    ['past the column', 3_000_000_000, MAX_RUN_DURATION_MS],
    ['negative', -1500, 0],
  ])('settles a run whose sent duration is %s', async (_kind, duration, stored) => {
    const id = await insertRunningRun(new Date(Date.now() - 60_000));

    await finishRun(id, { duration });

    expect(await runRow(id)).toMatchObject({ status: 'passed', duration: stored });
  });

  test('imports a blob whose run duration is past the column, and traces recorded a month apart', async () => {
    const { importBlobReportRun, importTraceRun } = await import('#shared/handlers/import-runs');
    const { persistRunCases } = await import('../../server/utils/persist-run-cases');
    const port = {
      persistRunCases: (database: unknown, project: number, runId: number, cases: unknown[], options: unknown) =>
        persistRunCases(database as never, project, runId, cases as never, options as never),
      storeFile: async ({ entryName }: { entryName: string }) => ({ path: `stored/${entryName}`, size: 1 }),
      readTraceConsole: async () => null,
      parseErrorContext: () => ({ ariaSnapshot: null, testSource: null }),
      publishRunSubmitted: () => {},
      publishRollupUpdated: () => {},
    };
    const testCase = (title: string) => ({
      title,
      filePath: 'tests/pay.spec.ts',
      status: 'passed',
      line: 3,
      column: 1,
    });

    const blob = await importBlobReportRun(db as never, port as never, {
      projectId,
      parsed: {
        blobVersion: 2,
        playwrightVersion: '1.55.0',
        startTime: new Date('2026-09-30T10:00:00Z'),
        duration: 3_000_000_000,
        status: 'passed',
        totalTests: 1,
        passedTests: 1,
        failedTests: 0,
        skippedTests: 0,
        didNotRunTests: 0,
        flakyTests: 0,
        shard: null,
        projectNames: ['chromium'],
        scm: null,
        runErrors: [],
        runner: null,
        cases: [{ case: { ...testCase('pays'), browser: 'chromium' }, traces: [], attachments: [] }],
      } as never,
      readEntry: async (name: string) => new TextEncoder().encode(name),
      importHash: 'a'.repeat(64),
      source: 'report.zip',
    });
    expect((await runRow(blob.runId)).duration).toBe(MAX_RUN_DURATION_MS);

    const trace = (importHash: string, title: string, startedAt: string) => ({
      projectId,
      parsed: {
        case: { ...testCase(title), startedAt: Date.parse(startedAt), duration: 500 },
        startedAt: Date.parse(startedAt),
        duration: 500,
        playwrightVersion: '1.55.0',
        rawFilePath: 'tests/pay.spec.ts',
        attachments: [],
      },
      bytes: new TextEncoder().encode(`trace ${title}`),
      importHash,
      importGroup: 'b'.repeat(64),
      source: `${title}.zip`,
    });
    await importTraceRun(db as never, port as never, trace('c'.repeat(64), 'pays', '2026-09-01T10:00:00Z') as never);
    const group = await importTraceRun(
      db as never,
      port as never,
      trace('d'.repeat(64), 'refunds', '2026-10-01T10:00:00Z') as never,
    );
    expect(await runRow(group.runId)).toMatchObject({ totalTests: 2, duration: MAX_RUN_DURATION_MS });
  });
});

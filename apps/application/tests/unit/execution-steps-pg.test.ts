import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { fileURLToPath } from 'node:url';

/**
 * An execution's steps on PostgreSQL: ingest stores them gzip-compressed in the `bytea` column of the steps table, the
 * reader takes that row before the inline `jsonb` column, and deleting an execution deletes its steps. Runs against
 * `PIWI_POSTGRES_TEST_URL`, in a database of its own.
 */

const postgresUrl = process.env.PIWI_POSTGRES_TEST_URL;
const databaseName = `piwi_execution_steps_${process.pid}`;
// The schema barrel picks the PostgreSQL schema at import time.
if (postgresUrl) {
  const url = new URL(postgresUrl);
  url.pathname = `/${databaseName}`;
  process.env.PIWI_DATABASE_URL = url.toString();
}

// The feature graph is written after the ingest returns; it plays no part here.
vi.mock('../../server/utils/graph-ingest', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../server/utils/graph-ingest')>()),
  ingestRunGraph: async () => {},
  ingestRequestGraph: async () => {},
  upsertGraphSpecs: async () => {},
  ingestPageInventoryGraph: async () => {},
}));

const MIGRATIONS = fileURLToPath(new URL('../../server/database/migrations-pg', import.meta.url));

const CLICK = [{ title: "Click getByRole('button', { name: 'Pay' })", category: 'pw:api', duration: 12, startTime: 1 }];
const FILL = [{ title: "Fill getByLabel('Card')", category: 'pw:api', duration: 30, startTime: 2 }];

describe.skipIf(!postgresUrl)('execution steps on PostgreSQL', async () => {
  const { default: postgres } = await import('postgres');
  const { drizzle } = await import('drizzle-orm/postgres-js');
  const { migrate } = await import('drizzle-orm/postgres-js/migrator');
  const { eq, sql } = await import('drizzle-orm');
  const schema = await import('../../server/database/schema.pg');
  const steps = await import('../../server/utils/execution-steps');
  const { persistRunCases } = await import('../../server/utils/persist-run-cases');

  const admin = postgres(postgresUrl!, { onnotice: () => {}, max: 1 });
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let projectId: number;
  let runId: number;

  beforeAll(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.unsafe(`CREATE DATABASE ${databaseName}`);
    client = postgres(process.env.PIWI_DATABASE_URL!, { onnotice: () => {}, max: 4 });
    db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: MIGRATIONS });
    const [project] = await db.insert(schema.projects).values({ name: 'execution-steps' }).returning();
    projectId = project!.id;
    const [run] = await db
      .insert(schema.testRuns)
      .values({ projectId, status: 'running', startTime: new Date(), metadata: {}, origin: 'ci' })
      .returning();
    runId = run!.id;
  });

  afterAll(async () => {
    await client?.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.end();
  });

  const passed = (title: string, recorded: unknown) => ({
    title,
    filePath: 'tests/checkout.spec.ts',
    status: 'passed',
    retries: 0,
    line: 3,
    column: 1,
    duration: 100,
    steps: recorded,
    browser: { projectName: 'chromium' },
  });

  test('ingest stores gzip bytes, read back before the inline column', async () => {
    await persistRunCases(db as never, projectId, runId, [passed('pays by card', CLICK)] as never);
    const [row] = await db
      .select({ id: schema.testRunsCases.id, inline: schema.testRunsCases.steps })
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.testRunId, runId));
    expect(row!.inline).toBeNull();
    const [stored] = await db.execute<{ head: string }>(
      sql`SELECT encode(substring(steps from 1 for 2), 'hex') AS head FROM test_runs_case_steps WHERE execution_id = ${row!.id}`,
    );
    expect(stored!.head).toBe('1f8b');

    await db.update(schema.testRunsCases).set({ steps: FILL }).where(eq(schema.testRunsCases.id, row!.id));
    expect(await steps.readStepsOf(db as never, row!.id)).toEqual(CLICK);
  });

  test('an execution stored inline is read from its jsonb column', async () => {
    const [tc] = await db
      .insert(schema.testCases)
      .values({ projectId, filePath: 'tests/checkout.spec.ts', title: 'pays later' })
      .returning();
    const [row] = await db
      .insert(schema.testRunsCases)
      .values({ testRunId: runId, testCaseId: tc!.id, status: 'passed', steps: FILL })
      .returning({ id: schema.testRunsCases.id });
    expect(Object.fromEntries(await steps.readExecutionSteps(db as never, [row!.id]))).toEqual({ [row!.id]: FILL });
    expect((await steps.readExecution(db as never, row!.id))?.steps).toEqual(FILL);
  });

  test('deleting an execution deletes its steps', async () => {
    await db.delete(schema.testRunsCases).where(eq(schema.testRunsCases.testRunId, runId));
    const [row] = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM test_runs_case_steps`);
    expect(row?.n).toBe(0);
  });
});

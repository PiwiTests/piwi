import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { InStatement, TransactionMode } from '@libsql/client';
import { eq, sum } from 'drizzle-orm';
import { openTempDb, type TempDb } from './temp-db';
import * as schema from '../../server/database/schema.sqlite';

/**
 * A trace pool holds millions of rows, and SQLite answers on the server's only thread: a statement that reads a whole
 * pool holds every other request until it ends. Each operation that touches the pool runs here, and the plan of every
 * statement it sends is read: one that names `trace_resources` finds its rows by id or by name, or stops at the first
 * row of the table or of a project.
 */

const { holder } = vi.hoisted(() => ({ holder: { db: null as unknown } }));
vi.mock('../../server/database', () => ({ getDatabase: async () => holder.db, getDialect: () => 'sqlite' }));
vi.mock('../../server/storage', () => ({
  getStorage: () => ({
    readFile: async () => Buffer.from('bytes'),
    writeFile: async () => {},
    exists: async () => false,
    mkdir: async () => {},
    deleteFile: async () => {},
    deleteDirectory: async () => {},
  }),
}));

delete process.env.PIWI_DATABASE_URL;

const { getStorageAnalysis } = await import('#shared/handlers/admin-storage');
const { deleteProjectData } = await import('#shared/handlers/projects');
const { gcTraceBlobs, reclaimOrphanTraceBlobs, reclaimOrphanTraceResources } =
  await import('../../server/utils/delete-run-files');
const { storedFileVisible } = await import('../../server/utils/stored-file-visibility');
const { reconcileStorageTotal, reconcileTraceResourceDays, storageUsedBytes } =
  await import('../../server/utils/storage-quota');
const { readTracePoolFile, tracePoolPath } = await import('../../server/utils/trace-pool');
const { upsertTraceBlob } = await import('../../server/utils/trace-blobs');
const { buildZip } = await import('../../server/utils/trace-zip');
const { createHash } = await import('node:crypto');

let db: TempDb;
let close: () => Promise<void>;
let projectId: number;
let linkedBlob: number;
let unlinkedBlob: number;

const NAMES = Array.from({ length: 40 }, (_, i) => `${createHash('sha1').update(String(i)).digest('hex')}.css`);

beforeEach(async () => {
  ({ db, close } = await openTempDb());
  holder.db = db;
  const [project] = await db.insert(schema.projects).values({ name: 'pool-scale' }).returning();
  projectId = project!.id;
  const resources = await db
    .insert(schema.traceResources)
    .values(NAMES.map((name) => ({ projectId, name, path: tracePoolPath(projectId, name), size: 10 })))
    .returning();
  const [run] = await db
    .insert(schema.testRuns)
    .values({ projectId, status: 'passed', startTime: new Date() })
    .returning();
  const blob = async (hash: string) => {
    const [row] = await db
      .insert(schema.traceBlobs)
      .values({ projectId, hash, path: `project-${projectId}/blobs/${hash}.zip`, size: 5, resourcesIndexed: true })
      .returning();
    return row!.id;
  };
  linkedBlob = await blob('a'.repeat(64));
  unlinkedBlob = await blob('b'.repeat(64));
  await db.insert(schema.files).values({ testRunId: run!.id, type: 'trace', path: 'a.zip', blobId: linkedBlob });
  await db.insert(schema.traceBlobResources).values(
    // The last 10 are linked to no blob.
    resources
      .slice(0, 30)
      .map((resource, i) => ({ blobId: i < 20 ? linkedBlob : unlinkedBlob, resourceId: resource.id })),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

/** The statements `run` sends that name the pool's table, each with the steps of its plan. */
async function poolStatements(run: () => Promise<unknown>): Promise<{ sql: string; plan: string[] }[]> {
  const client = db.$client;
  const execute = client.execute.bind(client);
  const transaction = client.transaction.bind(client);
  const sent: Exclude<InStatement, string>[] = [];
  const recording = (send: (statement: InStatement) => Promise<unknown>) =>
    ((statement: InStatement) => {
      if (typeof statement !== 'string') sent.push(statement);
      return send(statement);
    }) as never;
  const spies = [
    vi.spyOn(client, 'execute').mockImplementation(recording(execute)),
    vi.spyOn(client, 'transaction').mockImplementation((async (mode: TransactionMode) => {
      const tx = await transaction(mode);
      tx.execute = recording(tx.execute.bind(tx));
      return tx;
    }) as never),
  ];
  await run();
  for (const spy of spies) spy.mockRestore();
  const statements = [];
  for (const { sql, args } of sent.filter((statement) => /"trace_resources"/.test(statement.sql))) {
    const { rows } = await execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args: args as never });
    statements.push({ sql, plan: rows.map((row) => String(row.detail)) });
  }
  return statements;
}

/** Whether a plan's step finds the pool's rows by their ids or their names, or reads another table. */
const isBounded = (step: string) =>
  !/^(SCAN|SEARCH) trace_resources\b/.test(step) || /\((rowid[=<>]|project_id=\? AND name=\?)/.test(step);

/** A read of the first rows of the table, or of a project: with any other condition, a `LIMIT` may read every row. */
const STOPS_AT_FIRST_ROWS =
  /from "trace_resources"( where "trace_resources"\."project_id" = \?)?( order by "trace_resources"\."id" (asc|desc))? limit \?$/;

async function expectBounded(run: () => Promise<unknown>) {
  const statements = await poolStatements(run);
  expect(statements.length).toBeGreaterThan(0);
  for (const { sql, plan } of statements) {
    if (STOPS_AT_FIRST_ROWS.test(sql)) continue;
    expect(
      plan.filter((step) => !isBounded(step)),
      sql,
    ).toEqual([]);
  }
}

describe('no statement reads a whole trace pool', () => {
  test('one that does is seen, in a transaction too', async () => {
    const total = { bytes: sum(schema.traceResources.size) };
    const alone = await poolStatements(() => db.select(total).from(schema.traceResources));
    const inTransaction = await poolStatements(() =>
      db.transaction((tx) => tx.select(total).from(schema.traceResources)),
    );
    for (const statements of [alone, inTransaction]) {
      expect(statements).toHaveLength(1);
      expect(statements[0]!.plan.every(isBounded)).toBe(false);
    }
  });

  test('Settings → Storage and the quota read none of its rows', async () => {
    expect(await poolStatements(() => getStorageAnalysis(db))).toEqual([]);
    expect(await poolStatements(() => storageUsedBytes(db))).toEqual([]);
    expect(await poolStatements(() => reconcileStorageTotal(db))).toEqual([]);
  });

  test('the nightly recount and the orphan sweeps read it by ranges of ids', async () => {
    await expectBounded(() => reconcileTraceResourceDays(db));
    await expectBounded(async () => expect(await reclaimOrphanTraceResources(db as never)).toBe(10));
    await expectBounded(async () =>
      expect(await reclaimOrphanTraceBlobs(db as never, Date.now() + 10 * 86_400_000)).toBe(1),
    );
  });

  test('storing a trace, reading a pool file and checking who may read one look up names', async () => {
    const body = Buffer.from('p { color: red }');
    const trace = buildZip([
      { name: 'trace.trace', data: Buffer.from('{}') },
      { name: `resources/${createHash('sha1').update(body).digest('hex')}.css`, data: body },
      { name: 'screenshots/a.png', data: Buffer.from('png') },
    ]);
    await expectBounded(() => upsertTraceBlob(projectId, createHash('sha256').update(trace).digest('hex'), trace));
    await expectBounded(() => readTracePoolFile(projectId, [NAMES[0]!]));
    await expectBounded(async () =>
      expect(await storedFileVisible(db as never, projectId, tracePoolPath(projectId, NAMES[0]!), null)).toBe(true),
    );
  });

  test('deleting a trace, then the project, takes its rows by id', async () => {
    await expectBounded(() => gcTraceBlobs(db as never, [unlinkedBlob]));
    expect(await db.select().from(schema.traceResources)).toHaveLength(30);
    await expectBounded(() => deleteProjectData(db, projectId));
    for (const table of [schema.traceResources, schema.traceBlobs, schema.traceBlobResources, schema.traceResourceDays])
      expect(await db.select().from(table)).toEqual([]);
    expect(await db.select().from(schema.projects).where(eq(schema.projects.id, projectId))).toEqual([]);
  });

  test("deleting a project's last trace frees its pool by id", async () => {
    await db.delete(schema.files);
    await expectBounded(() => gcTraceBlobs(db as never, [linkedBlob, unlinkedBlob]));
    expect(await db.select().from(schema.traceResources)).toEqual([]);
  });

  test('deleting a project takes the links of its traces before the resources they share', async () => {
    const client = db.$client;
    const execute = client.execute.bind(client);
    const linksLeft: number[] = [];
    const spy = vi.spyOn(client, 'execute').mockImplementation((async (statement: { sql?: string }) => {
      if (statement.sql?.startsWith('delete from "trace_resources"'))
        linksLeft.push(Number((await execute('SELECT count(*) AS n FROM trace_blob_resources')).rows[0]!.n));
      return execute(statement as never);
    }) as never);
    await deleteProjectData(db, projectId);
    spy.mockRestore();
    expect(linksLeft).toEqual([0]);
  });

  test('a run with a trace that arrives while its project is deleted goes with it', async () => {
    let late: Promise<unknown> | undefined;
    await deleteProjectData(db, projectId, ({ phase }) => {
      if (phase !== 'project') return;
      late = (async () => {
        const [run] = await db
          .insert(schema.testRuns)
          .values({ projectId, status: 'passed', startTime: new Date() })
          .returning();
        const [blob] = await db
          .insert(schema.traceBlobs)
          .values({ projectId, hash: 'c'.repeat(64), path: 'c.zip', size: 5 })
          .returning();
        await db.insert(schema.files).values({ testRunId: run!.id, type: 'trace', path: 'c.zip', blobId: blob!.id });
      })();
    });
    await late;
    for (const table of [schema.projects, schema.testRuns, schema.files, schema.traceBlobs])
      expect(await db.select().from(table)).toEqual([]);
  });
});

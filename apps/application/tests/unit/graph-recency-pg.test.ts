import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';

/**
 * The scenario graph's recency on PostgreSQL: a node or an edge keeps the run that started last, whatever the ids,
 * and the staleness sweep counts its window by start time. Runs against `PIWI_POSTGRES_TEST_URL`, in a database of
 * its own.
 */

const postgresUrl = process.env.PIWI_POSTGRES_TEST_URL;
const databaseName = `piwi_graph_recency_${process.pid}`;
// The schema barrel picks the PostgreSQL schema at import time.
if (postgresUrl) {
  const url = new URL(postgresUrl);
  url.pathname = `/${databaseName}`;
  process.env.PIWI_DATABASE_URL = url.toString();
}

describe.skipIf(!postgresUrl)('the scenario graph’s recency on PostgreSQL', async () => {
  const { default: postgres } = await import('postgres');
  const { drizzle } = await import('drizzle-orm/postgres-js');
  const { migrate } = await import('drizzle-orm/postgres-js/migrator');
  const { and, eq, isNull } = await import('drizzle-orm');
  const schema = await import('../../server/database/schema.pg');
  const { ingestRunGraph, pruneStaleCanonicalNodes } = await import('../../server/utils/graph-ingest');

  const admin = postgres(postgresUrl!, { onnotice: () => {}, max: 1 });
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;

  const hour = 3_600_000;
  const liveStart = Date.UTC(2026, 0, 1);
  const project = async (name: string) => (await db.insert(schema.projects).values({ name }).returning())[0]!.id;
  const run = async (projectId: number, startTime: Date) =>
    (await db.insert(schema.testRuns).values({ projectId, status: 'passed', startTime }).returning())[0]!.id;

  beforeAll(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.unsafe(`CREATE DATABASE ${databaseName}`);
    client = postgres(process.env.PIWI_DATABASE_URL!, { onnotice: () => {}, max: 4 });
    db = drizzle(client, { schema });
    await migrate(db, {
      migrationsFolder: fileURLToPath(new URL('../../server/database/migrations-pg', import.meta.url)),
    });
  });

  afterAll(async () => {
    await client?.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.end();
  });

  test('an imported past run never replaces the later run a node and an edge last saw', async () => {
    const projectId = await project('graph-recency-upsert');
    const live = await run(projectId, new Date(liveStart));
    const imported = await run(projectId, new Date(liveStart - 365 * 24 * hour));
    const later = await run(projectId, new Date(liveStart + hour));
    const reach = [{ testCaseId: 5, routes: [{ method: 'GET', normalizedUrl: '/x', status: 200 }], pages: [] }];
    const lastSeen = async () => [
      (await db.select().from(schema.graphNodes).where(eq(schema.graphNodes.projectId, projectId)))[0]!.lastSeenRunId,
      (await db.select().from(schema.graphEdges).where(eq(schema.graphEdges.projectId, projectId)))[0]!.lastSeenRunId,
    ];

    await ingestRunGraph(db as never, projectId, live, reach);
    await ingestRunGraph(db as never, projectId, imported, reach);
    expect(await lastSeen()).toEqual([live, live]);
    await ingestRunGraph(db as never, projectId, later, reach);
    expect(await lastSeen()).toEqual([later, later]);
  });

  test('the staleness sweep prunes a node an imported past run saw last', async () => {
    const projectId = await project('graph-recency-prune');
    const runs: number[] = [];
    for (let i = 0; i < 31; i++) runs.push(await run(projectId, new Date(liveStart + i * hour)));
    const imported = await run(projectId, new Date(liveStart - 365 * 24 * hour));
    const node = (key: string, runId: number) => ({
      projectId,
      kind: 'route',
      key,
      firstSeenRunId: runId,
      lastSeenRunId: runId,
    });
    await db
      .insert(schema.graphNodes)
      .values([node('GET /old', imported), node('GET /first', runs[0]!), node('GET /floor', runs[1]!)]);

    await pruneStaleCanonicalNodes(db as never);
    const active = await db
      .select({ key: schema.graphNodes.key })
      .from(schema.graphNodes)
      .where(and(eq(schema.graphNodes.projectId, projectId), isNull(schema.graphNodes.prunedAt)));
    expect(active.map((n) => n.key)).toEqual(['GET /floor']);
  });
});

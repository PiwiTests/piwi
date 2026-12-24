import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';

/**
 * What the migrations make of the fixes a database already holds: which ones
 * something identified, and whose commit stays. The PostgreSQL ones are read in
 * `failure-verdicts-pg.test.ts`.
 */

const migrationsFolder = fileURLToPath(new URL('../../server/database/migrations', import.meta.url));
let db: TempDb;
let close: () => Promise<void>;

/** Run a data migration again, over the rows the test stored. */
async function migrate(name: string) {
  const file = readdirSync(migrationsFolder).find((entry) => entry.endsWith(`_${name}.sql`))!;
  for (const statement of readFileSync(`${migrationsFolder}/${file}`, 'utf8').split('--> statement-breakpoint')) {
    await db.run(sql.raw(statement));
  }
}

beforeAll(async () => {
  ({ db, close } = await openTempDb());
  await db.insert(schema.projects).values({ id: 1, name: 'shop' });
  const run = { projectId: 1, status: 'passed', startTime: new Date() };
  await db.insert(schema.testRuns).values([1, 2, 3].map((id) => ({ ...run, id })));
  const cluster = (id: number, fixVerification: string | null) => ({
    id,
    projectId: 1,
    fingerprint: `fp-${id}`,
    signature: 'Error',
    errorType: 'unknown',
    firstSeenRunId: 1,
    lastSeenRunId: 1,
    ...(fixVerification ? { fixVerification, fixLandedRunId: 2, fixCommit: 'abc' } : {}),
  });
  await db
    .insert(schema.failureClusters)
    .values([
      cluster(1, null),
      cluster(2, 'diagnosis-verified'),
      cluster(3, 'stopped-failing'),
      cluster(4, 'stopped-failing'),
      cluster(5, 'stopped-failing'),
      cluster(6, 'stopped-failing'),
      cluster(7, 'regressed'),
      cluster(8, 'regressed'),
    ]);
  const attempt = { projectId: 1, kind: 'fix-attempt', subjectType: 'cluster', outcome: 'verified', channel: 'mcp' };
  await db.insert(schema.handbackOutcomes).values([
    { ...attempt, subjectId: 4, runId: 2, dedupeKey: 'verified in the run of the fix' },
    { ...attempt, subjectId: 5, runId: null, dedupeKey: 'its run was deleted' },
    { ...attempt, subjectId: 8, runId: 2, dedupeKey: 'verified, then regressed' },
  ]);
  const edits = { projectId: 1, repositoryUrl: 'https://github.com/acme/shop', branch: 'b', edits: [{ clusterId: 6 }] };
  await db
    .insert(schema.healActions)
    .values({ projectId: 1, dedupeKey: 'heal', status: 'merged', payload: edits as never });
});
afterAll(() => close());

test('a recorded fix keeps its commit only when something identified it', async () => {
  await migrate('unidentified_fix_commits');
  await migrate('fix_identified_backfill');
  await migrate('commits_of_identified_fixes');
  const rows = await db.select().from(schema.failureClusters).orderBy(schema.failureClusters.id);
  expect(rows.map((row) => [row.id, row.fixIdentified, row.fixCommit])).toEqual([
    [1, null, null],
    [2, true, 'abc'],
    [3, false, null],
    [4, true, 'abc'],
    [5, true, 'abc'],
    [6, true, 'abc'],
    [7, false, null],
    [8, true, 'abc'],
  ]);
});

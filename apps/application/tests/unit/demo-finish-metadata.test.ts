import { beforeEach, describe, expect, test, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import type { TestRunFinishPayload } from '#shared/types';
import { migrateToLatest } from './temp-db';

/**
 * The demo's `/finish` settles a run as the server's does (`tests/unit/finalizing-runs.test.ts`): once, keeping what
 * the server recorded in the run's metadata, and leaving a run's metadata as it is when the reporter sends none.
 */

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../app/demo/db.client', () => ({ getDemoDb: async () => state.db }));

const { apiSetupTestRun, apiBeginTestRun, apiFinishTestRun } = await import('../../app/demo/api/reporter');

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  state.db = db;
});

async function beginRun(metadata?: Record<string, unknown>) {
  const run = { projectName: 'demo-finish', instanceId: 'ci-run-5' };
  const { runId, setupToken } = await apiSetupTestRun(run);
  const { streamToken } = await apiBeginTestRun(runId, { setupToken, totalTests: 1, ...run, metadata });
  return { runId, streamToken };
}

const finishBody = (streamToken: string | null, extra: Partial<TestRunFinishPayload> = {}): TestRunFinishPayload => ({
  streamToken,
  status: 'passed',
  duration: 1000,
  totalTests: 1,
  passedTests: 1,
  failedTests: 0,
  skippedTests: 0,
  flakyTests: 0,
  durations: [],
  ...extra,
});

const runRow = async (id: number) => (await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, id)))[0]!;

describe("the demo's /finish", () => {
  test('leaves a run without metadata without any when the reporter sends none', async () => {
    const { runId, streamToken } = await beginRun();
    expect((await runRow(runId)).metadata).toBeNull();

    await apiFinishTestRun(runId, finishBody(streamToken));

    expect(await runRow(runId)).toMatchObject({ status: 'passed', metadata: null, origin: 'local' });
  });

  test('keeps the incident flag and the CI re-run origin the server recorded', async () => {
    const { runId, streamToken } = await beginRun({ ci: { provider: 'Jenkins' } });
    const incident = { reason: 'the environment was down' };
    const rerun = { kind: 'ci-rerun', ref: 'dispatch-7' };
    await db
      .update(schema.testRuns)
      .set({ metadata: { ci: { provider: 'Jenkins' }, incident, piwiOrigin: rerun }, origin: 'ci-rerun' })
      .where(eq(schema.testRuns.id, runId));

    await apiFinishTestRun(
      runId,
      finishBody(streamToken, { metadata: { ci: { provider: 'Jenkins', buildNumber: '9' } } }),
    );

    expect(await runRow(runId)).toMatchObject({
      origin: 'ci-rerun',
      metadata: { ci: { provider: 'Jenkins', buildNumber: '9' }, incident, piwiOrigin: rerun },
    });
  });

  test('settles a run once when two finish it at once', async () => {
    const { runId, streamToken } = await beginRun();

    const results = await Promise.all([
      apiFinishTestRun(runId, finishBody(streamToken, { status: 'passed' })),
      apiFinishTestRun(runId, finishBody(streamToken, { status: 'failed' })),
    ]);

    const { status } = await runRow(runId);
    expect(results.map((result) => result.status)).toEqual([status, status]);
  });
});

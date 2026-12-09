/**
 * The Next step of the demo's failure pages over the generated seed, as the demo router serves them, against the
 * server's on the same seed: the server's routes gather the same signals through `serverNextStepSignalSources`, here
 * with an AI provider, as the demo has one.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Client } from '@libsql/client';
import type { NextStep } from '#shared/next-step';
import type { DrizzleDB } from '#shared/handlers/db';
import { DEMO_CLUSTERS, DEMO_EXECUTIONS } from '#shared/demo/demo-refs.mjs';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set.
delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('~~/app/demo/db.client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getDemoDb: async () => state.db,
}));

const { handleDemoRequest } = await import('~~/app/demo/api/router');
const { getTestRunCase } = await import('#shared/handlers/test-cases');
const { getFailureCluster } = await import('#shared/handlers/failure-clusters');
const { clusterNextStepSignals, executionNextStepSignals } = await import('#shared/handlers/next-step-signals');
const { ciDispatchAvailability } = await import('~~/server/utils/ci-rerun');

/** The demo's administrator persona. */
const AVERY = 1;

const rootDir = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
let tmpDir: string;
let client: Client;
let db: DrizzleDB;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'piwi-demo-next-step-'));
  execFileSync('node', ['scripts/generate-demo-seed.mjs'], {
    cwd: rootDir,
    stdio: 'ignore',
    env: { ...process.env, PIWI_DEMO_SEED_OUTPUT_DIR: tmpDir },
  });
  const { createClient } = await import('@libsql/client');
  const { drizzle } = await import('drizzle-orm/libsql');
  const schema = await import('~~/server/database/schema.sqlite');
  client = createClient({ url: `file:${join(tmpDir, 'demo.db')}` });
  await client.executeMultiple(readFileSync(join(tmpDir, 'seed.sql'), 'utf8'));
  db = drizzle(client, { schema }) as unknown as DrizzleDB;
  state.db = db;
}, 120_000);

afterAll(() => {
  client?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

/** The server's answers for the administrator on `projectId`, with an AI provider configured. */
function serverSources(projectId: number) {
  return {
    aiConfigured: async () => true,
    mayDispatch: true,
    ciAvailable: async (source: Parameters<typeof ciDispatchAvailability>[2]) =>
      (await ciDispatchAvailability(db as never, projectId, source, AVERY))?.available ?? false,
  };
}

async function ids(sql: string): Promise<number[]> {
  return (await client.execute(sql)).rows.map((row) => Number(row.id));
}

type Page = { nextStep: NextStep | null };

async function demoExecution(id: number): Promise<Page> {
  return (await handleDemoRequest(`/api/test-run-cases/${id}`, 'GET', undefined, undefined, AVERY)) as Page;
}

async function serverExecution(id: number): Promise<Page> {
  const [row] = (
    await client.execute({
      sql: 'SELECT r.project_id AS projectId FROM test_runs_cases c JOIN test_runs r ON r.id = c.test_run_id WHERE c.id = ?',
      args: [id],
    })
  ).rows;
  const signals = await executionNextStepSignals(db, id, serverSources(Number(row!.projectId)));
  return (await getTestRunCase(db, id, null, signals)) as Page;
}

async function serverCluster(id: number): Promise<Page> {
  const [row] = (
    await client.execute({ sql: 'SELECT project_id AS projectId FROM failure_clusters WHERE id = ?', args: [id] })
  ).rows;
  return (await getFailureCluster(
    db,
    id,
    await clusterNextStepSignals(db, id, serverSources(Number(row!.projectId))),
  )) as Page;
}

describe("the demo's Next step", () => {
  test('a crash or a navigation failure proposes Re-run in CI, as the server does', async () => {
    const crashOrNavigation = [DEMO_CLUSTERS['mobile-webkit-crash'], DEMO_CLUSTERS['mobile-goto-timeout']];
    const executions = await ids(
      `SELECT id FROM test_runs_cases WHERE failure_cluster_id IN (${crashOrNavigation.join(', ')}) AND status IN ('failed', 'timedOut') ORDER BY id`,
    );
    expect(executions.length).toBeGreaterThan(0);
    const kinds = new Set<string | undefined>();
    for (const id of executions) {
      const shown = (await demoExecution(id)).nextStep;
      expect(shown, `execution #${id}`).toEqual((await serverExecution(id)).nextStep);
      kinds.add(shown?.kind);
    }
    expect(kinds).toContain('rerun-in-ci');
    // The keyboard failure is one of the WebKit crash's.
    expect((await demoExecution(DEMO_EXECUTIONS.mobileKeyboard)).nextStep?.kind).toBe('rerun-in-ci');
  }, 120_000);

  test('every failure page shows the Next the server shows on the same seed', async () => {
    const mismatches: string[] = [];
    for (const id of await ids('SELECT id FROM failure_clusters ORDER BY id')) {
      const shown = (await handleDemoRequest(
        `/api/failure-clusters/${id}`,
        'GET',
        undefined,
        undefined,
        AVERY,
      )) as Page;
      const expected = await serverCluster(id);
      if (shown.nextStep?.kind !== expected.nextStep?.kind) {
        mismatches.push(`cluster #${id}: demo ${shown.nextStep?.kind}, server ${expected.nextStep?.kind}`);
      }
    }
    const executions = await ids(
      `SELECT id FROM test_runs_cases WHERE status IN ('failed', 'timedOut', 'timedout') ORDER BY id`,
    );
    for (const id of executions) {
      const shown = await demoExecution(id);
      const expected = await serverExecution(id);
      if (shown.nextStep?.kind !== expected.nextStep?.kind) {
        mismatches.push(`execution #${id}: demo ${shown.nextStep?.kind}, server ${expected.nextStep?.kind}`);
      }
    }
    expect(mismatches).toEqual([]);
  }, 180_000);
});

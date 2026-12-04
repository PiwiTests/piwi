/**
 * The features E2E Checkout shows over the generated seed, the project the guided tour opens: its test functions,
 * its pass reuse forecast and the coverage it rests on, each read through the demo router as the dashboard reads it.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set.
delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('~~/app/demo/db.client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getDemoDb: async () => state.db,
}));

const { handleDemoRequest } = await import('~~/app/demo/api/router');

const CHECKOUT = 1;
const rootDir = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
let tmpDir: string;
let closeDb: () => void;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'piwi-demo-feature-coverage-'));
  execFileSync('node', ['scripts/generate-demo-seed.mjs'], {
    cwd: rootDir,
    stdio: 'ignore',
    env: { ...process.env, PIWI_DEMO_SEED_OUTPUT_DIR: tmpDir },
  });
  const { createClient } = await import('@libsql/client');
  const { drizzle } = await import('drizzle-orm/libsql');
  const schema = await import('~~/server/database/schema.sqlite');
  const client = createClient({ url: ':memory:' });
  await client.executeMultiple(readFileSync(join(tmpDir, 'seed.sql'), 'utf8'));
  state.db = drizzle(client, { schema });
  closeDb = () => client.close();
}, 120_000);

afterAll(() => {
  closeDb?.();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

const get = (path: string, query?: string) => handleDemoRequest(path, 'GET', undefined, query, 1);

interface Forecast {
  total: { comparable: number; reusable: number; flaky: number };
  tests: Array<{ title: string; flaky: number; failed: number }>;
}

describe('E2E Checkout', () => {
  test('lists a test function', async () => {
    const { items } = (await get(`/api/projects/${CHECKOUT}/test-functions`)) as { items: unknown[] };
    expect(items.length).toBeGreaterThan(0);
  });

  test('forecasts pass reuse from the coverage its executions recorded', async () => {
    const forecast = (await get(`/api/projects/${CHECKOUT}/selections/reuse-forecast`)) as Forecast;
    expect(forecast.total.comparable).toBeGreaterThan(0);
    expect(forecast.total.reusable).toBeGreaterThan(0);
    // The discount test flakes on code that ran unchanged since a pass: its data or its environment caused it.
    expect(forecast.tests.find((t) => t.title === 'should apply discount code')?.flaky).toBeGreaterThan(0);
    // The Pay button timeouts since #412 fail on the Pay button it changed: no pass ran that version, so none is reused.
    expect(forecast.tests.find((t) => t.title === 'should complete checkout with credit card')).toBeUndefined();
    // The cart test's new failure is on code a pass ran unchanged: reusing that pass would have missed it.
    expect(forecast.tests.find((t) => t.title === 'should add item to cart')?.failed).toBeGreaterThan(0);
  });

  test('records each file at the version its run’s commit holds', async () => {
    const client = (state.db as { $client: { execute: (sql: string) => Promise<{ rows: unknown[] }> } }).$client;
    const { rows } = await client.execute(`
      select r.commit_sha as commit_sha, cf.blob as blob
      from test_runs_cases trc
      join test_runs r on r.id = trc.test_run_id
      join case_payloads cp on cp.id = trc.coverage_payload_id, json_each(cp.content) j
      join coverage_fragments cf on cf.id = j.value
      where r.project_id = ${CHECKOUT} and cf.path = 'src/components/CheckoutForm.vue'
      group by 1, 2`);
    const blobs = new Map<string, Set<string>>();
    for (const row of rows as Array<{ commit_sha: string; blob: string }>) {
      blobs.set(row.commit_sha, (blobs.get(row.commit_sha) ?? new Set()).add(row.blob));
    }
    for (const [commit, versions] of blobs) expect(versions.size, commit).toBe(1);
    const at = (short: string) => [...blobs].find(([sha]) => sha.startsWith(short))?.[1];
    // a1b2c3d changed the form, which 0f1e2d3 kept; ee12ab3, before it, holds the older version.
    expect(at('a1b2c3d')).toEqual(at('0f1e2d3'));
    expect(at('a1b2c3d')).not.toEqual(at('ee12ab3'));
  });
});

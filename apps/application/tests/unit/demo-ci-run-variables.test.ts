import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Client } from '@libsql/client';
import type { DrizzleDB } from '#shared/handlers/db';
import { getFlakeProfile } from '#shared/handlers/flake-profile';
import { readCiRunVariables } from '#shared/handlers/run-variables';
import { DEMO_TESTS } from '#shared/demo/demo-refs.mjs';

/**
 * The demo's runs on a laptop, over a freshly generated seed: the mobile project's pull-to-refresh test failed only
 * on CI's runner in UTC and passed 25 times on the developer's laptop in Paris, so its Flakiness tab lists the
 * runner's time zone as a suspect and offers CI's `TZ` as a run variable; a run whose time zone an environment's run
 * variables set says so; and a requested run in Paris offers CI's `TZ` in its Changes tab.
 */

const rootDir = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
let outDir: string;
let client: Client;
let db: DrizzleDB;
let now: Date;

beforeAll(async () => {
  delete process.env.PIWI_DATABASE_URL;
  const { createClient } = await import('@libsql/client');
  const { drizzle } = await import('drizzle-orm/libsql');
  const schema = await import('~~/server/database/schema.sqlite');
  outDir = mkdtempSync(join(tmpdir(), 'piwi-demo-ci-run-variables-'));
  execFileSync('node', ['scripts/generate-demo-seed.mjs'], {
    cwd: rootDir,
    stdio: 'ignore',
    env: { ...process.env, PIWI_DEMO_SEED_OUTPUT_DIR: outDir },
  });
  client = createClient({ url: `file:${join(outDir, 'piwi.db')}` });
  await client.executeMultiple(readFileSync(join(outDir, 'seed.sql'), 'utf8'));
  db = drizzle(client, { schema }) as unknown as DrizzleDB;
  const newest = await client.execute('SELECT MAX(start_time) AS at FROM test_runs');
  now = new Date(Number(newest.rows[0]!.at) * 1000 + 60 * 60 * 1000);
}, 120_000);

afterAll(() => {
  client?.close();
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

test('the pull-to-refresh test’s failures share CI’s time zone and its passes the laptop’s', async () => {
  const profile = await getFlakeProfile(db, DEMO_TESTS.pullToRefresh, { now });
  const suspect = profile?.suspects.find((s) => s.id === 'environment:runnerTimeZone:UTC');
  expect(suspect, JSON.stringify(profile?.suspects.map((s) => s.id))).toBeDefined();
  expect(suspect!.counts.failuresWith).toBe(suspect!.counts.failures);
});

test('the mobile project is offered CI’s time zone as a run variable', async () => {
  const answer = await readCiRunVariables(db, 4);
  expect(answer?.offers.find((offer) => offer.name === 'TZ')).toMatchObject({ value: 'UTC', current: null });
});

test('a laptop run whose time zone the run variables set names TZ in its runner snapshot', async () => {
  const { rows } = await client.execute(
    `SELECT r.project_id, s.snapshot FROM test_runs r JOIN test_run_environment_snapshots s ON s.run_id = r.id
     WHERE s.kind = 'runner' AND json_extract(s.snapshot, '$.runVariableNames') IS NOT NULL`,
  );
  expect(rows).toHaveLength(1);
  const runner = JSON.parse(String(rows[0]!.snapshot)) as { timeZone: string; runVariableNames: string[] };
  expect(runner).toMatchObject({ timeZone: 'UTC', runVariableNames: ['TZ'] });
  expect(Number(rows[0]!.project_id)).toBe(3);
});

test('the administrator’s requested run ran in another time zone than CI', async () => {
  const { rows } = await client.execute(
    `SELECT r.project_id, r.requester_id, s.snapshot FROM test_runs r
     JOIN test_run_environment_snapshots s ON s.run_id = r.id AND s.kind = 'runner' WHERE r.origin = 'request'`,
  );
  expect(rows).toHaveLength(1);
  expect(Number(rows[0]!.requester_id)).toBe(1);
  expect(JSON.parse(String(rows[0]!.snapshot)).timeZone).toBe('Europe/Paris');
  const answer = await readCiRunVariables(db, Number(rows[0]!.project_id));
  expect(answer?.offers.find((offer) => offer.name === 'TZ')?.value).toBe('UTC');
});

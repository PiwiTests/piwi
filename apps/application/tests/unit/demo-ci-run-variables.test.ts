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
 * The demo's story of a test that fails on CI and passes on a laptop, over a freshly generated seed: the mobile
 * project's pull-to-refresh test failed only on CI's runner in UTC and passed 25 times on the developer's laptop in
 * Paris, so its Flakiness tab lists the runner's time zone as a suspect and offers CI's `TZ` as a run variable.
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

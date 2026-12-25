/**
 * What the server records beside each fix it verifies, held against the demo seed: the incidental-catch gap
 * `recordIncidentalCatch` raises from a fix's range, read with the seed's tests and Test Map.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Client } from '@libsql/client';
import type { DbClient } from '../../server/database';
import { SCM_REPOS } from '#shared/demo/failure-stories.mjs';
import { samePath } from '#shared/incidental-catch-rule';
import { parseUnifiedDiff, stripAbPrefix } from '#shared/patch';

const rootDir = fileURLToPath(new URL('../..', import.meta.url));
let outDir: string | undefined;
let client: Client;
let db: DbClient;

beforeAll(async () => {
  const { createClient } = await import('@libsql/client');
  const { drizzle } = await import('drizzle-orm/libsql');
  const schema = await import('~~/server/database/schema.sqlite');
  // A seed of its own: the tracked one is not committed, and other seed tests regenerate it concurrently.
  outDir = mkdtempSync(join(tmpdir(), 'piwi-demo-fix-records-'));
  execFileSync('node', ['scripts/generate-demo-seed.mjs'], {
    cwd: rootDir,
    stdio: 'ignore',
    env: { ...process.env, PIWI_DEMO_SEED_OUTPUT_DIR: outDir },
  });
  client = createClient({ url: ':memory:' });
  await client.executeMultiple(readFileSync(join(outDir, 'seed.sql'), 'utf8'));
  db = drizzle(client, { schema }) as unknown as DbClient;
}, 120_000);

afterAll(() => {
  client?.close();
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

const rows = async (sql: string, args: (string | number)[] = []) => (await client.execute({ sql, args })).rows;

test('every recorded fix raises the incidental-catch gap the seed holds, and no other', async () => {
  const { recordIncidentalCatch } = await import('~~/server/utils/incidental-catch');
  const { isFlakyCluster } = await import('~~/server/utils/cluster-flakiness');
  const seeded = await rows(
    "SELECT failure_cluster_id, test_run_id, title, evidence FROM scenario_gaps WHERE detector = 'incidental-catch'",
  );
  await client.execute("DELETE FROM scenario_gaps WHERE detector = 'incidental-catch'");
  // A flaky failure that stopped with no fix identified has no fixing change to read.
  const fixes: Awaited<ReturnType<typeof rows>> = [];
  for (const cluster of await rows(
    'SELECT id, fix_landed_run_id, fix_identified FROM failure_clusters WHERE fix_landed_run_id IS NOT NULL',
  )) {
    if (cluster.fix_identified || !(await isFlakyCluster(db, Number(cluster.id)))) fixes.push(cluster);
  }
  expect(fixes.length).toBeGreaterThan(0);
  const checks = new Map<string, { clusterId: number; runId: number }>();
  for (const row of [
    ...seeded.map((g) => [g.failure_cluster_id, g.test_run_id]),
    ...fixes.map((c) => [c.id, c.fix_landed_run_id]),
  ]) {
    checks.set(`${row[0]}|${row[1]}`, { clusterId: Number(row[0]), runId: Number(row[1]) });
  }
  expect(checks.size).toBeGreaterThan(0);

  for (const { clusterId, runId } of checks.values()) {
    const [cluster] = await rows('SELECT project_id FROM failure_clusters WHERE id = ?', [clusterId]);
    const projectId = Number(cluster!.project_id);
    const [fixRun] = await rows('SELECT start_time, metadata FROM test_runs WHERE id = ?', [runId]);
    // The cluster's last failure before the fix, from a run that moves its runs.
    const [lastFailure] = await rows(
      `SELECT r.metadata FROM test_runs_cases e JOIN test_runs r ON r.id = e.test_run_id
        WHERE e.failure_cluster_id = ? AND e.status IN ('failed', 'timedOut', 'timedout') AND r.origin != 'editor'
          AND r.start_time < ? ORDER BY r.start_time DESC, r.id DESC LIMIT 1`,
      [clusterId, Number(fixRun!.start_time)],
    );
    const commitOf = (metadata: unknown) => JSON.parse(String(metadata)).scm?.commit as string;
    const commits = SCM_REPOS[projectId as keyof typeof SCM_REPOS]!.commits;
    const from = commits.findIndex((c) => c.sha === commitOf(lastFailure!.metadata));
    const to = commits.findIndex((c) => c.sha === commitOf(fixRun!.metadata));
    const changedFiles = [...new Set(commits.slice(to, from).flatMap((c) => c.files.map((f) => f.filename)))];
    const [diagnosis] = await rows(
      "SELECT json_extract(details, '$.suggestedFix.patch') AS patch FROM failure_diagnoses WHERE cluster_id = ? AND scope = 'cluster'",
      [clusterId],
    );
    const patchFiles = parseUnifiedDiff(String(diagnosis?.patch ?? '')).files.map(
      (f) => stripAbPrefix(f.newPath) ?? '',
    );
    const verified = changedFiles.some((file) => patchFiles.some((p) => p && samePath(file, p)));
    const caseIds = (
      await rows(
        `SELECT DISTINCT e.test_case_id FROM test_runs_cases e JOIN test_runs r ON r.id = e.test_run_id
          WHERE e.failure_cluster_id = ? AND r.start_time <= ?`,
        [clusterId, Number(fixRun!.start_time)],
      )
    ).map((row) => Number(row.test_case_id));

    const raised = await recordIncidentalCatch(db, {
      projectId,
      runId,
      clusterId,
      caseIds,
      diagnosedFiles: verified ? patchFiles : [],
      changedFiles,
    });
    const expected = seeded.some((g) => Number(g.failure_cluster_id) === clusterId && Number(g.test_run_id) === runId);
    expect(raised, `cluster ${clusterId}, fix in run ${runId}`).toBe(expected);
  }

  // The gaps the server wrote say what the seed's say.
  const written = await rows(
    "SELECT failure_cluster_id, title, evidence FROM scenario_gaps WHERE detector = 'incidental-catch' ORDER BY failure_cluster_id",
  );
  const shape = (g: Record<string, unknown>) => [g.failure_cluster_id, g.title, JSON.parse(String(g.evidence))];
  expect(written.map(shape)).toEqual(
    [...seeded].sort((a, b) => Number(a.failure_cluster_id) - Number(b.failure_cluster_id)).map(shape),
  );
});

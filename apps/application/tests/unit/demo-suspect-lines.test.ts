import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { Client } from '@libsql/client';
import type { DrizzleDB } from '#shared/handlers/db';
import { createHash } from 'node:crypto';
import { canonicalCoverageFile, decodeFunctionRanges, decodeLineRanges } from '@piwitests/core/coverage';
import { FAILURE_STORIES, SCM_REPOS, sourceText, storyCoverageFiles } from '#shared/demo/failure-stories.mjs';
import { DEMO_EXAMPLES } from '#shared/demo/demo-examples.mjs';
import { DEMO_CLUSTERS } from '#shared/demo/demo-refs.mjs';
import { applyFilePatch } from '#shared/patch';
import * as scene from '../../scripts/lib/suspect-lines-scene.mjs';
import * as coverageScene from '../../scripts/lib/coverage-scene.mjs';

/**
 * The demo's suspect lines over a freshly generated seed: the stories that
 * carry coverage give their cluster and its failing executions suspect lines,
 * joined with the canned changes the cluster's What changed card shows, and
 * every other cluster answers that its tests recorded no coverage. The modal
 * story's browser coverage names files, the users story's server coverage
 * names lines, against the version of the file the canned history ends on.
 */

// The context's trace and DOM views read the in-browser database, which a test has none of.
vi.mock('~~/app/demo/api/dom-snapshot', () => ({ apiGetDemoDomSnapshot: async () => ({ status: 'none' }) }));
vi.mock('~~/app/demo/api/trace-insights', () => ({
  apiGetDemoTraceStacks: async () => ({ available: false }),
  apiGetDemoTraceNetwork: async () => ({ available: false, requests: [] }),
  apiGetDemoTraceNetworkBody: async () => null,
}));

/** The id Git gives a file of this content. */
const gitBlob = (text: string) =>
  createHash('sha1')
    .update(`blob ${Buffer.byteLength(text)}\0`)
    .update(text)
    .digest('hex');

const rootDir = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
let outDir: string;
let client: Client;
let db: DrizzleDB;

beforeAll(async () => {
  delete process.env.PIWI_DATABASE_URL;
  const { createClient } = await import('@libsql/client');
  const { drizzle } = await import('drizzle-orm/libsql');
  const schema = await import('~~/server/database/schema.sqlite');
  outDir = mkdtempSync(join(tmpdir(), 'piwi-demo-suspect-lines-'));
  execFileSync('node', ['scripts/generate-demo-seed.mjs'], {
    cwd: rootDir,
    stdio: 'ignore',
    env: { ...process.env, PIWI_DEMO_SEED_OUTPUT_DIR: outDir },
  });
  client = createClient({ url: `file:${join(outDir, 'piwi.db')}` });
  await client.executeMultiple(readFileSync(join(outDir, 'seed.sql'), 'utf8'));
  db = drizzle(client, { schema }) as unknown as DrizzleDB;
}, 120_000);

afterAll(() => {
  client?.close();
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

const covered = FAILURE_STORIES.filter((s) => s.coverage);

describe('demo suspect lines', () => {
  test('at least one story carries coverage', () => {
    expect(covered.length).toBeGreaterThan(0);
  });

  test("a covered story's cluster has the changed hunks its failing tests reached, ranked", async () => {
    const { demoClusterSuspectLines } = await import('~~/app/demo/api/suspect-lines');
    const { getDemoChangesBetween } = await import('~~/app/demo/demo-scm');
    for (const story of covered) {
      const answer = await demoClusterSuspectLines(db, story.clusterId);
      expect(answer.available, story.key).toBe(true);
      // The range from the last green run to the failing one brings the story's suspect commit.
      const commits = getDemoChangesBetween(story.projectId, answer.range!.from, answer.range!.to)!.commits;
      expect(
        commits.map((c) => c.sha),
        story.key,
      ).toContain(story.suspectSha);
      expect(answer.suspects.length, story.key).toBeGreaterThan(0);
      // The story's own app files are what its failing tests ran.
      expect(story.appFiles).toContain(answer.suspects[0]!.path);
      // Each of its failing tests, in each Playwright project the run failed it in.
      const failing = (
        await client.execute(
          `SELECT count(*) AS n FROM test_runs_cases WHERE failure_cluster_id = ${story.clusterId} AND test_run_id = ${answer.runId} AND status = 'failed'`,
        )
      ).rows[0]!.n;
      expect(answer.summary.failingWithCoverage, story.key).toBe(Number(failing));
    }
  });

  test('a demo example that names a suspect opens a cluster whose suspect lines start with it', async () => {
    const { demoClusterSuspectLines } = await import('~~/app/demo/api/suspect-lines');
    const examples = DEMO_EXAMPLES.filter((e) => e.expect.suspects);
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) {
      const answer = await demoClusterSuspectLines(db, example.expect.cluster!.id);
      expect(answer.suspects[0]?.path, example.id).toBe(example.expect.suspects!.path);
      if (example.expect.suspects!.granularity) {
        expect(answer.suspects[0]?.granularity, example.id).toBe(example.expect.suspects!.granularity);
      }
    }
  });

  test('the users story: the ASP.NET Core API’s users endpoints are the one suspect, at the lines the failing test ran', async () => {
    const { demoClusterSuspectLines } = await import('~~/app/demo/api/suspect-lines');
    const answer = await demoClusterSuspectLines(db, 10);
    // ListUsers' three paging statements: the failing test and the two passing
    // users tests ran them in each of the run's three projects, so the score is
    // 3 / sqrt(3 × 9).
    expect(answer.suspects).toEqual([
      {
        path: 'api/Users/UsersEndpoints.cs',
        runtime: 'server',
        hunk: [40, 42],
        lines: [[40, 42]],
        granularity: 'lines',
        failing: 3,
        passing: 6,
        score: 0.577,
      },
    ]);
    // The range is the pagination commit alone, whose constant and parameters
    // are not statements. The run's two settings tests recorded coverage too,
    // of other files, in each project.
    expect(answer.summary).toEqual({
      changedFiles: 1,
      changedLines: 7,
      hunks: 3,
      executedHunks: 1,
      executedLines: 3,
      failingWithCoverage: 3,
      passingWithCoverage: 12,
    });
    expect(answer.unreadFiles).toBeUndefined();
  });

  test('server coverage names the blob of the version the canned history ends on', () => {
    const story = FAILURE_STORIES.find((s) => s.key === 'users-table-page-size')!;
    const servers = story.failingCases
      .flatMap((fc) => storyCoverageFiles(story, fc.frames.at(-1)!.file, fc.title))
      .filter((entry) => typeof entry !== 'string');
    expect(servers.length).toBeGreaterThan(0);
    for (const file of servers) {
      const text = sourceText(file.path);
      const blob = gitBlob(text);
      expect(file.blob, file.path).toBe(blob);
      // The change that broke the file names the same blob, the fix that landed after it the one it makes.
      const fixed = applyFilePatch(text, story.diagnosis!.fix!.patch)!;
      const changes = SCM_REPOS[story.projectId]!.commits.flatMap((c) => c.files).filter(
        (f) => f.filename === file.path,
      );
      if (changes.length > 0)
        expect(
          changes.map((f) => f.blob),
          file.path,
        ).toEqual([gitBlob(fixed), blob]);
    }
    for (const file of story.runCoverage ?? []) {
      expect(file.blob, file.path).toBe(gitBlob(sourceText(file.path)));
    }
  });

  test('every seeded coverage fragment is stored under the hash the ingest gives it', async () => {
    const rows = (
      await client.execute(
        'SELECT hash, runtime, path, blob, functions, lines, executable, all_functions FROM coverage_fragments',
      )
    ).rows;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const canonical = canonicalCoverageFile({
        path: String(row.path),
        runtime: String(row.runtime),
        ...(row.blob ? { blob: String(row.blob) } : {}),
        functions: decodeFunctionRanges(row.functions as string | null),
        lines: decodeLineRanges(row.lines as string | null),
        executable: decodeLineRanges(row.executable as string | null),
        allFunctions: decodeFunctionRanges(row.all_functions as string | null),
      });
      expect(row.hash, String(row.path)).toBe(createHash('sha256').update(canonical).digest('hex'));
    }
  });

  test('a stored diagnosis that cites the suspect lines quotes what the demo answers', async () => {
    const { demoClusterSuspectLines } = await import('~~/app/demo/api/suspect-lines');
    const rows = (await client.execute('SELECT cluster_id, details FROM failure_diagnoses')).rows;
    const citing = rows.filter((row) => String(row.details).includes('[suspectLines]'));
    expect(citing.length).toBeGreaterThan(0);
    for (const row of citing) {
      const { summary, suspects } = await demoClusterSuspectLines(db, Number(row.cluster_id));
      const details = String(row.details);
      expect(details, `cluster ${row.cluster_id}`).toContain(
        `${summary.executedLines} of the ${summary.changedLines} changed lines`,
      );
      const top = suspects[0]!;
      const lines = top.lines.map(([start, end]) => (start === end ? `${start}` : `${start} to ${end}`)).join(', ');
      expect(details, `cluster ${row.cluster_id}`).toContain(`${top.path.split('/').pop()} ${lines}`);
    }
  });

  test("the users cluster's fix plan lists its suspect lines", async () => {
    const { demoClusterSuspectLines } = await import('~~/app/demo/api/suspect-lines');
    const { buildFixPlan } = await import('~~/server/utils/fix-plan');
    const { fixPlanSuspectLines } = await import('#shared/suspect-lines');
    const { fixPlanToMarkdown } = await import('#shared/fix-plan-markdown');
    const built = await buildFixPlan(db, 10);
    const plan = { ...built!, suspectLines: fixPlanSuspectLines(await demoClusterSuspectLines(db, 10)) };
    expect(fixPlanToMarkdown(plan)).toContain(
      '- `api/Users/UsersEndpoints.cs` 40-42 (server): executed lines, 3 failing tests, 6 passing tests, score 0.58',
    );
  });

  test('the modal story: the controller is the one suspect, reached only by the failing tests', async () => {
    const { demoClusterSuspectLines } = await import('~~/app/demo/api/suspect-lines');
    const answer = await demoClusterSuspectLines(db, 5);
    expect(answer.suspects).toEqual([
      {
        path: 'src/components/modal-controller.ts',
        runtime: 'browser',
        hunk: [4, 5],
        lines: [[4, 5]],
        granularity: 'files',
        failing: 2,
        passing: 0,
        score: 1,
      },
    ]);
    expect(answer.summary).toMatchObject({ changedFiles: 2, hunks: 2, executedHunks: 1 });
  });

  test('every failing execution of the covered run answers the same suspect for itself', async () => {
    const { demoExecutionSuspectLines, demoClusterSuspectLines } = await import('~~/app/demo/api/suspect-lines');
    for (const story of covered) {
      const cluster = await demoClusterSuspectLines(db, story.clusterId);
      const rows = (
        await client.execute(
          `SELECT id FROM test_runs_cases WHERE failure_cluster_id = ${story.clusterId} AND test_run_id = ${cluster.runId} AND status = 'failed'`,
        )
      ).rows;
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const answer = await demoExecutionSuspectLines(db, Number(row.id));
        expect(answer?.available).toBe(true);
        expect(answer?.suspects[0]?.path).toBe(cluster.suspects[0]?.path);
        expect(answer?.summary.failingWithCoverage).toBe(1);
      }
    }
  });

  test("the cluster's context lists them, and puts their files first when it diffs the range they were read on", async () => {
    const { getClusterContext } = await import('~~/app/demo/api/diagnosis-context');
    const { demoClusterSuspectLines } = await import('~~/app/demo/api/suspect-lines');
    const sameDiff: string[] = [];
    for (const story of covered) {
      const answer = await demoClusterSuspectLines(db, story.clusterId);
      const context = await getClusterContext(db, story.clusterId);
      const section = context.sections.find((s) => s.id === 'suspectLines');
      expect(section?.markdown).toContain(`\`${answer.suspects[0]!.path}\``);
      expect('suspectLines' in context.coverage ? context.coverage.suspectLines : undefined).toMatchObject({
        suspects: answer.suspects.length,
      });
      // The context diffs the first-seen run's range, as the server's does.
      if (answer.range!.to.startsWith(context.coverage.scm!.range!.to)) {
        sameDiff.push(story.key);
        expect(context.scmChanges?.files[0]?.filename, story.key).toBe(answer.suspects[0]!.path);
      } else {
        expect(section?.markdown, story.key).toContain('of another range than these lines');
      }
    }
    expect(sameDiff.length).toBeGreaterThan(0);
  });

  test('the screenshot scenes serve what the demo answers', async () => {
    const { demoClusterSuspectLines, demoExecutionSuspectLines } = await import('~~/app/demo/api/suspect-lines');
    const { getClusterContext } = await import('~~/app/demo/api/diagnosis-context');
    expect(await demoClusterSuspectLines(db, scene.SUSPECT_SCENE_CLUSTER.id)).toEqual(
      scene.SUSPECT_SCENE_CLUSTER.answer,
    );
    expect(await demoExecutionSuspectLines(db, scene.SUSPECT_SCENE_EXECUTION.id)).toEqual(
      scene.SUSPECT_SCENE_EXECUTION.answer,
    );
    // The modal story's cluster, and the button story's, which the coverage hint's scene opens.
    for (const id of [scene.SUSPECT_SCENE_CLUSTER.id, DEMO_CLUSTERS['button-strict-mode']]) {
      const context = await getClusterContext(db, id);
      const shown = scene.withSceneChanges({ coverage: { scm: null } }, id);
      expect(shown.scmChanges, `cluster ${id}`).toEqual(context.scmChanges);
      expect(shown.coverage.scm.range, `cluster ${id}`).toEqual(context.coverage.scm?.range);
    }
  });

  test('the Coverage section scenes serve what the demo answers', async () => {
    const { demoExecutionSuspectLines } = await import('~~/app/demo/api/suspect-lines');
    const { getDemoSourceAtBlob } = await import('~~/app/demo/demo-scm');
    expect(await demoExecutionSuspectLines(db, coverageScene.COVERAGE_SCENE_EXECUTION)).toEqual(
      coverageScene.COVERAGE_SCENE_SUSPECT_LINES,
    );
    const rows = (
      await client.execute(
        `SELECT path, blob FROM run_coverage WHERE run_id = (SELECT test_run_id FROM test_runs_cases WHERE id = ${coverageScene.COVERAGE_SCENE_EXECUTION})`,
      )
    ).rows;
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      const [path, blob] = [String(row.path), String(row.blob)];
      expect(coverageScene.coverageSceneSource(path, blob), path).toEqual(
        await getDemoSourceAtBlob(coverageScene.COVERAGE_SCENE_PROJECT, path, blob),
      );
    }
  });

  test('a cluster whose tests recorded no coverage answers so', async () => {
    const { demoClusterSuspectLines } = await import('~~/app/demo/api/suspect-lines');
    const covered = new Set(
      (
        await client.execute(
          'SELECT DISTINCT failure_cluster_id AS id FROM test_runs_cases WHERE coverage_payload_id IS NOT NULL',
        )
      ).rows.map((row) => Number(row.id)),
    );
    const uncovered = FAILURE_STORIES.filter((s) => !s.coverage && !covered.has(s.clusterId));
    expect(uncovered.length).toBeGreaterThan(0);
    for (const story of uncovered) {
      const answer = await demoClusterSuspectLines(db, story.clusterId);
      expect(answer, story.key).toMatchObject({ available: false, reason: 'no-coverage' });
    }
  });
});

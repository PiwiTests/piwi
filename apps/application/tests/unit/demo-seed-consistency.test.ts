import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeErrorFingerprint } from '#shared/error-fingerprint';
import { extractErrorLocation, resolveHealingForCase } from '~~/server/utils/locator-healing';
import { embeddingModelTag } from '~~/server/utils/cluster-similarity';
import { validatePatch } from '#shared/patch';
import { allDemoSourceFiles } from '~~/app/demo/demo-scm';
import {
  DEMO_PROJECTS,
  DEMO_TEAMS,
  FAILURE_STORIES,
  SCM_REPOS,
  SOURCE_FILES,
  SIMULATOR_ERRORS,
  storyCoverageFiles,
  storyForCase,
} from '#shared/demo/failure-stories.mjs';
import { parseAriaCandidates } from '#shared/locator-fingerprint';
import { parsePlaywrightError } from '#shared/error-parse';
import { extractStepLocatorUse, renderLocatorChain, tryParseLocatorChain } from '#shared/locator-chain';
import { computeDemoFingerprint } from '#shared/demo/demo-fingerprint.mjs';
import { firstRetryPassAfter, markingExperiments } from '#shared/handlers/flake-verified';
import { flakeLabTestState } from '#shared/flake-lab';
import { DEMO_EXAMPLES, type DemoExampleExpect } from '#shared/demo/demo-examples.mjs';
import {
  TEST_CLIPS,
  projectOrigin,
  testModelPages,
  testModelRequests,
  testModelStepIndex,
  testModelSteps,
} from '#shared/demo/demo-test-models.mjs';
import { WEB_DASHBOARD_PROJECT_ID, webDashboardRequests } from '#shared/demo/demo-test-map.mjs';
import { resourceFingerprint } from '#shared/resource-fingerprint.mjs';
import type { WireResourceFinding } from '#shared/types';
import { GATEWAY_STATUSES, classifyRunHealth } from '#shared/handlers/run-health';
import { isEligibleRun } from '#shared/run-eligibility';
import { matchCiDispatch, type CiDispatchState } from '#shared/ci-dispatches';
import { pickCiAction, resolveCiActionsSettings, type CiActionKind } from '#shared/ci-actions';
import { ciServerTargetOf } from '#shared/ci-targets';
import { ciServerTemplateValues } from '#shared/handlers/ci-rerun-target';
import { buildRetryArgs } from '#shared/retry-command';
import type { CiRerunProvider } from '#shared/ci-rerun';
import { runBaseUrls } from '#shared/graph';
import { durationStats } from '#shared/utils/stats';
import { TOUR_PROFILES } from '~/utils/demo-tour/profiles';
import { GUIDE_ANCHORS } from '#shared/guide-anchors/index.mjs';
import demoAccess from '~~/app/demo/demo-users.json';
import { DEMO_BROWSER_VERSIONS, DEMO_PIWI_VERSION, DEMO_PLAYWRIGHT_VERSION } from '#shared/demo/demo-versions.mjs';
import { DEMO_BUG_REPORTS, DEMO_CLUSTERS, DEMO_EXECUTIONS, DEMO_RUNS, DEMO_TESTS } from '#shared/demo/demo-refs.mjs';
import { overlappingTagKeys, validateTagKeyPattern } from '#shared/integrations/tag-keys';
import {
  DEMO_TEST_MANAGEMENT_CASES,
  DEMO_TEST_MANAGEMENT_CONNECTION_ID,
  DEMO_TEST_MANAGEMENT_PROJECT_KEY,
  DEMO_UNKNOWN_TEST_CASE_KEY,
} from '#shared/demo/demo-test-management.mjs';
import { joinStepsToActions } from '#shared/step-action-join';
import { parseTraceTexts, traceFileRank } from '~~/server/utils/trace-events';
import { buildTimelineTraceActions, parseNetworkTexts, parseStacksTexts } from '~~/server/utils/trace-insights';
import { buildTraceModel } from '~~/server/utils/trace-model';
import { parseZipSync } from '../utils/zip';

// Root of the Nuxt app (tests/unit/ -> ../..).
const rootDir = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

interface Row {
  [key: string]: unknown;
}

let db: import('sql.js').Database;
// The regenerated seed script, as app:seed:dev and the demo SPA load it.
let seedSql: string;
// The seed's newest generation-time timestamp (seconds), which the load-time
// rebase maps to "now". Read back from the rebase statement itself.
let anchorSec: number;
// When the seed was loaded: the moment its rebase mapped the anchor to.
let loadedAtMs: number;

function q(sql: string): Row[] {
  const res = db.exec(sql);
  if (!res.length) return [];
  const { columns, values } = res[0]!;
  return values.map((row) => Object.fromEntries(row.map((v, i) => [columns[i]!, v])));
}

// Regenerate into a throwaway directory unique to this test file, never the
// tracked public/demo/seed.sql — another test file's beforeAll regenerates
// concurrently (vitest runs files in parallel) and would otherwise race on
// the same path, producing a torn read and a SQL parse error.
function regenerate(outDir: string, env: NodeJS.ProcessEnv = {}): string {
  execFileSync('node', ['scripts/generate-demo-seed.mjs'], {
    cwd: rootDir,
    stdio: 'ignore',
    env: { ...process.env, ...env, PIWI_DEMO_SEED_OUTPUT_DIR: outDir },
  });
  return readFileSync(join(outDir, 'seed.sql'), 'utf-8');
}

const tmpDirs: string[] = [];
function tempOutDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'piwi-demo-seed-consistency-'));
  tmpDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  seedSql = regenerate(tempOutDir());
  anchorSec = Number(/AS INTEGER\) - (\d+)\) AS delta_sec/.exec(seedSql)![1]);

  const initSqlJs = (await import('sql.js')).default;
  const SQL = await initSqlJs();
  db = new SQL.Database();
  loadedAtMs = Date.now();
  db.run(seedSql);
});

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe('demo seed generation is deterministic', () => {
  test('regenerating without source changes produces the same content, in any time zone', () => {
    const before = regenerate(tempOutDir(), { TZ: 'Pacific/Kiritimati' });
    const after = regenerate(tempOutDir(), { TZ: 'America/Los_Angeles' });
    // Compare content only, excluding the timestamp comment line (see the
    // generator's own hash-stability comment).
    const strip = (s: string) =>
      s
        .split('\n')
        .filter((l) => !l.startsWith('-- Generated at:'))
        .join('\n');
    expect(strip(after)).toBe(strip(before));
  });
});

// The generator renumbers runs and executions by start time once every other pass has run.
// `PIWI_DEMO_SEED_ID_OFFSET` starts the new ids past an offset, so a column, a JSON key or a
// sentence still holding a small id is one the renumbering missed.
describe('runs and executions are numbered in time order', () => {
  test('a later run has a higher id, and so do its executions', () => {
    const runIds = q('select id from test_runs order by start_time, id').map((r) => r.id as number);
    expect(runIds).toEqual([...runIds].sort((a, b) => a - b));
    const executionIds = q('select id from test_runs_cases order by test_run_id, id').map((r) => r.id as number);
    expect(executionIds).toEqual([...executionIds].sort((a, b) => a - b));
  });

  // Generates the whole seed again, as the generator's other tests do.
  test('every reference to a run or an execution follows the renumbering', { timeout: 30_000 }, async () => {
    const OFFSET = 100000;
    const SQL = await (await import('sql.js')).default();
    const offsetDb = new SQL.Database();
    offsetDb.run(regenerate(tempOutDir(), { PIWI_DEMO_SEED_ID_OFFSET: String(OFFSET) }));
    const rows = (sql: string): Row[] => {
      const [res] = offsetDb.exec(sql);
      return res ? res.values.map((row) => Object.fromEntries(row.map((v, i) => [res.columns[i]!, v]))) : [];
    };
    expect(rows('PRAGMA foreign_key_check')).toEqual([]);

    const missed: string[] = [];
    const tables = rows("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").map(
      (r) => r.name as string,
    );
    for (const table of tables) {
      const keys = rows(`PRAGMA foreign_key_list("${table}")`);
      for (const { name, type } of rows(`PRAGMA table_info("${table}")`) as Array<{ name: string; type: string }>) {
        const key = keys.find((k) => k.from === name)?.table;
        const isRun =
          key === 'test_runs' ||
          (/(^|_)run_id$/.test(name) && name !== 'provider_run_id') ||
          (table === 'test_runs' && ['id', 'continued_in_id'].includes(name));
        const isExecution = key === 'test_runs_cases' || (table === 'test_runs_cases' && name === 'id');
        if (isRun || isExecution) {
          const [{ n }] = rows(
            `select count(*) n from "${table}" where "${name}" < ${isRun ? OFFSET : 2 * OFFSET}`,
          ) as [{ n: number }];
          if (n > 0) missed.push(`${table}.${name}: ${n} rows`);
        }
        if (!/text|json|^$/i.test(type)) continue;
        for (const { v } of rows(`select "${name}" v from "${table}" where typeof("${name}") = 'text'`)) {
          const text = v as string;
          const ids = [
            ...text.matchAll(
              /"(?:runId|baselineRunId|firstRunId|failingRunId|escapedRunId|baselineTestRunsCaseId|executionId)"\s*:\s*(\d+)/g,
            ),
            ...text.matchAll(/(?:\b(?:run|Piwi) #|:test_run:)(\d+)/g),
            ...text.matchAll(/(?:test-runs|test-run-cases)\/(\d+)/g),
            ...text.matchAll(/^reports\/\d+\/(\d+)\//g),
          ].map((m) => Number(m[1]));
          for (const id of ids)
            if (id > 0 && id < OFFSET) missed.push(`${table}.${name}: ${id} in ${text.slice(0, 80)}`);
          if (/_execution_ids$/.test(name) && (JSON.parse(text) as number[]).some((id) => id < 2 * OFFSET)) {
            missed.push(`${table}.${name}: ${text}`);
          }
        }
      }
    }
    expect(missed).toEqual([]);
  });
});

/** A timestamp column's value in milliseconds: the seed stores some in seconds, others in milliseconds. */
const toMs = (value: number) => (value > 1e11 ? value : value * 1000);

/** The timestamp columns of every table: `*_at`, `*_until`, `start_time`, `started_at`. */
function timestampColumns(): Array<{ table: string; column: string }> {
  const tables = q("select name from sqlite_master where type = 'table' and name not like 'sqlite%'")
    .map((r) => r.name as string)
    .filter((name) => !name.startsWith('_'));
  return tables.flatMap((table) =>
    q(`PRAGMA table_info("${table}")`)
      .filter((c) => /(_at|_until|^start_time)$/.test(c.name as string) && !/text|json/i.test(c.type as string))
      .map((c) => ({ table, column: c.name as string })),
  );
}

// The seed reads as an instance whose retention keeps 14 days of runs: what each table dates falls inside the
// history its projects have, and nothing lies ahead of the newest moment, which loads as now.
describe('dates follow the run history', () => {
  test("no two projects' newest CI runs start in the same minute", () => {
    const minutes = q("select max(start_time) / 60 m from test_runs where origin = 'ci' group by project_id").map(
      (r) => r.m,
    );
    expect(new Set(minutes).size).toBe(minutes.length);
  });

  test('no timestamp is after the newest moment of the seed, but the end of a snooze or of a share link', () => {
    // A snooze's end lies ahead; a cluster snoozed for good stores year 9999. A share link expires ahead too.
    const FORWARD = new Set([
      'scenario_gaps.snoozed_until',
      'failure_clusters.snoozed_until',
      'share_links.expires_at',
    ]);
    const latest = loadedAtMs + 5_000;
    const late: string[] = [];
    for (const { table, column } of timestampColumns()) {
      if (FORWARD.has(`${table}.${column}`)) continue;
      const [{ n }] = q(
        `select count(*) n from "${table}" where typeof("${column}") = 'integer' and "${column}" > 1e9
           and (case when "${column}" > 1e11 then "${column}" else "${column}" * 1000 end) > ${latest}`,
      ) as [{ n: number }];
      if (n > 0) late.push(`${table}.${column}: ${n} rows`);
    }
    expect(late).toEqual([]);
  });

  test('no row of a project is older than the project, and no test is created after its first execution', () => {
    const created = new Map(q('select id, created_at from projects').map((r) => [r.id, toMs(r.created_at as number)]));
    const early: string[] = [];
    const tables = new Set(timestampColumns().map((c) => c.table));
    for (const table of tables) {
      const columns = q(`PRAGMA table_info("${table}")`).map((c) => c.name);
      if (table === 'projects' || !columns.includes('project_id') || !columns.includes('created_at')) continue;
      for (const row of q(`select id, project_id, created_at from "${table}" where created_at is not null`)) {
        const projectMs = created.get(row.project_id);
        if (projectMs !== undefined && toMs(row.created_at as number) < projectMs) {
          early.push(`${table} #${row.id} (project ${row.project_id})`);
        }
      }
    }
    const lateTests = q(`select c.id from test_cases c
      join test_runs_cases e on e.test_case_id = c.id
      group by c.id having c.created_at * 1000 > min(e.started_at)`);
    expect(early).toEqual([]);
    expect(lateTests).toEqual([]);
  });

  test("a run's average and p90 are the server's on its executions, and its CI executions end inside it", () => {
    const wrong: string[] = [];
    for (const run of q(
      'select id, origin, start_time, duration, avg_test_duration, p90_test_duration from test_runs',
    )) {
      const rows = q(`select started_at, duration from test_runs_cases where test_run_id = ${run.id}`);
      const stats = durationStats(rows.map((r) => r.duration as number | null));
      if ((stats?.avg ?? null) !== run.avg_test_duration || (stats?.p90 ?? null) !== run.p90_test_duration) {
        wrong.push(
          `run ${run.id}: stores ${run.avg_test_duration}/${run.p90_test_duration}, ${stats?.avg}/${stats?.p90}`,
        );
      }
      const started = rows.filter((r) => r.started_at !== null);
      if (!['ci', 'ci-rerun'].includes(run.origin as string) || started.length === 0) continue;
      const startMs = (run.start_time as number) * 1000;
      const endsAt =
        (Math.max(...started.map((r) => (r.started_at as number) + ((r.duration as number | null) ?? 0))) - startMs) /
        (run.duration as number);
      if (Math.min(...started.map((r) => r.started_at as number)) < startMs || endsAt < 0.6 || endsAt > 1) {
        wrong.push(`run ${run.id}: its executions end at ${Math.round(endsAt * 100)} % of its duration`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("a story failure of a project's latest failing run shows the story's screenshot", () => {
    const missing: string[] = [];
    const runs = q(`select id from test_runs r where origin = 'ci' and status in ('failed', 'interrupted')
      and start_time = (select max(start_time) from test_runs o
        where o.project_id = r.project_id and o.origin = 'ci' and o.status in ('failed', 'interrupted'))`);
    for (const { id } of runs) {
      for (const row of q(`select e.id, e.failure_cluster_id cluster,
          (select count(*) from files f where f.test_runs_case_id = e.id and f.subtype = 'screenshot') shots
        from test_runs_cases e where e.test_run_id = ${id} and e.status = 'failed'`)) {
        const story = FAILURE_STORIES.find((s) => s.clusterId === row.cluster);
        if (story?.media?.screenshot && row.shots === 0) missing.push(`execution ${row.id} (cluster ${row.cluster})`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('fingerprint mirror parity (demo mirror vs the real algorithm)', () => {
  const corpus = [
    ...FAILURE_STORIES.flatMap((s) => s.failingCases.map((fc) => fc.error)),
    // Adversarial cases beyond the seeded stories.
    '\x1b[31mError: expect(locator).toBeVisible() failed\x1b[39m',
    "TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByRole('row', { name: 'Acme' }).getByRole('button', { name: 'Delete' })\n    at tests/x.spec.ts:1:1",
    'Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 500\n    at tests/x.spec.ts:2:2',
    'Error: page.click: Target page, context or browser has been closed',
    "Error: strict mode violation: getByRole('button') resolved to 2 elements",
    "Error: strict mode violation: getByRole('row', { name: 'Alice' }) resolved to 2 elements:\n    1) <tr>…</tr> aka getByRole('row', { name: 'Alice', exact: true })",
    "Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole('row', { name: 'Bob' })\nExpected: visible\nReceived: <element(s) not found>\nTimeout: 5000ms\n\nCall log:\n  - waiting for getByRole('row', { name: 'Bob' })\n    at tests/x.spec.ts:3:3",
    'Some completely unstructured error with no recognizable shape at all',
    "Error: locator.click: Error: strict mode violation: getByRole('button') resolved to 3 elements:\n    1) <button>Pay</button> aka getByRole('button', { name: 'Pay' })\n    2) <button>Later</button> aka getByTestId('later')\n    ...\n\nCall log:\n  - waiting for getByRole('button')",
    'Error: booking order_5f3a9c1e2b expired at 2026-05-01T10:30:00.120Z for cus_4QFJrkXyZ8aB2m, field_label12 kept',
    "Error: ENOENT: no such file or directory, open '/home/runner/work/shop/shop/fixtures/user.json'",
    "Error: ENOENT: no such file or directory, open 'C:\\Users\\alice\\shop\\fixtures\\user.json'",
    'Error: browserType.launch: profile /tmp/playwright_chromiumdev_profile-Xo8n2p is locked',
    'Test timeout of 30000ms exceeded.\n    at /Users/alice/shop/tests/cart.spec.ts:4:1',
    "TypeError: Cannot read properties of undefined (reading 'id')\n    at C:\\Users\\alice\\shop\\tests\\orders.spec.ts:20:15",
    "TimeoutError: locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for frameLocator().getByLabel('Card number')\n    at tests/checkout.spec.ts:31:7",
    "TimeoutError: locator.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for frameLocator().locator('#my-frame').contentFrame().getByRole('button', { name: 'Pay' })",
    "TimeoutError: locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for frameLocator('#pay').getByLabel('Card number')",
    "TimeoutError: locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator('#pay').contentFrame().getByRole('row', { name: 'Order 42' })",
    'TimeoutError: locator.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator(\'#outer\').contentFrame().frameLocator("iframe[title=\\"Pay\\"]").getByText(\'Pay\')',
    `Error: frameLocator().getByRole('row', { name: '${'x'.repeat(100)}`,
    "TimeoutError: locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator('iframe').first().contentFrame().getByLabel('Expiry')",
    "TimeoutError: locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for getByTestId('checkout').frameLocator('iframe').filter({ hasText: 'a' }).getByLabel('Card')",
    `TimeoutError: locator.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for getByText("frameLocator('#x')")`,
    `Error: locator('iframe').nth(2).contentFrame().getByRole('row', { name: '${'x'.repeat(100)}`,
  ];

  for (const [i, err] of corpus.entries()) {
    test(`corpus[${i}] matches real computeErrorFingerprint`, async () => {
      const [mine, real] = await Promise.all([computeDemoFingerprint(err), computeErrorFingerprint(err)]);
      expect(mine.fingerprint, 'fingerprint').toBe(real.fingerprint);
      expect(mine.errorType, 'errorType').toBe(real.errorType);
      expect(mine.signature, 'signature').toBe(real.signature);
    });
  }
});

describe('cluster ↔ case ↔ file coherence', () => {
  /** The clusters a failure story makes, written as an SQL list; the paused editor run's own cluster is the other one. */
  const storyClusters = FAILURE_STORIES.map((s) => s.clusterId).join(', ');

  test('every failing execution error matches its story, and its case is really in that file', () => {
    const rows = q(`
      select trc.error, trc.line, trc.column, trc.failure_cluster_id, tc.file_path, tc.title
      from test_runs_cases trc
      join test_cases tc on tc.id = trc.test_case_id
      where trc.failure_cluster_id in (${storyClusters})
    `);
    expect(rows.length).toBeGreaterThan(0);

    const storyByCluster = new Map(FAILURE_STORIES.map((s) => [s.clusterId, s]));
    for (const r of rows) {
      const story = storyByCluster.get(r.failure_cluster_id as number)!;
      expect(story, `cluster ${r.failure_cluster_id} has a story`).toBeTruthy();
      expect(r.file_path, `case file for cluster ${r.failure_cluster_id}`).toBe(story.specFile);

      const failingCase = story.failingCases.find((fc) => fc.title === r.title);
      expect(failingCase, `story ${story.key} declares case "${r.title}"`).toBeTruthy();
      expect(r.error, `error text for "${r.title}"`).toBe(failingCase!.error);
      expect(r.line, `declared line for "${r.title}"`).not.toBeNull();

      // The error's final stack frame must reference the same file the case lives in.
      const frames = [...(r.error as string).matchAll(/at (\S+):(\d+):(\d+)/g)];
      const last = frames[frames.length - 1];
      expect(last?.[1], `last frame file for "${r.title}"`).toBe(story.specFile);
    }
  });

  interface FailingRow {
    id: number;
    started_at: number;
    duration: number;
    timeout: number;
    error: string;
    steps: string;
    console_logs: string | null;
    failure_cluster_id: number;
  }
  const failingStoryRows = () =>
    q(`select id, started_at, duration, timeout, error, steps, console_logs, failure_cluster_id
      from test_runs_cases where failure_cluster_id in (${storyClusters})`) as unknown as FailingRow[];
  const lastStepOf = (r: FailingRow) =>
    (JSON.parse(r.steps) as Array<Record<string, unknown> & { startTime: number; duration: number }>).at(-1)!;
  const canonical = (locator: string) => {
    const chain = tryParseLocatorChain(locator);
    return chain ? renderLocatorChain(chain) : locator;
  };
  // The step action Playwright reports for each call the stories fail on.
  const STEP_ACTION: Record<string, string> = { click: 'click', fill: 'fill', waitForSelector: 'waitFor' };

  test('every failing story execution ends on the step its error names', () => {
    const rows = failingStoryRows();
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const parsed = parsePlaywrightError(r.error);
      const last = lastStepOf(r);
      expect(last.failed, `trc ${r.id}: last step failed`).toBe(true);
      if (parsed.locator) {
        const use = extractStepLocatorUse(last as Parameters<typeof extractStepLocatorUse>[0]);
        expect(use?.locator, `trc ${r.id}: locator`).toBe(canonical(parsed.locator));
        const action = parsed.assertion ? `expect.${parsed.assertion}` : STEP_ACTION[parsed.action ?? ''];
        expect(use?.action, `trc ${r.id}: action`).toBe(action);
      } else if (parsed.action === 'goto') {
        expect(last.title, `trc ${r.id}: navigation`).toBe('Navigate');
        expect((last.params as { url?: string }).url, `trc ${r.id}: url`).toBe(parsed.url);
      } else {
        expect(last.title, `trc ${r.id}: assertion`).toBe(`Expect "${parsed.assertion}"`);
      }
    }
  });

  test("every failed step, a flaky test's failed attempt's included, sits at a frame of its execution's error", () => {
    const rows = q(
      `select id, error, steps from test_runs_cases where error is not null and steps like '%"failed":true%'`,
    ) as unknown as Array<{ id: number; error: string; steps: string }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const frames = [...r.error.matchAll(/at (?:\S+ \()?([^\s()]+:\d+):\d+\)?\s*$/gm)].map((m) => m[1]);
      const failed = (JSON.parse(r.steps) as Array<{ failed?: boolean; location?: string }>).filter((s) => s.failed);
      for (const step of failed) {
        expect(frames, `trc ${r.id}: failed step at ${step.location}`).toContain(step.location?.replace(/:\d+$/, ''));
      }
    }
  });

  test('a test-timeout error runs its execution to that timeout and stores it', () => {
    const rows = failingStoryRows().filter((r) => parsePlaywrightError(r.error).kind === 'test-timeout');
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const { timeoutMs } = parsePlaywrightError(r.error);
      expect(r.timeout, `trc ${r.id}: stored timeout`).toBe(timeoutMs);
      expect(r.duration, `trc ${r.id}: duration`).toBeGreaterThanOrEqual(timeoutMs!);
      const last = lastStepOf(r);
      expect(last.startTime + last.duration - r.started_at, `trc ${r.id}: failing step ends at the timeout`).toBe(
        timeoutMs,
      );
    }
  });

  test('an action or expect timeout is the duration of the failing step', () => {
    const rows = failingStoryRows().filter((r) =>
      ['action-timeout', 'assertion-timeout', 'navigation'].includes(parsePlaywrightError(r.error).kind),
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const { timeoutMs } = parsePlaywrightError(r.error);
      expect(lastStepOf(r).duration, `trc ${r.id}: failing step duration`).toBe(timeoutMs);
      expect(r.timeout, `trc ${r.id}: room for the call's own timeout`).toBeGreaterThan(timeoutMs!);
    }
  });

  test("every story's own request and console entry happen inside its execution", () => {
    const rows = failingStoryRows();
    for (const r of rows) {
      const story = FAILURE_STORIES.find((s) => s.clusterId === r.failure_cluster_id)!;
      const end = r.started_at + r.duration;
      for (const declared of story.evidence.failingNetwork ?? []) {
        const [req] = q(`select start_time from network_requests
          where test_runs_case_id = ${r.id} and method = '${declared.method}' and url = '${declared.url}'`);
        expect(req, `trc ${r.id}: ${declared.method} ${declared.url}`).toBeTruthy();
        expect(req!.start_time as number, `trc ${r.id}: request start`).toBeGreaterThanOrEqual(r.started_at);
        expect(req!.start_time as number, `trc ${r.id}: request start`).toBeLessThanOrEqual(end);
      }
      for (const entry of JSON.parse(r.console_logs ?? '[]') as Array<{ timestamp: number }>) {
        expect(entry.timestamp, `trc ${r.id}: console entry`).toBeGreaterThanOrEqual(r.started_at);
        expect(entry.timestamp, `trc ${r.id}: console entry`).toBeLessThanOrEqual(end);
      }
    }
  });

  test('an execution running its authored steps never sleeps, and its before hooks hold its beforeEach steps', () => {
    const rows = q(`select trc.id, trc.steps, trc.step_events, trc.wasted_time_ms, trc.failure_cluster_id, tc.title
      from test_runs_cases trc join test_cases tc on tc.id = trc.test_case_id
      where trc.failure_cluster_id in (${storyClusters})`);
    let checked = 0;
    for (const r of rows) {
      const story = FAILURE_STORIES.find((s) => s.clusterId === r.failure_cluster_id)!;
      const before = story.failingCases.find((fc) => fc.title === r.title)?.before;
      if (!before) continue;
      checked++;
      expect(r.wasted_time_ms ?? 0, `trc ${r.id}: wasted time`).toBe(0);
      const events = JSON.parse(r.step_events as string) as Array<{
        title: string;
        startedAt: number;
        duration: number;
        status: string;
      }>;
      expect(
        events.filter((e) => e.status === 'wasted'),
        `trc ${r.id}: sleeps`,
      ).toEqual([]);
      const hooks = events.find((e) => e.title === 'Before Hooks')!;
      const hooksEnd = hooks.startedAt + hooks.duration;
      const steps = JSON.parse(r.steps as string) as Array<{ startTime: number; duration: number }>;
      const inHook = before.filter((step) => step.hook === 'beforeEach').length;
      // The fixtures come first; the beforeEach steps end with the before hooks and the body follows.
      expect(steps[0]!.startTime, `trc ${r.id}: first step after the fixtures`).toBeGreaterThan(hooks.startedAt);
      if (inHook > 0) {
        const last = steps[inHook - 1]!;
        expect(last.startTime + last.duration, `trc ${r.id}: beforeEach steps end with the hooks`).toBe(hooksEnd);
      }
      expect(steps[inHook]!.startTime, `trc ${r.id}: the body starts after the hooks`).toBeGreaterThanOrEqual(hooksEnd);
    }
    expect(checked).toBeGreaterThan(0);
  });

  test('cluster fingerprint matches the real recomputation of its sample_error', async () => {
    const rows = q('select id, fingerprint, sample_error from failure_clusters');
    expect(rows.length).toBeGreaterThan(FAILURE_STORIES.length);
    for (const r of rows) {
      const real = await computeErrorFingerprint(r.sample_error as string);
      expect(real.fingerprint, `cluster ${r.id}`).toBe(r.fingerprint);
    }
  });

  test('every failed result with an error has a cluster, as ingest gives it one', () => {
    const unclustered = q(`select id from test_runs_cases where error is not null and failure_cluster_id is null
      and status not in ('passed', 'skipped', 'interrupted')`);
    expect(unclustered).toEqual([]);
  });

  test('the paused editor run’s failure is a cluster seen in that run alone, in a project that runs in CI', () => {
    const local = q(`select fc.id, fc.project_id from failure_clusters fc where fc.id not in (${storyClusters})
      and not exists (select 1 from test_runs_cases trc join test_runs tr on tr.id = trc.test_run_id
        where trc.failure_cluster_id = fc.id and tr.origin != 'editor')`);
    expect(local).toHaveLength(1);
    const runs = q(`select distinct trc.test_run_id as run from test_runs_cases trc
      where trc.failure_cluster_id = ${local[0]!.id as number}`);
    expect(runs.map((r) => r.run)).toEqual([DEMO_RUNS.editorPaused]);
    const ci = q(
      `select count(*) as n from test_runs where project_id = ${local[0]!.project_id as number} and origin = 'ci'`,
    );
    expect(ci[0]!.n as number).toBeGreaterThan(0);
  });

  test('cluster occurrences and first/last run ids are internally consistent', () => {
    // Occurrences count the executions of the runs whose failures count as occurrences, as the server does.
    const counting = new Set(
      q('select id, metadata, is_full_run, status from test_runs')
        .filter((run) =>
          isEligibleRun(
            {
              metadata: JSON.parse((run.metadata as string) ?? 'null'),
              isFullRun: run.is_full_run as number,
              status: run.status as string,
            },
            'cluster-occurrences',
          ),
        )
        .map((run) => run.id as number),
    );
    const clusters = q('select id, occurrences, first_seen_run_id, last_seen_run_id from failure_clusters');
    for (const c of clusters) {
      const occurrences = q(`select test_run_id from test_runs_cases where failure_cluster_id = ${c.id as number}`)
        .map((r) => r.test_run_id as number)
        .filter((runId) => counting.has(runId)).length;
      expect(occurrences, `cluster ${c.id} occurrences`).toBe(c.occurrences);
      expect(c.first_seen_run_id, `cluster ${c.id} first_seen_run_id`).not.toBeNull();
      expect(c.last_seen_run_id, `cluster ${c.id} last_seen_run_id`).not.toBeNull();
    }
  });

  // A fix is only ever recorded from a run that came back green, so a landing
  // run the cluster failed in is a contradiction the UI would faithfully show.
  test('a recorded fix landed in a run where the cluster did not fail', () => {
    const fixed = q(`
      select id, fix_landed_run_id, fix_verification, time_to_resolution_ms
      from failure_clusters where fix_verification is not null`);
    expect(fixed.length, 'demo should carry recorded fixes').toBeGreaterThan(0);

    for (const c of fixed) {
      expect(c.fix_landed_run_id, `cluster ${c.id} fix_landed_run_id`).not.toBeNull();
      expect(c.time_to_resolution_ms, `cluster ${c.id} time_to_resolution_ms`).toBeGreaterThan(0);

      const failedInLandingRun = q(`
        select count(*) as n from test_runs_cases
        where failure_cluster_id = ${c.id as number} and test_run_id = ${c.fix_landed_run_id as number}`)[0]!
        .n as number;
      expect(failedInLandingRun, `cluster ${c.id} failed in the run its fix supposedly landed in`).toBe(0);
    }
  });

  test('only a regressed cluster fails after its fix landed', () => {
    const fixed = q(`
      select id, fix_landed_run_id, fix_verification from failure_clusters where fix_verification is not null`);
    const verdicts = new Set(fixed.map((c) => c.fix_verification));
    // All three verdicts read very differently; the demo is only useful if it
    // shows what each one looks like.
    expect(verdicts).toEqual(new Set(['regressed', 'stopped-failing', 'diagnosis-verified']));

    for (const c of fixed) {
      const failuresAfter = q(`
        select count(*) as n from test_runs_cases trc join test_runs r on r.id = trc.test_run_id
        where trc.failure_cluster_id = ${c.id as number}
          and r.start_time > (select start_time from test_runs where id = ${c.fix_landed_run_id as number})`)[0]!
        .n as number;
      if (c.fix_verification === 'regressed') {
        expect(failuresAfter, `regressed cluster ${c.id} should fail again after the fix`).toBeGreaterThan(0);
      } else {
        expect(failuresAfter, `cluster ${c.id} kept failing after a fix that supposedly held`).toBe(0);
      }
    }
  });
});

describe('captured-source format fidelity', () => {
  test('test_source has the failing-line marker with the correct gutter, and frames are well-formed', () => {
    const rows = q(`
      select id, test_source, test_source_frames, line
      from test_runs_cases
      where status = 'failed' and test_source is not null
    `);
    expect(rows.length).toBeGreaterThan(0);

    for (const r of rows) {
      const src = r.test_source as string;
      const lines = src.split('\n');
      // At least one line carries the '> ' failing-line marker with a
      // right-aligned 4-wide line-number gutter, e.g. "> NNNN | code".
      expect(
        lines.some((l) => /^> {1,4}\d+ \| /.test(l)),
        `trc ${r.id} has a > marker`,
      ).toBe(true);

      if (r.test_source_frames) {
        const frames = JSON.parse(r.test_source_frames as string) as Array<{
          file: string;
          line: number;
          snippet: string;
        }>;
        expect(frames.length, `trc ${r.id} frame count`).toBeLessThanOrEqual(4);
        expect(frames.length, `trc ${r.id} has frames`).toBeGreaterThan(0);
        for (const f of frames) {
          expect(
            f.snippet.split('\n').some((l) => /^> {1,4}\d+ \| /.test(l)),
            `trc ${r.id} frame ${f.file}`,
          ).toBe(true);
        }
      }
    }
  });

  test('every failing execution error ends in an "at file:line:col" frame (column always present)', () => {
    const rows = q(`select id, error from test_runs_cases where status = 'failed'`);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const frames = [...(r.error as string).matchAll(/at (\S+):(\d+):(\d+)/g)];
      expect(frames.length, `trc ${r.id} has at least one frame`).toBeGreaterThan(0);
    }
  });
});

describe('suggested-fix patches and SCM references', () => {
  test('every story patch applies cleanly against the demo-scm source files', () => {
    const files = allDemoSourceFiles();
    for (const story of FAILURE_STORIES) {
      const result = validatePatch(story.diagnosis.fix.patch, files);
      expect(['applies', 'applies-with-offset'], `${story.key}: ${result.errors.join('; ')}`).toContain(result.status);
    }
  });

  test('the checkout story patch applies at its stated lines, hunk after hunk', () => {
    const story = FAILURE_STORIES.find((s) => s.key === 'checkout-pay-timeout')!;
    const patch = story.diagnosis.fix.patch;
    expect(patch.match(/^@@ /gm)?.length, 'hunks').toBeGreaterThan(1);
    const result = validatePatch(patch, allDemoSourceFiles());
    expect(result.status, result.errors.join('; ')).toBe('applies');
  });

  test('no story patch, seeded diagnosis or demo AI template recommends networkidle', () => {
    for (const story of FAILURE_STORIES) {
      expect(story.diagnosis.fix.patch, story.key).not.toContain('networkidle');
      expect(story.diagnosis.fix.description, story.key).not.toContain('networkidle');
    }
    const stored = [
      ...q('select cluster_id, summary, root_cause, details from failure_diagnoses'),
      ...q('select cluster_id, summary, root_cause, details from failure_diagnosis_versions'),
    ];
    expect(stored.length).toBeGreaterThan(0);
    for (const d of stored) {
      expect(`${d.summary} ${d.root_cause} ${d.details}`, `diagnosis of cluster ${d.cluster_id}`).not.toMatch(
        /networkidle|network-idle/i,
      );
    }
    const template = readFileSync(join(rootDir, 'app/demo/api/ai.ts'), 'utf-8');
    expect(template).not.toMatch(/networkidle|network-idle/i);
  });

  test('a seeded diagnosis of a count assertion quotes the counts its error shows', () => {
    const diagnoses = q('select cluster_id, summary from failure_diagnoses');
    let checked = 0;
    for (const d of diagnoses) {
      const story = FAILURE_STORIES.find((s) => s.clusterId === d.cluster_id)!;
      for (const fc of story.failingCases) {
        const counts = /toHaveCount[\s\S]*?Expected: (\d+)\nReceived: (\d+)/.exec(fc.error);
        if (!counts) continue;
        checked++;
        expect(d.summary, `cluster ${d.cluster_id} expected count`).toContain(counts[1]);
        expect(d.summary, `cluster ${d.cluster_id} received count`).toContain(counts[2]);
      }
    }
    expect(checked, 'a count-assertion story carries a stored diagnosis').toBeGreaterThan(0);
  });

  test('every story suspect commit exists in its project SCM history', () => {
    for (const story of FAILURE_STORIES) {
      const repo = SCM_REPOS[story.projectId as keyof typeof SCM_REPOS]!;
      expect(
        repo.commits.some((c) => c.sha === story.suspectSha),
        `${story.key} suspect commit`,
      ).toBe(true);
    }
  });

  test('every run metadata.scm.commit exists in that project SCM history, or a pull request of it', () => {
    const rows = q('select id, project_id, metadata from test_runs');
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const meta = JSON.parse(r.metadata as string) as { scm?: { commit?: string } };
      const repo = SCM_REPOS[r.project_id as keyof typeof SCM_REPOS]!;
      const commits = [...repo.commits, ...(repo.pullRequests ?? []).flatMap((pr) => pr.commits)];
      expect(
        commits.some((c) => c.sha === meta.scm?.commit),
        `run ${r.id} scm commit`,
      ).toBe(true);
    }
  });

  test('every seeded diagnosis autoSelectedCommits SHA exists in that cluster project SCM history', () => {
    const clusters = q('select id, project_id from failure_clusters');
    const diagnoses = q('select cluster_id, details from failure_diagnoses');
    for (const d of diagnoses) {
      const cluster = clusters.find((r) => r.id === d.cluster_id)!;
      const details = JSON.parse(d.details as string) as { autoSelectedCommits: string[] };
      const repo = SCM_REPOS[cluster.project_id as keyof typeof SCM_REPOS]!;
      for (const sha of details.autoSelectedCommits) {
        expect(
          repo.commits.some((c) => c.sha === sha),
          `diagnosis for cluster ${d.cluster_id} sha ${sha}`,
        ).toBe(true);
      }
    }
  });
});

describe('evidence rules', () => {
  test('no console log entry echoes the first line of the case error', () => {
    const rows = q(`
      select id, error, console_logs from test_runs_cases
      where status = 'failed' and console_logs is not null
    `);
    for (const r of rows) {
      const logs = JSON.parse(r.console_logs as string) as Array<{ text: string }>;
      const firstLine = (r.error as string).split('\n')[0];
      expect(
        logs.some((l) => l.text === firstLine),
        `trc ${r.id} console log echoes the error`,
      ).toBe(false);
    }
  });

  test('the API project (2) has no web_vitals/page_state on any execution', () => {
    const rows = q(`
      select trc.id, trc.web_vitals, trc.page_state
      from test_runs_cases trc join test_cases tc on tc.id = trc.test_case_id
      where tc.project_id = 2 and trc.status != 'didnotrun'
    `);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.web_vitals, `trc ${r.id} web_vitals`).toBeNull();
      expect(r.page_state, `trc ${r.id} page_state`).toBeNull();
    }
  });

  test('every executed test_runs_cases row has a browser_name', () => {
    const rows = q(`select count(*) as n from test_runs_cases where browser_name is null`);
    expect(rows[0]!.n).toBe(0);
  });

  test("every run lists the Playwright projects its executions ran, and only those, as the run's config", () => {
    const runs = q('select id, metadata from test_runs order by id');
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) {
      const executed = q(
        `select distinct browser_name from test_runs_cases where test_run_id = ${run.id as number} order by browser_name`,
      ).map((r) => r.browser_name);
      const metadata = JSON.parse((run.metadata as string) ?? 'null') as {
        htmlReport?: { projects?: Array<{ name?: string }> };
      } | null;
      const listed = (metadata?.htmlReport?.projects ?? []).map((p) => p.name);
      expect([...listed].sort(), `run ${run.id as number}`).toEqual(executed);
    }
  });

  test("lists each project with its executions' browser and viewport, as the reporter records the config's", () => {
    const runs = q('select id, metadata from test_runs order by id');
    for (const run of runs) {
      const metadata = JSON.parse((run.metadata as string) ?? 'null') as {
        htmlReport?: { projects?: Array<{ name: string; use?: { browserName?: string; viewport?: unknown } }> };
      } | null;
      for (const project of metadata?.htmlReport?.projects ?? []) {
        const [execution] = q(
          `select browser from test_runs_cases where test_run_id = ${run.id as number}
            and browser_name = '${project.name}' order by id limit 1`,
        );
        const browser = JSON.parse(execution!.browser as string) as { browserName: string; viewport: unknown };
        expect(project.use, `run ${run.id as number}: ${project.name}`).toMatchObject({
          browserName: browser.browserName,
          viewport: browser.viewport,
        });
      }
    }
  });

  test('server logs only appear on requests a story declares as failing, or the Test Map model logs on purpose', () => {
    const rows = q(`
      select nr.id, nr.test_runs_case_id, nr.method, nr.url, nr.server_logs, trc.failure_cluster_id,
        tc.title, tc.project_id
      from network_requests nr join test_runs_cases trc on trc.id = nr.test_runs_case_id
        join test_cases tc on tc.id = trc.test_case_id
      where nr.server_logs is not null
    `);
    const storyByCluster = new Map(FAILURE_STORIES.map((s) => [s.clusterId, s]));
    for (const r of rows) {
      const story = r.failure_cluster_id ? storyByCluster.get(r.failure_cluster_id as number) : null;
      const declared = story?.evidence.failingNetwork ?? [];
      // A web-dashboard journey's request carrying a backend log feeds *passed with errors*.
      const modeled =
        r.project_id === WEB_DASHBOARD_PROJECT_ID &&
        webDashboardRequests(r.title as string).some((m) => m.serverLogs && m.method === r.method && m.url === r.url);
      expect(
        modeled || declared.some((d) => d.method === r.method && d.url === r.url),
        `network request ${r.method} ${r.url} (trc ${r.test_runs_case_id}) has server_logs but isn't a declared failing request`,
      ).toBe(true);
    }
  });
});

describe('executions as the reporter stores them', () => {
  test('an interrupted test ran on a lane until its run stopped, with a start and a partial duration', () => {
    const rows =
      q(`select c.started_at, c.duration, c.parallel_index, c.attempts, r.start_time, r.duration as run_duration
      from test_runs_cases c join test_runs r on r.id = c.test_run_id where c.status = 'interrupted'`);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.parallel_index).not.toBeNull();
      expect(Number(row.duration)).toBeGreaterThan(0);
      expect(Number(row.started_at)).toBeGreaterThanOrEqual(Number(row.start_time) * 1000);
      expect(Number(row.started_at) + Number(row.duration)).toBeLessThanOrEqual(
        Number(row.start_time) * 1000 + Number(row.run_duration),
      );
      const [attempt] = JSON.parse(String(row.attempts)) as Array<{ startedAt: number; duration: number }>;
      expect(attempt).toMatchObject({ startedAt: Number(row.started_at), duration: Number(row.duration) });
    }
  });

  test('every retry pass has its failed attempt stored as its own execution, with an error', () => {
    const passes = q(`select id, test_run_id, test_case_id, browser_name from test_runs_cases
      where status = 'passed' and retries > 0`);
    expect(passes.length).toBeGreaterThan(0);
    for (const p of passes) {
      const failed = q(`select id, error from test_runs_cases
        where test_run_id = ${p.test_run_id as number} and test_case_id = ${p.test_case_id as number}
          and browser_name is ${p.browser_name == null ? 'null' : `'${p.browser_name as string}'`}
          and retries = 0 and status in ('failed', 'timedOut') and error is not null`);
      expect(failed.length, `retry pass ${p.id} has its failed attempt`).toBe(1);
    }
  });

  test("every execution stores whether it is its result's final attempt, as ingest keeps it", () => {
    const rows = q(`select id, final_attempt, exists (
        select 1 from test_runs_cases later
        where later.test_run_id = trc.test_run_id and later.test_case_id = trc.test_case_id
          and later.repeat_each_index = trc.repeat_each_index
          and coalesce(later.browser_name, '') = coalesce(trc.browser_name, '')
          and (later.retries > trc.retries or (later.retries = trc.retries and later.id > trc.id))
      ) as superseded
      from test_runs_cases trc`);
    expect(rows.filter((r) => r.superseded === 1).length).toBeGreaterThan(0);
    for (const r of rows) expect(r.final_attempt, `trc ${r.id} final_attempt`).toBe(r.superseded === 1 ? 0 : 1);
  });

  test('only a skipped execution carries a fixme annotation, as Playwright adds it only to a test it skips', () => {
    const rows = q(`select id from test_runs_cases
      where status != 'skipped' and test_annotations like '%"type":"fixme"%'`);
    expect(rows.map((r) => r.id)).toEqual([]);
  });

  test('a test that did not run carries no steps, start time, worker or step events', () => {
    const rows = q(`select id, steps, started_at, worker_index, step_events, slowest_step
      from test_runs_cases where status = 'didnotrun'`);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(JSON.parse((r.steps as string | null) ?? '[]'), `trc ${r.id} steps`).toEqual([]);
      expect(r.started_at, `trc ${r.id} started_at`).toBeNull();
      expect(r.worker_index, `trc ${r.id} worker_index`).toBeNull();
      expect(r.step_events, `trc ${r.id} step_events`).toBeNull();
      expect(r.slowest_step, `trc ${r.id} slowest_step`).toBeNull();
    }
  });
});

describe('media wiring', () => {
  test('every demo/** files row references a file that exists on disk', () => {
    const rows = q(`select id, path from files where path like 'demo/%'`);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const abs = `${rootDir}/public/${r.path as string}`;
      expect(existsSync(abs), `files #${r.id}: ${r.path}`).toBe(true);
      expect(statSync(abs).size, `files #${r.id}: ${r.path} is non-empty`).toBeGreaterThan(0);
    }
  });

  // The run page's Video tab plays the final attempts of the newest run of project 1, so a few short tests there carry
  // a video of their own, in no cluster. Those rows are that tab's demo reel and are left out, as are the traces of the
  // flaky discount test's two attempts (checked below); every other trace and video is checked.
  test('trace/video/screenshot attachments are wired to the most recent failing execution of their case', () => {
    const attachments = q(`
      select f.id, f.type, f.test_runs_case_id, trc.test_case_id, trc.failure_cluster_id
      from files f join test_runs_cases trc on trc.id = f.test_runs_case_id
      where (f.path like 'demo/traces/%' or f.path like 'demo/videos/%')
        and f.path not like 'demo/traces/cart-discount-%'
        and not (
          f.path like 'demo/videos/%' and trc.failure_cluster_id is null
          and trc.test_run_id = (select id from test_runs where project_id = 1 order by start_time desc, id desc limit 1)
        )
    `);
    expect(attachments.length).toBeGreaterThan(0);
    for (const a of attachments) {
      const maxId = q(
        `select max(id) as m from test_runs_cases where test_case_id = ${a.test_case_id as number} and failure_cluster_id = ${a.failure_cluster_id as number}`,
      )[0]!.m as number;
      expect(a.test_runs_case_id, `files #${a.id} (${a.type})`).toBe(maxId);
    }
  });

  test("the flaky discount test's newest flaky run keeps a trace of each of its attempts", () => {
    const rows = q(`
      select f.path, trc.status, trc.retries, trc.test_run_id, trc.test_case_id
      from files f join test_runs_cases trc on trc.id = f.test_runs_case_id
      where f.path like 'demo/traces/cart-discount-%' order by trc.retries
    `);
    expect(rows.map((r) => [r.path, r.status, r.retries])).toEqual([
      ['demo/traces/cart-discount-failed-attempt.zip', 'failed', 0],
      ['demo/traces/cart-discount-retry.zip', 'passed', 1],
    ]);
    expect(rows[0]!.test_run_id).toBe(rows[1]!.test_run_id);
    expect(rows[0]!.test_case_id).toBe(rows[1]!.test_case_id);
  });

  test("the Pay timeout story's steps each join an action of its trace, which ends on the same test timeout", () => {
    const [row] = q(`
      select trc.steps, trc.error from files f join test_runs_cases trc on trc.id = f.test_runs_case_id
      where f.path = 'demo/traces/checkout-pay-timeout.zip'
    `);
    expect(row, 'the execution holding the trace').toBeTruthy();
    const entries = parseZipSync(readFileSync(`${rootDir}/public/demo/traces/checkout-pay-timeout.zip`));
    const texts = (suffix: string) =>
      entries
        .filter((e) => !e.name.includes('/') && e.name.endsWith(suffix))
        .sort((a, b) => traceFileRank(a.name) - traceFileRank(b.name))
        .map((e) => e.data.toString('utf8'));
    const parsed = parseTraceTexts(texts('.trace'));
    const stacks = parseStacksTexts(texts('.stacks'));
    const model = buildTraceModel(parsed, {
      network: parseNetworkTexts(texts('.network')),
      stacks,
      embedsSources: true,
    });
    const actions = buildTimelineTraceActions(parsed, stacks, model, {
      knownTestFilePath: 'tests/checkout/checkout.spec.ts',
    });
    const steps = JSON.parse(row!.steps as string) as Array<{ title: string; subtitle?: string }>;
    expect(steps.length).toBeGreaterThan(1);
    const joined = joinStepsToActions(steps, actions);
    steps.forEach((step, i) => {
      expect(joined[i], `${step.title} ${step.subtitle ?? ''}`).not.toBeNull();
    });
    expect(String(row!.error).split('\n')[0]).toBe('Test timeout of 30000ms exceeded.');
    expect(texts('.trace').join('\n')).toContain('Test timeout of 30000ms exceeded.');
  });

  test('the visual diff overlay references a baseline that is a real passing execution', () => {
    const rows = q(`select id, metadata from files where type = 'visual-diff'`);
    expect(rows.length).toBe(1);
    const meta = JSON.parse(rows[0]!.metadata as string) as {
      baselineTestRunsCaseId: number;
      baselineRunId: number;
    };
    const baseline = q(
      `select id, test_run_id, status from test_runs_cases where id = ${meta.baselineTestRunsCaseId}`,
    )[0];
    expect(baseline, 'baseline execution exists').toBeTruthy();
    expect(baseline!.status).toBe('passed');
    expect(baseline!.test_run_id).toBe(meta.baselineRunId);
  });
});

describe('cluster 6 (strict-mode) coherence', () => {
  test('the locator snapshot, its recommended alternative, and the ARIA snapshot all agree on the element name', () => {
    const story = FAILURE_STORIES.find((s) => s.clusterId === 6)!;
    const snapshotRows = q(`
      select element_attrs, alternatives from locator_snapshots
      where location = '${story.captureLocation}'
    `);
    expect(snapshotRows.length).toBe(1);
    const attrs = JSON.parse(snapshotRows[0]!.element_attrs as string) as { accessibleName: string };
    const alternatives = JSON.parse(snapshotRows[0]!.alternatives as string) as Array<{ locator: string }>;

    expect(story.aria).toContain(attrs.accessibleName);
    expect(alternatives.some((a) => a.locator.includes(attrs.accessibleName))).toBe(true);
    expect(story.diagnosis.fix.patch).toContain(attrs.accessibleName);
  });
});

describe('authored DOM snapshots (served as trace-extracted)', () => {
  const authored = FAILURE_STORIES.filter((s) => s.domSnapshot);

  test('the locator-centric stories carry an authored failure-time page', () => {
    expect(authored.map((s) => s.clusterId).sort((a, b) => a - b)).toEqual([1, 2, 6, 9]);
    for (const story of authored) {
      expect(story.domSnapshot!.viewport.width).toBeGreaterThan(0);
      expect(story.domSnapshot!.viewport.height).toBeGreaterThan(0);
      expect(story.domSnapshot!.html).toContain('<!DOCTYPE html>');
    }
  });

  test('every named ARIA candidate appears in the authored page', () => {
    for (const story of authored) {
      const candidates = parseAriaCandidates(story.aria);
      expect(candidates.length).toBeGreaterThan(0);
      for (const c of candidates) {
        // Row names are concatenated cell texts — the cells appear, the
        // concatenation does not.
        if (!c.name || c.role === 'row') continue;
        expect(story.domSnapshot!.html, `cluster ${story.clusterId}: ${c.role} "${c.name}"`).toContain(c.name);
      }
    }
  });

  test('cluster 9 keeps the hidden Export CSV button in the DOM but out of the ARIA tree', () => {
    const story = FAILURE_STORIES.find((s) => s.clusterId === 9)!;
    expect(story.domSnapshot!.html).toContain('class="export-btn" hidden');
    expect(story.domSnapshot!.html).toContain('Export CSV');
    expect(story.aria).not.toContain('Export CSV');
  });

  test('storyForCase resolves each authored story from its failing case identity', () => {
    for (const story of authored) {
      for (const fc of story.failingCases) {
        expect(storyForCase(story.projectId, story.specFile, fc.title)).toBe(story);
      }
    }
    expect(storyForCase(999, 'tests/nowhere.spec.ts', 'no such test')).toBeNull();
  });
});

describe('cluster 9 (assertion-captured healing) coherence', () => {
  test('the expect()-captured snapshot sits at the failing call site; the resolved-but-hidden failure is not healed', async () => {
    const story = FAILURE_STORIES.find((s) => s.clusterId === 9)!;
    const rows = q(`
      select * from locator_snapshots
      where location = '${story.captureLocation}'
    `);
    expect(rows.length).toBe(1);
    const raw = rows[0]!;

    // The seeded row is keyed at the expect() call site — the same line the
    // failing case's innermost stack frame points at.
    const failing = story.failingCases[0]!;
    expect(story.captureLocation).toBe(`${story.specFile}:${failing.failingLine}:${failing.column}`);

    const row = {
      id: raw.id,
      testCaseId: raw.test_case_id,
      location: raw.location,
      usedMethod: raw.used_method,
      usedArgs: raw.used_args,
      usedArgsFp: raw.used_args_fp,
      elementTag: raw.element_tag,
      elementAttrs: raw.element_attrs,
      elementText: raw.element_text,
      alternatives: raw.alternatives,
      lastSeenRunId: raw.last_seen_run_id,
      lastSeenAt: null,
    } as unknown as import('~~/server/database/schema').LocatorSnapshotRow;

    // The stored row describes the element the failing assertion targets.
    expect(row.usedMethod).toBe('getByRole');
    const alternatives = JSON.parse(row.alternatives) as Array<{ locator: string }>;
    expect(alternatives.some((a) => a.locator === "locator('.export-btn')")).toBe(true);

    // The call log says the locator resolved (to a hidden button) — the CSS is
    // the bug, not the selector — so the healing gate declines to suggest a
    // replacement even though a snapshot sits at the exact call site.
    const healing = await resolveHealingForCase({ error: failing.error, ariaSnapshot: story.aria }, [row], null);
    expect(healing.applicable).toBe(false);
    expect(healing.reason).toBe('The locator resolved; this is not a locator problem.');
    expect(healing.recommendation).toBeNull();
    expect(healing.failingLocator?.method).toBe('getByRole');
  });
});

describe('cluster embeddings', () => {
  test('the seeded vectors carry the model tag the server writes today', () => {
    const tags = q(`select distinct embedding_model from failure_clusters where embedding is not null`);
    expect(tags).toEqual([{ embedding_model: embeddingModelTag('text-embedding-3-small') }]);
  });
});

describe('evidence timing survives the load-time rebase', () => {
  interface StepRow {
    id: number;
    started_at: number;
    duration: number;
    steps: string;
  }

  // Executed cases only: a didnotrun case has no steps and no span.
  function executedCasesWithSteps(): StepRow[] {
    return q(`
      select id, started_at, duration, steps from test_runs_cases
      where status != 'didnotrun' and duration > 0
        and steps is not null and json_valid(steps) and json_array_length(steps) > 0
    `) as unknown as StepRow[];
  }

  // The rebase shifts started_at and the JSON step timestamps together. If it
  // ever shifts one without the other, every step's absolute startTime lands
  // ~months away from its execution window and the Perfetto export (which
  // clamps each step into that window) collapses them all to the left edge.
  test('every executed step starts within its execution window', () => {
    const rows = executedCasesWithSteps();
    expect(rows.length).toBeGreaterThan(0);

    for (const r of rows) {
      const start = Number(r.started_at);
      const end = start + Number(r.duration);
      const steps = (JSON.parse(r.steps) as Array<{ startTime?: number }>).filter(
        (s) => typeof s.startTime === 'number',
      );
      for (const s of steps) {
        const t = s.startTime!;
        // A generous rounding slack still catches a months-scale desync.
        expect(t, `trc ${r.id}: step startTime before window`).toBeGreaterThanOrEqual(start - 1000);
        expect(t, `trc ${r.id}: step startTime past window`).toBeLessThanOrEqual(end + 1000);
      }
    }
  });

  test('steps spread across the window instead of collapsing to the start', () => {
    const rows = executedCasesWithSteps();
    // The largest step offset, as a fraction of its case duration, across all
    // multi-step executed cases. In the collapsed-to-left failure mode every
    // offset is 0; a healthy seed lays steps end-to-end across the span.
    let maxFraction = 0;
    for (const r of rows) {
      const start = Number(r.started_at);
      const duration = Number(r.duration);
      const steps = (JSON.parse(r.steps) as Array<{ startTime?: number }>).filter(
        (s) => typeof s.startTime === 'number',
      );
      if (steps.length < 2) continue;
      for (const s of steps) maxFraction = Math.max(maxFraction, (s.startTime! - start) / duration);
    }
    expect(maxFraction).toBeGreaterThan(0.5);
  });

  // The failure timeline takes its origin from the earliest timestamp of any
  // lane, so a dialog left on generation time drags the origin ~months back and
  // squashes every other item against the right edge.
  test('every seeded dialog closes within its execution window', () => {
    const rows = q(`
      select id, started_at, duration, dialogs from test_runs_cases
      where dialogs is not null and json_valid(dialogs) and json_array_length(dialogs) > 0
    `);
    expect(rows.length).toBeGreaterThan(0);

    for (const r of rows) {
      const start = Number(r.started_at);
      const end = start + Number(r.duration);
      for (const d of JSON.parse(String(r.dialogs)) as Array<{ closedAt?: number }>) {
        expect(typeof d.closedAt, `trc ${r.id}: dialog without closedAt`).toBe('number');
        expect(d.closedAt!, `trc ${r.id}: dialog closedAt before window`).toBeGreaterThanOrEqual(start);
        expect(d.closedAt!, `trc ${r.id}: dialog closedAt past window`).toBeLessThanOrEqual(end);
      }
    }
  });

  // Catches a timestamp column (or JSON field) added to the generator without a
  // matching rebase statement: after the rebase every timestamp sits near load
  // time, so a value still inside the generation era was never shifted.
  test('no generation-time timestamp survives the rebase', () => {
    const minSec = anchorSec - 2 * 365 * 86_400;
    const isGenerationEra = (n: number) =>
      (n >= minSec && n <= anchorSec) || (n >= minSec * 1000 && n <= anchorSec * 1000 + 999);
    const tables = q(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`).map((r) =>
      String(r.name),
    );
    const stale = new Map<string, string>();
    for (const table of tables) {
      for (const row of q(`select * from "${table}"`)) {
        for (const [column, value] of Object.entries(row)) {
          // Integer columns, and digit runs embedded in JSON/text (bounded so a
          // hex SHA or an identifier never contributes a false match).
          const candidates =
            typeof value === 'number'
              ? [value]
              : typeof value === 'string'
                ? (value.match(/(?<![\w.])\d{10}(?:\d{3})?(?![\w.])/g) ?? []).map(Number)
                : [];
          const hit = candidates.find(isGenerationEra);
          if (hit !== undefined && !stale.has(`${table}.${column}`)) stale.set(`${table}.${column}`, String(hit));
        }
      }
    }
    expect(Object.fromEntries(stale)).toEqual({});
  });

  test('every backend log entry sits within its request span', () => {
    const rows = q(`
      select id, start_time, duration, server_logs from network_requests
      where server_logs is not null and json_valid(server_logs) and json_array_length(server_logs) > 0
    `);
    expect(rows.length).toBeGreaterThan(0);

    for (const r of rows) {
      const start = Number(r.start_time);
      const end = start + Number(r.duration);
      for (const log of JSON.parse(String(r.server_logs)) as Array<{ timestamp: number }>) {
        expect(log.timestamp, `request ${r.id}: backend log before request`).toBeGreaterThanOrEqual(start);
        expect(log.timestamp, `request ${r.id}: backend log after response`).toBeLessThanOrEqual(end);
      }
    }
  });
});

describe('simulator ↔ seed fingerprint parity', () => {
  test('the simulator error strings are identity-equal to the story fixtures they claim to reuse', () => {
    const c1 = FAILURE_STORIES.find((s) => s.clusterId === 1)!;
    const c2 = FAILURE_STORIES.find((s) => s.clusterId === 2)!;
    expect(SIMULATOR_ERRORS.checkoutPayTimeout).toBe(c1.failingCases[0]!.error);
    expect(SIMULATOR_ERRORS.checkoutPayTimeoutPaypal).toBe(c1.failingCases[1]!.error);
    expect(SIMULATOR_ERRORS.emailLabelRenamed).toBe(c2.failingCases[0]!.error);
  });

  test("the simulator's known errors fingerprint identically to their seeded clusters", async () => {
    const cluster1 = q(`select fingerprint from failure_clusters where id = 1`)[0]!.fingerprint as string;
    const cluster2 = q(`select fingerprint from failure_clusters where id = 2`)[0]!.fingerprint as string;

    const timeoutFp = await computeErrorFingerprint(SIMULATOR_ERRORS.checkoutPayTimeout);
    expect(timeoutFp.fingerprint).toBe(cluster1);

    const paypalFp = await computeErrorFingerprint(SIMULATOR_ERRORS.checkoutPayTimeoutPaypal);
    expect(paypalFp.fingerprint).toBe(cluster1);

    const renamedFp = await computeErrorFingerprint(SIMULATOR_ERRORS.emailLabelRenamed);
    expect(renamedFp.fingerprint).toBe(cluster2);
  });
});

/** Finished flake-lab experiments, newest first, in the shape the verified-fix rule reads. */
function seededExperiments(testCaseId?: number) {
  return q(`
    select id, test_case_id, kind, verdict, commit_sha, finished_at from flake_experiments
    where finished_at is not null ${testCaseId == null ? '' : `and test_case_id = ${testCaseId}`}
    order by finished_at desc, id desc
  `).map((r) => ({
    id: Number(r.id),
    testCaseId: Number(r.test_case_id),
    kind: String(r.kind),
    verdict: (r.verdict as string | null) ?? null,
    commit: (r.commit_sha as string | null) ?? null,
    finishedAt: new Date(Number(r.finished_at)),
  }));
}

/** A test's executions, in the shape the retry-pass rule reads. */
function seededExecutions(testCaseId: number) {
  return q(`
    select trc.test_run_id, trc.status, trc.browser_name, trc.passed_after_failure, tr.start_time
    from test_runs_cases trc join test_runs tr on tr.id = trc.test_run_id
    where trc.test_case_id = ${testCaseId}
  `).map((r) => ({
    testCaseId,
    runId: Number(r.test_run_id),
    runStartedAt: new Date(Number(r.start_time) * 1000),
    browserKey: String(r.browser_name ?? ''),
    status: String(r.status),
    passedAfterFailure: Number(r.passed_after_failure) === 1,
  }));
}

describe('flake lab experiments', () => {
  test('every experiment has finished by load time, with its arms', () => {
    const rows = q(`
      select e.id, e.finished_at, (select count(*) from flake_arms a where a.experiment_id = e.id) as arms
      from flake_experiments e
    `);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(Number(r.finished_at), `experiment ${r.id} finishes in the future`).toBeLessThanOrEqual(Date.now());
      expect(Number(r.arms), `experiment ${r.id} has a control and an arm`).toBeGreaterThanOrEqual(2);
    }
  });

  // The Flaky view lists a test under Verified fixed only while no run started
  // after its verify experiment retry-passed; the demo keeps one such test.
  test('a verified fix holds: the test retry-passed before it, and never after', () => {
    const marks = markingExperiments(seededExperiments());
    expect(marks.size).toBeGreaterThan(0);

    for (const [testCaseId, mark] of marks) {
      const executions = seededExecutions(testCaseId);
      expect(firstRetryPassAfter(executions, new Date(0)), `test ${testCaseId} never retry-passed`).not.toBeNull();
      expect(firstRetryPassAfter(executions, mark.finishedAt), `test ${testCaseId} flaked after its fix`).toBeNull();
    }
  });
});

// Every docs page's demo example, every stop of the demo's guided tour and every
// guide anchor's sample opens the entity it names, in the state its sentence
// promises (the `expect` vocabulary of `shared/demo/demo-examples.mjs`).
const EXPECT_KEYS = new Set([
  'testCase',
  'execution',
  'project',
  'cluster',
  'run',
  'diagnosis',
  'fixLanded',
  'issue',
  'declaredMore',
  'lab',
  'resources',
  'incident',
  'runErrors',
  'output',
  'coverageGap',
  'gaps',
  'suspects',
  'coverage',
  'fileCoverage',
  'combinedCoverage',
  'supersededCoverage',
  'insight',
  'labArm',
  'errorSays',
  'shards',
]);
const ROUTE_ENTITIES = [
  { pattern: /^\/test-cases\/(\d+)(?:[?#]|$)/, key: 'testCase' },
  { pattern: /^\/test-run-cases\/(\d+)(?:\/trace)?(?:[?#]|$)/, key: 'execution' },
  {
    pattern: /^\/projects\/(\d+)(?:\/(?:coverage|bug-reports|selections|test-functions|locators|import))?(?:[?#]|$)/,
    key: 'project',
  },
  { pattern: /^\/failure-clusters\/(\d+)(?:[?#]|$)/, key: 'cluster' },
  { pattern: /^\/test-runs\/(\d+)(?:[?#]|$)/, key: 'run' },
] as const;

/** The seeded entity a demo route opens, by its `expect` key and the id in the route; null when it opens none. */
function routeEntity(route: string): { key: (typeof ROUTE_ENTITIES)[number]['key']; id: number } | null {
  for (const { pattern, key } of ROUTE_ENTITIES) {
    const match = pattern.exec(route);
    if (match) return { key, id: Number(match[1]) };
  }
  return null;
}

/**
 * Checks `want` against the seed: the entity `route` opens is the one it names,
 * and every state it promises holds. `label` names the example or the stop.
 */
function expectHoldsInSeed(label: string, route: string, want: DemoExampleExpect): void {
  expect(
    Object.keys(want).filter((k) => !EXPECT_KEYS.has(k)),
    `${label}: expect keys outside the vocabulary`,
  ).toEqual([]);

  const opened = routeEntity(route);
  if (opened) {
    expect(want[opened.key]?.id, `${label}: the route opens the ${opened.key} it expects`).toBe(opened.id);
  }

  if (want.testCase) {
    const [row] = q(`select title from test_cases where id = ${want.testCase.id}`);
    expect(row?.title, `${label}: test case ${want.testCase.id}`).toBe(want.testCase.title);
  }
  if (want.execution) {
    const [row] = q(`
      select tc.title from test_runs_cases trc join test_cases tc on tc.id = trc.test_case_id
      where trc.id = ${want.execution.id}
    `);
    expect(row?.title, `${label}: execution ${want.execution.id}'s test`).toBe(want.execution.title);
  }
  if (want.project) {
    const [row] = q(`select name from projects where id = ${want.project.id}`);
    expect(row?.name, `${label}: project ${want.project.id}`).toBe(want.project.name);
  }
  if (want.run) {
    const [row] = q(
      `select p.name from test_runs r join projects p on p.id = r.project_id where r.id = ${want.run.id}`,
    );
    expect(row?.name, `${label}: run ${want.run.id}'s project`).toBe(want.run.project);
  }
  if (want.resources) {
    expect(want.run, `${label}: resources needs a run`).toBeTruthy();
    const parts = q(`select report from test_run_resource_reports where run_id = ${want.run!.id}`).map(
      (row) => JSON.parse(String(row.report)) as { counts: { leaked: number } },
    );
    const leaks = parts.reduce((sum, part) => sum + part.counts.leaked, 0);
    expect(leaks, `${label}: the run's report names a leak`).toBeGreaterThan(0);
    if (want.resources !== 'leaky') {
      const findings = q(`select report from test_run_resource_reports where run_id = ${want.run!.id}`).flatMap(
        (row) => (JSON.parse(String(row.report)) as { findings: Array<{ verdict: string; tests: number }> }).findings,
      );
      const tests = findings.filter((f) => f.verdict === 'leaked').reduce((sum, f) => sum + f.tests, 0);
      expect(tests, `${label}: the tests its leaks span`).toBe(want.resources.leakedTests);
    }
  }
  if (want.errorSays) {
    expect(want.execution ?? want.cluster, `${label}: errorSays needs an execution or a cluster`).toBeTruthy();
    const errors = (
      want.execution
        ? q(`select error from test_runs_cases where id = ${want.execution.id}`)
        : q(`select error from test_runs_cases where failure_cluster_id = ${want.cluster!.id} and error is not null`)
    ).map((row) => String(row.error));
    for (const said of want.errorSays) {
      expect(
        errors.some((error) => error.includes(said)),
        `${label}: the error says ${said}`,
      ).toBe(true);
    }
  }
  if (want.shards) {
    expect(want.run, `${label}: shards needs a run`).toBeTruthy();
    const [run] = q(
      `select json_array_length(metadata, '$.shards') as count from test_runs where id = ${want.run!.id}`,
    );
    expect(Number(run?.count), `${label}: the run's shards`).toBe(want.shards.count);
    const workers = q(`
      select count(distinct parallel_index) as workers from test_runs_cases
      where test_run_id = ${want.run!.id} and parallel_index is not null group by shard_index
    `).map((row) => Number(row.workers));
    expect(workers, `${label}: each shard's workers`).toEqual(Array(want.shards.count).fill(want.shards.workers));
  }
  if (want.incident) {
    expect(want.run, `${label}: incident needs a run`).toBeTruthy();
    const [row] = q(
      `select json_extract(metadata, '$.incident.rule') as rule, json_extract(metadata, '$.incident.failedTests') as failed,
              json_extract(metadata, '$.incident.executedTests') as executed from test_runs where id = ${want.run!.id}`,
    );
    expect(row?.rule, `${label}: the run is flagged as an incident`).toBeTruthy();
    if (want.incident !== true) {
      expect({ failed: row?.failed, executed: row?.executed }, `${label}: the incident's counts`).toEqual(
        want.incident,
      );
    }
  }
  if (want.runErrors) {
    expect(want.run, `${label}: runErrors needs a run`).toBeTruthy();
    const [row] = q(`select run_errors as errors from test_runs where id = ${want.run!.id}`);
    const errors = row?.errors ? (JSON.parse(String(row.errors)) as Array<{ message: string }>) : [];
    expect(errors.length, `${label}: the run holds errors outside its tests`).toBeGreaterThan(0);
  }
  if (want.output) {
    expect(want.execution, `${label}: output needs an execution`).toBeTruthy();
    const [row] = q(
      `select stdout_payload_id as stdout, stderr_payload_id as stderr from test_runs_cases where id = ${want.execution!.id}`,
    );
    expect(row?.stdout ?? row?.stderr, `${label}: the execution holds what its test wrote`).toBeTruthy();
  }
  if (want.coverageGap) {
    expect(want.run, `${label}: coverageGap needs a run`).toBeTruthy();
    const [row] = q(`select server_coverage_gaps as gaps from test_runs where id = ${want.run!.id}`);
    const gaps = row?.gaps ? (JSON.parse(String(row.gaps)) as Array<{ reason: string }>) : [];
    expect(
      gaps.map((g) => g.reason),
      `${label}: the run's server coverage is incomplete`,
    ).toContain(want.coverageGap);
  }
  if (want.gaps) {
    expect(want.project, `${label}: gaps needs a project`).toBeTruthy();
    for (const detector of want.gaps.detectors) {
      const open = q(
        `select id from scenario_gaps where project_id = ${want.project!.id} and status = 'open' and detector = '${detector}'`,
      );
      expect(open.length, `${label}: an open ${detector} gap`).toBeGreaterThan(0);
    }
  }
  if (want.cluster) {
    expect(q(`select id from failure_clusters where id = ${want.cluster.id}`), `${label}: cluster exists`).toHaveLength(
      1,
    );
    const story = FAILURE_STORIES.find((s) => s.clusterId === want.cluster!.id);
    expect(story?.key, `${label}: cluster ${want.cluster.id}'s story`).toBe(want.cluster.story);
  }
  if (want.diagnosis) {
    expect(want.cluster, `${label}: diagnosis needs a cluster`).toBeTruthy();
    const [{ stored, withPatch }] = q(`
      select count(*) as stored,
        sum(case when status = 'completed' and json_extract(details, '$.suggestedFix.patch') is not null then 1 else 0 end) as withPatch
      from failure_diagnoses where cluster_id = ${want.cluster!.id}
    `) as [{ stored: number; withPatch: number | null }];
    if (want.diagnosis === 'with-patch')
      expect(Number(withPatch), `${label}: a stored diagnosis with a patch`).toBeGreaterThan(0);
    else expect(Number(stored), `${label}: no stored diagnosis`).toBe(0);
  }
  if (want.fixLanded) {
    expect(want.cluster, `${label}: fixLanded needs a cluster`).toBeTruthy();
    const [row] = q(`select fix_landed_at from failure_clusters where id = ${want.cluster!.id}`);
    expect(row?.fix_landed_at, `${label}: the fix landed`).not.toBeNull();
  }
  if (want.issue) {
    expect(want.cluster, `${label}: issue needs a cluster`).toBeTruthy();
    // As clusterKnownIssues reads it: the newest tracker link, else the oldest link from the tests still open, else
    // the oldest link from the tests.
    const [row] = q(`
      select key, provider, status_text from entity_links
      where failure_cluster_id = ${want.cluster!.id} and key is not null
        and (provider = 'jira' or connection_id is not null)
      order by origin in ('annotation', 'tag'),
        case when origin in ('annotation', 'tag') then 0 else -id end,
        coalesce(json_extract(metadata, '$.statusCategory'), '') = 'done',
        id
      limit 1
    `);
    expect(row?.key, `${label}: cluster ${want.cluster!.id}'s tracked issue`).toBe(want.issue.key);
    expect(row?.provider, `${label}: ${want.issue.key} is a Jira issue`).toBe('jira');
    expect(row?.status_text, `${label}: ${want.issue.key}'s status`).toBe(want.issue.status);
  }
  if (want.declaredMore !== undefined) {
    expect(want.cluster, `${label}: declaredMore needs a cluster`).toBeTruthy();
    const [row] = q(`select declared_issues_more from failure_clusters where id = ${want.cluster!.id}`);
    expect(row?.declared_issues_more, `${label}: the keys named and not linked`).toBe(want.declaredMore);
  }
  if (want.suspects) {
    expect(want.cluster, `${label}: suspects needs a cluster`).toBeTruthy();
    const story = FAILURE_STORIES.find((s) => s.clusterId === want.cluster!.id)!;
    const { path, granularity } = want.suspects;
    const covered = story.failingCases
      .flatMap((fc) => storyCoverageFiles(story, fc.frames.at(-1)!.file, fc.title))
      .filter((entry) => (typeof entry === 'string' ? entry : entry.path) === path);
    expect(covered.length, `${label}: the failing tests' coverage names ${path}`).toBeGreaterThan(0);
    if (granularity === 'lines') {
      expect(
        covered.every((entry) => typeof entry !== 'string' && entry.lines.length > 0),
        `${label}: the failing tests' coverage of ${path} names lines`,
      ).toBe(true);
    }
    // The cluster's range runs up to its failing run, which built the story's suspect commit.
    const suspect = SCM_REPOS[story.projectId as keyof typeof SCM_REPOS]!.commits.find(
      (c) => c.sha === story.suspectSha,
    );
    expect(
      suspect?.files.map((f) => f.filename),
      `${label}: the story's suspect commit changes ${path}`,
    ).toContain(path);
    const recorded = q(`
      select id from test_runs_cases
      where failure_cluster_id = ${want.cluster!.id} and coverage_payload_id is not null
    `);
    expect(recorded.length, `${label}: the cluster's executions recorded coverage`).toBeGreaterThan(0);
  }
  if (want.coverage) {
    expect(want.execution, `${label}: coverage needs an execution`).toBeTruthy();
    const [execution] = q(`
      select trc.test_run_id as runId, cp.content as content from test_runs_cases trc
      join case_payloads cp on cp.id = trc.coverage_payload_id
      where trc.id = ${want.execution!.id}
    `);
    expect(execution, `${label}: the execution recorded coverage`).toBeTruthy();
    const ids = (JSON.parse(String(execution!.content)) as number[]).join(',');
    const fragments = q(`select runtime, path, lines from coverage_fragments where id in (${ids})`);
    const server = fragments.filter((f) => f.runtime === 'server');
    expect(server.length, `${label}: server files`).toBe(want.coverage.serverFiles);
    expect(
      server.every((f) => f.lines),
      `${label}: every server file names its lines`,
    ).toBe(true);
    expect(fragments.filter((f) => f.runtime === 'browser').length, `${label}: browser files`).toBe(
      want.coverage.browserFiles,
    );
    if (want.coverage.runCoverage) {
      // The run's own coverage of each file, at a version whose executable lines are stored.
      const run = new Set(
        q(`
          select rc.path from run_coverage rc
          join coverage_executable ce
            on ce.project_id = rc.project_id and ce.runtime = rc.runtime and ce.path = rc.path and ce.blob = rc.blob
          where rc.run_id = ${execution!.runId} and ce.lines is not null
        `).map((r) => String(r.path)),
      );
      for (const f of server) expect(run.has(String(f.path)), `${label}: run coverage of ${f.path}`).toBe(true);
    }
  }
  if (want.combinedCoverage) {
    expect(want.project, `${label}: combinedCoverage needs a project`).toBeTruthy();
    const projectId = want.project!.id;
    const [newest] = q(
      `select commit_sha as sha from coverage_reports where project_id = ${projectId} order by updated_at desc, id desc limit 1`,
    );
    expect(newest, `${label}: the project has a coverage report`).toBeTruthy();
    const sha = String(newest!.sha);
    const reports = q(
      `select suite, inventory_payload_id as inventory from coverage_reports where project_id = ${projectId} and commit_sha = '${sha}'`,
    );
    const runs = `select id from test_runs where project_id = ${projectId} and commit_sha = '${sha}' and is_full_run = 1`;
    const [run] = q(`select count(*) as n from run_coverage where run_id in (${runs})`);
    expect(new Set(reports.map((r) => r.suite)).size + (Number(run?.n) > 0 ? 1 : 0), `${label}: suites`).toBe(
      want.combinedCoverage.suites,
    );
    const inventory = new Set<string>();
    for (const r of reports) {
      if (r.inventory == null) continue;
      const [payload] = q(`select content from case_payloads where id = ${r.inventory}`);
      for (const [path] of JSON.parse(String(payload!.content)) as Array<[string, string]>) inventory.add(path);
    }
    const named = new Set(
      q(`
        select f.path from coverage_report_files f join coverage_reports r on r.id = f.report_id
        where r.project_id = ${projectId} and r.commit_sha = '${sha}'
        union select path from run_coverage where run_id in (${runs})
      `).map((r) => String(r.path)),
    );
    expect([...inventory].filter((p) => !named.has(p)).length, `${label}: files without coverage data`).toBe(
      want.combinedCoverage.filesWithoutData,
    );
  }
  if (want.supersededCoverage) {
    expect(want.project, `${label}: supersededCoverage needs a project`).toBeTruthy();
    const { branch, carried } = want.supersededCoverage;
    const rows = q(
      `select commit_sha as sha, suite, created_at as at from coverage_reports where project_id = ${want.project!.id} and branch = '${branch}' order by created_at desc, id desc`,
    );
    const commits = [...new Set(rows.map((r) => String(r.sha)))];
    expect(commits.length, `${label}: commits with reports on ${branch}`).toBeGreaterThanOrEqual(2);
    const suitesOf = (sha: string) => new Set(rows.filter((r) => r.sha === sha).map((r) => String(r.suite)));
    const [newer, older] = [suitesOf(commits[0]!), suitesOf(commits[1]!)];
    expect(
      [...newer].some((suite) => older.has(suite)),
      `${label}: the newer commit supersedes a report`,
    ).toBe(true);
    expect(older.has(carried) && !newer.has(carried), `${label}: ${carried} is the older commit's alone`).toBe(true);
  }
  if (want.fileCoverage) {
    expect(want.project, `${label}: fileCoverage needs a project`).toBeTruthy();
    const { path, tests, executable } = want.fileCoverage;
    const fragments = q(
      `select id, blob, lines from coverage_fragments where project_id = ${want.project!.id} and path = '${path}'`,
    );
    expect(fragments.length, `${label}: coverage of ${path}`).toBeGreaterThan(0);
    expect(
      fragments.every((f) => f.blob && f.lines),
      `${label}: every coverage of ${path} names lines at a blob`,
    ).toBe(true);
    const [row] = q(`
      select count(distinct test_case_id) as tests from test_coverage
      where branch = '' and fragment_id in (${fragments.map((f) => f.id).join(',')})
    `);
    expect(Number(row?.tests), `${label}: the tests that recorded ${path}`).toBe(tests);
    if (executable) {
      const blobs = [...new Set(fragments.map((f) => `'${String(f.blob)}'`))].join(',');
      const recorded = q(`
        select id from coverage_executable
        where project_id = ${want.project!.id} and path = '${path}' and blob in (${blobs}) and lines is not null
      `);
      expect(recorded.length, `${label}: a run recorded the executable lines of ${path}`).toBeGreaterThan(0);
    }
  }
  if (want.insight === 'divergence') {
    expect(want.execution, `${label}: divergence needs an execution`).toBeTruthy();
    const [row] = q(`
      select trc.test_case_id as testCaseId, trc.status, trc.started_at as startedAt from test_runs_cases trc
      where trc.id = ${want.execution!.id} and trc.coverage_payload_id is not null
    `);
    expect(row?.status, `${label}: the execution failed with coverage`).toBe('failed');
    const passes = q(`
      select id from test_runs_cases where test_case_id = ${row!.testCaseId} and status = 'passed'
        and coverage_payload_id is not null and started_at < ${row!.startedAt}
    `);
    expect(passes.length, `${label}: an earlier passing execution with coverage`).toBeGreaterThan(0);
  }
  if (want.insight === 'path-variation') {
    expect(want.testCase, `${label}: path-variation needs a test case`).toBeTruthy();
    const covered = q(`
      select id from test_runs_cases where test_case_id = ${want.testCase!.id} and coverage_payload_id is not null
    `);
    expect(covered.length, `${label}: executions with coverage`).toBeGreaterThanOrEqual(8);
  }
  if (want.lab) {
    expect(want.testCase, `${label}: lab needs a test case`).toBeTruthy();
    const testCaseId = want.testCase!.id;
    const experiments = seededExperiments(testCaseId);
    const mark = markingExperiments(experiments).get(testCaseId);
    const fix = mark
      ? { flakedAgainAt: firstRetryPassAfter(seededExecutions(testCaseId), mark.finishedAt) ? 'yes' : null }
      : null;
    expect(flakeLabTestState(experiments, fix), `${label}: the test's lab state`).toBe(want.lab);
  }
  if (want.labArm) {
    expect(want.testCase, `${label}: labArm needs a test case`).toBeTruthy();
    const [arm] = q(`
      select a.runs, a.matching_failures as failed from flake_arms a
      join flake_experiments e on e.id = a.experiment_id
      where e.test_case_id = ${want.testCase!.id} and e.finished_at is not null and a.position = 1
      order by e.finished_at desc, e.id desc limit 1
    `);
    expect({ failed: Number(arm?.failed), runs: Number(arm?.runs) }, `${label}: the lab's first arm`).toEqual(
      want.labArm,
    );
  }
}

describe('CI dispatches hold as the server stores them', () => {
  const dispatches = () => q('SELECT * FROM ci_dispatches');

  test('each runs the action the server picks for its run, with the arguments it builds from that run', () => {
    expect(dispatches().length).toBeGreaterThan(0);
    for (const d of dispatches()) {
      const [run] = q(
        `SELECT project_id, environment, environment_id, branch FROM test_runs WHERE id = ${d.source_run_id}`,
      );
      const [project] = q(`SELECT ci_rerun FROM projects WHERE id = ${d.project_id}`);
      const settings = resolveCiActionsSettings(JSON.parse(String(project!.ci_rerun)));
      const pick = pickCiAction(settings, d.kind as CiActionKind, {
        provider: null,
        environment: (run!.environment as string | null) ?? null,
        environmentId: (run!.environment_id as number | null) ?? null,
      });
      expect(pick.action?.id, `dispatch ${d.id}`).toBe(d.action_id);
      const target = pick.action!.target;
      expect(target.type, `dispatch ${d.id}`).toBe('ci-server');
      if (target.type !== 'ci-server') continue;
      // The branch the request sends: none for a job that runs its configured branch.
      const sent = ciServerTemplateValues(
        ciServerTargetOf(target),
        String(d.args),
        String(d.id),
        run!.branch as string,
        null,
      );
      expect(d.ref, `dispatch ${d.id}`).toBe(sent.ref || null);
      const cases = q(
        `SELECT tc.file_path, trc.line, trc.browser_name FROM test_runs_cases trc JOIN test_cases tc ON tc.id = trc.test_case_id
         WHERE trc.test_run_id = ${d.source_run_id} AND trc.failure_cluster_id = ${d.cluster_id} ORDER BY trc.id DESC`,
      ).map((c) => ({
        filePath: String(c.file_path),
        title: '',
        line: c.line as number,
        projectName: (c.browser_name as string | null) ?? null,
      }));
      expect(d.args, `dispatch ${d.id}`).toBe(buildRetryArgs(cases));
    }
  });

  test('each answered one is the dispatch its run matches, and each other one went past the window unanswered', () => {
    for (const d of dispatches()) {
      if (d.run_id == null) {
        expect(d.state).toBe('unreported');
        expect(Date.now() - Number(d.created_at)).toBeGreaterThan(6 * 60 * 60 * 1000);
        continue;
      }
      const [run] = q(`SELECT metadata, branch, start_time, origin FROM test_runs WHERE id = ${d.run_id}`);
      const metadata = JSON.parse(String(run!.metadata)) as {
        piwiOrigin?: { ref?: string };
        ci?: { buildNumber?: string };
      };
      const candidate = {
        id: String(d.id),
        kind: d.kind as CiActionKind,
        provider: d.provider as CiRerunProvider,
        ref: (d.ref as string | null) ?? null,
        files: JSON.parse(String(d.files)) as string[],
        providerRunId: (d.provider_run_id as string | null) ?? null,
        testCaseId: (d.test_case_id as number | null) ?? null,
        state: 'dispatched' as CiDispatchState,
        runId: null,
        at: Number(d.created_at),
      };
      const facts = {
        originRef: metadata.piwiOrigin?.ref ?? null,
        githubRunId: null,
        pipelineId: null,
        buildNumber: metadata.ci?.buildNumber ?? null,
        branch: (run!.branch as string | null) ?? null,
        startedAt: Number(run!.start_time) * 1000,
        files: null,
      };
      expect(matchCiDispatch(facts, [candidate]), `dispatch ${d.id}`).toBe(candidate);
      expect(run!.origin).toBe(d.kind === 'tests' ? 'ci-rerun' : run!.origin);
      expect(d.state).toBe('ended');
    }
  });
});

describe('demo examples hold in the seed', () => {
  test('ids are unique', () => {
    const ids = DEMO_EXAMPLES.map((e) => e.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  // An example on a page that shows no single entity (Home, Analytics, Settings…) expects nothing.
  test.each(DEMO_EXAMPLES.map((e) => [e.id, e] as const))('%s', (id, example) => {
    if (!routeEntity(example.route)) {
      expect(example.expect, `${id}: ${example.route} opens no seeded entity, so the example expects nothing`).toEqual(
        {},
      );
      return;
    }
    expectHoldsInSeed(id, example.route, example.expect);
  });
});

// A stop whose route opens a seeded entity names it, and the seed holds what it
// expects; a stop on a page that shows no single entity (Home, Analytics,
// Setup…) expects nothing.
describe('guided tour stops hold in the seed', () => {
  const routed = TOUR_PROFILES.flatMap((profile) =>
    profile.stops.flatMap((stop) => (stop.route ? [[`${profile.id}/${stop.id}`, stop.route, stop] as const] : [])),
  );

  test.each(routed)('%s', (name, route, stop) => {
    const opened = routeEntity(route);
    if (!opened) {
      expect(stop.expect, `${name}: ${route} opens no seeded entity, so the stop expects nothing`).toBeUndefined();
      return;
    }
    expect(stop.expect, `${name}: ${route} opens a seeded ${opened.key}, so the stop names it`).toBeDefined();
    expectHoldsInSeed(name, route, stop.expect!);
  });
});

// An anchor's sample (`shared/guide-anchors/`) names the entity its route opens,
// and the seed holds what it expects; a sample on a page that shows no single
// entity expects nothing.
describe('guide anchor samples hold in the seed', () => {
  test.each(GUIDE_ANCHORS.map((anchor) => [anchor.id, anchor.sample] as const))('%s', (id, sample) => {
    const opened = routeEntity(sample.route);
    if (!opened) {
      expect(
        sample.expect,
        `${id}: ${sample.route} opens no seeded entity, so the sample expects nothing`,
      ).toBeUndefined();
      return;
    }
    expect(sample.expect, `${id}: ${sample.route} opens a seeded ${opened.key}, so the sample names it`).toBeDefined();
    expectHoldsInSeed(id, sample.route, sample.expect!);
  });
});

// Each named id of demo-refs.mjs opens the entity its name describes: the screenshot
// scenes, the page budgets and the specs that read them state no `expect` of their own.
describe('the named seeded ids hold in the seed', () => {
  const RUNS: Record<keyof typeof DEMO_RUNS, { project: string; status: string }> = {
    checkoutLatest: { project: 'e2e-checkout', status: 'failed' },
    checkoutFailing: { project: 'e2e-checkout', status: 'failed' },
    checkoutChanges: { project: 'e2e-checkout', status: 'failed' },
    checkoutInterrupted: { project: 'e2e-checkout', status: 'interrupted' },
    checkoutTagsCut: { project: 'e2e-checkout', status: 'failed' },
    checkoutIncident: { project: 'e2e-checkout', status: 'failed' },
    apiFailing: { project: 'api-integration', status: 'failed' },
    apiLoginAndOrders: { project: 'api-integration', status: 'failed' },
    componentsModalFailing: { project: 'ui-components', status: 'failed' },
    componentsModalBaseline: { project: 'ui-components', status: 'passed' },
    dashboardUsersBaseline: { project: 'web-dashboard', status: 'passed' },
    mobileFailing: { project: 'mobile-safari', status: 'failed' },
    dashboardMaxFailures: { project: 'web-dashboard', status: 'interrupted' },
    dashboardPassing: { project: 'web-dashboard', status: 'passed' },
    dashboardLeaks: { project: 'web-dashboard', status: 'passed' },
    dashboardChanges: { project: 'web-dashboard', status: 'failed' },
    dashboardCoverageRestart: { project: 'web-dashboard', status: 'failed' },
    editorCancelled: { project: 'e2e-checkout', status: 'cancelled' },
    editorPaused: { project: 'e2e-checkout', status: 'failed' },
    dashboardAllReused: { project: 'web-dashboard', status: 'passed' },
    checkoutPullRequest: { project: 'e2e-checkout', status: 'passed' },
  };
  const EXECUTIONS: Record<keyof typeof DEMO_EXECUTIONS, { title: string; status: string }> = {
    payTimeoutLatest: { title: 'should complete checkout with credit card', status: 'failed' },
    payTimeoutEarlier: { title: 'should complete checkout with credit card', status: 'failed' },
    cartNewFailure: { title: 'should add item to cart', status: 'failed' },
    cartDidNotRun: { title: 'should remove item from cart', status: 'didnotrun' },
    addressPassing: { title: 'should validate required address fields', status: 'passed' },
    payTimeoutFailingRun: { title: 'should complete checkout with credit card', status: 'failed' },
    discountPassedOnRetry: { title: 'should apply discount code', status: 'passed' },
    applePayEmailRenamed: { title: 'should complete checkout with Apple Pay', status: 'failed' },
    creditCardPassing: { title: 'should complete checkout with credit card', status: 'passed' },
    cartTotalPassing: { title: 'should display cart total correctly', status: 'passed' },
    apiLogin500: { title: 'POST /auth/login returns 200 with valid credentials', status: 'failed' },
    apiOrderStatus: { title: 'PUT /orders/:id/status updates order status', status: 'failed' },
    apiAuthMe: { title: 'GET /auth/me returns current user', status: 'failed' },
    modalNeverOpens: { title: 'Modal opens and closes correctly', status: 'failed' },
    modalCssLocator: { title: 'Modal with large content scrolls correctly', status: 'failed' },
    buttonStrictMode: { title: 'Button primary variant renders correctly', status: 'failed' },
    mobileBackGesture: { title: 'Back gesture navigates correctly', status: 'failed' },
    mobileKeyboard: { title: 'Text input shows keyboard on focus', status: 'failed' },
    mobileDatePicker: { title: 'Date picker works correctly', status: 'failed' },
    dashboardCsvExport: { title: 'exports the monthly report as CSV', status: 'failed' },
    ssoPassing: { title: 'signs in with SSO redirect', status: 'passed' },
    usersTablePageSize: { title: 'Users table paginates 25 rows per page', status: 'failed' },
    inviteUserPassing: { title: 'invites a user by email', status: 'passed' },
    darkModeDidNotRun: { title: 'toggles dark mode', status: 'didnotrun' },
    darkModePassedOnRetry: { title: 'toggles dark mode', status: 'passed' },
    darkModeFailedAttempt: { title: 'toggles dark mode', status: 'failed' },
    editorPausedCartTotal: { title: 'should display cart total correctly', status: 'failed' },
    cartRemoveSkipped: { title: 'should remove item from cart', status: 'skipped' },
  };
  const TESTS: Record<keyof typeof DEMO_TESTS, string> = {
    creditCard: 'should complete checkout with credit card',
    discountCode: 'should apply discount code',
    tablePagination: 'Table pagination works correctly',
    pullToRefresh: 'Pull to refresh triggers reload',
    updatesOrganizationName: 'updates the organization name',
    darkMode: 'toggles dark mode',
  };

  test.each(Object.entries(DEMO_RUNS))('run %s', (name, id) => {
    const [row] = q(
      `SELECT p.name AS project, r.status FROM test_runs r JOIN projects p ON p.id = r.project_id WHERE r.id = ${id}`,
    );
    expect(row, `DEMO_RUNS.${name} = ${id}`).toEqual(RUNS[name as keyof typeof DEMO_RUNS]);
  });

  test.each(Object.entries(DEMO_EXECUTIONS))('execution %s', (name, id) => {
    const [row] = q(
      `SELECT t.title, c.status FROM test_runs_cases c JOIN test_cases t ON t.id = c.test_case_id WHERE c.id = ${id}`,
    );
    expect(row, `DEMO_EXECUTIONS.${name} = ${id}`).toEqual(EXECUTIONS[name as keyof typeof DEMO_EXECUTIONS]);
  });

  // What a name's comment promises beyond its project, title and status, as a condition on its row (`r` a run, `c` an
  // execution).
  // The last passing full CI run in a run's environment before it, the baseline its Changes tab reads, passed a test
  // in a Playwright project the run failed it in: the tab lists a new failure.
  const showsNewFailure = `EXISTS (SELECT 1 FROM test_runs_cases e JOIN test_runs_cases p
      ON p.test_case_id = e.test_case_id AND p.browser_name = e.browser_name AND p.status = 'passed'
    WHERE e.test_run_id = r.id AND e.status = 'failed' AND p.test_run_id = (
      SELECT b.id FROM test_runs b WHERE b.project_id = r.project_id AND b.environment = r.environment
        AND b.origin = 'ci' AND b.status = 'passed' AND b.is_full_run = 1 AND b.start_time < r.start_time
      ORDER BY b.start_time DESC LIMIT 1))`;
  const RUN_ROLES: Partial<Record<keyof typeof DEMO_RUNS, string>> = {
    checkoutChanges: showsNewFailure,
    dashboardChanges: showsNewFailure,
    checkoutLatest: `r.start_time = (SELECT max(start_time) FROM test_runs WHERE project_id = 1 AND origin = 'ci')
      AND EXISTS (SELECT 1 FROM files f JOIN test_runs_cases e ON e.id = f.test_runs_case_id
        WHERE e.test_run_id = r.id AND f.subtype = 'video')`,
    checkoutInterrupted: 'r.run_errors IS NOT NULL',
    checkoutTagsCut: `r.metadata LIKE '%tagsTruncated%'`,
    checkoutIncident: `r.metadata LIKE '%"incident"%'`,
    dashboardLeaks: `r.start_time = (SELECT max(start_time) FROM test_runs WHERE project_id = 5 AND origin = 'ci')
      AND EXISTS (SELECT 1 FROM test_run_resource_reports x WHERE x.run_id = r.id)`,
    dashboardCoverageRestart: 'r.shard_total = 2 AND r.server_coverage_gaps IS NOT NULL',
    editorCancelled: `r.continued_in_id = ${DEMO_RUNS.editorPaused}`,
    dashboardAllReused: 'r.reused_count > 0 AND r.total_tests = 0',
    checkoutPullRequest: `r.metadata LIKE '%"prNumber"%' AND r.metadata LIKE '%"baseBranch"%'
      AND EXISTS (SELECT 1 FROM test_runs n WHERE n.project_id = r.project_id AND n.branch = r.branch
        AND n.start_time > r.start_time)`,
  };
  const EXECUTION_ROLES: Partial<Record<keyof typeof DEMO_EXECUTIONS, string>> = {
    payTimeoutLatest: `c.test_run_id = ${DEMO_RUNS.checkoutLatest}
      AND (SELECT count(DISTINCT f.subtype) FROM files f
        WHERE f.test_runs_case_id = c.id AND f.subtype IN ('screenshot', 'trace', 'video')) = 3`,
    payTimeoutEarlier: 'c.is_new_regression = 1',
    cartNewFailure: `c.test_run_id = ${DEMO_RUNS.checkoutLatest}
      AND c.failure_cluster_id IN (SELECT id FROM failure_clusters WHERE first_seen_run_id = ${DEMO_RUNS.checkoutLatest})`,
    cartDidNotRun: `c.test_run_id = ${DEMO_RUNS.checkoutLatest}`,
    addressPassing: `c.test_run_id = ${DEMO_RUNS.checkoutLatest}`,
    payTimeoutFailingRun: `c.test_run_id = ${DEMO_RUNS.checkoutFailing}`,
    discountPassedOnRetry: 'c.retries > 0',
    darkModePassedOnRetry: 'c.retries > 0',
    usersTablePageSize: `c.test_run_id = ${DEMO_RUNS.dashboardCoverageRestart}`,
    inviteUserPassing: `c.test_run_id = ${DEMO_RUNS.dashboardCoverageRestart}`,
    editorPausedCartTotal: `c.test_run_id = ${DEMO_RUNS.editorPaused}`,
  };

  test.each(Object.entries(RUN_ROLES))('run %s holds the role its comment names', (name, condition) => {
    const id = DEMO_RUNS[name as keyof typeof DEMO_RUNS];
    expect(
      q(`SELECT r.id FROM test_runs r WHERE r.id = ${id} AND ${condition}`),
      `DEMO_RUNS.${name} = ${id}`,
    ).toHaveLength(1);
  });

  test.each(Object.entries(EXECUTION_ROLES))('execution %s holds the role its comment names', (name, condition) => {
    const id = DEMO_EXECUTIONS[name as keyof typeof DEMO_EXECUTIONS];
    expect(
      q(`SELECT c.id FROM test_runs_cases c WHERE c.id = ${id} AND ${condition}`),
      `DEMO_EXECUTIONS.${name} = ${id}`,
    ).toHaveLength(1);
  });

  test.each(Object.entries(DEMO_TESTS))('test %s', (name, id) => {
    const [row] = q(`SELECT title FROM test_cases WHERE id = ${id}`);
    expect(row?.title, `DEMO_TESTS.${name} = ${id}`).toBe(TESTS[name as keyof typeof DEMO_TESTS]);
  });

  test('each named cluster is its story’s', () => {
    for (const [story, id] of Object.entries(DEMO_CLUSTERS)) {
      expect(FAILURE_STORIES.find((s) => s.key === story)?.clusterId, story).toBe(id);
    }
  });

  test('the named bug report is the open one of e2e-checkout', () => {
    const [row] = q(
      `SELECT p.name AS project, b.status FROM bug_reports b JOIN projects p ON p.id = b.project_id WHERE b.id = ${DEMO_BUG_REPORTS.checkoutOpen}`,
    );
    expect(row).toEqual({ project: 'e2e-checkout', status: 'open' });
  });
});

// The seeded resource findings are what recordRunResourceFindings would write
// from the seeded reports: one per identity, with the runs that showed it.
describe('resource findings match the seeded reports', () => {
  test('each finding is the identity of the findings its runs reported, and counts those runs', () => {
    const runs = q(`select run_id, report from test_run_resource_reports`) as Array<{ run_id: number; report: string }>;
    expect(runs.length).toBeGreaterThan(0);
    const runsByFingerprint = new Map<string, number[]>();
    for (const run of runs.map((row) => ({
      id: row.run_id,
      report: JSON.parse(row.report) as { findings: WireResourceFinding[] },
    }))) {
      for (const finding of run.report.findings) {
        const fingerprint = resourceFingerprint(finding);
        runsByFingerprint.set(fingerprint, [...(runsByFingerprint.get(fingerprint) ?? []), run.id]);
      }
    }
    const findings = q(
      `select id, fingerprint, occurrences, first_seen_run_id, last_seen_run_id from resource_findings`,
    ) as Array<{
      id: number;
      fingerprint: string;
      occurrences: number;
      first_seen_run_id: number;
      last_seen_run_id: number;
    }>;
    expect(findings.map((f) => f.fingerprint).sort()).toEqual([...runsByFingerprint.keys()].sort());
    for (const finding of findings) {
      const runIds = runsByFingerprint.get(finding.fingerprint)!;
      expect(finding.occurrences, finding.fingerprint).toBe(runIds.length);
      expect(finding.first_seen_run_id, finding.fingerprint).toBe(Math.min(...runIds));
      expect(finding.last_seen_run_id, finding.fingerprint).toBe(Math.max(...runIds));
      const occurrences = q(`select run_id from resource_occurrences where finding_id = ${finding.id}`) as Array<{
        run_id: number;
      }>;
      expect(occurrences.map((o) => o.run_id).sort(), finding.fingerprint).toEqual([...runIds].sort());
    }
  });
});

describe('environments', () => {
  test('each story fails in one environment', () => {
    const rows = q(`SELECT c.failure_cluster_id AS cluster, count(DISTINCT r.environment_id) AS environments
      FROM test_runs_cases c JOIN test_runs r ON r.id = c.test_run_id
      WHERE c.failure_cluster_id IS NOT NULL GROUP BY c.failure_cluster_id`);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.environments, `cluster ${row.cluster as number}`).toBe(1);
  });

  test('the environment a project’s main runs test is the one deployed from main', () => {
    const rows = q(`SELECT DISTINCT r.project_id AS project, e.name, e.description
      FROM test_runs r JOIN environments e ON e.id = r.environment_id
      WHERE r.branch = 'main' AND r.origin = 'ci' AND e.name != 'Production'`);
    expect(rows.length).toBe(5);
    for (const row of rows)
      expect(row.description, `${row.name as string} of project ${row.project as number}`).toMatch(
        /^Deployed from main\b/,
      );
  });

  test('each repository’s commits are by the team that owns the project', () => {
    for (const [projectId, repo] of Object.entries(SCM_REPOS))
      for (const commit of repo.commits)
        expect(DEMO_TEAMS[Number(projectId)]!.members, commit.sha).toContain(commit.author);
  });

  test('the developer persona ran the editor runs; the QA personas own the quarantines and the triaged clusters', () => {
    const byName = (username: string) => demoAccess.users.find((u) => u.username === username)!;
    const developer = byName('riley-dev');
    const qa = [byName('quinn-qa-lead'), byName('jordan-qa')];
    const editorRuns = q(`SELECT reporter_id FROM test_runs WHERE origin = 'editor'`);
    expect(editorRuns.length).toBeGreaterThan(0);
    for (const run of editorRuns) expect(run.reporter_id).toBe(developer.id);
    const quarantines = q('SELECT created_by FROM quarantined_tests');
    expect(quarantines.length).toBeGreaterThan(0);
    for (const row of quarantines) expect(qa.map((u) => u.id)).toContain(row.created_by);
    const assignees = q('SELECT DISTINCT assignee FROM failure_clusters WHERE assignee IS NOT NULL').map(
      (row) => row.assignee,
    );
    expect(assignees).toEqual(expect.arrayContaining(qa.map((u) => u.name)));
    const admin = demoAccess.users.find((u) => u.instanceRole === 'administrator')!;
    expect(assignees.filter((name) => !qa.some((u) => u.name === name))).toEqual([admin.name]);
  });

  test('every run reports the Piwi and Playwright release, and their browsers', () => {
    const versions = q(`SELECT DISTINCT playwright_version AS playwright, reporter_version AS reporter FROM test_runs
      WHERE playwright_version IS NOT NULL OR reporter_version IS NOT NULL`);
    expect(versions).toEqual([{ playwright: DEMO_PLAYWRIGHT_VERSION, reporter: DEMO_PIWI_VERSION }]);
    const browsers = q(`SELECT DISTINCT json_extract(snapshot, '$.browserName') AS engine,
        json_extract(snapshot, '$.browserVersion') AS version
      FROM test_run_environment_snapshots WHERE kind = 'browser'`);
    expect(browsers.length).toBeGreaterThan(0);
    for (const row of browsers)
      expect(row.version, row.engine as string).toBe(
        DEMO_BROWSER_VERSIONS[row.engine as keyof typeof DEMO_BROWSER_VERSIONS],
      );
  });
});

describe('timeline markers', () => {
  // A project's Run trend draws its last 30 runs of the default scope (the default branch, full runs, the default
  // environment when it has one) and the markers of that environment between them; markers within an hour of each
  // other draw as one line on a chart of two weeks.
  test('a Run trend draws at most one marker line for three runs', () => {
    for (const project of q('SELECT id, default_environment_id AS env FROM projects')) {
      const env = project.env as number | null;
      const runs = q(
        `SELECT start_time FROM test_runs WHERE project_id = ${project.id as number}
          AND (branch = 'main' OR branch IS NULL) AND is_full_run = 1 ${env ? `AND environment_id = ${env}` : ''}
          ORDER BY start_time`,
      ).slice(-30);
      if (runs.length === 0) continue;
      const from = Number(runs[0]!.start_time);
      const to = Number(runs.at(-1)!.start_time);
      const times = q(
        `SELECT occurred_at FROM markers WHERE project_id = ${project.id as number}
          ${env ? `AND (environment_id IS NULL OR environment_id = ${env})` : ''}`,
      )
        .map((row) => Number(row.occurred_at))
        .filter((at) => at >= from && at <= to)
        .sort((a, b) => a - b);
      const lines = times.filter((at, i) => i === 0 || at - times[i - 1]! >= 3600).length;
      expect(lines, `project ${project.id as number}`).toBeLessThanOrEqual(Math.ceil(runs.length / 3));
    }
  });

  test('the deploy pipeline of a CI environment deploys the commits that ship code', () => {
    const deploys = q(
      `SELECT m.project_id, m."commit" FROM markers m
        WHERE m.category = 'deploy' AND m."commit" IS NOT NULL AND m.environment != 'production'`,
    );
    expect(deploys.length).toBeGreaterThan(0);
    for (const deploy of deploys) {
      const commit = SCM_REPOS[deploy.project_id as number]!.commits.find((c) => c.sha === deploy.commit);
      expect(commit, String(deploy.commit)).toBeTruthy();
      expect(commit!.message, String(deploy.commit)).not.toMatch(/^(test|chore)(\(.*\))?:/);
    }
  });
});

describe('Test Map evidence', () => {
  test('a success-only gap counts the requests of the newest 30 runs its detector reads', () => {
    const gaps = q(
      `SELECT project_id, key, evidence FROM scenario_gaps WHERE detector = 'success-only' AND project_id = 1`,
    );
    expect(gaps.length).toBeGreaterThan(0);
    for (const gap of gaps) {
      const [method, path] = String(gap.key).split(' ');
      const [row] = q(`SELECT count(*) AS n FROM network_requests n
        WHERE n.method = '${method}' AND n.url LIKE '%${path}' AND n.test_run_id IN (
          SELECT id FROM test_runs WHERE project_id = ${gap.project_id as number} AND origin = 'ci' AND branch = 'main'
            AND json_extract(metadata, '$.incident') IS NULL
          ORDER BY start_time DESC LIMIT 30)`);
      expect(JSON.parse(String(gap.evidence))[0], String(gap.key)).toContain(`Observed ${row!.n as number} times`);
    }
  });
});

describe('environment incidents', () => {
  // The seeded flag is written by hand; the classifier must reach the same
  // verdict from the seeded failures, and flag no other run.
  // The failed requests of an execution's network capture, as the classifier reads them.
  const failedRequestsOf = (executionId: number) =>
    q(`select url, status, failure from network_requests where test_runs_case_id = ${executionId}
       and (failure is not null or status in (${GATEWAY_STATUSES.join(', ')}))`).map((r) => ({
      url: r.url as string | null,
      status: r.status as number,
      failure: r.failure as string | null,
    }));

  test('the classifier flags the seeded incident run, with its reason, and no other run', () => {
    const runs = q('select id, passed_tests, failed_tests, metadata from test_runs order by id');
    const flagged: number[] = [];
    for (const run of runs) {
      const rows = q(
        `select id, test_case_id, status, error from test_runs_cases where test_run_id = ${run.id as number}`,
      );
      const passed = new Set(rows.filter((r) => r.status === 'passed').map((r) => r.test_case_id));
      // One failure of each test that never passed in the run, as the server loads them.
      const byCase = new Map<unknown, (typeof rows)[number]>();
      for (const r of rows) {
        if (r.status !== 'failed' || passed.has(r.test_case_id)) continue;
        const seen = byCase.get(r.test_case_id);
        if (!seen || (!seen.error && r.error)) byCase.set(r.test_case_id, r);
      }
      const failures = [...byCase.values()].map((r) => ({
        error: r.error as string,
        failedRequests: failedRequestsOf(r.id as number),
      }));
      const metadata = JSON.parse((run.metadata as string) ?? 'null');
      const verdict = classifyRunHealth({
        runId: run.id as number,
        executedTests: (run.passed_tests as number) + (run.failed_tests as number),
        failedTests: run.failed_tests as number,
        failures,
        baseUrls: runBaseUrls(metadata),
      });
      if (verdict) {
        flagged.push(run.id as number);
        expect(metadata?.incident, `run ${run.id as number} carries the flag`).toMatchObject({
          rule: verdict.rule,
          reason: verdict.reason,
          host: verdict.host,
        });
      } else {
        expect(metadata?.incident, `run ${run.id as number} carries no flag`).toBeUndefined();
      }
    }
    expect(flagged).toHaveLength(1);
    const markers = q(`select run_id from markers where category = 'incident' and run_id is not null`);
    expect(markers.map((m) => m.run_id)).toEqual(flagged);
  });

  test("the incident run's network capture holds each failing test's refused navigation", () => {
    const rows = q(`
      select trc.id from test_runs_cases trc join test_runs r on r.id = trc.test_run_id
      where json_extract(r.metadata, '$.incident') is not null and trc.status = 'failed'`);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(failedRequestsOf(row.id as number), `trc ${row.id as number}`).toEqual([
        expect.objectContaining({ status: 0, failure: 'net::ERR_CONNECTION_REFUSED' }),
      ]);
    }
  });

  test('the incident run gets no regression signal', () => {
    const rows = q(`
      select count(*) as n from test_runs_cases trc join test_runs r on r.id = trc.test_run_id
      where json_extract(r.metadata, '$.incident') is not null and trc.is_new_regression = 1`);
    expect(rows[0]!.n).toBe(0);
  });
});

describe('keys in test tags', () => {
  test('the checkout project stores both patterns, each reads its own seeded tag and no tag matches both', () => {
    const [project] = q('select tag_keys from projects where id = 1');
    const patterns = JSON.parse(String(project!.tag_keys)) as { issue: string; testCase: string };
    expect(validateTagKeyPattern(patterns.issue).ok).toBe(true);
    expect(validateTagKeyPattern(patterns.testCase).ok).toBe(true);

    const tagged = q('select distinct tags from test_cases where project_id = 1 and tags is not null');
    const tags = tagged.flatMap((row) => JSON.parse(String(row.tags)) as string[]);
    expect(tags.filter((tag) => new RegExp(patterns.issue).test(tag)).sort()).toEqual([
      'DEMO-52',
      'DEMO-53',
      'SHOP-1234',
    ]);
    // SHOP-T124 is a key the test management catalog does not hold: the mapping summary's unknown-key state.
    expect(tags.filter((tag) => new RegExp(patterns.testCase).test(tag))).toEqual(['SHOP-T123', 'SHOP-T124']);
    expect(
      tagged.flatMap((row) =>
        overlappingTagKeys(JSON.parse(String(row.tags)) as string[], patterns.issue, patterns.testCase),
      ),
    ).toEqual([]);
  });

  test('the other projects leave them off', () => {
    expect(q('select id from projects where id <> 1 and tag_keys is not null')).toEqual([]);
  });
});

describe('the test management binding of the checkout project', () => {
  test('is bound to the canned Zephyr Scale connection, with the dry run on and tags as the key source', () => {
    const rows = q('select * from project_test_management');
    expect(rows).toHaveLength(1);
    const [binding] = rows;
    expect(binding).toMatchObject({
      project_id: 1,
      connection_id: DEMO_TEST_MANAGEMENT_CONNECTION_ID,
      provider_project_key: DEMO_TEST_MANAGEMENT_PROJECT_KEY,
      enabled: 1,
      dry_run: 1,
    });
    expect(JSON.parse(String(binding!.key_sources))).toEqual({ tags: true, externalId: false });
    // The binding's foreign key needs the row, though the demo lists its connections from memory. No token is stored.
    expect(q('select id, provider, credentials from integration_connections')).toEqual([
      { id: DEMO_TEST_MANAGEMENT_CONNECTION_ID, provider: 'zephyr-scale', credentials: null },
    ]);
  });

  test('has a catalog whose key a seeded test carries, and a test key the catalog leaves out', () => {
    const catalog = q('select key from test_management_cases order by key').map((row) => String(row.key));
    expect(catalog).toEqual(DEMO_TEST_MANAGEMENT_CASES.map((c) => c.key).sort());
    const tagged = q('select tags from test_cases where project_id = 1 and tags is not null').flatMap(
      (row) => JSON.parse(String(row.tags)) as string[],
    );
    expect(tagged).toContain('SHOP-T123');
    expect(catalog).toContain('SHOP-T123');
    expect(tagged).toContain(DEMO_UNKNOWN_TEST_CASE_KEY);
    expect(catalog).not.toContain(DEMO_UNKNOWN_TEST_CASE_KEY);
  });

  test('the catalog was read hours ago, inside the day after which the hourly task would read it again', () => {
    const [info] = q('select min(fetched_at) as at, max(fetched_at) as latest from test_management_cases');
    const [read] = q('select fetched_at as at from test_management_catalog_reads');
    expect(Number(read!.at)).toBe(Number(info!.latest));
    const ageMs = Date.now() - Number(info!.latest);
    expect(ageMs).toBeGreaterThan(0);
    expect(ageMs).toBeLessThan(24 * 60 * 60 * 1000);
  });
});

describe('the results syncs of the checkout project', () => {
  const syncs = () =>
    q(
      `select a.*, r.branch, r.status as run_status, r.is_full_run, r.start_time from integration_actions a
       join test_runs r on r.id = a.entity_id where a.kind = 'sync-results' order by r.start_time desc`,
    );
  const read = (value: unknown) => JSON.parse(String(value)) as Record<string, any>;

  test('are of whole runs on the default branch that ended, one each: a dry run, a sent run, an unknown outcome', () => {
    const rows = syncs();
    expect(rows.map((row) => `${row.status}:${read(row.result).dryRun ? 'dry' : 'live'}`)).toEqual([
      'done:dry',
      'done:live',
      'failed:live',
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({
        entity_type: 'test_run',
        project_id: 1,
        connection_id: DEMO_TEST_MANAGEMENT_CONNECTION_ID,
      });
      expect(row.branch).toBe('main');
      expect(row.is_full_run).toBe(1);
      expect(['passed', 'failed']).toContain(row.run_status);
      expect(row.dedupe_key).toBe(`sync-results:test_run:${row.entity_id}:conn${DEMO_TEST_MANAGEMENT_CONNECTION_ID}`);
    }
  });

  test('send the catalog keys of the run and list the one it leaves out', () => {
    for (const row of syncs()) {
      const payload = read(row.payload);
      expect(payload.results.map((r: { key: string }) => r.key)).toEqual(['SHOP-T123']);
      expect(payload.unknownKeys).toEqual([DEMO_UNKNOWN_TEST_CASE_KEY]);
      expect(payload.counts.passed + payload.counts.failed).toBe(payload.results.length);
    }
  });

  test('keep what each state needs: a dry run its payload, a sent run its test run and link, an unknown outcome its start', () => {
    const [dry, sent, unknown] = syncs();
    expect(read(dry!.result).payload.results).toHaveLength(1);
    expect(read(dry!.result).runKey).toBeUndefined();
    const result = read(sent!.result);
    expect(result.runKey).toMatch(new RegExp(`^${DEMO_TEST_MANAGEMENT_PROJECT_KEY}-R\\d+$`));
    const links = q(`select * from entity_links where provider = 'zephyr-scale'`);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ test_run_id: sent!.entity_id, key: result.runKey, url: result.runUrl });
    expect(read(unknown!.result).uploadStartedAt).toBeGreaterThan(0);
    expect(read(unknown!.result).runKey).toBeUndefined();
    expect(String(unknown!.error)).toContain('Outcome unknown');
  });

  test('ended after their run started and before now', () => {
    for (const row of syncs()) {
      expect(Number(row.created_at)).toBeGreaterThan(Number(row.start_time) * 1000);
      expect(Number(row.finished_at)).toBeLessThan(Date.now());
      expect(new Date(read(row.payload).startedAt).getTime()).toBe(Number(row.start_time) * 1000);
    }
  });
});

describe('the seed loaded through libsql, as app:seed:dev and the server load it', () => {
  // libsql bundles an older SQLite than sql.js, and the load-time rebase
  // rewrites the JSON arrays element by element: every element must come back
  // an object, or REST and MCP read a string spelled out character by character.
  test('every JSON array element stays an object through the rebase', async () => {
    const { createClient } = await import('@libsql/client');
    const client = createClient({ url: ':memory:' });
    try {
      await client.executeMultiple(seedSql);
      const columns: Array<[string, string]> = [
        ['test_runs_cases', 'steps'],
        ['test_runs_cases', 'step_events'],
        ['test_runs_cases', 'attempts'],
        ['test_runs_cases', 'console_logs'],
        ['test_runs_cases', 'dialogs'],
        ['network_requests', 'server_logs'],
      ];
      for (const [table, column] of columns) {
        const res = await client.execute(`select t.id, e.type from ${table} t, json_each(t.${column}) e
          where t.${column} is not null and json_valid(t.${column}) and e.type <> 'object'`);
        expect(res.rows, `${table}.${column}: elements that are not objects`).toEqual([]);
      }
      // A test the serial cascade never ran keeps its attempt, with no start time.
      const res = await client.execute(`select attempts from test_runs_cases
        where status = 'didnotrun' and attempts is not null limit 1`);
      expect(JSON.parse(String(res.rows[0]!.attempts))).toEqual([
        { retry: 0, status: 'didnotrun', duration: 0, startedAt: null },
      ]);
    } finally {
      client.close();
    }
  }, 60_000);
});

describe('one model per test', () => {
  const MODELED_PROJECTS = [1, 2, 3, 4];
  /** Each modeled test's newest passing execution: its id, its steps and its requests, path and status. */
  const passing = () =>
    q(`SELECT tc.project_id AS project, tc.title, trc.id, trc.steps FROM test_runs_cases trc
        JOIN test_cases tc ON tc.id = trc.test_case_id JOIN test_runs r ON r.id = trc.test_run_id
       WHERE trc.status = 'passed' AND r.origin = 'ci' AND tc.project_id IN (${MODELED_PROJECTS.join(',')})
         AND trc.started_at = (SELECT max(o.started_at) FROM test_runs_cases o JOIN test_runs orr ON orr.id = o.test_run_id
                                WHERE o.test_case_id = trc.test_case_id AND o.status = 'passed' AND orr.origin = 'ci')`).map(
      (row) => {
        const requests =
          q(`SELECT method, url, status FROM network_requests WHERE test_runs_case_id = ${row.id as number}
                             ORDER BY start_time, id`).map((r) => {
            const url = new URL(r.url as string);
            return `${r.method as string} ${url.pathname}${url.search} ${r.status as number}`;
          });
        return {
          project: row.project as number,
          title: row.title as string,
          steps: JSON.parse(row.steps as string) as Array<Record<string, unknown>>,
          requests,
        };
      },
    );

  test('a test whose title names a route calls it', () => {
    let checked = 0;
    for (const row of passing()) {
      const [, method, path] = /^(GET|POST|PUT|PATCH|DELETE) (\/\S*)/.exec(row.title) ?? [];
      if (!method || !path) continue;
      checked++;
      const route = new RegExp(`^${method} ${path.replace(/:\w+/g, '[^/?]+')}(\\?|\\s)`);
      expect(
        row.requests.some((r) => route.test(r)),
        row.title as string,
      ).toBe(true);
    }
    expect(checked).toBeGreaterThan(10);
  });

  test('two tests of a project make the same requests only when they open the same pages', () => {
    const rows = passing();
    const opened = (row: (typeof rows)[number]) =>
      row.steps.filter((step) => step.category === 'navigation').map((step) => step.subtitle);
    for (const a of rows) {
      for (const b of rows) {
        if (a.project !== b.project || (a.title as string) >= (b.title as string)) continue;
        if (a.requests.join('\n') !== b.requests.join('\n')) continue;
        expect(opened(a), `${a.title as string} / ${b.title as string}`).toEqual(opened(b));
      }
    }
    for (const project of MODELED_PROJECTS) {
      const lists = new Set(rows.filter((row) => row.project === project).map((row) => row.requests.join('\n')));
      expect(lists.size, `project ${project}`).toBeGreaterThan(1);
    }
  });

  test('every locator a story fails on is one its test uses when it passes', () => {
    const rows = passing();
    let checked = 0;
    for (const story of FAILURE_STORIES.filter((s) => MODELED_PROJECTS.includes(s.projectId))) {
      for (const failing of story.failingCases) {
        const locator = failing.call?.params?.locator;
        if (!locator) continue;
        checked++;
        const row = rows.find((r) => r.project === story.projectId && r.title === failing.title);
        expect(
          row?.steps.some((step) => (step.params as Record<string, unknown> | undefined)?.locator === locator),
          `${failing.title}: ${locator as string}`,
        ).toBe(true);
      }
    }
    expect(checked).toBeGreaterThan(5);
  });

  test('a test is declared on the line its spec source declares it', () => {
    for (const project of DEMO_PROJECTS) {
      for (const c of project.cases) {
        const source = SOURCE_FILES[c.file];
        if (!source) continue;
        // `test(…)`, or `test.fixme(…)` and the other modifiers.
        const quoted = `('${c.title.replace(/'/g, "\\'")}'`;
        const line = source.findIndex((l) => /^\s*test(\.\w+)?\(/.test(l) && l.includes(quoted)) + 1;
        expect(line, `${c.file}: ${c.title}`).toBeGreaterThan(0);
        expect(c.declLine, `${c.file}: ${c.title}`).toBe(line);
        expect(c.declColumn, `${c.file}: ${c.title}`).toBe(source[line - 1]!.indexOf('test') + 1);
      }
    }
  });

  test('every call a story fails on is a step of its test model, at the same column', () => {
    for (const story of FAILURE_STORIES.filter((s) => MODELED_PROJECTS.includes(s.projectId))) {
      for (const failing of story.failingCases) {
        const steps = testModelSteps(story.projectId, failing.title, 'https://example.test') ?? [];
        expect(
          steps.map((step) => step.location),
          `${failing.title}`,
        ).toContain(failing.call?.location);
      }
    }
  });

  const failed = () =>
    q(`SELECT trc.id, trc.steps, trc.error, trc.started_at, trc.page_state, tc.project_id AS project, tc.title
         FROM test_runs_cases trc JOIN test_cases tc ON tc.id = trc.test_case_id
        WHERE trc.status IN ('failed', 'timedOut') AND trc.error IS NOT NULL
          AND tc.project_id IN (${MODELED_PROJECTS.join(',')})`).map((row) => ({
      id: row.id as number,
      project: row.project as number,
      title: row.title as string,
      error: row.error as string,
      steps: JSON.parse(row.steps as string) as Array<{ startTime: number; duration: number; location?: string }>,
      pageUrl: row.page_state ? (JSON.parse(row.page_state as string) as { url: string }).url : null,
    }));

  test('a failing execution ends on the call its error names', () => {
    const rows = failed();
    expect(rows.length).toBeGreaterThan(50);
    const wrong = rows.filter((row) => row.steps.at(-1)?.location !== extractErrorLocation(row.error));
    expect(wrong.slice(0, 5).map((row) => `${row.id} ${row.title}`)).toEqual([]);
  });

  test('a failing execution makes no request once its failing call is over, and ends on a page it reached', () => {
    for (const row of failed()) {
      const last = row.steps.at(-1)!;
      const late = q(`SELECT method, url FROM network_requests
        WHERE test_runs_case_id = ${row.id} AND start_time > ${last.startTime + last.duration}`);
      expect(late, `${row.id} ${row.title}`).toEqual([]);
      if (!row.pageUrl) continue;
      const stop = testModelStepIndex(row.project, row.title, extractErrorLocation(row.error) ?? undefined);
      const reached = (testModelPages(row.project, row.title, stop) ?? []).map((path) => path.split('?')[0]);
      expect(reached, `${row.id} ${row.title}`).toContain(new URL(row.pageUrl).pathname);
    }
  });

  test('a request of a passing execution starts once the step that makes it has started', () => {
    const requestsOf = new Map<number, Row[]>();
    for (const request of q(`SELECT nr.test_runs_case_id AS execution, nr.method, nr.url, nr.start_time
        FROM network_requests nr JOIN test_runs r ON r.id = nr.test_run_id
       WHERE r.project_id IN (${MODELED_PROJECTS.join(',')}) ORDER BY nr.id`)) {
      const list = requestsOf.get(request.execution as number) ?? [];
      list.push(request);
      requestsOf.set(request.execution as number, list);
    }
    // A CI rerun's executions carry no requests.
    const rows = q(`SELECT trc.id, trc.steps, tc.project_id AS project, tc.title FROM test_runs_cases trc
        JOIN test_cases tc ON tc.id = trc.test_case_id JOIN test_runs r ON r.id = trc.test_run_id
       WHERE trc.status = 'passed' AND r.origin <> 'ci-rerun' AND tc.project_id IN (${MODELED_PROJECTS.join(',')})`);
    expect(rows.length).toBeGreaterThan(500);
    for (const row of rows) {
      const steps = JSON.parse(row.steps as string) as Array<{ startTime: number; location?: string }>;
      const locations = (testModelSteps(row.project as number, row.title as string, '') ?? []).map((s) => s.location);
      const model = testModelRequests(row.project as number, row.title as string, '') ?? [];
      const stored = requestsOf.get(row.id as number) ?? [];
      expect(stored.length, `${row.id as number} ${row.title as string}`).toBe(model.length);
      stored.forEach((request, i) => {
        const step = steps.find((s) => s.location === locations[model[i]!.step]);
        expect(request.method, `${row.title as string} #${i}`).toBe(model[i]!.method);
        expect(request.start_time as number, `${row.id as number}: ${request.url as string}`).toBeGreaterThanOrEqual(
          step!.startTime,
        );
      });
    }
  });

  test('a request of a passing execution or a flaky failed attempt answers before the execution ends', () => {
    const late = q(`SELECT trc.id, tc.title, nr.url FROM network_requests nr
        JOIN test_runs_cases trc ON trc.id = nr.test_runs_case_id JOIN test_cases tc ON tc.id = trc.test_case_id
       WHERE tc.project_id IN (${MODELED_PROJECTS.join(',')}) AND nr.start_time + nr.duration > trc.started_at + trc.duration
         AND (trc.status = 'passed' OR EXISTS (SELECT 1 FROM test_runs_cases o WHERE o.test_run_id = trc.test_run_id
              AND o.test_case_id = trc.test_case_id AND o.status = 'passed'))`);
    expect(late.slice(0, 8)).toEqual([]);
  });

  test('a page view is logged once its page’s document has answered', () => {
    let checked = 0;
    for (const row of q(`SELECT trc.id, json_extract(j.value, '$.text') AS text, json_extract(j.value, '$.timestamp') AS at
        FROM test_runs_cases trc, json_each(trc.console_logs) j
       WHERE trc.console_logs IS NOT NULL AND json_extract(j.value, '$.text') LIKE '[analytics] page view: %'`)) {
      const path = (row.text as string).replace('[analytics] page view: ', '');
      const [document] = q(`SELECT start_time + duration AS answered FROM network_requests
        WHERE test_runs_case_id = ${row.id as number} AND resource_type = 'document' AND url LIKE '%${path}'
        ORDER BY start_time LIMIT 1`);
      expect(row.at as number, `${row.id as number} ${path}`).toBeGreaterThan(document!.answered as number);
      checked++;
    }
    expect(checked).toBeGreaterThan(20);
  });

  test('the request a flaky test’s failed attempt waited on answers after its assertion gave up', () => {
    const waitedOn: Record<string, RegExp> = {
      'should apply discount code': /\/api\/cart$/,
      'Table pagination works correctly': /\/api\/table\/rows\?page=2$/,
    };
    let checked = 0;
    for (const row of failed().filter((r) => waitedOn[r.title])) {
      const last = row.steps.at(-1)!;
      const request = q(`SELECT url, start_time + duration AS ended FROM network_requests
        WHERE test_runs_case_id = ${row.id} ORDER BY start_time DESC`).find((r) =>
        waitedOn[row.title]!.test(r.url as string),
      );
      expect(request?.ended as number, `${row.id} ${row.title}`).toBeGreaterThan(last.startTime + last.duration);
      checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });

  test('a request, a page and a console line are on the host of their run’s environment', () => {
    const scoped = `r.project_id IN (${MODELED_PROJECTS.join(',')})`;
    const urls = [
      ...q(`SELECT nr.url, r.project_id AS project, r.environment FROM network_requests nr
        JOIN test_runs r ON r.id = nr.test_run_id WHERE ${scoped}`),
      ...q(`SELECT json_extract(trc.page_state, '$.url') AS url, r.project_id AS project, r.environment
        FROM test_runs_cases trc JOIN test_runs r ON r.id = trc.test_run_id
        WHERE ${scoped} AND trc.page_state IS NOT NULL`),
      ...q(`SELECT json_extract(j.value, '$.location') AS url, r.project_id AS project, r.environment
        FROM test_runs_cases trc JOIN test_runs r ON r.id = trc.test_run_id, json_each(trc.console_logs) j
        WHERE ${scoped} AND trc.console_logs IS NOT NULL AND json_extract(j.value, '$.location') LIKE 'http%'`),
      ...q(`SELECT json_extract(j.value, '$.params.url') AS url, r.project_id AS project, r.environment
        FROM test_runs_cases trc JOIN test_runs r ON r.id = trc.test_run_id, json_each(trc.steps) j
        WHERE ${scoped} AND json_extract(j.value, '$.params.url') IS NOT NULL`),
    ];
    expect(urls.length).toBeGreaterThan(1000);
    const hostsOf = (project: number, environment: string) =>
      [0, 1].map((i) => projectOrigin(project, environment, i)).flatMap((o) => (o ? [new URL(o).host] : []));
    const wrong = urls.filter(
      (row) => !hostsOf(row.project as number, row.environment as string).includes(new URL(row.url as string).host),
    );
    expect(wrong.slice(0, 5)).toEqual([]);
  });

  test('a video shows its own project’s test: its story’s clip, or the clip recorded for that test', () => {
    const storyClips = new Map(
      FAILURE_STORIES.filter((s) => s.media?.video).map((s) => [`demo/videos/${s.media!.video}`, s]),
    );
    const rows = q(`SELECT f.path, tc.project_id AS project, tc.title, trc.failure_cluster_id AS cluster
      FROM files f JOIN test_runs_cases trc ON trc.id = f.test_runs_case_id JOIN test_cases tc ON tc.id = trc.test_case_id
      WHERE f.path LIKE 'demo/videos/%'`);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const story = storyClips.get(row.path as string);
      const own = TEST_CLIPS[row.project as number]?.[row.title as string];
      const label = `${row.title as string}: ${row.path as string}`;
      if (story) {
        expect(story.projectId, label).toBe(row.project);
        expect(story.clusterId, label).toBe(row.cluster);
        expect(
          story.failingCases.map((c) => c.title),
          label,
        ).toContain(row.title);
      } else expect(`demo/videos/${own}`, label).toBe(row.path);
    }
  });
});

// The checkout repository's pull requests ran CI on their own branch: each run, the gate's evaluation of it and the
// comment posted for it agree, and the hand-back outcomes of the gate and of auto-heal name rows that exist.
describe('pull request runs, the merge gate and auto-heal', () => {
  const json = <T>(value: unknown) => JSON.parse(value as string) as T;
  const pullRequests = SCM_REPOS[1]!.pullRequests ?? [];

  test('a pull request run is on its branch, at one of its commits, from its CI job', () => {
    const runs = q(
      `SELECT id, branch, commit_sha, metadata FROM test_runs WHERE json_extract(metadata, '$.scm.prNumber') IS NOT NULL`,
    );
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) {
      const meta = json<{ scm: { prNumber: number; branch: string }; ci: { jobName: string } }>(run.metadata);
      const pull = pullRequests.find((pr) => pr.number === meta.scm.prNumber);
      expect(pull, `run ${run.id}`).toBeTruthy();
      expect([run.branch, meta.scm.branch]).toEqual([pull!.branch, pull!.branch]);
      expect(pull!.commits.map((c) => c.sha)).toContain(run.commit_sha);
      expect(meta.ci.jobName).toBe(`checkout/PR-${pull!.number}`);
    }
  });

  test('a gate evaluation is of its pull request’s run, fails on its violations, and an override escaped on main', () => {
    const evaluations = q(
      `SELECT g.*, r.metadata, r.start_time FROM gate_evaluations g JOIN test_runs r ON r.id = g.run_id`,
    );
    expect(evaluations.length).toBeGreaterThan(0);
    for (const e of evaluations) {
      expect(json<{ scm: { prNumber: number } }>(e.metadata).scm.prNumber, `evaluation ${e.id}`).toBe(e.pr_number);
      const violations = json<unknown[]>(e.violations);
      expect(e.verdict).toBe(violations.length > 0 ? 'failed' : 'passed');
      expect(
        q(`SELECT id FROM pr_feedback_posts WHERE run_id = ${e.run_id} AND pr_number = ${e.pr_number}`),
      ).toHaveLength(1);
      if (!e.overridden) continue;
      expect(e.pr_state).toBe('merged');
      const [escape] = q(`SELECT id, branch, start_time FROM test_runs WHERE id = ${e.escaped_run_id}`);
      expect(escape!.branch).toBe(SCM_REPOS[1]!.defaultBranch);
      expect(Number(escape!.start_time) * 1000).toBeGreaterThan(Number(e.pr_settled_at));
      const clusters = json<number[]>(e.cluster_ids);
      expect(
        q(
          `SELECT id FROM test_runs_cases WHERE test_run_id = ${escape!.id} AND failure_cluster_id IN (${clusters.join(',')})`,
        ).length,
      ).toBeGreaterThan(0);
    }
  });

  test('every gate and auto-heal outcome names a stored evaluation or heal action, with its pull request', () => {
    const outcomes = q(
      `SELECT kind, subject_id, details FROM handback_outcomes WHERE kind IN ('gate', 'auto-heal-pr')`,
    );
    expect(outcomes.length).toBeGreaterThan(0);
    for (const o of outcomes) {
      const [row] =
        o.kind === 'gate'
          ? q(`SELECT pr_number pr FROM gate_evaluations WHERE id = ${o.subject_id}`)
          : q(`SELECT json_extract(result, '$.prNumber') pr FROM heal_actions WHERE id = ${o.subject_id}`);
      expect(row, `${o.kind} ${o.subject_id}`).toBeTruthy();
      expect(json<{ prNumber: number }>(o.details).prNumber).toBe(row!.pr);
    }
  });

  test('a heal action edits the call site a failure of its run stops at, as auto-heal builds it', () => {
    const actions = q(
      `SELECT h.run_id, h.payload, r.project_id, r.is_full_run, r.branch, r.start_time FROM heal_actions h JOIN test_runs r ON r.id = h.run_id`,
    );
    expect(actions.length).toBeGreaterThan(0);
    const [settings] = q(`SELECT value FROM app_settings WHERE key = 'auto_heal'`);
    const autoHeal = json<{ enabled: boolean; projects: number[]; minScore: number; commitMessage: string }>(
      settings!.value,
    );
    expect(autoHeal.enabled).toBe(true);
    for (const action of actions) {
      expect([action.is_full_run, action.branch]).toEqual([1, SCM_REPOS[1]!.defaultBranch]);
      expect(autoHeal.projects).toContain(Number(action.project_id));
      const payload = json<{
        title: string;
        edits: Array<{
          filePath: string;
          line: number;
          oldLine: string;
          executionId: number;
          score: number;
          suggestedLocator: string;
          pickedByUser: boolean;
          pickedAt: string | null;
        }>;
      }>(action.payload);
      expect(payload.title).toBe(autoHeal.commitMessage);
      for (const edit of payload.edits) {
        const [failure] = q(
          `SELECT error, status, test_case_id FROM test_runs_cases WHERE id = ${edit.executionId} AND test_run_id = ${action.run_id}`,
        );
        expect(failure?.status, `execution ${edit.executionId}`).toMatch(/^(failed|timedout)$/);
        expect(extractErrorLocation(failure!.error as string)).toContain(`${edit.filePath}:${edit.line}:`);
        expect(SOURCE_FILES[edit.filePath]![edit.line - 1]).toBe(edit.oldLine);
        if (!edit.pickedByUser) {
          expect(edit.score).toBeGreaterThanOrEqual(autoHeal.minScore);
          continue;
        }
        // A pick waives the score gate: it is stored first among the call site's alternatives, before the run.
        expect(Date.parse(edit.pickedAt!)).toBeLessThan(Number(action.start_time) * 1000);
        const picks = q(`SELECT alternatives FROM locator_snapshots WHERE test_case_id = ${failure!.test_case_id}`).map(
          (row) => json<Array<{ locator: string; pickedByUser?: boolean; pickedAt?: string }>>(row.alternatives)[0],
        );
        expect(picks).toContainEqual(
          expect.objectContaining({ locator: edit.suggestedLocator, pickedByUser: true, pickedAt: edit.pickedAt }),
        );
      }
    }
  });

  test('a gate names the clusters that failed since the last green run, and its run kept where it ran', () => {
    for (const e of q(`SELECT run_id, cluster_ids FROM gate_evaluations`)) {
      const newFailures = q(
        `SELECT DISTINCT failure_cluster_id c FROM test_runs_cases WHERE test_run_id = ${e.run_id} AND is_new_regression = 1`,
      ).map((row) => Number(row.c));
      // The gate also counts a failure an earlier run showed first, which carries no signal here.
      expect(json<number[]>(e.cluster_ids), `run ${e.run_id}`).toEqual(expect.arrayContaining(newFailures));
      expect(q(`SELECT kind FROM test_run_environment_snapshots WHERE run_id = ${e.run_id}`).length).toBeGreaterThan(0);
    }
  });
});

/**
 * `piwi plan` and `piwi run --reuse` / `--plan`: pass reuse, experimental.
 *
 * `plan` asks the dashboard which tests of a selection have a pass whose code
 * may not have changed, diffs the working tree against each of those passes'
 * commits (fetching a commit a shallow clone lacks), and stores the plan: the
 * tests to run and the tests reused. It prints the plan's id, which every shard
 * of a CI matrix then runs with `piwi run --plan <id> --shard i/n`.
 *
 * Only passes of the environment the run reports (`--environment`, else
 * `PIWI_ENVIRONMENT`) are reused, and a run started here reports it.
 *
 * As `piwi run` does, a planning problem never breaks the test run: when the
 * dashboard cannot plan, the run executes every test it would have without
 * reuse. `--strict` makes it exit 2 instead, and so does a key or a project the
 * dashboard does not know.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createPlan,
  fetchPlan,
  fetchPlanSources,
  hasProject,
  resolveProjectId,
  type CreatedPlan,
  type PlanDiff,
  type PlanReason,
} from '../internal/support/selection-client.js';
import { privateTempDir, writePrivateFile } from '../internal/support/private-file.js';
import { PIWI_ENV_KEYS, PIWI_PLAN_ENV, PIWI_PLAN_SKIP_ENV } from '../internal/config/env.js';
import { playwrightVersionAtLeast } from '../internal/support/playwright-version.js';
import { ensureCommit } from '../internal/support/base-ref.js';
import { DashboardError, isUnavailable } from '../internal/support/dashboard-request.js';
import {
  NO_DASHBOARD,
  PROJECT_OPTIONS,
  connectionFlags,
  readCliArgs,
  wantsHelp,
  type CliArgsSpec,
} from '../internal/support/cli-args.js';
import { flagsEnv, resolveCliConnection } from '../internal/support/connection.js';
import { readShardOption } from '../internal/support/shard-info.js';
import { resolveScmBranch } from '../internal/collect/metadata-collector.js';
import { detectCliFileFilters, detectCliGrep, detectCliNarrowingFlags } from '../internal/support/cli-filters.js';
import { readInstalledPlaywrightVersion } from './add-reporter.js';
import { MAX_CHANGED_FILES, RUN_SPEC, git, gitChange, runRun, shardEnv, spawnPlaywrightForRun } from './select.js';
import { printJson } from '../internal/support/terminal.js';

const EXIT_OK = 0;
const EXIT_ERROR = 2;
/** The Playwright whose reporters can skip tests themselves (`testRun.skip` in `preprocess`). */
const REPORTER_SKIPS_SINCE = '1.62';

const USAGE = `
piwi plan — plan a run that reuses the passes whose code has not changed (experimental)

Usage:
  npx @piwitests/reporter plan <key> [options]       print the plan's id
  npx @piwitests/reporter run --plan <id> [--shard <i/n>]   run its tests

<key> is a saved or built-in selection, or "full" for the whole suite. The
dashboard finds each test's newest pass from a clean checkout; this command
diffs the working tree against those passes' commits, and the dashboard reuses
a test whose code the change does not reach. Needs the pass reuse capability.

Connection:
  --server-url <url>    Dashboard URL         (env PIWI_DASHBOARD_URL, .env, the desktop app)
  --api-key <key>       API key               (env PIWI_API_KEY, .env)
  --project <name|id>   Project               (env PIWI_PROJECT_NAME, .env)

Run:
  --environment <key>   The environment the run reports (env PIWI_ENVIRONMENT):
                        only passes of that environment are reused

Behavior:
  --json                Print the plan as JSON instead of its id
  -h, --help            Show this help

Exit codes: 0 planned, 2 could not plan.
`.trim();

interface PlanArgs {
  serverUrl: string;
  apiKey: string | null;
  project: string;
  key: string | null;
  planId: number | null;
  reuse: boolean;
  shard: string | null;
  /** The environment label the run reports; null for none. */
  environment: string | null;
  strict: boolean;
  json: boolean;
  pkgRunner: string;
  extra: string[];
  /** The variables the command's own flags give the run it starts. */
  runEnv: NodeJS.ProcessEnv;
}

const PLAN_SPEC: CliArgsSpec = {
  values: [...PROJECT_OPTIONS, '--environment'],
  flags: ['--json'],
  positionals: 1,
};

const REASON_LABELS: Record<Exclude<PlanReason, 'reused'>, string> = {
  changed: 'changed',
  widened: 'unmapped change',
  'no-source': 'no reusable pass',
  'commit-unavailable': 'commit not readable',
  flaky: 'flaky',
  'open-cluster': 'open failure',
  quarantined: 'quarantined',
  'no-reuse-tag': '@no-reuse',
  serial: 'serial group',
  'deployed-version-unknown': 'deployed version unknown',
};

function parsePlanArgs(argv: string[], env: NodeJS.ProcessEnv, command: 'piwi plan' | 'piwi run'): PlanArgs {
  const args = readCliArgs(argv, command === 'piwi run' ? RUN_SPEC : PLAN_SPEC);
  const planRaw = args.value('--plan');
  if (planRaw !== undefined && !/^\d+$/.test(planRaw)) {
    throw new Error(`--plan expects a plan id, got "${planRaw}"`);
  }
  const shard = readShardOption(args.value('--shard'));
  const flags = connectionFlags(args);
  const connection = resolveCliConnection(flags, env, [process.cwd()], command);
  if (!connection) throw new Error(NO_DASHBOARD);
  return {
    serverUrl: connection.serverUrl,
    apiKey: connection.apiKey,
    project: connection.project,
    key: args.positionals[0] ?? null,
    planId: planRaw === undefined ? null : Number(planRaw),
    reuse: args.has('--reuse'),
    shard,
    environment: (args.value('--environment') ?? env[PIWI_ENV_KEYS.environment])?.trim() || null,
    strict: args.has('--strict'),
    json: args.has('--json'),
    pkgRunner: args.value('--pkg-runner') ?? 'npx',
    extra: args.extra,
    runEnv: command === 'piwi run' ? flagsEnv(flags, connection) : {},
  };
}

/** The project's id, from its name or id. */
function projectIdOf(args: PlanArgs): Promise<number> {
  return resolveProjectId(args, args.project);
}

function tryGit(args: string[]): string | null {
  try {
    return git(args).trim() || null;
  } catch {
    return null;
  }
}

/** Whether the working tree matches its commit, untracked files counted; null outside a git checkout. */
function worktreeState(): 'clean' | 'dirty' | null {
  try {
    return git(['status', '--porcelain', '--untracked-files=normal']).trim() === '' ? 'clean' : 'dirty';
  } catch {
    return null;
  }
}

/** A full or abbreviated commit id: what git reads as a commit, never as an option. */
const COMMIT_ID = /^[0-9a-f]{7,64}$/i;

/** The reasons tests run, as one line: `12 changed, 3 flaky`. */
export function formatPlanReasons(reasons: Partial<Record<PlanReason, number>>): string {
  return (Object.keys(REASON_LABELS) as Array<keyof typeof REASON_LABELS>)
    .filter((reason) => (reasons[reason] ?? 0) > 0)
    .map((reason) => `${reasons[reason]} ${REASON_LABELS[reason]}`)
    .join(', ');
}

/** Find the passes to reuse, diff against their commits, and store the plan. */
async function makePlan(args: PlanArgs, projectId: number, key: string): Promise<CreatedPlan> {
  const playwrightVersion = readInstalledPlaywrightVersion(process.cwd());
  const sources = await fetchPlanSources(args, projectId, key, playwrightVersion, args.environment);
  // Files git does not track yet are part of the change: a diff against a commit never names them.
  const untracked = (tryGit(['ls-files', '--others', '--exclude-standard', '--full-name', '--', ':/']) ?? '')
    .split('\n')
    .filter(Boolean);
  const diffs: PlanDiff[] = [];
  for (const { commit } of sources.commits) {
    if (typeof commit !== 'string' || !COMMIT_ID.test(commit)) {
      console.error(`piwi plan: the dashboard named "${String(commit)}", which is not a commit id; its tests will run`);
      continue;
    }
    if (!ensureCommit(commit)) {
      console.error(`piwi plan: commit ${commit.slice(0, 12)} is not readable here; its tests will run`);
      continue;
    }
    try {
      const change = gitChange(commit);
      const changedFiles = [...new Set([...change.changedFiles, ...untracked])];
      if (changedFiles.length > MAX_CHANGED_FILES) {
        console.error(
          `piwi plan: ${changedFiles.length} files changed since ${commit.slice(0, 12)}; its tests will run`,
        );
        continue;
      }
      diffs.push({ commit, changedFiles, changes: change.changes });
    } catch (e) {
      console.error(
        `piwi plan: could not diff against ${commit.slice(0, 12)} (${(e as Error).message}); its tests will run`,
      );
    }
  }
  const branch = resolveScmBranch(process.env, tryGit(['rev-parse', '--abbrev-ref', 'HEAD']) ?? undefined);
  return createPlan(args, projectId, {
    selection: key,
    playwrightVersion,
    environment: args.environment,
    commit: tryGit(['rev-parse', 'HEAD']),
    branch: branch ?? null,
    worktree: worktreeState(),
    diffs,
  });
}

function describePlan(plan: CreatedPlan): string {
  const reasons = formatPlanReasons(plan.reasons);
  return `${plan.selection.key} → ${plan.counts.run} to run, ${plan.counts.reused} reused of ${plan.counts.candidates} (plan ${plan.id})${reasons ? ` — run: ${reasons}` : ''}`;
}

export async function runPlanCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (wantsHelp(argv)) {
    console.log(USAGE);
    return EXIT_OK;
  }
  let args: PlanArgs;
  try {
    args = parsePlanArgs(argv, env, 'piwi plan');
    if (!args.key) throw new Error('No selection key — usage: piwi plan <key> ("full" for the whole suite)');
  } catch (e) {
    console.error(`piwi plan: ${(e as Error).message}\n`);
    console.error(USAGE);
    return EXIT_ERROR;
  }
  try {
    const projectId = await projectIdOf(args);
    const plan = await makePlan(args, projectId, args.key!);
    console.error(`piwi plan: ${describePlan(plan)}`);
    if (args.json) printJson(plan);
    else console.log(String(plan.id));
    return EXIT_OK;
  } catch (e) {
    console.error(`piwi plan: ${(e as Error).message}`);
    return EXIT_ERROR;
  }
}

/**
 * The environment of the Playwright process a planned run starts: the connection its flags name, and
 * `PIWI_ENVIRONMENT` set to the planned label.
 */
function runEnv(args: PlanArgs, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const own = { ...env, ...args.runEnv };
  return args.environment ? { ...own, [PIWI_ENV_KEYS.environment]: args.environment } : own;
}

/** Whether `piwi run` was asked for pass reuse, and not for its help. */
export function isPlannedRun(argv: string[]): boolean {
  if (wantsHelp(argv)) return false;
  const dashIndex = argv.indexOf('--');
  const own = dashIndex === -1 ? argv : argv.slice(0, dashIndex);
  return own.includes('--reuse') || own.some((arg) => arg === '--plan' || arg.startsWith('--plan='));
}

/**
 * Whether a run's own Playwright arguments choose tests: a file filter, `--grep` or `--grep-invert`, or a flag that
 * runs a subset (`--last-failed`, `--only-changed`, `--test-list`, `--test-list-invert`). `--project` chooses none
 * here: Playwright refuses a project name it does not know.
 */
function choosesTests(extra: string[]): boolean {
  const argv = ['node', 'playwright', 'test', ...extra];
  const grep = detectCliGrep(argv);
  return (
    detectCliFileFilters(argv).length > 0 ||
    detectCliNarrowingFlags(argv).length > 0 ||
    grep.grep !== undefined ||
    grep.grepInvert !== undefined
  );
}

/**
 * Playwright's arguments for a run of a plan: `--shard` for a shard, and `--pass-with-no-tests` when the run's own
 * arguments (`extra`) choose no tests, so a run whose plan names only tests that were renamed or deleted passes
 * (Playwright fails a run whose whole selection is empty, a sharded one from 1.65), while one that a filter of its own
 * empties fails as Playwright fails it. Never when the plan's or the run's arguments pass it already.
 */
function planRunArgs(shard: string | null, planArgs: string[], extra: string[]): string[] {
  const passes = choosesTests(extra) || [...planArgs, ...extra].includes('--pass-with-no-tests');
  return [...(shard ? [`--shard=${shard.replace(/\s+/g, '')}`] : []), ...(passes ? [] : ['--pass-with-no-tests'])];
}

/** `argv` without `--reuse`, for the run a failed plan falls back to. */
function withoutReuse(argv: string[]): string[] {
  const dashIndex = argv.indexOf('--');
  const own = dashIndex === -1 ? argv : argv.slice(0, dashIndex);
  return [...own.filter((arg) => arg !== '--reuse'), ...(dashIndex === -1 ? [] : argv.slice(dashIndex))];
}

/**
 * Run a plan: its selection, less the tests it reuses, sharded by Playwright's
 * own `--shard` so every shard skips the same tests. With Playwright 1.62 or
 * later in the project, the reporter skips them itself (`PIWI_PLAN_SKIP`), so
 * every reporter shows them as skipped, naming the run whose pass stands in for
 * each; below it, Playwright's `--test-list-invert` leaves them out. A plan read
 * by another job than the one that made it is used only when both checkouts are
 * clean at one commit, since it skips tests on the diff of the tree it was made
 * in: otherwise this throws, and the caller falls back.
 */
async function runStoredPlan(
  args: PlanArgs,
  projectId: number,
  planId: number,
  env: NodeJS.ProcessEnv,
  madeHere: boolean,
) {
  const plan = await fetchPlan(args, projectId, planId);
  if (!madeHere) {
    const head = tryGit(['rev-parse', 'HEAD']);
    if (!plan.commit || plan.commit !== head) {
      throw new Error(
        `plan ${planId} was made at ${plan.commit?.slice(0, 12) ?? 'no commit'}, this checkout is at ${head?.slice(0, 12) ?? 'no commit'}`,
      );
    }
    if (plan.worktree !== 'clean' || worktreeState() !== 'clean') {
      throw new Error(`plan ${planId} and this checkout must both match their commit to skip tests in another job`);
    }
  }
  // The run reports the environment its plan was made for: the plan's when the run names none, never another.
  const planned = plan.environment?.trim() || null;
  const named = args.environment;
  if (planned && named && planned.toLowerCase() !== named.toLowerCase()) {
    throw new Error(`plan ${planId} was made for the environment ${planned}, and this run names ${named}`);
  }
  const runArgs = planRunArgs(args.shard, plan.args, args.extra);
  console.error(
    `piwi run: plan ${planId}${args.shard ? ` (shard ${args.shard})` : ''} → ${plan.selection.key}, skipping ${plan.counts.reused} reused test(s)`,
  );
  // The reporter records the plan, and the dashboard the tests it skipped as the run's reused results.
  const planEnv: NodeJS.ProcessEnv = {
    ...runEnv(args, env),
    ...(planned && !named ? { [PIWI_ENV_KEYS.environment]: planned } : {}),
    [PIWI_PLAN_ENV]: String(planId),
    [PIWI_PLAN_SKIP_ENV]: undefined,
  };
  if (plan.skip.length === 0) {
    return spawnPlaywrightForRun(args.pkgRunner, [...plan.args, ...runArgs, ...args.extra], planEnv);
  }
  if (playwrightVersionAtLeast(readInstalledPlaywrightVersion(process.cwd()), REPORTER_SKIPS_SINCE)) {
    return spawnPlaywrightForRun(args.pkgRunner, [...plan.args, ...runArgs, ...args.extra], {
      ...planEnv,
      [PIWI_PLAN_SKIP_ENV]: 'true',
    });
  }
  const dir = fs.mkdtempSync(path.join(privateTempDir(), 'plan-'));
  const list = path.join(dir, 'skip.txt');
  try {
    writePrivateFile(list, `${plan.skip.join('\n')}\n`);
    return await spawnPlaywrightForRun(
      args.pkgRunner,
      [...plan.args, '--test-list-invert', list, ...runArgs, ...args.extra],
      planEnv,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function runPlannedRun(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let args: PlanArgs;
  try {
    args = parsePlanArgs(argv, env, 'piwi run');
    if (args.planId !== null && args.reuse) throw new Error('--plan runs a stored plan; drop --reuse');
    if (args.planId === null && !args.key) {
      throw new Error('--reuse needs a selection key ("full" for the whole suite)');
    }
    if (args.key === 'impact') throw new Error('--reuse plans a selection; impact already runs only what changed');
    if (args.reuse && args.shard) {
      throw new Error('--reuse plans once per job; in a sharded job, run piwi plan once and pass --plan to each shard');
    }
  } catch (e) {
    console.error(`piwi run: ${(e as Error).message}`);
    return EXIT_ERROR;
  }

  let projectId: number;
  let planId: number;
  try {
    projectId = await projectIdOf(args);
  } catch (e) {
    if (args.strict || !isUnavailable(e)) {
      console.error(`piwi run: ${(e as Error).message}`);
      return EXIT_ERROR;
    }
    return fallBack(args, argv, env, (e as Error).message);
  }
  try {
    if (args.planId !== null) planId = args.planId;
    else {
      const plan = await makePlan(args, projectId, args.key!);
      console.error(`piwi run: ${describePlan(plan)}`);
      planId = plan.id;
    }
  } catch (e) {
    return withoutPlan(args, argv, env, e);
  }

  try {
    return await runStoredPlan(args, projectId, planId, env, args.planId === null);
  } catch (e) {
    return withoutPlan(args, argv, env, e);
  }
}

/**
 * End a run whose plan `error` keeps from it under `--strict`, or when the dashboard refuses its key or its project,
 * whose results it would not take either; else run it without the plan.
 */
async function withoutPlan(args: PlanArgs, argv: string[], env: NodeJS.ProcessEnv, error: unknown): Promise<number> {
  const { message } = error as Error;
  const status = error instanceof DashboardError ? error.status : null;
  const unknownProject = (status === 403 || status === 404) && !(await hasProject(args, args.project));
  if (!args.strict && status !== 401 && !unknownProject) return fallBack(args, argv, env, message);
  console.error(`piwi run: ${message}${unknownProject ? ` (no project ${args.project} on this dashboard)` : ''}`);
  return EXIT_ERROR;
}

/**
 * The run when no plan can be used: the selection without reuse for `--reuse`,
 * else the whole suite. A shard of a matrix runs the whole suite, not a
 * Playwright shard of it: the other shards may be filtering the plan, whose
 * shards do not line up with the unfiltered suite's. It still reports the
 * shard, so it joins the others' run.
 */
function fallBack(args: PlanArgs, argv: string[], env: NodeJS.ProcessEnv, reason: string): Promise<number> {
  if (args.reuse && args.key && args.key !== 'full') {
    console.error(`piwi run: ${reason} — running "${args.key}" without reuse`);
    return runRun(withoutReuse(argv), runEnv(args, env));
  }
  console.error(
    `piwi run: ${reason} — running the full suite${args.shard ? ` (all of it, not shard ${args.shard})` : ''}`,
  );
  return spawnPlaywrightForRun(args.pkgRunner, args.extra, { ...runEnv(args, env), ...shardEnv(args) });
}

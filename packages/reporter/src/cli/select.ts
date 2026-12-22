/**
 * `piwi select` / `piwi run` — turn a saved selection into the tests to run.
 *
 * `select` resolves a selection against the dashboard and prints the Playwright
 * arguments (the composable, two-step CI form). `run` resolves and then spawns
 * `playwright test` with those arguments, stamping the run so the dashboard can
 * name the subset and a gate can re-resolve the same definition.
 *
 * A reporting problem must never break the test run: when the dashboard cannot
 * answer, `run` reuses the last good resolution from
 * `.piwi/selection-cache.json`, or falls back to the full suite (with a
 * warning) when it has none. `--strict` inverts that for CI, where an
 * unresolvable selection should stop the pipeline. A request the dashboard
 * refuses (a selection or a project it does not have, a key it does not take)
 * is always an error, and so is resolving to zero tests — a smoke job that
 * silently runs nothing is worse than one that fails loudly.
 */
import { execFileSync } from 'node:child_process';
import {
  fetchImpact,
  fetchResolution,
  resolveProjectId,
  selectionArgsRefusal,
  type ImpactResolution,
  type SelectionResolution,
} from '../internal/support/selection-client.js';
import { PIWI_ENV_KEYS, PIWI_SHARD_ENV } from '../internal/config/env.js';
import { parseUnifiedDiff } from '@piwitests/core/diff-anchors';
import { diffImpactInput, type BaseLineChange } from '@piwitests/core/suspect-lines';
import { computeAddReporterArgs } from './add-reporter.js';
import { ensureBase, readBaseRef } from '../internal/support/base-ref.js';
import {
  NO_DASHBOARD,
  PROJECT_OPTIONS,
  connectionFlags,
  parseDuration,
  readCliArgs,
  wantsHelp,
  type CliArgsSpec,
} from '../internal/support/cli-args.js';
import { flagsEnv, resolveCliConnection } from '../internal/support/connection.js';
import { isUnavailable } from '../internal/support/dashboard-request.js';
import { keep, readKept } from '../internal/support/piwi-folder.js';
import { spawnPlaywright } from '../internal/support/playwright-spawn.js';
import { readShardOption } from '../internal/support/shard-info.js';
import { printJson } from '../internal/support/terminal.js';

const EXIT_OK = 0;
const EXIT_ERROR = 2;

type Resolution = SelectionResolution;

const USAGE = `
piwi select / piwi run — run a saved selection of tests

Usage:
  npx @piwitests/reporter select <key> [options]     print the Playwright args
  npx @piwitests/reporter run <key> [options] [-- <playwright args>]
  npx @piwitests/reporter run impact --base <ref>    run the tests your diff impacts
  npx @piwitests/reporter run <key> --reuse          plan with pass reuse, then run
  npx @piwitests/reporter run --plan <id> [--shard <i/n>]   run a stored plan's tests

Connection:
  --server-url <url>    Dashboard URL         (env PIWI_DASHBOARD_URL, .env, the desktop app)
  --api-key <key>       API key               (env PIWI_API_KEY, .env)
  --project <name|id>   Project               (env PIWI_PROJECT_NAME, .env)

Selection:
  --format <fmt>        args (file:line, default) | grep | files
  --budget <duration>   Cap total time, e.g. 5m, 90s, 300000 (ms)
  --shard <i/n>         Keep only shard i of n, balanced by duration, lock-aware
  --fail-fast           Order the least-reliable tests first (fail-fast)
  --base <ref>          For "impact": the ref to diff the working tree against,
                        fetched from its remote when the clone lacks it

Pass reuse (experimental, run only):
  --reuse               Skip each test whose code has not changed since it last
                        passed (see piwi plan); "full" plans the whole suite
  --plan <id>           Run the tests of a plan made by piwi plan
  --environment <key>   The environment the run reports (env PIWI_ENVIRONMENT):
                        only passes of that environment are reused

Behavior:
  --strict              Fail (exit 2) instead of falling back when the dashboard
                        cannot answer (run only)
  --pkg-runner <cmd>    Package runner that starts Playwright when the project has
                        no CLI of its own, and of the command in --json (default npx)
  --json                Print the full resolution as JSON (select only)
  -h, --help            Show this help

Exit codes: 0 ok, 1 the test run failed (run only), 128 plus the signal's
number when the runner stops Playwright (run only; 143 for SIGTERM),
2 could not resolve or Playwright could not start.
`.trim();

/** What `select` prints a resolution as. */
const FORMATS = ['args', 'grep', 'files', 'json'];

interface SelectArgs {
  serverUrl: string;
  apiKey: string | null;
  project: string;
  key: string;
  format: string;
  budgetMs: number | null;
  shard: string | null;
  /** Rank order to emit tests in (fail-fast) — set by --fail-fast. */
  order: string | null;
  /** Base ref for `impact` — the diff is computed against it. */
  base: string | null;
  strict: boolean;
  pkgRunner: string;
  json: boolean;
  extra: string[];
  /** The variables the command's own flags give the run it starts. */
  runEnv: NodeJS.ProcessEnv;
}

const SELECT_SPEC: CliArgsSpec = {
  values: [...PROJECT_OPTIONS, '--format', '--budget', '--shard', '--base', '--pkg-runner'],
  flags: ['--fail-fast', '--strict', '--json'],
  positionals: 1,
};

/** What `piwi run` takes, a planned run (`plan.ts`) included. */
export const RUN_SPEC: CliArgsSpec = {
  values: [...SELECT_SPEC.values!, '--plan', '--environment'],
  flags: ['--fail-fast', '--strict', '--reuse'],
  positionals: 1,
  playwrightArgs: true,
};

/** The reserved key that resolves the working-tree diff's impact, not a saved selection. */
const IMPACT_KEY = 'impact';

/** Playwright arguments that run no test and pass: no arguments at all would run the whole suite. */
const NOTHING_TO_RUN_ARGS = ['--pass-with-no-tests', '--grep-invert', '.'];

/** Changed files one diff may carry, as the dashboard takes them. */
export const MAX_CHANGED_FILES = 5000;

/** Parse the arguments; the connection falls back to the `.env` of `dirs`, then the desktop app. */
export function parseSelectArgs(
  argv: string[],
  env: NodeJS.ProcessEnv,
  dirs: string[] = [],
  command: 'piwi select' | 'piwi run' = 'piwi select',
): SelectArgs {
  const args = readCliArgs(argv, command === 'piwi run' ? RUN_SPEC : SELECT_SPEC);
  const [key] = args.positionals;
  if (!key) throw new Error(`No selection key — usage: ${command} <key>`);

  const format = args.value('--format') ?? 'args';
  if (!FORMATS.includes(format)) throw new Error(`--format must be args, grep or files, got "${format}"`);
  if (command === 'piwi run' && format === 'json') {
    throw new Error('--format json cannot be run; use args, grep or files');
  }
  const budgetRaw = args.value('--budget');
  const budgetMs = budgetRaw === undefined ? null : parseDuration(budgetRaw);
  if (budgetRaw !== undefined && budgetMs === null) {
    throw new Error(`--budget expects a duration like 5m or 90s, got "${budgetRaw}"`);
  }
  const shard = readShardOption(args.value('--shard'));
  const base = args.value('--base');
  const environment = args.value('--environment')?.trim();

  const flags = connectionFlags(args);
  const connection = resolveCliConnection(flags, env, dirs, command);
  if (!connection) throw new Error(NO_DASHBOARD);
  return {
    serverUrl: connection.serverUrl,
    apiKey: connection.apiKey,
    project: connection.project,
    key,
    format,
    budgetMs,
    shard,
    order: args.has('--fail-fast') ? 'failureLikelihood' : null,
    base: base === undefined ? null : readBaseRef(base),
    strict: args.has('--strict'),
    pkgRunner: args.value('--pkg-runner') ?? 'npx',
    json: args.has('--json') || format === 'json',
    extra: args.extra,
    runEnv: {
      ...(command === 'piwi run' ? flagsEnv(flags, connection) : {}),
      ...(environment ? { [PIWI_ENV_KEYS.environment]: environment } : {}),
    },
  };
}

// ── Offline cache ────────────────────────────────────────────────────────────

const CACHE_FILE = 'selection-cache.json';

/**
 * The entry key: the project exactly as `--project` names it (lower-cased, since
 * the dashboard matches names that way), so a project given by name is found
 * without asking the dashboard for its id. An id and a name are separate entries.
 */
function cacheKey(args: SelectArgs): string {
  return `${args.project.toLowerCase()}:${args.key}:${args.format}:${args.budgetMs ?? 0}:${args.order ?? ''}`;
}

/**
 * Resolve the project and the selection from the dashboard, keeping the answer. A shard's is not kept: the split moves
 * with the recorded durations, and shards of two splits leave tests out.
 */
async function resolveAndKeep(args: SelectArgs): Promise<Resolution> {
  const resolution = await fetchResolution(args, await resolveProjectId(args, args.project), args);
  if (!args.shard) keep(process.cwd(), CACHE_FILE, cacheKey(args), resolution);
  return resolution;
}

/** The last answer kept for these arguments; null for none, or one that cannot be run. */
function keptResolution(args: SelectArgs): Resolution | null {
  const kept = readKept<Resolution>(process.cwd(), CACHE_FILE, cacheKey(args));
  return kept && !selectionArgsRefusal(kept.materialization?.args) ? kept : null;
}

function printWarnings(resolution: Resolution): void {
  for (const w of resolution.warnings) console.error(`piwi: warning [${w.code}] ${w.message}`);
}

// ── impact-from-diff ───────────────────────────────────────────────────────────

export function git(args: string[]): string {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 256 * 1024 * 1024,
  });
}

/**
 * The change between `base` and the working tree (committed + uncommitted):
 * every file it touches, and the changed base lines of the modified files, which
 * let the dashboard keep only the tests that ran them. The file list stands on
 * its own when the full diff cannot be read.
 */
export function gitChange(base: string): { changedFiles: string[]; changes: BaseLineChange[] } {
  const names = git(['diff', '--name-only', base])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  let fromDiff: { changedFiles: string[]; changes: BaseLineChange[] } = { changedFiles: [], changes: [] };
  try {
    fromDiff = diffImpactInput(
      parseUnifiedDiff(
        git([
          'diff',
          '--full-index',
          '--unified=0',
          '--no-color',
          '--no-ext-diff',
          '--src-prefix=a/',
          '--dst-prefix=b/',
          base,
          '--',
        ]),
      ),
    );
  } catch {
    // Without the full diff, the changed files are mapped at file level.
  }
  return { changedFiles: [...new Set([...names, ...fromDiff.changedFiles])], changes: fromDiff.changes };
}

/** The working tree's change since `base`, fetched when this clone lacks it; throws on one too large to send. */
function impactChange(base: string): { changedFiles: string[]; changes: BaseLineChange[] } {
  const change = gitChange(ensureBase(base));
  if (change.changedFiles.length > MAX_CHANGED_FILES) {
    throw new Error(
      `${change.changedFiles.length} files changed since ${base}, more than the ${MAX_CHANGED_FILES} the dashboard maps`,
    );
  }
  return change;
}

/** Ask the dashboard which tests a change impacts. */
async function loadImpact(args: SelectArgs, change: ReturnType<typeof impactChange>): Promise<ImpactResolution> {
  const projectId = await resolveProjectId(args, args.project);
  return fetchImpact(args, projectId, args, change.changedFiles, change.changes);
}

/** How many changed files the impact narrowed to the tests that ran their changed lines, as a suffix. */
function lineLevelNote(impact: ImpactResolution): string {
  const files = impact.impact.lineLevelFiles ?? 0;
  return files > 0 ? `, ${files} file(s) narrowed by line coverage` : '';
}

// ── select ───────────────────────────────────────────────────────────────────

/**
 * Arguments as one line: one holding a space or a character shells read is double-quoted, as `xargs` reads it. The
 * dashboard writes no character that a shell expands within double quotes.
 */
function argsLine(args: string[]): string {
  return args.map((arg) => (/[\s()|<>&;*?#~'[\]{}]/.test(arg) ? `"${arg}"` : arg)).join(' ');
}

async function runSelectImpact(args: SelectArgs, base: string): Promise<number> {
  let impact: ImpactResolution;
  try {
    impact = await loadImpact(args, impactChange(base));
  } catch (e) {
    console.error(`piwi select: ${(e as Error).message}`);
    return EXIT_ERROR;
  }

  printWarnings(impact);
  console.error(
    `piwi select: ${impact.impact.changedFiles} changed file(s) → ${impact.estimate.count} impacted test(s)${impact.impact.widened ? ' (widened to full suite)' : lineLevelNote(impact)}`,
  );
  if (args.json) {
    printJson(impact);
    return EXIT_OK;
  }
  // Widened = run everything, which is the empty (no-filter) arg list.
  if (impact.impact.widened) console.log('');
  else if (impact.estimate.count === 0) {
    console.error(`piwi select: no tests impacted — printing arguments that run none`);
    console.log(NOTHING_TO_RUN_ARGS.join(' '));
  } else console.log(argsLine(impact.materialization.args));
  return EXIT_OK;
}

export async function runSelect(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (wantsHelp(argv)) {
    console.log(USAGE);
    return EXIT_OK;
  }

  let args: SelectArgs;
  try {
    args = parseSelectArgs(argv, env, [process.cwd()]);
  } catch (e) {
    console.error(`piwi select: ${(e as Error).message}\n`);
    console.error(USAGE);
    return EXIT_ERROR;
  }

  if (args.key === IMPACT_KEY) {
    if (!args.base) {
      console.error('piwi select: impact needs a base ref — pass --base <ref> (e.g. --base origin/main)');
      return EXIT_ERROR;
    }
    return runSelectImpact(args, args.base);
  }

  let resolution: Resolution;
  try {
    resolution = await fetchResolution(args, await resolveProjectId(args, args.project), args);
  } catch (e) {
    console.error(`piwi select: ${(e as Error).message}`);
    return EXIT_ERROR;
  }

  printWarnings(resolution);
  if (resolution.estimate.count === 0) {
    console.error(`piwi select: "${args.key}" resolved to 0 tests`);
    return EXIT_ERROR;
  }

  if (args.json) printJson(resolution);
  else console.log(argsLine(resolution.materialization.args));
  return EXIT_OK;
}

// ── run ──────────────────────────────────────────────────────────────────────

/**
 * Spawn Playwright for `run`, prepending `--add-reporter @piwitests/reporter`
 * when the target config has no Piwi reporter and the installed Playwright is
 * 1.63 or later. Logs one line naming what was added, or why it was not.
 */
export function spawnPlaywrightForRun(
  pkgRunner: string,
  playwrightArgs: string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const decision = computeAddReporterArgs(process.cwd(), playwrightArgs);
  if (decision.log) console.error(decision.log);
  return spawnPlaywright([...decision.args, ...playwrightArgs], env, { runner: pkgRunner, command: 'piwi run' });
}

/** The shard the run is, for the reporter to report: none when the run is not sharded. */
export function shardEnv(args: { shard: string | null }): NodeJS.ProcessEnv {
  return args.shard ? { [PIWI_SHARD_ENV]: args.shard } : {};
}

/**
 * Run the whole suite, for `why`: all of it in a shard too, whose neighbors may run their part of the selection, which
 * lines up with no part of the suite. The run still reports the shard, so it joins its neighbors'.
 */
function runWholeSuite(args: SelectArgs, env: NodeJS.ProcessEnv, why: string): Promise<number> {
  const all = args.shard ? ` (all of it, not shard ${args.shard}: --strict fails instead)` : '';
  console.error(`piwi run: ${why} — running the full suite${all}`);
  return spawnPlaywrightForRun(args.pkgRunner, args.extra, { ...env, ...shardEnv(args) });
}

async function runRunImpact(args: SelectArgs, base: string, env: NodeJS.ProcessEnv): Promise<number> {
  const failed = (e: unknown): number => {
    console.error(`piwi run: ${(e as Error).message}`);
    return EXIT_ERROR;
  };
  let change: ReturnType<typeof impactChange>;
  try {
    change = impactChange(base);
  } catch (e) {
    return args.strict ? failed(e) : runWholeSuite(args, env, (e as Error).message);
  }
  let impact: ImpactResolution;
  try {
    impact = await loadImpact(args, change);
  } catch (e) {
    return args.strict || !isUnavailable(e) ? failed(e) : runWholeSuite(args, env, (e as Error).message);
  }

  printWarnings(impact);
  if (impact.impact.widened) {
    // The dashboard widens the same change for each shard of a matrix, so together they run the suite once.
    const shard = args.shard ? [`--shard=${args.shard}`] : [];
    console.error(
      `piwi run: ${impact.impact.unmappedSourceFiles.length} changed file(s) not fully mapped to tests — running ${args.shard ? `shard ${args.shard} of ` : ''}the full suite`,
    );
    return spawnPlaywrightForRun(args.pkgRunner, [...shard, ...args.extra], env);
  }
  if (impact.estimate.count === 0) {
    console.error(`piwi run: no tests impacted by ${impact.impact.changedFiles} changed file(s) — nothing to run`);
    return EXIT_OK;
  }
  const runEnv: NodeJS.ProcessEnv = {
    ...env,
    PIWI_SELECTION: IMPACT_KEY,
    PIWI_SELECTION_VERSION: '0',
    PIWI_SELECTION_HASH: impact.resolvedHash,
    PIWI_SELECTION_COUNT: String(impact.estimate.count),
    ...shardEnv(args),
  };
  console.error(`piwi run: impact → ${impact.estimate.count} test(s)${lineLevelNote(impact)}`);
  return spawnPlaywrightForRun(args.pkgRunner, [...impact.materialization.args, ...args.extra], runEnv);
}

export async function runRun(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (wantsHelp(argv)) {
    console.log(USAGE);
    return EXIT_OK;
  }

  let args: SelectArgs;
  try {
    args = parseSelectArgs(argv, env, [process.cwd()], 'piwi run');
  } catch (e) {
    console.error(`piwi run: ${(e as Error).message}\n`);
    console.error(USAGE);
    return EXIT_ERROR;
  }
  const childEnv = { ...env, ...args.runEnv };

  if (args.key === IMPACT_KEY) {
    if (!args.base) {
      console.error('piwi run: impact needs a base ref — pass --base <ref> (e.g. --base origin/main)');
      return EXIT_ERROR;
    }
    return runRunImpact(args, args.base, childEnv);
  }

  let resolution: Resolution;
  try {
    resolution = await resolveAndKeep(args);
  } catch (e) {
    if (args.strict || !isUnavailable(e)) {
      console.error(`piwi run: ${(e as Error).message}`);
      return EXIT_ERROR;
    }
    if (args.shard) return runWholeSuite(args, childEnv, (e as Error).message);
    const kept = keptResolution(args);
    if (!kept) return runWholeSuite(args, childEnv, `${(e as Error).message}, and no resolution is kept here`);
    console.error(`piwi run: ${(e as Error).message} — using the last resolution kept here`);
    resolution = kept;
  }

  printWarnings(resolution);
  if (resolution.estimate.count === 0) {
    console.error(`piwi run: "${args.key}" resolved to 0 tests`);
    return EXIT_ERROR;
  }

  const runEnv: NodeJS.ProcessEnv = {
    ...childEnv,
    PIWI_SELECTION: resolution.key ?? args.key,
    PIWI_SELECTION_VERSION: String(resolution.version ?? 0),
    PIWI_SELECTION_HASH: resolution.resolvedHash,
    PIWI_SELECTION_COUNT: String(resolution.estimate.count),
    ...shardEnv(args),
  };
  console.error(
    `piwi run: ${args.key} → ${resolution.estimate.count} tests${resolution.materialization.format !== args.format ? ` (materialized as ${resolution.materialization.format})` : ''}`,
  );
  return spawnPlaywrightForRun(args.pkgRunner, [...resolution.materialization.args, ...args.extra], runEnv);
}

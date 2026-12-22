/**
 * `piwi probe` — run the dashboard's probe plan.
 *
 * Fetches the (test, route, fault) pairs the dashboard wants probed, runs
 * `playwright test` with the capture fixtures in probe mode (each fault applied
 * at `page.route`), and posts the outcomes back. The run is stamped as a probe
 * run, so the dashboard never counts it as a real run.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  NO_DASHBOARD,
  PROJECT_OPTIONS,
  connectionFlags,
  readCliArgs,
  wantsHelp,
} from '../internal/support/cli-args.js';
import { flagsEnv, resolveCliConnection } from '../internal/support/connection.js';
import { dashboardJson } from '../internal/support/dashboard-request.js';
import { escapeRegex } from '../internal/support/escape-regex.js';
import { resolveProjectId } from '../internal/support/selection-client.js';
import { COULD_NOT_START, spawnPlaywright, stoppedBySignal } from '../internal/support/playwright-spawn.js';
import { PIWI_ENV_KEYS, PIWI_PROBE_ENV } from '../internal/config/env.js';
import type { ProbePlan } from '../internal/probe/plan.js';
import type { ProbeOutcomeLine } from '../internal/probe/mode.js';

const EXIT_OK = 0;
const EXIT_ERROR = 2;

const USAGE = `
piwi probe — run the dashboard's probe plan and record what the suite noticed

Usage:
  npx @piwitests/reporter probe [options] [-- <playwright args>]

Options:
  --server-url <url>   Dashboard URL (or PIWI_DASHBOARD_URL, .env, the desktop app)
  --api-key <key>      Reporter API key (or PIWI_API_KEY, .env)
  --project <name|id>  Project name or id (or PIWI_PROJECT_NAME, .env)
  --budget <n>         Max pairs to probe this run (default the server's)

Everything after \`--\` is passed to \`playwright test\`.

Exit codes: 0 the outcomes were recorded, or the plan is empty, 2 the plan could
not be fetched, Playwright could not start, no outcome was recorded or the
dashboard did not take them, 128 plus the signal's number when the run is
stopped (143 for SIGTERM).
`.trim();

/**
 * The `playwright test` arguments of a probe run: the ones given after `--`,
 * a `--grep` for the planned tests' titles unless one was given (probe mode acts
 * only on planned tests; the filter keeps the run cheap), and retries and the
 * failure limit off. A test that notices its fault fails by design, so a retry
 * would replay it and a limit would stop the plan partway; on the command line
 * they win over the config and every project's own `retries`, and a flag given
 * after `--` wins over them.
 */
export function probePlaywrightArgs(playwrightArgs: string[], testTitles: Array<string | null | undefined>): string[] {
  const given = (...flags: string[]) =>
    playwrightArgs.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
  const grep = testTitles
    .filter((t): t is string => !!t)
    .map(escapeRegex)
    .join('|');
  const args = [...playwrightArgs];
  if (grep && !given('--grep', '-g')) args.push('--grep', grep);
  if (!given('--retries')) args.push('--retries=0');
  if (!given('--max-failures', '-x')) args.push('--max-failures=0');
  return args;
}

interface ProbeArgs {
  dashboard: { serverUrl: string; apiKey: string | null };
  project: string;
  budget: number | null;
  /** The variables the command's own flags give the run it starts. */
  runEnv: NodeJS.ProcessEnv;
  extra: string[];
}

function parseProbeArgs(argv: string[], env: NodeJS.ProcessEnv, dirs: string[]): ProbeArgs {
  const args = readCliArgs(argv, { values: [...PROJECT_OPTIONS, '--budget'], playwrightArgs: true });
  const budget = args.value('--budget');
  if (budget !== undefined && !/^[1-9]\d*$/.test(budget)) {
    throw new Error(`--budget expects a number of pairs, got "${budget}"`);
  }
  const flags = connectionFlags(args);
  const connection = resolveCliConnection(flags, env, dirs, 'piwi probe');
  if (!connection) throw new Error(NO_DASHBOARD);
  return {
    dashboard: { serverUrl: connection.serverUrl, apiKey: connection.apiKey },
    project: connection.project,
    budget: budget === undefined ? null : Number(budget),
    runEnv: flagsEnv(flags, connection, dirs, 'piwi probe'),
    extra: args.extra,
  };
}

/** The outcomes a probe run wrote, one JSON object a line; a line cut short is left out. */
function readOutcomes(file: string): ProbeOutcomeLine[] {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as ProbeOutcomeLine];
      } catch {
        return [];
      }
    });
}

/** The id the dashboard gave the probe run, from the file the reporter writes; null for a run it never registered. */
function readRunId(file: string): number | null {
  try {
    const { runId } = JSON.parse(fs.readFileSync(file, 'utf8')) as { runId?: unknown };
    return typeof runId === 'number' ? runId : null;
  } catch {
    return null;
  }
}

/** Run the plan's pairs, their files in `dir`, and post what the suite noticed. */
async function runPlan(plan: ProbePlan, projectId: number, args: ProbeArgs, dir: string): Promise<number> {
  const planFile = path.join(dir, 'plan.json');
  const resultsFile = path.join(dir, 'results.jsonl');
  const runOutputFile = path.join(dir, 'run.json');
  fs.writeFileSync(planFile, JSON.stringify(plan));
  fs.writeFileSync(resultsFile, '');

  const testTitles = plan.items.map((item) => item.testTitle);
  const code = await spawnPlaywright(
    probePlaywrightArgs(args.extra, testTitles),
    {
      ...process.env,
      ...args.runEnv,
      [PIWI_PROBE_ENV.flag]: '1',
      [PIWI_PROBE_ENV.plan]: planFile,
      [PIWI_PROBE_ENV.results]: resultsFile,
      // The reporter writes the probe run's id here, for the outcomes to name the run.
      [PIWI_ENV_KEYS.outputFile]: runOutputFile,
    },
    { command: 'piwi probe' },
  );
  // A test that notices its fault fails by design, so a failed run is an answer, and one that was stopped is not.
  if (stoppedBySignal(code)) return code;

  const results = readOutcomes(resultsFile);
  if (results.length === 0) {
    if (code !== COULD_NOT_START)
      console.error('piwi probe: no probe outcomes were recorded (are the Piwi capture fixtures active?).');
    return EXIT_ERROR;
  }
  try {
    const { recorded } = await dashboardJson<{ recorded?: number }>(
      args.dashboard,
      `/api/projects/${projectId}/probes/results`,
      { body: { runId: readRunId(runOutputFile), results } },
    );
    const count = (outcome: ProbeOutcomeLine['outcome']) => results.filter((r) => r.outcome === outcome).length;
    console.error(
      `piwi probe: recorded ${recorded ?? results.length} outcome(s) — ${count('noticed')} noticed, ${count('not-noticed')} not noticed.`,
    );
    return EXIT_OK;
  } catch (e) {
    console.error(`piwi probe: could not post probe results — ${(e as Error).message}`);
    return EXIT_ERROR;
  }
}

export async function runProbe(argv: string[]): Promise<number> {
  if (wantsHelp(argv)) {
    console.log(USAGE);
    return EXIT_OK;
  }
  let args: ProbeArgs;
  try {
    args = parseProbeArgs(argv, process.env, [process.cwd()]);
  } catch (e) {
    console.error(`piwi probe: ${(e as Error).message}\n\n${USAGE}`);
    return EXIT_ERROR;
  }

  let projectId: number;
  let plan: ProbePlan;
  try {
    projectId = await resolveProjectId(args.dashboard, args.project);
    plan = await dashboardJson(
      args.dashboard,
      `/api/projects/${projectId}/probes/plan${args.budget === null ? '' : `?budget=${args.budget}`}`,
    );
  } catch (e) {
    console.error(`piwi probe: could not fetch the probe plan — ${(e as Error).message}`);
    return EXIT_ERROR;
  }
  if (!plan.items || plan.items.length === 0) {
    console.error('piwi probe: nothing to probe — the plan is empty.');
    return EXIT_OK;
  }
  console.error(`piwi probe: ${plan.items.length} pair(s) to probe (budget ${plan.budget}).`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-probe-'));
  try {
    return await runPlan(plan, projectId, args, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

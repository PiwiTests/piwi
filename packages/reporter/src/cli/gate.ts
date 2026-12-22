/**
 * `piwi gate` — fail a CI job on the dashboard's analysis of a run.
 *
 * Playwright's own exit code answers "did anything fail". It cannot answer the
 * questions a merge policy actually asks: *did this change break something that
 * was working*, *did a critical test fail*, *did a brand-new failure cause
 * appear*. Those need the run history, so the dashboard evaluates the policy and
 * this command reports the verdict as an exit code.
 *
 * Exit codes are part of the contract:
 *   0  policy satisfied
 *   1  policy violated
 *   2  the gate could not be evaluated (bad arguments, unreachable dashboard)
 *   3  inconclusive: the run is an environment incident, so it cannot say
 *      whether the change is good
 *
 * A gate that cannot run exits 2 rather than 0, so a misconfigured pipeline
 * fails loudly instead of silently waving every merge through. An inconclusive
 * run is non-zero for the same reason, and distinct so a pipeline can re-run.
 */
import * as fs from 'node:fs';
import { formatGateResult, type GatePolicy, type GateResult } from '@piwitests/core/gate';
import { cliFetch, resolveCliConnection } from '../internal/support/connection.js';
import { printJson } from '../internal/support/terminal.js';

const EXIT_OK = 0;
const EXIT_VIOLATED = 1;
const EXIT_ERROR = 2;
const EXIT_INCONCLUSIVE = 3;

interface GateArgs {
  serverUrl: string;
  apiKey: string | null;
  runId: number;
  policy: GatePolicy;
  /** Warn-only: report (never fail on) more than n uncovered changed files. */
  maxUncoveredChanges?: number;
  /** Warn-only: report (never fail on) a patch coverage under this percentage. */
  minPatchCoverage?: number;
}

const USAGE = `
piwi gate — fail a CI job on the dashboard's analysis of a run

Usage:
  npx @piwitests/reporter gate [options]

Where the run comes from (first match wins):
  --run-id <id>            Run id to evaluate
  --from-file <path>       Read runId from the reporter's output JSON
  PIWI_OUTPUT_FILE         Same, from the environment
  (default)                ./piwi-run.json, if it exists

Connection:
  --server-url <url>       Dashboard URL      (env PIWI_DASHBOARD_URL, .env, the desktop app)
  --api-key <key>          API key            (env PIWI_API_KEY, .env)

Policy (at least one rule or warn-only flag is required):
  --require-tag <tags>     Comma-separated; every test carrying the tag must pass
  --max-failed <n>         Fail when more than n tests failed
  --max-new-regressions <n>  Fail when more than n tests newly started failing
  --max-new-flaky <n>      Fail when more than n tests newly became flaky
  --max-quarantined <n>    Fail when more than n tests are quarantined
  --fail-on-new-cluster    Fail when this run introduced a new failure cluster
  --fail-on-flaky          Fail when this run contains any flaky test
  --require-selection <key>  Fail when a test the named selection matches did not run or failed
  --max-leaks <n>          Fail when the run left more than n browsers, contexts or pages open (per opening line)
  --max-new-leaks <n>      Fail when more than n of those were never seen on the base branch
  --max-reused <n|p%>      Fail when the run reused more than n tests (or p% of its tests) from earlier passes
  --require-executed <tags>  Comma-separated; fail when a test carrying the tag was reused instead of executed

Warn-only (reported, never fails the build):
  --max-uncovered-changes <n>  Warn when more than n changed files are uncovered changes: no test reached them
  --min-patch-coverage <percent>  Warn when fewer of the changed lines ran, in the commit's combined coverage

Other:
  --json                   Print the raw result as JSON instead of a summary
  -h, --help               Show this help

Exit codes: 0 satisfied, 1 violated, 2 could not evaluate, 3 inconclusive (an environment incident).
`.trim();

/** The options that take a value. */
const VALUE_OPTIONS = new Set([
  '--run-id',
  '--from-file',
  '--server-url',
  '--api-key',
  '--require-tag',
  '--max-failed',
  '--max-new-regressions',
  '--max-new-flaky',
  '--max-quarantined',
  '--require-selection',
  '--max-leaks',
  '--max-new-leaks',
  '--max-reused',
  '--require-executed',
  '--max-uncovered-changes',
  '--min-patch-coverage',
]);
/** The options that take none. */
const FLAGS = new Set(['--fail-on-new-cluster', '--fail-on-flaky', '--json', '-h', '--help']);

/** The command line read: each option's value, and the flags given. */
interface ReadArgs {
  values: Map<string, string>;
  flags: Set<string>;
}

/** The options whose value is a comma-separated list. */
const LIST_OPTIONS = new Set(['--require-tag', '--require-executed']);

/**
 * Read `--option value`, `--option=value` and the flags, skipping an empty argument; an unknown option, one missing
 * its value or one given twice throws.
 */
function readArgs(argv: string[]): ReadArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (VALUE_OPTIONS.has(name)) {
      const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
      if (value === undefined || value.trim() === '' || (eq < 0 && value.startsWith('--'))) {
        throw new Error(`${name} expects a value`);
      }
      if (values.has(name)) {
        throw new Error(
          `${name} is given twice${LIST_OPTIONS.has(name) ? ': list the tags once, comma-separated' : ''}`,
        );
      }
      values.set(name, value);
    } else if (FLAGS.has(arg)) {
      flags.add(arg);
    } else if (arg === '') {
      continue;
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option ${arg}`);
    } else {
      throw new Error(`unexpected argument "${arg}"`);
    }
  }
  return { values, flags };
}

function readPercent(args: ReadArgs, name: string): number | undefined {
  const raw = args.values.get(name)?.trim().replace(/%$/, '');
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (raw === '' || !Number.isFinite(n) || n < 0 || n > 100)
    throw new Error(`${name} expects a percentage from 0 to 100, got "${raw}"`);
  return n;
}

function readCount(args: ReadArgs, name: string): number | undefined {
  const raw = args.values.get(name)?.trim();
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} expects a whole number of 0 or more, got "${raw}"`);
  return Number(raw);
}

/** `--max-reused`: a count (`300`) or a share of the run's tests (`25%`). */
function readReused(args: ReadArgs): { maxReused?: number; maxReusedPercent?: number } {
  const raw = args.values.get('--max-reused');
  if (raw === undefined) return {};
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(raw.trim());
  if (percent) {
    const n = Number(percent[1]);
    if (n > 100) throw new Error(`--max-reused expects a percentage from 0 to 100, got "${raw}"`);
    return { maxReusedPercent: n };
  }
  return { maxReused: readCount(args, '--max-reused') };
}

/** A comma-separated list of tags, without their `@`. */
function readTags(args: ReadArgs, name: string): string[] {
  return (args.values.get(name) ?? '')
    .split(',')
    .map((tag) => tag.trim().replace(/^@+/, ''))
    .filter(Boolean);
}

/** The run id the reporter wrote for this pipeline, if it left a file behind. */
function readRunIdFromFile(path: string): number | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path, 'utf-8')) as { runId?: unknown };
    const runId = Number(parsed.runId);
    return Number.isSafeInteger(runId) && runId > 0 ? runId : null;
  } catch {
    return null;
  }
}

/** Parse the arguments; the connection falls back to the `.env` of `dirs`, then the desktop app. */
export function parseGateArgs(argv: string[], env: NodeJS.ProcessEnv, dirs: string[] = []): GateArgs {
  const args = readArgs(argv);
  const connection = resolveCliConnection(
    { serverUrl: args.values.get('--server-url'), apiKey: args.values.get('--api-key') },
    env,
    dirs,
    'piwi gate',
  );
  if (!connection)
    throw new Error('No dashboard URL — pass --server-url or set PIWI_DASHBOARD_URL (environment or .env)');

  const given = args.values.get('--run-id')?.trim();
  if (given !== undefined && (!/^[1-9]\d*$/.test(given) || !Number.isSafeInteger(Number(given)))) {
    throw new Error(`--run-id expects a run id, a whole number above 0, got "${given}"`);
  }
  const fromFile = args.values.get('--from-file');
  const runId =
    given !== undefined ? Number(given) : readRunIdFromFile(fromFile ?? env.PIWI_OUTPUT_FILE ?? 'piwi-run.json');
  if (runId === null) {
    throw new Error(
      fromFile
        ? `No run id in ${fromFile} — the reporter writes it there when the run reached the dashboard`
        : 'No run to evaluate — pass --run-id, or set PIWI_OUTPUT_FILE so the reporter records the run it submitted',
    );
  }

  const policy: GatePolicy = {
    requireTags: readTags(args, '--require-tag'),
    maxFailed: readCount(args, '--max-failed'),
    maxNewRegressions: readCount(args, '--max-new-regressions'),
    maxNewFlaky: readCount(args, '--max-new-flaky'),
    maxQuarantined: readCount(args, '--max-quarantined'),
    failOnNewCluster: args.flags.has('--fail-on-new-cluster'),
    failOnFlaky: args.flags.has('--fail-on-flaky'),
    requireSelection: args.values.get('--require-selection'),
    maxLeaks: readCount(args, '--max-leaks'),
    maxNewLeaks: readCount(args, '--max-new-leaks'),
    ...readReused(args),
    requireExecuted: readTags(args, '--require-executed'),
  };

  return {
    serverUrl: connection.serverUrl,
    apiKey: connection.apiKey,
    runId,
    policy,
    maxUncoveredChanges: readCount(args, '--max-uncovered-changes'),
    minPatchCoverage: readPercent(args, '--min-patch-coverage'),
  };
}

async function requestGate(args: GateArgs): Promise<GateResult> {
  // `X-Piwi-Client: cli` names this command as the evaluation's source.
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Piwi-Client': 'cli' };
  if (args.apiKey) headers['X-API-Key'] = args.apiKey;

  // `maxUncoveredChanges` and `minPatchCoverage` are warn-only body fields the
  // server reads outside the policy; JSON.stringify drops them when undefined.
  const res = await cliFetch(`${args.serverUrl}/api/test-runs/${args.runId}/gate`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ...args.policy,
      maxUncoveredChanges: args.maxUncoveredChanges,
      minPatchCoverage: args.minPatchCoverage,
    }),
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message || `Dashboard returned ${res.status} evaluating the gate`);
  }
  return (await res.json()) as GateResult;
}

/** Run the gate. Returns the process exit code rather than calling `exit`. */
export async function runGate(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(USAGE);
    return EXIT_OK;
  }

  let args: GateArgs;
  try {
    args = parseGateArgs(argv, env, [cwd]);
  } catch (e) {
    console.error(`piwi gate: ${(e as Error).message}\n`);
    console.error(USAGE);
    return EXIT_ERROR;
  }

  let result: GateResult;
  try {
    result = await requestGate(args);
  } catch (e) {
    console.error(`piwi gate: ${(e as Error).message}`);
    return EXIT_ERROR;
  }

  if (argv.includes('--json')) {
    printJson(result);
  } else {
    // A dashboard that does not know its own address (no PIWI_SITE_URL) links the run by its path: the summary prints
    // it on the dashboard URL this command called, so the CI log can open it.
    const { runUrl } = result.facts;
    const link = runUrl.startsWith('/') ? `${args.serverUrl}${runUrl}` : runUrl;
    console.log(formatGateResult({ ...result, facts: { ...result.facts, runUrl: link } }));
  }

  if (result.verdict === 'inconclusive') return EXIT_INCONCLUSIVE;
  return result.passed ? EXIT_OK : EXIT_VIOLATED;
}

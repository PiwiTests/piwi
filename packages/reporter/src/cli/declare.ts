/**
 * `piwi run declare` — record a CI job that failed before its tests reported.
 *
 * A job whose dependency install, build or deploy failed never runs the
 * reporter, so its pull request shows nothing from Piwi, or the pending status
 * of an earlier attempt. Run in the job's failure step, this command records a
 * run with no tests and the reason, and the dashboard posts a failing commit
 * status, check run and comment for it. A job whose tests did report (a run of
 * the project, suite and commit under the job's instance id) records nothing.
 *
 * Exit codes: 0 recorded (or nothing to record), 2 the run could not be
 * recorded (bad arguments, unreachable dashboard).
 */
import { Logger } from '../internal/support/logger.js';
import { cliFetch, failedAnswerText, resolveCliConnection } from '../internal/support/connection.js';
import { PIWI_ENV_KEYS } from '../internal/config/env.js';
import { resolveRunLabel } from '../internal/support/ci.js';
import { computeInstanceId } from '../internal/support/instance-id.js';
import { answeredRunUrl } from '../internal/support/run-url.js';
import { collectCiMetadata, collectScmMetadata, resolveRunOrigin } from '../internal/collect/metadata-collector.js';
import { RUN_ORIGIN_METADATA_KEY } from '@piwitests/core/wire';

const EXIT_OK = 0;
const EXIT_ERROR = 2;

/** The longest reason the dashboard keeps. */
const MAX_REASON = 2000;

const USAGE = `
piwi run declare — record a CI job that failed before its tests reported

Usage:
  npx @piwitests/reporter run declare --reason <text> [options]

Run it in the job's failure step (GitHub Actions: if: failure()). The dashboard
records a run with no tests and posts a failing commit status, check run and
comment on the job's pull request. Nothing is recorded when the job's tests
already reported a run.

Options:
  --reason <text>          Why the job failed, e.g. "npm ci failed" (required, at most 2,000 characters)
  --status <status>        failed (default), timedout or interrupted
  --suite <name>           The suite the job runs, as the reporter's suite option names it (env PIWI_SUITE)
  --run-label <label>      The run label the reporter uses, when its runLabel option sets one (env PIWI_RUN_LABEL)

Connection:
  --server-url <url>       Dashboard URL      (env PIWI_DASHBOARD_URL, .env, the desktop app)
  --api-key <key>          API key            (env PIWI_API_KEY, .env)
  --project <name>         Project name       (env PIWI_PROJECT_NAME, .env)

Other:
  -h, --help               Show this help

Exit codes: 0 recorded or nothing to record, 2 could not record.
`.trim();

export interface DeclareArgs {
  serverUrl: string;
  apiKey: string | null;
  project: string;
  reason: string;
  status: 'failed' | 'timedout' | 'interrupted';
  suite: string | null;
  runLabel: string | null;
}

const VALUED = ['--reason', '--status', '--suite', '--run-label', '--server-url', '--api-key', '--project'];

/** Parse the arguments; the connection falls back to the `.env` of `dirs`, then the desktop app. */
export function parseDeclareArgs(argv: string[], env: NodeJS.ProcessEnv, dirs: string[] = []): DeclareArgs {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (!VALUED.includes(name)) throw new Error(`Unknown option ${arg}`);
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new Error(`${name} needs a value`);
    values.set(name, value);
  }
  const reason = (values.get('--reason') ?? '').trim();
  if (!reason) throw new Error('--reason is required: say why the job failed, e.g. --reason "npm ci failed"');
  const status = values.get('--status') ?? 'failed';
  if (status !== 'failed' && status !== 'timedout' && status !== 'interrupted') {
    throw new Error('--status is failed, timedout or interrupted');
  }
  const connection = resolveCliConnection(
    { serverUrl: values.get('--server-url'), apiKey: values.get('--api-key'), project: values.get('--project') },
    env,
    dirs,
    'piwi run declare',
  );
  if (!connection?.serverUrl) {
    throw new Error('No dashboard URL — pass --server-url or set PIWI_DASHBOARD_URL (environment or .env)');
  }
  const project = connection.project ?? values.get('--project') ?? env[PIWI_ENV_KEYS.projectName] ?? '';
  if (!project) throw new Error('No project — pass --project or set PIWI_PROJECT_NAME (environment or .env)');
  const suite = (values.get('--suite') ?? env[PIWI_ENV_KEYS.suite] ?? '').trim();
  // Read as the reporter reads it, untrimmed, so both compute the same instance id.
  const runLabel = values.get('--run-label') ?? env[PIWI_ENV_KEYS.runLabel] ?? '';
  return {
    serverUrl: connection.serverUrl.replace(/\/+$/, ''),
    apiKey: connection.apiKey ?? null,
    project,
    reason: reason.slice(0, MAX_REASON),
    status,
    suite: suite || null,
    runLabel: runLabel || null,
  };
}

/**
 * The instance ids a run of this job reports under, as the reporter computes
 * them: the job's own (`job`), which names the machine outside CI with no run
 * label, and its pipeline's (`sharded`), which a sharded run of the pipeline
 * reports under, null when it is the job's own.
 */
export function jobInstanceIds(
  project: string,
  runLabel: string | null,
  env: NodeJS.ProcessEnv = process.env,
): { job: string; sharded: string | null } {
  const job = computeInstanceId(project, resolveRunLabel(runLabel, false, env));
  const shardedLabel = resolveRunLabel(runLabel, true, env);
  const sharded = shardedLabel ? computeInstanceId(project, shardedLabel) : null;
  return { job, sharded: sharded === job ? null : sharded };
}

/** The request body `POST /api/test-runs/declare` takes. */
export function declareBody(args: DeclareArgs, cwd: string, env: NodeJS.ProcessEnv, logger: Logger) {
  const metadata: Record<string, unknown> = {
    [RUN_ORIGIN_METADATA_KEY]: resolveRunOrigin(env, (message) => logger.warn(message)),
  };
  const scm = collectScmMetadata(cwd, logger, env);
  if (scm) metadata.scm = scm;
  const ci = collectCiMetadata(env);
  if (ci) metadata.ci = ci;
  const ids = jobInstanceIds(args.project, args.runLabel, env);
  return {
    projectName: args.project,
    status: args.status,
    reason: args.reason,
    ...(args.suite ? { suite: args.suite } : {}),
    ...(env[PIWI_ENV_KEYS.environment] ? { environment: env[PIWI_ENV_KEYS.environment] } : {}),
    startTime: new Date().toISOString(),
    metadata,
    instanceId: ids.job,
    ...(ids.sharded ? { shardedInstanceId: ids.sharded } : {}),
  };
}

export async function runDeclare(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(USAGE);
    return EXIT_OK;
  }
  const logger = new Logger(false);
  let args: DeclareArgs;
  try {
    args = parseDeclareArgs(argv, env, [process.cwd()]);
  } catch (e) {
    console.error(`piwi run declare: ${(e as Error).message}`);
    return EXIT_ERROR;
  }
  try {
    const res = await cliFetch(`${args.serverUrl}/api/test-runs/declare`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(args.apiKey ? { 'X-API-Key': args.apiKey } : {}),
      },
      body: JSON.stringify(declareBody(args, process.cwd(), env, logger)),
    });
    if (!res.ok) {
      console.error(`piwi run declare: ${await failedAnswerText(`the dashboard answered ${res.status}`, res)}`);
      return EXIT_ERROR;
    }
    const answer = (await res.json()) as { declared?: boolean; runId?: unknown; runUrl?: unknown };
    const runId = Number.isSafeInteger(answer.runId) ? (answer.runId as number) : 0;
    const url = answeredRunUrl(answer, args.serverUrl, runId);
    console.log(
      answer.declared
        ? `piwi run declare: recorded run #${runId}: ${url}`
        : `piwi run declare: the job's tests already reported run #${runId}, so nothing was recorded: ${url}`,
    );
    return EXIT_OK;
  } catch (e) {
    console.error(`piwi run declare: could not reach ${args.serverUrl}: ${(e as Error).message}`);
    return EXIT_ERROR;
  }
}

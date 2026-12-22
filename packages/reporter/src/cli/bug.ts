/**
 * `piwi bug <id>` — a bug report's failing test, from the dashboard.
 *
 * The dashboard renders the spec with the project's generated-spec settings
 * (test import, bugs folder), its function catalog and the locators its tests
 * already use. Printed by default; `--write` puts it in the bugs folder
 * (relative to the repository root) and runs it once with `playwright test`,
 * so you see the bug reproduce before you fix it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { originEnv } from '../internal/config/env.js';
import {
  CONNECTION_OPTIONS,
  NO_DASHBOARD,
  connectionFlags,
  readCliArgs,
  wantsHelp,
} from '../internal/support/cli-args.js';
import { connectionFolders, flagsEnv, gitRoot, resolveCliConnection } from '../internal/support/connection.js';
import { DashboardError, dashboardJson } from '../internal/support/dashboard-request.js';
import { escapeRegex } from '../internal/support/escape-regex.js';
import { isInsideFolder } from '../internal/support/inside-folder.js';
import { writeData } from '../internal/support/terminal.js';
import { resolvePlaywrightCli, spawnPlaywright, stoppedBySignal } from '../internal/support/playwright-spawn.js';

const EXIT_OK = 0;
const EXIT_RUN_FAILED = 1;
const EXIT_ERROR = 2;
/** The file names a spec the dashboard writes can take. */
const SPEC_FILE = /\.(spec|test)\.[cm]?[jt]sx?$/;

const USAGE = `
piwi bug — a bug report's failing test, from the dashboard

Usage:
  npx @piwitests/reporter bug <id> [options]

Prints the spec to commit: the report's steps, test.fail() while the bug
exists, @bug and piwi:bug <id>, written with the project's settings.

Options:
  --write               Write it to the project's bugs folder (tests/bugs by default, from the
                        repository root), then run it once
  --out <file>          Write it to this file instead (then run it once)
  --no-run              With --write or --out: write it without running it
  --force               Replace an existing file
  --run-mode            The spec without test.fail(), as a reproduction runs it
  --server-url <url>    Dashboard URL         (env PIWI_DASHBOARD_URL, .env, the desktop app)
  --api-key <key>       API key               (env PIWI_API_KEY, .env)

Exit codes: 0 printed or written (and, when run, the test behaved as its
test.fail() expects: the bug reproduces), 1 the run did not (the bug may be
fixed, or a step no longer matches the page), 2 the report could not be read,
the file could not be written, or Playwright could not start or was stopped
by a signal.
`.trim();

export interface BugArgs {
  id: number;
  write: boolean;
  out: string | null;
  run: boolean;
  force: boolean;
  mode: 'commit' | 'run';
  serverUrl: string;
  apiKey: string | null;
  /** The variables the command's own flags give the run it starts. */
  runEnv: NodeJS.ProcessEnv;
}

/** Parse the arguments; the connection falls back to the `.env` of `dirs`, then the desktop app. */
export function parseBugArgs(argv: string[], env: NodeJS.ProcessEnv, dirs: string[] = []): BugArgs {
  const args = readCliArgs(argv, {
    values: [...CONNECTION_OPTIONS, '--out'],
    flags: ['--write', '--no-run', '--force', '--run-mode'],
    positionals: 1,
  });
  const id = Number((args.positionals[0] ?? '').replace(/^#/, ''));
  if (!Number.isInteger(id) || id <= 0) throw new Error('No bug report id — usage: piwi bug <id>');
  const flags = connectionFlags(args);
  const connection = resolveCliConnection(flags, env, dirs, 'piwi bug');
  if (!connection) throw new Error(NO_DASHBOARD);
  const out = args.value('--out') ?? null;
  const write = args.has('--write') || out !== null;
  return {
    id,
    write,
    out,
    run: write && !args.has('--no-run'),
    force: args.has('--force'),
    mode: args.has('--run-mode') ? 'run' : 'commit',
    serverUrl: connection.serverUrl,
    apiKey: connection.apiKey,
    runEnv: flagsEnv(flags, connection, dirs, 'piwi bug'),
  };
}

interface BugSpec {
  code: string;
  path: string;
  warnings: Array<{ step: number; message: string }>;
}

/**
 * Fetch the spec. With `specDir`, the folder it is written to relative to the
 * repository root, the dashboard writes its relative test import for that folder.
 */
async function fetchBugSpec(
  args: Pick<BugArgs, 'id' | 'mode' | 'serverUrl' | 'apiKey'>,
  specDir?: string,
): Promise<BugSpec> {
  const dir = specDir !== undefined ? `&specDir=${encodeURIComponent(specDir)}` : '';
  let body: Partial<BugSpec>;
  try {
    body = await dashboardJson(args, `/api/bug-reports/${args.id}/spec?mode=${args.mode}${dir}`);
  } catch (e) {
    if (e instanceof DashboardError && e.status === 404)
      throw new Error(`no bug report #${args.id} on ${args.serverUrl}`);
    throw e;
  }
  if (typeof body.code !== 'string' || typeof body.path !== 'string') throw new Error('the dashboard sent no spec');
  return { code: body.code, path: body.path, warnings: Array.isArray(body.warnings) ? body.warnings : [] };
}

/** `dir` with symbolic links resolved, as far as it exists. */
function realFolder(dir: string): string {
  const rest: string[] = [];
  let current = dir;
  while (!fs.existsSync(current) && path.dirname(current) !== current) {
    rest.unshift(path.basename(current));
    current = path.dirname(current);
  }
  return path.join(fs.realpathSync(current), ...rest);
}

/** A folder relative to the repository root, with forward slashes; undefined when it is outside the repository. */
function folderInRepository(root: string, dir: string): string | undefined {
  const relative = path.relative(realFolder(root), realFolder(dir));
  if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep).join('/');
}

/** The `playwright test` filter for one file: its folder and name, escaped, either separator. */
function fileFilter(file: string): string {
  return `${escapeRegex(path.basename(path.dirname(file)))}[\\\\/]${escapeRegex(path.basename(file))}$`;
}

/** Run the written spec, stamped as a `bug` run of report `id`. */
function runPlaywright(file: string, cwd: string, id: number, env: NodeJS.ProcessEnv): Promise<number> {
  return spawnPlaywright([fileFilter(file)], { ...env, ...originEnv('bug', id) }, { cwd, command: 'piwi bug' });
}

export async function runBug(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<number> {
  if (wantsHelp(argv)) {
    console.log(USAGE);
    return EXIT_OK;
  }
  let args: BugArgs;
  try {
    args = parseBugArgs(argv, env, connectionFolders(cwd));
  } catch (e) {
    console.error(`piwi bug: ${(e as Error).message}\n\n${USAGE}`);
    return EXIT_ERROR;
  }

  // --out is read from the working directory; the bugs folder from the repository root.
  const root = args.write ? gitRoot(cwd) : null;
  const outFile = args.out !== null ? path.resolve(cwd, args.out) : null;
  let spec: BugSpec;
  try {
    spec = await fetchBugSpec(args, outFile && root ? folderInRepository(root, path.dirname(outFile)) : undefined);
  } catch (e) {
    console.error(`piwi bug: ${(e as Error).message}`);
    return EXIT_ERROR;
  }
  for (const warning of spec.warnings) {
    console.error(`piwi bug: warning: step ${warning.step + 1}: ${warning.message}`);
  }
  if (!args.write) {
    writeData(spec.code);
    return EXIT_OK;
  }

  if (!outFile && !root) {
    console.error('piwi bug: not in a git repository — the bugs folder is read from the working directory');
  }
  const file = outFile ?? path.resolve(root ?? cwd, spec.path);
  if (!outFile && !(isInsideFolder(root ?? cwd, file) && SPEC_FILE.test(file))) {
    console.error(
      `piwi bug: the dashboard named "${spec.path}", which is not a spec file inside ${root ?? cwd} — pass --out <file> to choose one`,
    );
    return EXIT_ERROR;
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, spec.code, { flag: args.force ? 'w' : 'wx' });
  } catch (e) {
    const exists = (e as NodeJS.ErrnoException).code === 'EEXIST';
    console.error(`piwi bug: ${exists ? `${file} exists — pass --force to replace it` : (e as Error).message}`);
    return EXIT_ERROR;
  }
  const shown = path.relative(cwd, file) || file;
  console.error(`piwi bug: wrote ${shown}`);
  if (!args.run) return EXIT_OK;

  const code = await runPlaywright(file, cwd, args.id, { ...env, ...args.runEnv });
  if (code === EXIT_ERROR && !resolvePlaywrightCli(cwd)) return EXIT_ERROR;
  if (stoppedBySignal(code)) return EXIT_ERROR;
  if (code === 0) {
    console.error(
      args.mode === 'commit'
        ? `piwi bug: the bug reproduces — the spec fails on it, as test.fail() expects. Commit ${shown}; remove test.fail() with the fix.`
        : 'piwi bug: the spec passed — the bug does not show here.',
    );
    return EXIT_OK;
  }
  console.error(
    args.mode === 'commit'
      ? 'piwi bug: the spec did not fail as test.fail() expects — the bug may be fixed here, or a step no longer matches the page (see the output above).'
      : 'piwi bug: the spec failed — the bug reproduces here, or a step no longer matches the page (see the output above).',
  );
  return EXIT_RUN_FAILED;
}

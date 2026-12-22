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
import { failureDetail } from '../internal/transport/http-client.js';
import {
  cliFetch,
  connectionFolders,
  failedAnswerText,
  gitRoot,
  resolveCliConnection,
} from '../internal/support/connection.js';
import { isInsideFolder } from '../internal/support/inside-folder.js';
import { writeData } from '../internal/support/terminal.js';
import { resolvePlaywrightCli, spawnPlaywright } from '../internal/support/playwright-spawn.js';

const EXIT_OK = 0;
const EXIT_RUN_FAILED = 1;
const EXIT_ERROR = 2;
/** The lowest exit code of a Playwright stopped by a signal, as `spawnPlaywright` reports it. */
const STOPPED_BY_SIGNAL = 128;
const REQUEST_TIMEOUT_MS = 30_000;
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
}

const VALUE_FLAGS = new Set(['--out', '--server-url', '--api-key']);

function readOption(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  return value !== undefined && !value.startsWith('--') ? value : undefined;
}

/** Parse the arguments; the connection falls back to the `.env` of `dirs`, then the desktop app. */
export function parseBugArgs(argv: string[], env: NodeJS.ProcessEnv, dirs: string[] = []): BugArgs {
  let idText: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      if (VALUE_FLAGS.has(token)) i++;
      continue;
    }
    idText = token;
    break;
  }
  const id = Number((idText ?? '').replace(/^#/, ''));
  if (!idText || !Number.isInteger(id) || id <= 0) throw new Error('No bug report id — usage: piwi bug <id>');
  for (const flag of VALUE_FLAGS) {
    if (argv.includes(flag) && readOption(argv, flag) === undefined) throw new Error(`${flag} expects a value`);
  }
  const connection = resolveCliConnection(
    { serverUrl: readOption(argv, '--server-url'), apiKey: readOption(argv, '--api-key') },
    env,
    dirs,
    'piwi bug',
  );
  if (!connection) throw new Error('No dashboard — pass --server-url or set PIWI_DASHBOARD_URL (environment or .env)');
  const out = readOption(argv, '--out') ?? null;
  const write = argv.includes('--write') || out !== null;
  return {
    id,
    write,
    out,
    run: write && !argv.includes('--no-run'),
    force: argv.includes('--force'),
    mode: argv.includes('--run-mode') ? 'run' : 'commit',
    serverUrl: connection.serverUrl,
    apiKey: connection.apiKey,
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
  const url = `${args.serverUrl}/api/bug-reports/${args.id}/spec?mode=${args.mode}${dir}`;
  let res: Response;
  try {
    res = await cliFetch(url, {
      headers: args.apiKey ? { 'X-API-Key': args.apiKey } : {},
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`could not reach ${args.serverUrl} (${(e as Error).message})`);
  }
  if (res.status === 404) throw new Error(`no bug report #${args.id} on ${args.serverUrl}`);
  if (res.status === 401) throw new Error('the dashboard refused the API key (401)');
  if (res.status === 403) {
    const contentType = res.headers.get('content-type') ?? undefined;
    const detail = failureDetail({ text: await res.text().catch(() => ''), headers: { 'content-type': contentType } });
    throw new Error(`the dashboard refused the request (403)${detail ? `: ${detail}` : ''}`);
  }
  if (!res.ok) throw new Error(await failedAnswerText(`the dashboard answered ${res.status}`, res));
  const body = (await res.json()) as Partial<BugSpec>;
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
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `${escape(path.basename(path.dirname(file)))}[\\\\/]${escape(path.basename(file))}$`;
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
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(USAGE);
    return EXIT_OK;
  }
  let args: BugArgs;
  try {
    // With --server-url the connection takes nothing from a .env, so the folders are not looked up.
    args = parseBugArgs(argv, env, readOption(argv, '--server-url') ? [] : connectionFolders(cwd));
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

  const code = await runPlaywright(file, cwd, args.id, env);
  if (code === EXIT_ERROR && !resolvePlaywrightCli(cwd)) return EXIT_ERROR;
  if (code >= STOPPED_BY_SIGNAL) return EXIT_ERROR;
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

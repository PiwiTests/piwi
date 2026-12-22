/**
 * `piwi runs`: the Runs window on this folder's Playwright suite, every worker live, with nothing else to install.
 *
 * The hub and the window are `@piwitests/server`'s, which is FSL-licensed: the reporter never bundles nor imports
 * it, and loads its `runs` module at run time from the project, as `shards` loads `@piwitests/shards`. Without it,
 * the command names the npx command that fetches it, and in a terminal asks before running that command. Either way
 * the server is handed this package's own entry file, which the config copy it writes loads by path.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { wantsHelp } from '../internal/support/cli-args.js';
import { errorMessage } from '../internal/support/errors.js';
import { childExitCode, waitForChild } from '../internal/support/playwright-spawn.js';
import { findTemplatesDir, readTemplatesVersion } from './skills.js';

/** The version of `@piwitests/server/runs`'s API this command calls. */
export const RUNS_API = 2;

/** The package and module that hold the hub and the window. */
export const RUNS_PACKAGE = '@piwitests/server';
const RUNS_MODULE = `${RUNS_PACKAGE}/runs`;

const USAGE = `
piwi runs — the Runs window on this folder's Playwright suite

Usage:
  npx @piwitests/reporter runs [--config <file>] [--no-desktop] [playwright test arguments]

Runs \`playwright test\` once on a copy of the config that loads the Piwi
reporter, and opens the Runs window: every worker live, the run's timeline and
each worker's CPU and memory. The window stays open after the run until you
close it; under CI, or with neither output nor errors going to a terminal, it
closes with the run (PIWI_EDITOR=on keeps it open outside CI). Nothing is
written to package.json; the copy is removed as the command ends. While the
Piwi desktop app runs, the run shows in the app's own Runs window instead,
which opens as the run begins.

The window is @piwitests/server's. When the project does not install it, the
command fetches it with npx after asking (in a terminal), or prints the npx
command to run.

Options:
  -c, --config <file>  The Playwright config, or its folder (default: playwright.config.* here)
  --no-desktop         Open a window of its own even while the desktop app runs
  -h, --help           Show this help

Exit codes: the run's own; 2 when the command ran nothing (the server is not
installed, or the server, the window or Playwright did not start); 130 when
Ctrl+C ends it before the run.
`.trim();

/** The exit code of a command that ran no suite, apart from the 1 of a run whose tests failed. */
const RAN_NOTHING = 2;

/** The part of `@piwitests/server/runs` this command calls, at `RUNS_API`. */
export interface RunsModule {
  RUNS_API: number;
  runs(options: { cwd: string; args: string[]; reporter: string }): Promise<number>;
}

/** This package's folder, its version and the entry file a config copy loads by path. */
export function reporterPackage(fromDir: string): { root: string; version: string; entry: string } {
  const templates = findTemplatesDir(fromDir);
  const root = path.dirname(templates);
  return { root, version: readTemplatesVersion(templates), entry: path.join(root, 'dist', 'index.js') };
}

/**
 * `@piwitests/server/runs` as the project at `cwd` installs it: null when it does not; throws, saying what to
 * install, when it speaks another version of the API.
 */
export function loadRunsModule(cwd: string): RunsModule | null {
  let loaded: Record<string, unknown>;
  try {
    loaded = createRequire(path.join(cwd, 'package.json'))(RUNS_MODULE) as Record<string, unknown>;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Only the package itself missing (or one too old to export the module): a file it fails to load is its own error.
    if (
      (code === 'MODULE_NOT_FOUND' && (error as Error).message.includes(`'${RUNS_MODULE}'`)) ||
      code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
    ) {
      return null;
    }
    throw error;
  }
  if (loaded.RUNS_API !== RUNS_API || typeof loaded.runs !== 'function') {
    throw new Error(
      `the installed ${RUNS_PACKAGE} speaks API ${String(loaded.RUNS_API)}, not ${RUNS_API}: install the version of ${RUNS_PACKAGE} that matches @piwitests/reporter`,
    );
  }
  return loaded as unknown as RunsModule;
}

/** The npx arguments that fetch the server at this reporter's version and run its `runs` with `args`. */
export function npxRunsArgs(version: string, entry: string, args: readonly string[]): string[] {
  const spec = version === '0.0.0' ? RUNS_PACKAGE : `${RUNS_PACKAGE}@${version}`;
  return ['--yes', spec, 'runs', '--reporter-entry', entry, ...args];
}

/**
 * A word of a command shown to copy: quoted when the shell would split or expand it, for a POSIX shell, or for
 * PowerShell and cmd on Windows, which take it in double quotes as it is.
 */
export function shown(word: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return /^[\w@+=:,./\\-]+$/.test(word) ? word : `"${word}"`;
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `"${word.replace(/(["\\$`])/g, '\\$1')}"`;
}

/**
 * The npm command-line script that runs npx, beside the npm running this command or the Node running it; null when
 * none is there. Node runs it with the arguments as they are, where a shell would read them again.
 */
export function npxScript(
  env: NodeJS.ProcessEnv = process.env,
  nodePath: string = process.execPath,
  exists: (file: string) => boolean = fs.existsSync,
): string | null {
  const nodeDir = path.dirname(nodePath);
  const candidates = [
    env.npm_execpath ? path.join(path.dirname(env.npm_execpath), 'npx-cli.js') : null,
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
  ];
  return candidates.find((file): file is string => !!file && exists(file)) ?? null;
}

/** The answer to a yes or no question, yes by default and no at Ctrl+D; null when Ctrl+C ends it. */
function ask(question: string): Promise<boolean | null> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.once('SIGINT', () => {
      resolve(null);
      rl.close();
    });
    rl.once('close', () => resolve(false));
    rl.question(question, (answer) => {
      resolve(/^(y|yes)?$/i.test(answer.trim()));
      rl.close();
    });
  });
}

function runNpx(args: string[]): Promise<number> | null {
  const script = npxScript();
  const command: [string, string[]] | null = script
    ? [process.execPath, [script, ...args]]
    : process.platform === 'win32'
      ? null
      : ['npx', args];
  if (!command) return null;
  return waitForChild(spawn(command[0], command[1], { stdio: 'inherit' }), (error) =>
    console.error(`piwi runs: npx did not start: ${error.message}`),
  );
}

export async function runRuns(argv: string[]): Promise<number> {
  if (wantsHelp(argv)) {
    console.log(USAGE);
    return 0;
  }
  const cwd = process.cwd();
  const reporter = reporterPackage(__dirname);
  if (!fs.existsSync(reporter.entry)) {
    console.error(
      `piwi runs: the reporter's entry file is missing (${reporter.entry}): install @piwitests/reporter again`,
    );
    return RAN_NOTHING;
  }

  try {
    const module = loadRunsModule(cwd);
    if (module) return await module.runs({ cwd, args: argv, reporter: reporter.entry });
  } catch (error) {
    console.error(`piwi runs: ${errorMessage(error)}`);
    return RAN_NOTHING;
  }

  const npxArgs = npxRunsArgs(reporter.version, reporter.entry, argv);
  const command = ['npx', ...npxArgs].map((word) => shown(word)).join(' ');
  console.log(`The Runs window is in ${RUNS_PACKAGE}, which this project does not install.`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(`Fetch it and open the window with:\n\n  ${command}\n`);
    return RAN_NOTHING;
  }
  const answer = await ask(`Fetch it with npx and open the window? (${command}) [Y/n] `);
  if (answer === null) return childExitCode(null, 'SIGINT');
  if (!answer) return RAN_NOTHING;
  const ran = runNpx(npxArgs);
  if (ran) return ran;
  console.log(`npx is not beside this Node: open the window with\n\n  ${command}\n`);
  return RAN_NOTHING;
}

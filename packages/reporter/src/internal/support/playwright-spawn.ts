/**
 * How the command line starts other programs. `playwright test` runs through
 * the project's own Playwright CLI with the current Node (no shell, no
 * quoting), else through the package runner; a package manager runs with
 * arguments the caller fixed. Shared by every `piwi` command that starts one.
 */
import { spawn, spawnSync, type ChildProcess, type StdioOptions } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

/** The exit code a command that could not start Playwright returns. */
export const COULD_NOT_START = 2;

/**
 * The exit code of a child that ended with `code` or was stopped by `signal`: its own code, else 128 plus the signal's
 * number as a shell reports it (143 for `SIGTERM`, 137 for `SIGKILL`), else {@link COULD_NOT_START}.
 */
export function childExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  const number = signal ? os.constants.signals[signal] : undefined;
  return number === undefined ? COULD_NOT_START : 128 + number;
}

/** Whether an exit code is that of a program a signal stopped, as {@link childExitCode} and Playwright report it. */
export function stoppedBySignal(code: number): boolean {
  return code > 128;
}

/** The signals that end a command, and with it the program it runs. */
const ENDING_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Wait for a program a command started, and resolve with its exit code ({@link childExitCode}); `failed` hears why it
 * could not start. Until then a signal that would end this process is passed on to the program instead, so neither it
 * nor what it started outlives the command. Ctrl+C reaches the program from the terminal by itself, so it is passed on
 * only without one: a second SIGINT makes Playwright leave without closing its browsers.
 */
export function waitForChild(child: ChildProcess, failed: (error: Error) => void): Promise<number> {
  const terminal = process.platform === 'win32' || process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY;
  const listeners = ENDING_SIGNALS.map((signal) => {
    const listener = () => {
      if (signal !== 'SIGINT' || !terminal) child.kill(signal);
    };
    process.on(signal, listener);
    return { signal, listener };
  });
  return new Promise<number>((resolve) => {
    child.on('error', (error) => {
      failed(error);
      resolve(COULD_NOT_START);
    });
    child.on('exit', (code, signal) => resolve(childExitCode(code, signal)));
  }).finally(() => {
    for (const { signal, listener } of listeners) process.off(signal, listener);
  });
}

/**
 * The Playwright CLI the project in `cwd` resolves, or null: `@playwright/test/cli`, else the `playwright` bin of the
 * `playwright` package in a `node_modules` folder of `cwd` or above it (the package exports no CLI module of its own).
 */
export function resolvePlaywrightCli(cwd: string = process.cwd()): string | null {
  try {
    return createRequire(path.join(cwd, 'noop.js')).resolve('@playwright/test/cli');
  } catch {
    // a project with `playwright` alone
  }
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const pkg = path.join(dir, 'node_modules', 'playwright');
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')) as {
        bin?: { playwright?: unknown };
      };
      const bin = manifest.bin?.playwright;
      if (typeof bin === 'string') return path.join(pkg, bin);
    } catch {
      // none in this folder
    }
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * The JavaScript entry of the npm or npx that ships with the Node at
 * `execPath` (beside it on Windows, under `../lib` elsewhere), or null.
 */
export function resolveNpmEntry(name: 'npm' | 'npx', execPath: string = process.execPath): string | null {
  const dir = path.dirname(execPath);
  for (const candidate of [
    path.join(dir, 'node_modules', 'npm', 'bin', `${name}-cli.js`),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', `${name}-cli.js`),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** A program and its arguments, started without a shell. */
export interface Invocation {
  file: string;
  args: string[];
}

/**
 * How `playwright test` with these arguments starts in `cwd`: the project's
 * Playwright CLI with this Node, else `<runner> playwright test`. On Windows a
 * runner is a `.cmd` shim, which starts only through a shell that would read
 * the arguments, so there it is npx through its JavaScript entry, or nothing:
 * null when Playwright cannot start without a shell. npx runs an installed `playwright` alone: it never downloads one.
 */
export function playwrightInvocation(
  playwrightArgs: string[],
  options: { cwd?: string; runner?: string; platform?: NodeJS.Platform } = {},
): Invocation | null {
  const cli = resolvePlaywrightCli(options.cwd);
  if (cli) return { file: process.execPath, args: [cli, 'test', ...playwrightArgs] };
  const runner = options.runner ?? 'npx';
  if ((options.platform ?? process.platform) !== 'win32') {
    const installedOnly = runner === 'npx' ? ['--no-install'] : [];
    return { file: runner, args: [...installedOnly, 'playwright', 'test', ...playwrightArgs] };
  }
  const npx = runner === 'npx' ? resolveNpmEntry('npx') : null;
  return npx ? { file: process.execPath, args: [npx, '--no-install', 'playwright', 'test', ...playwrightArgs] } : null;
}

export interface SpawnPlaywrightOptions {
  /** Where Playwright's output goes: the terminal, or appended to a file. */
  output?: 'inherit' | { file: string };
  /** The prefix of the message when Playwright cannot start (`piwi probe`). */
  command?: string;
  /** The project directory Playwright runs in; the working directory by default. */
  cwd?: string;
  /** The package runner when the project resolves no Playwright CLI (`npx`, `pnpm`, `yarn`…). */
  runner?: string;
}

/**
 * Run `playwright test` with these arguments and environment, and resolve with
 * its exit code (2 when it could not start).
 */
export function spawnPlaywright(
  playwrightArgs: string[],
  env: NodeJS.ProcessEnv,
  options: SpawnPlaywrightOptions = {},
): Promise<number> {
  const label = options.command ?? 'piwi';
  const cwd = options.cwd ?? process.cwd();
  const invocation = playwrightInvocation(playwrightArgs, { cwd, runner: options.runner });
  if (!invocation) {
    console.error(
      `${label}: could not find Playwright in ${cwd} — install it there (npm install --save-dev @playwright/test).`,
    );
    return Promise.resolve(COULD_NOT_START);
  }
  const output = options.output ?? 'inherit';
  const fd = output === 'inherit' ? null : fs.openSync(output.file, 'a');
  const stdio: StdioOptions = fd === null ? 'inherit' : ['ignore', fd, fd];
  const child = spawn(invocation.file, invocation.args, { stdio, env, cwd });
  child.on('exit', (_code, signal) => {
    if (signal) console.error(`${label}: Playwright was stopped by ${signal}`);
  });
  return waitForChild(child, (error) =>
    console.error(`${label}: could not start Playwright — ${error.message}`),
  ).finally(() => {
    if (fd !== null) fs.closeSync(fd);
  });
}

/**
 * Run a package manager (`npm`, `pnpm`, `yarn`, `bun`) in `cwd` with
 * arguments the caller fixed, never user input, and return its exit status.
 * On Windows these are `.cmd` shims, which start only through the shell; the
 * command line is then the words joined as they are.
 */
export function runPackageManager(command: string, args: readonly string[], cwd: string): number | null {
  const result =
    process.platform === 'win32'
      ? spawnSync([command, ...args].join(' '), { cwd, stdio: 'inherit', shell: true })
      : spawnSync(command, args, { cwd, stdio: 'inherit' });
  return result.status;
}

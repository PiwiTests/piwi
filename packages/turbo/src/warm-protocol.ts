// What `piwi-turbo --warm`, its daemon and the daemon's warm runner share: where the daemon listens, the token a
// request carries, and the messages, one JSON object per line.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { userFolder } from './cache-folder';
import type { PlaywrightInstall } from './start';

/** How long the daemon waits for a request before it exits. */
export const WARM_IDLE_MS = 10 * 60_000;
/** The variable that tells Playwright the terminal it writes to; the warm runner is prepared for the caller's. */
export const TERMINAL_VARIABLE = 'PLAYWRIGHT_FORCE_TTY';

/** Where a daemon's files are: the address it listens on and its token, and its log. */
export interface WarmAddress {
  /** A folder only this user can write to, which also holds the daemon's socket. */
  folder: string;
  /** Holds the daemon's address and token, readable by this user alone (`WarmContact`). */
  contactFile: string;
  logFile: string;
}

/** What `contactFile` holds. The daemon it names is the one in charge: another one that reads it there stops. */
export interface WarmContact {
  address: string;
  token: string;
  /** The daemon's process id, and the Playwright it runs, for the user. A daemon of an older version gives neither. */
  pid?: number;
  cli?: string;
}

/** The longest path a socket can have, in bytes: 103 on macOS, 107 on Linux. */
const SOCKET_PATH_LIMIT = 103;

/** An address no other daemon has: a socket in `folder`, or on Windows a pipe with a name no one can guess. */
export function newSocket(folder: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return `\\\\.\\pipe\\piwi-turbo-${randomBytes(16).toString('hex')}`;
  return join(folder, `${randomBytes(6).toString('hex')}.sock`);
}

/** The folder of every daemon of this user: in the temporary folder, or in `/tmp` when a socket's path is too long there. */
export function warmFolder(temporary: string = tmpdir(), platform: NodeJS.Platform = process.platform): string {
  const folder = userFolder(temporary);
  if (platform === 'win32' || Buffer.byteLength(newSocket(folder, platform)) <= SOCKET_PATH_LIMIT) return folder;
  return userFolder('/tmp');
}

/**
 * The daemon of this Node, this Playwright, this version of the package and this cache folder: each has its own, so an
 * upgrade starts a new one.
 */
export function warmAddress(install: PlaywrightInstall, cacheRoot: string, packageVersion: string): WarmAddress {
  const key = createHash('sha1')
    .update([install.cli, install.version, process.execPath, process.version, packageVersion, cacheRoot].join('\0'))
    .digest('hex')
    .slice(0, 16);
  const folder = warmFolder();
  return { folder, contactFile: join(folder, `warm-${key}.json`), logFile: join(folder, `warm-${key}.log`) };
}

/** What a contact file holds, or `undefined` without a daemon's address and token in it. */
export function readContact(contactFile: string): WarmContact | undefined {
  try {
    const contact = JSON.parse(readFileSync(contactFile, 'utf8')) as Partial<WarmContact>;
    return typeof contact.address === 'string' && typeof contact.token === 'string'
      ? { address: contact.address, token: contact.token, pid: contact.pid, cli: contact.cli }
      : undefined;
  } catch {
    return undefined;
  }
}

/** What the caller's output streams are: the warm runner's take their place from its start. */
export interface StreamInfo {
  isTTY: boolean;
  columns?: number;
  rows?: number;
  colorDepth?: number;
}

/** How a stream of this process describes itself. */
export function streamInfo(stream: NodeJS.WriteStream): StreamInfo {
  if (!stream.isTTY) return { isTTY: false };
  return { isTTY: true, columns: stream.columns, rows: stream.rows, colorDepth: stream.getColorDepth?.() };
}

/**
 * The terminal the caller writes to, which Playwright and the libraries it loads read as they load: the value of
 * `PLAYWRIGHT_FORCE_TTY` that describes it (the caller's own, else its width and height on a terminal, else `0`), and
 * the caller's two output streams. A warm runner serves a caller whose terminal is the one it loaded for.
 */
export interface Terminal {
  force: string;
  stdout: StreamInfo;
  stderr: StreamInfo;
}

export function terminalOf(env: NodeJS.ProcessEnv, stdout: NodeJS.WriteStream, stderr: NodeJS.WriteStream): Terminal {
  const out = streamInfo(stdout);
  const force = env[TERMINAL_VARIABLE] ?? (out.isTTY ? `${out.columns ?? 0}x${out.rows ?? 0}` : '0');
  return { force, stdout: out, stderr: streamInfo(stderr) };
}

/** The variable that hands a warm runner the terminal it loads for. */
export const RUNNER_TERMINAL = 'PIWI_TURBO_WARM_TERMINAL';

/** The signals a caller passes on to its run; any other one ends the caller, which interrupts the run. */
export const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

/** Asks the daemon to run a command. */
export interface RunRequest {
  type: 'run';
  token: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  terminal: Terminal;
  stdinIsTTY: boolean;
}

/** A request to the daemon. */
export type WarmRequest =
  | RunRequest
  | { type: 'signal'; signal: NodeJS.Signals }
  | { type: 'status'; token: string }
  | { type: 'stop'; token: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** Whether a request of type `run` holds what a run needs. */
export function isRunRequest(request: { [Key in keyof RunRequest]?: unknown }): request is RunRequest {
  const { args, env, cwd, terminal } = request;
  return (
    Array.isArray(args) &&
    args.every((arg) => typeof arg === 'string') &&
    isObject(env) &&
    Object.values(env).every((value) => typeof value === 'string') &&
    typeof cwd === 'string' &&
    isObject(terminal) &&
    typeof terminal.force === 'string' &&
    isObject(terminal.stdout) &&
    isObject(terminal.stderr)
  );
}

/** What the daemon sends back: for a run, all but the last, which answers `status` and `stop`. */
export type WarmReply =
  | { type: 'started'; pid: number }
  | { type: 'out'; fd: 1 | 2; data: string }
  /** The run ended, with an exit code or by a signal. */
  | { type: 'exit'; code: number | null; signal: NodeJS.Signals | null }
  | { type: 'cold'; reason: string }
  /** The commands the daemon is running. */
  | { type: 'runs'; count: number };

/** Between the daemon and its warm runner. */
export type RunnerMessage =
  | { type: 'ready'; envRead: string[]; cwdRead: boolean }
  | {
      type: 'run';
      args: string[];
      env: NodeJS.ProcessEnv;
      cwd: string;
      stdinIsTTY: boolean;
    }
  | { type: 'interrupt' };

/** Sends one message. */
export function send(socket: Socket, message: WarmRequest | WarmReply): void {
  socket.write(`${JSON.stringify(message)}\n`);
}

/** The longest message a socket takes: a request carries the caller's whole environment. */
const MESSAGE_LIMIT = 16 * 1024 * 1024;

/** Whether a line held a message: an object with a type. */
function isMessage(value: unknown): value is { type: string } {
  return isObject(value) && typeof value.type === 'string';
}

/** Calls `onMessage` for each message the socket receives, and closes a socket that sends anything else. */
export function onMessages<T extends { type: string }>(socket: Socket, onMessage: (message: T) => void): void {
  let buffered = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffered += chunk;
    let end: number;
    while ((end = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {}
      if (!isMessage(message)) {
        socket.destroy();
        return;
      }
      onMessage(message as T);
    }
    if (buffered.length > MESSAGE_LIMIT) socket.destroy();
  });
}

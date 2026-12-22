// `piwi-turbo --warm`: hands a `test` command to the warm runner of a daemon kept in the background, and passes its
// output, exit code and Ctrl+C on. Without a daemon, or when the runner was loaded for another environment, folder
// or terminal, the command runs in this process, and the daemon readies a runner for the next one.
import { spawn } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { constants } from 'node:os';
import { join } from 'node:path';
import { defaultCacheRoot, folderProblem, prepareFolder } from './cache-folder';
import { notice } from './notice';
import type { PlaywrightInstall } from './start';
import type { DaemonConfig } from './warm-daemon';
import {
  FORWARDED_SIGNALS,
  onMessages,
  readContact,
  send,
  terminalOf,
  warmAddress,
  warmFolder,
  type Terminal,
  type WarmAddress,
  type WarmContact,
  type WarmReply,
} from './warm-protocol';

const { version: PACKAGE_VERSION } = require('../package.json') as { version: string };

type Log = ((message: string) => void) | undefined;

/** How long the daemon's first answer to a command may take: it waits 10 seconds itself for a runner that loads. */
const FIRST_REPLY_MS = 15_000;
/** How long the daemon may take to answer a question. */
const ANSWER_MS = 3_000;
/** npm passes a Ctrl+C on to a command the terminal gave it to as well: a repeat within this time is the same one. */
const SAME_INTERRUPT_MS = 1_000;
/** How long a run has to end once its caller interrupts it again. */
const INTERRUPTED_AGAIN_MS = 2_000;

function startDaemon(install: PlaywrightInstall, address: WarmAddress, terminal: Terminal): void {
  const config: DaemonConfig = {
    folder: address.folder,
    contactFile: address.contactFile,
    logFile: process.env.PIWI_TURBO_DEBUG ? address.logFile : undefined,
    cli: install.cli,
    terminal,
  };
  const daemon = spawn(process.execPath, [join(__dirname, 'warm-daemon.js')], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, PIWI_TURBO_WARM_DAEMON: JSON.stringify(config) },
  });
  daemon.unref();
}

/** Ends this process as `signal` ends one, once what it wrote is out. */
async function endBy(signal: NodeJS.Signals): Promise<number> {
  for (const stream of [process.stdout, process.stderr])
    await new Promise<void>((resolve) => stream.write('', () => resolve()));
  if (process.platform !== 'win32') {
    process.kill(process.pid, signal);
    // The signal arrives a moment later, on the event loop.
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return 128 + (constants.signals[signal] ?? 0);
}

/** How a command given to the daemon ended: with an exit code, by a signal, or not run at all (`cold`). */
type Outcome = number | 'cold' | { signal: NodeJS.Signals };

/**
 * Sends the command to the daemon, and passes on what comes back. `gone` without a daemon at that address, and
 * `silent` with one that does not answer. Leaving the daemon interrupts the run it may have started.
 */
function runThrough(
  contact: WarmContact,
  args: string[],
  terminal: Terminal,
  log: Log,
): Promise<Outcome | 'gone' | 'silent'> {
  return new Promise((resolve) => {
    const socket = connect(contact.address);
    let connected = false;
    let started = false;
    let silent = false;
    let interrupted: NodeJS.Signals | undefined;
    let interruptedAt = 0;
    let outcome: Outcome | undefined;
    const firstReply = setTimeout(() => {
      silent = true;
      socket.destroy();
    }, FIRST_REPLY_MS);
    const forward = (signal: NodeJS.Signals) => {
      send(socket, { type: 'signal', signal });
      if (!interrupted) {
        interrupted = signal;
        interruptedAt = performance.now();
      } else if (performance.now() - interruptedAt >= SAME_INTERRUPT_MS) {
        const first = interrupted;
        setTimeout(() => {
          outcome ??= { signal: first };
          socket.destroy();
        }, INTERRUPTED_AGAIN_MS).unref();
      }
    };
    for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
    socket.on('error', () => {});
    socket.once('connect', () => {
      connected = true;
      // Interrupted before the daemon had anything to interrupt.
      if (interrupted) return void socket.destroy();
      send(socket, {
        type: 'run',
        token: contact.token,
        args,
        env: process.env,
        cwd: process.cwd(),
        terminal,
        stdinIsTTY: !!process.stdin.isTTY,
      });
    });
    onMessages<WarmReply>(socket, (reply) => {
      clearTimeout(firstReply);
      if (reply.type === 'out') {
        (reply.fd === 1 ? process.stdout : process.stderr).write(Buffer.from(reply.data, 'base64'));
      } else if (reply.type === 'started') {
        started = true;
        log?.(`warm runner ${reply.pid} runs the command`);
      } else if (reply.type === 'exit') {
        outcome = reply.signal ? { signal: reply.signal } : (reply.code ?? 1);
      } else if (reply.type === 'cold') {
        log?.(`no warm runner: ${reply.reason}`);
        outcome = 'cold';
      }
    });
    socket.once('close', () => {
      clearTimeout(firstReply);
      for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
      if (interrupted && !started) return resolve(typeof outcome === 'object' ? outcome : { signal: interrupted });
      if (silent) return resolve('silent');
      if (!connected) return resolve('gone');
      if (outcome === undefined && started) {
        process.stderr.write('piwi-turbo: the warm runner stopped before the command ended\n');
        outcome = 1;
      }
      // A command that did not start can still run here.
      resolve(outcome ?? 'cold');
    });
  });
}

/**
 * Runs `args` through the warm runner; resolves to its exit code, or to `cold` when this process must run them
 * itself. A run a signal ended ends this process by that signal.
 */
export async function runWarm(install: PlaywrightInstall, args: string[], log: Log): Promise<number | 'cold'> {
  const address = warmAddress(install, defaultCacheRoot(), PACKAGE_VERSION);
  const problem = prepareFolder(address.folder);
  if (problem) {
    notice('warm', `no warm runner: ${problem}`);
    return 'cold';
  }
  const terminal = terminalOf(process.env, process.stdout, process.stderr);
  const contact = readContact(address.contactFile);
  const outcome = contact ? await runThrough(contact, args, terminal, log) : 'gone';
  if (outcome === 'gone' || outcome === 'silent') {
    // A daemon the file no longer names stops by itself, should it come back.
    if (outcome === 'silent') rmSync(address.contactFile, { force: true });
    log?.(`no warm runner: ${outcome === 'silent' ? 'it does not answer, ' : ''}starting one for the next command`);
    startDaemon(install, address, terminal);
    return 'cold';
  }
  return typeof outcome === 'object' ? endBy(outcome.signal) : outcome;
}

/** The daemons of this user, by contact file: the one of `install` alone when given. */
function daemons(install?: PlaywrightInstall): Array<WarmContact & { file: string }> {
  const folder = warmFolder();
  if (folderProblem(folder)) return [];
  const files = install
    ? [warmAddress(install, defaultCacheRoot(), PACKAGE_VERSION).contactFile]
    : readdirSync(folder)
        .filter((name) => /^warm-[0-9a-f]+\.json$/.test(name))
        .map((name) => join(folder, name));
  return files.flatMap((file) => {
    const contact = readContact(file);
    return contact ? [{ ...contact, file }] : [];
  });
}

/** What each daemon of this user is doing, for `--status`. */
export async function warmStatus(): Promise<string[]> {
  const told: string[] = [];
  for (const contact of daemons()) {
    // A daemon of a version that gives no process id answers no such question.
    const count = contact.pid ? await ask(contact, 'status') : 0;
    if (count === 'gone') continue;
    const doing = !contact.pid
      ? 'of another version'
      : count === 'silent'
        ? 'not answering'
        : count
          ? `running ${count} command${count === 1 ? '' : 's'}`
          : 'waiting';
    told.push(`${contact.pid ?? '?'}, ${doing}${contact.cli ? `, for ${contact.cli}` : ''}`);
  }
  return told;
}

/**
 * Asks a daemon something; resolves to the number of commands it runs, to `gone` without one, or to `silent` when it
 * does not answer.
 */
function ask(contact: WarmContact, type: 'status' | 'stop'): Promise<number | 'gone' | 'silent'> {
  return new Promise((resolve) => {
    const socket = connect(contact.address);
    let count = 0;
    const late = setTimeout(() => {
      resolve('silent');
      socket.destroy();
    }, ANSWER_MS);
    socket.on('error', () => resolve('gone'));
    socket.once('connect', () => send(socket, { type, token: contact.token }));
    onMessages<WarmReply>(socket, (reply) => {
      if (reply.type === 'runs') count = reply.count;
    });
    socket.once('close', () => {
      clearTimeout(late);
      resolve(count);
    });
  });
}

/**
 * Stops the daemon of this project's Playwright, or every daemon of this user without `install`: each one ends once
 * the commands it runs have. Resolves to what to tell the user.
 */
export async function stopWarm(install: PlaywrightInstall | undefined): Promise<string[]> {
  const told: string[] = [];
  for (const { file, ...contact } of daemons(install)) {
    const count = await ask(contact, 'stop');
    const name = contact.pid ? `warm runner ${contact.pid}` : 'warm runner';
    if (count === 'gone' || count === 'silent') rmSync(file, { force: true });
    if (count === 'gone') continue;
    if (count === 'silent') told.push(`${name} does not answer: it stops should it come back`);
    else if (!count) told.push(`${name} stopped`);
    else told.push(`${name} stops once ${count === 1 ? 'the command it runs ends' : `its ${count} commands end`}`);
  }
  return told.length ? told : ['no warm runner to stop'];
}

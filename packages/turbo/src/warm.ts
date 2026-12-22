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

/** Sends the command to the daemon, and passes on what comes back. */
function runThrough(contact: WarmContact, args: string[], terminal: Terminal, log: Log): Promise<Outcome | 'gone'> {
  return new Promise((resolve) => {
    const socket = connect(contact.address);
    let connected = false;
    let started = false;
    let interrupted: NodeJS.Signals | undefined;
    let outcome: Outcome | undefined;
    const forward = (signal: NodeJS.Signals) => {
      interrupted ??= signal;
      send(socket, { type: 'signal', signal });
    };
    socket.on('error', () => {
      if (!connected) resolve('gone');
    });
    socket.once('connect', () => {
      connected = true;
      for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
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
      if (!connected) return;
      for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
      if (outcome === undefined && started) {
        process.stderr.write('piwi-turbo: the warm runner stopped before the command ended\n');
        outcome = 1;
      }
      // A command that did not start can still run here, unless its caller has interrupted it since.
      outcome ??= 'cold';
      resolve(outcome === 'cold' && interrupted ? { signal: interrupted } : outcome);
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
  if (outcome === 'gone') {
    log?.('no warm runner: starting one for the next command');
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
    if (count === undefined) continue;
    const doing = !contact.pid
      ? 'of another version'
      : count
        ? `running ${count} command${count === 1 ? '' : 's'}`
        : 'waiting';
    told.push(`${contact.pid ?? '?'}, ${doing}${contact.cli ? `, for ${contact.cli}` : ''}`);
  }
  return told;
}

/** Asks a daemon something; resolves to the number of commands it runs, or `undefined` when it is gone. */
function ask(contact: WarmContact, type: 'status' | 'stop'): Promise<number | undefined> {
  return new Promise((resolve) => {
    const socket = connect(contact.address);
    let count = 0;
    socket.once('error', () => resolve(undefined));
    socket.once('connect', () => send(socket, { type, token: contact.token }));
    onMessages<WarmReply>(socket, (reply) => {
      if (reply.type === 'runs') count = reply.count;
    });
    socket.once('close', () => resolve(count));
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
    if (count === undefined) rmSync(file, { force: true });
    else if (!count) told.push(`${name} stopped`);
    else told.push(`${name} stops once ${count === 1 ? 'the command it runs ends' : `its ${count} commands end`}`);
  }
  return told.length ? told : ['no warm runner to stop'];
}

// The `piwi-turbo --warm` daemon: keeps one warm runner ready, hands it the next command whose caller sends the
// token and whose environment, folder and terminal the runner was loaded for, streams its output back, and readies
// another. It exits after WARM_IDLE_MS with no run and no request, when asked, or when the contact file names another
// daemon: the commands it runs end first.
import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { envRefusal } from './spare';
import {
  FORWARDED_SIGNALS,
  isRunRequest,
  newSocket,
  onMessages,
  readContact,
  RUNNER_TERMINAL,
  send,
  TERMINAL_VARIABLE,
  WARM_IDLE_MS,
  type RunnerMessage,
  type RunRequest,
  type Terminal,
  type WarmContact,
  type WarmRequest,
} from './warm-protocol';

/** What the command that starts the daemon tells it. */
export interface DaemonConfig {
  folder: string;
  contactFile: string;
  logFile?: string;
  cli: string;
  terminal: Terminal;
}

interface Runner {
  child: ChildProcess;
  env: NodeJS.ProcessEnv;
  cwd: string;
  terminal: Terminal;
  reads?: { env: Set<string>; cwd: boolean };
  ready: Promise<boolean>;
}

/** A command the daemon answers: the runner that has it, and what its caller sent it before it had one. */
interface Call {
  child?: ChildProcess;
  signal?: NodeJS.Signals;
  /** Called when a signal arrives or the caller goes away before the runner has the command. */
  abandon?: () => void;
}

/** How long a request waits for a runner that is still loading. */
const LOAD_WAIT_MS = 10_000;
/** How long a connection may take to send its request. */
const REQUEST_WAIT_MS = 10_000;
/** How long the output of a run that has exited is waited for: a process it left behind may hold it open. */
const OUTPUT_WAIT_MS = 1_000;
/** How often the daemon checks that the contact file still names it. */
const CONTACT_CHECK_MS = 5_000;
/** The package's own variables a runner reads as it starts, outside what its loading recorded. */
const OWN_VARIABLE = /^PIWI_TURBO_(?!(DEBUG|NOTICES)$)/;

const config = JSON.parse(process.env.PIWI_TURBO_WARM_DAEMON ?? 'null') as DaemonConfig | null;
if (!config) process.exit(1);
delete process.env.PIWI_TURBO_WARM_DAEMON;

const token = randomBytes(24).toString('hex');
const address = newSocket(config.folder);
const log = (message: string) => {
  try {
    if (config.logFile) appendFileSync(config.logFile, `${new Date().toISOString()} ${process.pid} ${message}\n`);
  } catch {}
};
let runner: Runner | undefined;
const calls = new Set<Call>();
let idle: NodeJS.Timeout | undefined;

/** Starts a runner for the next command, loaded with this environment, folder and terminal. */
function warm(env: NodeJS.ProcessEnv, cwd: string, terminal: Terminal): void {
  const child = fork(join(__dirname, 'warm-runner.js'), [], {
    cwd,
    env: {
      ...env,
      [TERMINAL_VARIABLE]: terminal.force,
      [RUNNER_TERMINAL]: JSON.stringify(terminal),
      PIWI_TURBO_WARM_CLI: config!.cli,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    execArgv: [],
    windowsHide: true,
  } as Parameters<typeof fork>[2]);
  const next: Runner = { child, env, cwd, terminal, ready: Promise.resolve(false) };
  next.ready = new Promise((resolve) => {
    child.once('message', (message: RunnerMessage) => {
      if (message.type !== 'ready') return resolve(false);
      next.reads = { env: new Set(message.envRead), cwd: message.cwdRead };
      log(`runner ${child.pid} ready`);
      resolve(true);
    });
    const gone = () => {
      if (runner === next) runner = undefined;
      resolve(false);
    };
    child.once('exit', gone);
    // A runner that could not start, in a folder that is gone for one, sends no exit.
    child.on('error', gone);
  });
  runner = next;
}

/** Why the runner cannot run this command, or `undefined` when it can. */
function refusal(ready: Runner, request: RunRequest): string | undefined {
  if (!ready.reads || ready.child.exitCode !== null || ready.child.signalCode !== null)
    return 'the warm runner had not loaded';
  if (JSON.stringify(ready.terminal) !== JSON.stringify(request.terminal)) return 'the terminal changed';
  if (ready.reads.cwd && ready.cwd !== request.cwd) return 'the working folder changed';
  for (const key of new Set([...Object.keys(ready.env), ...Object.keys(request.env)]))
    if (OWN_VARIABLE.test(key) && ready.env[key] !== request.env[key]) return `${key} changed`;
  return envRefusal(ready.env, ready.reads.env, request.env, new Set([TERMINAL_VARIABLE]));
}

/** Passes a signal on to a run: the signal itself on POSIX, a message the runner turns into Ctrl+C on Windows. */
function deliver(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === 'win32' && child.connected) child.send({ type: 'interrupt' } satisfies RunnerMessage);
  else child.kill(signal);
}

/** Whether the contact file names this daemon. */
const inCharge = () => readContact(config.contactFile)?.token === token;

let stopping = false;
/** Takes no command from here on, and exits once those it runs have ended and their callers have their output. */
function stop(reason: string): void {
  if (stopping) return;
  stopping = true;
  log(`stopping: ${reason}`);
  clearTimeout(idle);
  if (inCharge()) rmSync(config!.contactFile, { force: true });
  runner?.child.kill();
  // Closed once every connection has: Node removes the socket's file with it.
  server.close(() => process.exit(0));
}

/** Restarts the countdown to the daemon's exit, which waits while a command runs. */
function resetIdle(): void {
  clearTimeout(idle);
  if (!calls.size) idle = setTimeout(() => stop('no command came'), WARM_IDLE_MS);
}

function validToken(given: unknown): boolean {
  const expected = Buffer.from(token);
  const received = Buffer.from(typeof given === 'string' ? given : '');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/** Has a call's command run in a warm runner, or tells its caller to run it. */
async function run(socket: Socket, request: RunRequest, call: Call): Promise<void> {
  // The runner belongs to this request from here: another one arriving meanwhile finds none.
  const candidate = runner;
  runner = undefined;
  const end = () => {
    calls.delete(call);
    socket.end();
    resetIdle();
    if (!runner && !stopping) warm(request.env, request.cwd, request.terminal);
  };
  if (candidate && !candidate.reads) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      candidate.ready,
      new Promise<void>((resolve) => {
        call.abandon = resolve;
        timer = setTimeout(resolve, LOAD_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }
  if (call.signal || socket.destroyed) {
    log(`${call.signal ?? 'the caller went away'} before the command ran`);
    candidate?.child.kill();
    send(socket, { type: 'exit', code: null, signal: call.signal ?? 'SIGINT' });
    return end();
  }
  const reason = candidate ? refusal(candidate, request) : 'none is ready';
  if (!candidate || reason) {
    log(`cold: ${reason}`);
    candidate?.child.kill();
    send(socket, { type: 'cold', reason: reason! });
    return end();
  }
  const { child } = candidate;
  call.child = child;
  send(socket, { type: 'started', pid: child.pid ?? 0 });
  child.stdout?.on('data', (data: Buffer) => send(socket, { type: 'out', fd: 1, data: data.toString('base64') }));
  child.stderr?.on('data', (data: Buffer) => send(socket, { type: 'out', fd: 2, data: data.toString('base64') }));
  child.once('exit', (code, signal) => {
    let ended = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      send(socket, { type: 'exit', code, signal });
      end();
    };
    child.once('close', finish);
    setTimeout(finish, OUTPUT_WAIT_MS);
  });
  child.send({
    type: 'run',
    args: request.args,
    env: request.env,
    cwd: request.cwd,
    stdinIsTTY: request.stdinIsTTY,
  } satisfies RunnerMessage);
  log(`ran ${request.args.join(' ')} in ${child.pid}`);
}

const server = createServer((socket) => {
  let call: Call | undefined;
  socket.on('error', () => {});
  socket.setTimeout(REQUEST_WAIT_MS, () => {
    if (!call) socket.destroy();
  });
  // A caller that goes away interrupts its run.
  socket.once('close', () => {
    if (call?.child) deliver(call.child, 'SIGINT');
    else call?.abandon?.();
  });
  onMessages<WarmRequest>(socket, (request) => {
    if (request.type === 'signal') {
      if (!call || !FORWARDED_SIGNALS.includes(request.signal)) return;
      if (call.child) return deliver(call.child, request.signal);
      call.signal = request.signal;
      return call.abandon?.();
    }
    if (!validToken(request.token)) {
      log('refused a request without the token');
      socket.destroy();
    } else if (request.type === 'run' && isRunRequest(request) && !call) {
      if (stopping) {
        send(socket, { type: 'cold', reason: 'it is stopping' });
        socket.end();
        return;
      }
      call = {};
      calls.add(call);
      clearTimeout(idle);
      void run(socket, request, call);
    } else if (request.type === 'status' || request.type === 'stop') {
      send(socket, { type: 'runs', count: calls.size });
      socket.end();
      if (request.type === 'stop') stop('asked to');
    } else {
      log('refused a request it does not know');
      socket.destroy();
    }
  });
});

/** Whether a daemon answers at this address. */
function answers(at: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(at);
    probe.once('connect', () => resolve(true));
    probe.once('error', () => resolve(false));
    probe.once('close', () => resolve(false));
    probe.once('connect', () => probe.destroy());
  });
}

server.once('error', () => process.exit(0));
server.listen(address, async () => {
  const { contactFile } = config;
  const last = readContact(contactFile);
  if (last && (await answers(last.address))) return server.close(() => process.exit(0));
  // The socket of a daemon that was killed.
  if (last && dirname(last.address) === config.folder) rmSync(last.address, { force: true });
  // Two daemons that start at once both get here: the file names the last one, and the other one's next check stops it.
  const contact: WarmContact = { address, token, pid: process.pid, cli: config.cli };
  const written = `${contactFile}.${process.pid}`;
  writeFileSync(written, JSON.stringify(contact), { mode: 0o600 });
  renameSync(written, contactFile);
  log(`listening on ${address}`);
  setInterval(() => {
    if (!inCharge()) stop('the contact file does not name this daemon');
  }, CONTACT_CHECK_MS);
  resetIdle();
  if (!runner) warm(process.env, process.cwd(), config.terminal);
});
// Ended by a signal: the runner exits, or interrupts its run, as its channel to this process closes.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
  process.once(signal, () => {
    if (inCharge()) rmSync(config.contactFile, { force: true });
    server.close();
    process.exit(0);
  });

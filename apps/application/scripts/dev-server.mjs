/**
 * Start the Nuxt dev server fully detached and wait until it responds.
 *
 * Usage: node scripts/dev-server.mjs [port]   |   node scripts/dev-server.mjs --stop
 *
 * - Defaults to `DEV_SERVER_PORT` (`shared/dev-server-port.mjs`), the port
 *   Playwright's webServer reuses.
 * - Records the spawned PID and its port in `.data/dev-server.pid`; the next
 *   start (or `--stop`) kills that previous instance first, whatever its port,
 *   so no manual cleanup.
 * - Refuses to start only when the port is held by a *foreign* process — stop
 *   that one yourself.
 * - Logs go to `.data/dev-server.log` — watch it for compile errors.
 *
 * The server is launched detached (no inherited handles) so the invoking
 * shell/tool call returns immediately. On Windows that goes through
 * PowerShell's `Start-Process` (a new process with a hidden window); on other
 * platforms Node's `detached: true` spawn with `stdio` pointed at the log file
 * does the same.
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEV_SERVER_PORT } from '../shared/dev-server-port.mjs';
import { portInUse, waitForPortFree } from './lib/dev-server.mjs';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const stopOnly = args.includes('--stop');
const port = args.find((a) => !a.startsWith('-')) ?? String(DEV_SERVER_PORT);

const dataDir = path.join(appDir, '.data');
const pidFile = path.join(dataDir, 'dev-server.pid');
const logPath = path.join(dataDir, 'dev-server.log');

/** `value` as a PowerShell string literal. */
const psQuote = (value) => `'${value.replaceAll("'", "''")}'`;

// The recorded PID can outlive a crash, and the OS reuses PIDs, so before
// killing we confirm the live process still runs Nuxt. An unconfirmed PID is
// treated as stale — we never signal an unrelated program that happened to
// inherit the number.
function processMatchesServer(pid) {
  const [command, commandArgs] =
    process.platform === 'win32'
      ? [
          'powershell.exe',
          ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`],
        ]
      : ['ps', ['-p', String(pid), '-o', 'command=']];
  try {
    return /nuxt/i.test(execFileSync(command, commandArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    // ps exits non-zero when the PID is gone — nothing to kill.
    return false;
  }
}

/** Kills the recorded server and waits for its port. False when none is running. */
async function stopRecorded() {
  if (!existsSync(pidFile)) return false;
  const [pid, recordedPort = port] = readFileSync(pidFile, 'utf8').trim().split(' ');
  if (!/^[1-9]\d*$/.test(pid) || !processMatchesServer(pid)) {
    rmSync(pidFile, { force: true });
    return false;
  }
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-Number(pid), 'SIGKILL');
    }
  } catch {
    // already gone, or its port stays in use
  }
  try {
    await waitForPortFree(`http://localhost:${recordedPort}`, 5000);
  } catch {
    console.error(`Port ${recordedPort} is still in use after stopping the dev server (pid ${pid}).`);
    process.exit(1);
  }
  rmSync(pidFile, { force: true });
  console.log(`Stopped the dev server on port ${recordedPort} (pid ${pid})`);
  return true;
}

async function waitForServer(url, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      // A bounded fetch: the first request on a cold build compiles for a
      // while, and a hung request would otherwise stall the readiness loop
      // past its own deadline.
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (res.status < 500) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

function startServer() {
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  // Inherited by the child process (Start-Process has no -Environment support
  // on older pwsh, and a plain spawn inherits the parent env).
  process.env.NUXT_IGNORE_LOCK = '1';

  if (process.platform !== 'win32') {
    return new Promise((resolve, reject) => {
      const logFd = openSync(logPath, 'a');
      const child = spawn('npx', ['nuxt', 'dev', '--port', String(port)], {
        cwd: appDir,
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      child.on('error', reject);
      child.once('spawn', () => {
        writeFileSync(pidFile, `${child.pid} ${port}`);
        child.unref();
        resolve(child.pid);
      });
    });
  }

  // Node runs Nuxt's entry point with no `npx.cmd` in between, so the PID recorded is the server's own node process, the
  // one `processMatchesServer` recognizes.
  const nuxtBin = path.join(path.dirname(createRequire(import.meta.url).resolve('nuxt/package.json')), 'bin/nuxt.mjs');

  return new Promise((resolve, reject) => {
    // The PID travels through a file, not a pipe. `stdio: 'ignore'` makes
    // libuv spawn powershell with no inherited handles, so the nuxt process
    // tree never holds the invoking shell's stdout pipe — an inherited pipe
    // stays open as long as nuxt runs and keeps the caller from returning.
    const pidTmp = path.join(dataDir, 'dev-server.pid.tmp');
    rmSync(pidTmp, { force: true });
    const ps = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        [
          `$p = Start-Process -FilePath ${psQuote(process.execPath)}`,
          // Start-Process joins the arguments with spaces and quotes none of them.
          `-ArgumentList @(${psQuote(`"${nuxtBin}"`)},'dev','--port','${port}')`,
          `-WorkingDirectory ${psQuote(appDir)}`,
          `-WindowStyle Hidden`,
          `-RedirectStandardOutput ${psQuote(logPath)}`,
          `-RedirectStandardError ${psQuote(`${logPath}.err`)}`,
          `-PassThru;`,
          `Set-Content -LiteralPath ${psQuote(pidTmp)} -Value $p.Id`,
        ].join(' '),
      ],
      { stdio: 'ignore', windowsHide: true },
    );
    ps.on('error', reject);
    ps.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`Start-Process failed (code ${code})`));
        return;
      }
      const deadline = Date.now() + 15_000;
      const poll = () => {
        try {
          const pid = Number(readFileSync(pidTmp, 'utf8').trim());
          if (Number.isInteger(pid) && pid > 0) {
            rmSync(pidTmp, { force: true });
            writeFileSync(pidFile, `${pid} ${port}`);
            resolve(pid);
            return;
          }
        } catch {
          // not written yet
        }
        if (Date.now() > deadline) {
          reject(new Error('Start-Process finished without recording a PID'));
          return;
        }
        setTimeout(poll, 250);
      };
      poll();
    });
  });
}

const stopped = await stopRecorded();
const foreign = await portInUse(port);
if (stopOnly) {
  if (!stopped) console.log('No dev server started by this script is running in this checkout.');
  if (foreign) console.log(`Port ${port} is held by a foreign process.`);
  process.exit(0);
}
if (foreign) {
  console.error(
    `Port ${port} is held by a foreign process — stop it, or pass another port (node scripts/dev-server.mjs <port>).`,
  );
  process.exit(1);
}

const pid = await startServer();
console.log(`Starting nuxt dev on http://localhost:${port} (pid ${pid}) — logs: .data/dev-server.log`);
const ready = await waitForServer(`http://localhost:${port}/api/projects`);
if (!ready) {
  console.error(`Server did not come up within 90s — check .data/dev-server.log`);
  process.exit(1);
}
console.log(`Dev server ready on http://localhost:${port}`);

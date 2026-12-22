/**
 * `@piwitests/server`'s command line. `@piwitests/server/runs`, the half of `piwi runs` that is the server's: its
 * arguments, how it sees a config's module kind, the config copy it writes, run through the project's real Playwright
 * and the built reporter in each kind, and how it ends. And `piwi-server`, the launcher, on a stand-in for the server
 * it bundles.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DESKTOP_CHALLENGE_HEADER,
  DESKTOP_PROOF_HEADER,
  desktopTokenProof,
  newDesktopChallenge,
} from '@piwitests/core/desktop-proof';
import { RUNS_WINDOW_REF_PREFIX, isUnattendedRef, runsWindowAskedAt } from '@piwitests/core/run-channel';
import { terminalRunSkip } from '../../../../packages/reporter/src/internal/config/hub';
import { detectCi } from '../../../../packages/reporter/src/internal/support/ci';

const requireHere = createRequire(import.meta.url);
const runsModule = requireHere('../../../../packages/server/bin/runs.cjs') as {
  RUNS_API: number;
  RUNS_WINDOW_REF_PREFIX: string;
  parseRunsArgs(args: string[]): {
    config: string | null;
    reporterEntry: string | null;
    noDesktop: boolean;
    rest: string[];
  };
  desktopHub(env: NodeJS.ProcessEnv, now?: number): { runChannel: string; send: string | null } | null;
  desktopSkip(env: NodeJS.ProcessEnv, rest: string[]): string | null;
  runsWindowRef(pid: number, now: number, attended: boolean): string;
  moduleKind(config: string): 'commonjs' | 'module' | 'compiled';
  configCopy(config: string, reporterEntry: string): { file: string; text: string };
  findConfig(cwd: string, named: string | null): string;
  serverEnv(dataDir: string, port: number, token: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  tokenProof(token: string, port: number, challenge: string): string;
  unattendedBy(env: NodeJS.ProcessEnv, terminal: boolean): string | null;
  waitForServer(origin: string, server: unknown, token: string): Promise<void>;
  windowProblem(message: string): string;
};
const serverPackage = path.resolve(import.meta.dirname, '../../../../packages/server');
const reporter = path.resolve(import.meta.dirname, '../../../../packages/reporter/dist/index.js');
const playwrightCli = requireHere.resolve('@playwright/test/cli');
const root = path.join(import.meta.dirname, `.server-runs-${process.pid}`);

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** A project folder in the repository, so it resolves the workspace's `@playwright/test`. */
function project(name: string, files: Record<string, string>): string {
  const dir = path.join(root, name);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  return dir;
}

/**
 * A copy of the server package whose bundled server is `source`, outside the repository: `bin` is its launcher, `temp`
 * a folder of its own for the temporary files.
 */
function serverWith(source: string): { bin: string; temp: string; remove(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-server-test-'));
  fs.cpSync(path.join(serverPackage, 'bin'), path.join(dir, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(serverPackage, 'package.json'), path.join(dir, 'package.json'));
  fs.mkdirSync(path.join(dir, '.output', 'server'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.output', 'server', 'index.mjs'), source);
  const temp = path.join(dir, 'temp');
  fs.mkdirSync(temp);
  return {
    bin: path.join(dir, 'bin', 'piwi-server.mjs'),
    temp,
    remove: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** The shell's environment without a setting of Piwi's, Nuxt's or Nitro's, nor a mark of CI, plus `extra`. */
function plainEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(PIWI|NUXT|NITRO)_|^(PORT|HOST|CI|GITHUB_ACTIONS|DISPLAY|WAYLAND_DISPLAY)$/.test(name)) env[name] = value;
  }
  return { ...env, ...extra };
}

/** Resolves once `done` holds; rejects after 20 s. */
async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('not in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A test that passes only when `test` of '@playwright/test' carries the capture fixtures (`piwi`). */
const SPEC_ESM = `import { test, expect } from '@playwright/test';
test('has the capture fixtures', async ({ piwi }) => {
  expect(typeof piwi.waitForPerson).toBe('function');
});
`;
const SPEC_CJS = `const { test, expect } = require('@playwright/test');
test('has the capture fixtures', async ({ piwi }) => {
  expect(typeof piwi.waitForPerson).toBe('function');
});
`;

function runCopy(dir: string, config: string): Promise<{ code: number; output: string }> {
  const copy = runsModule.configCopy(path.join(dir, config), reporter);
  fs.writeFileSync(copy.file, copy.text);
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [playwrightCli, 'test', '--config', copy.file, '--reporter=line'],
      {
        cwd: dir,
        timeout: 60_000,
        env: {
          ...process.env,
          CI: '',
          PIWI_DASHBOARD_URL: 'http://127.0.0.1:9',
          PIWI_DESKTOP_CONFIG: path.join(dir, 'no-desktop.json'),
        },
      },
      (error, stdout, stderr) => {
        fs.rmSync(copy.file, { force: true });
        resolve({ code: error ? Number(error.code ?? 1) : 0, output: `${stdout}${stderr}` });
      },
    );
  });
}

describe('parseRunsArgs', () => {
  it('takes the config and the reporter’s entry file, and passes the rest to playwright test', () => {
    expect(
      runsModule.parseRunsArgs(['-c', 'e2e.config.ts', '--project', 'chromium', '--reporter-entry=/r/dist/index.js']),
    ).toEqual({
      config: 'e2e.config.ts',
      reporterEntry: '/r/dist/index.js',
      noDesktop: false,
      rest: ['--project', 'chromium'],
    });
    expect(runsModule.parseRunsArgs(['--config=a.ts', '--no-desktop', '--', '--config', 'b.ts'])).toEqual({
      config: 'a.ts',
      reporterEntry: null,
      noDesktop: true,
      rest: ['--config', 'b.ts'],
    });
    expect(() => runsModule.parseRunsArgs(['--config'])).toThrow('--config needs a value');
  });
});

describe('desktopHub', () => {
  it('names its run by a ref the desktop app reads to open its Runs window, attended or not', () => {
    expect(runsModule.RUNS_WINDOW_REF_PREFIX).toBe(RUNS_WINDOW_REF_PREFIX);
    const attended = runsModule.runsWindowRef(4242, 1_765_900_000_000, true);
    expect(runsWindowAskedAt(attended)).toBe(1_765_900_000_000);
    expect(isUnattendedRef(attended)).toBe(false);
    const alone = runsModule.runsWindowRef(4242, 1_765_900_000_000, false);
    expect(runsWindowAskedAt(alone)).toBe(1_765_900_000_000);
    expect(isUnattendedRef(alone)).toBe(true);
  });

  it('hands no run to the app where the reporter would attach none: PIWI_EDITOR=off, CI, the Inspector, UI mode', () => {
    expect(runsModule.desktopSkip({}, ['--project', 'chromium'])).toBeNull();
    expect(runsModule.desktopSkip({ CI: 'false', PWDEBUG: 'console', PIWI_EDITOR: 'on' }, [])).toBeNull();
    expect(runsModule.desktopSkip({ PIWI_EDITOR: ' OFF ' }, [])).toBe('PIWI_EDITOR=off');
    expect(runsModule.desktopSkip({ CI: 'true' }, [])).toBe('running under CI');
    expect(runsModule.desktopSkip({ PWDEBUG: '1' }, [])).toBe("Playwright's Inspector runs it");
    for (const flag of ['--ui', '--debug', '--ui-port=0', '--ui-host']) {
      expect(runsModule.desktopSkip({}, [flag])).toBe("Playwright's debugger or UI mode runs it");
    }
  });

  it('skips the app for the reasons, and in the words, of the reporter’s `terminalRunSkip`', () => {
    const ciVariables = [...detectCi.toString().matchAll(/\benv\.(\w+)/g)].map((match) => match[1]!);
    expect(ciVariables).toContain('JENKINS_URL');
    const environments: NodeJS.ProcessEnv[] = [{}];
    for (const name of new Set(ciVariables)) {
      for (const value of ['', '1', 'true', 'True', 'false', 'FALSE', '0', ' 0 ']) environments.push({ [name]: value });
    }
    for (const value of ['', 'off', ' OFF ', 'False', '0', 'no', 'on', 'x']) environments.push({ PIWI_EDITOR: value });
    for (const value of ['', '0', '1', 'false', 'False', 'console']) environments.push({ PWDEBUG: value });
    for (const value of ['', '/run/hub.sock#token']) environments.push({ PIWI_RUN_CHANNEL: value });
    for (const value of ['', 'desktop']) environments.push({ PIWI_ORIGIN: value });
    // Each reason over the next: the order they are read in is the reporter's too.
    const all = { PIWI_EDITOR: 'off', PIWI_RUN_CHANNEL: '', PIWI_ORIGIN: 'desktop', TF_BUILD: 'True', PWDEBUG: '1' };
    const names = Object.keys(all) as Array<keyof typeof all>;
    names.forEach((_, from) =>
      environments.push(Object.fromEntries(names.slice(from).map((name) => [name, all[name]]))),
    );
    const commands = [
      [],
      ['--project', 'chromium'],
      ['--debug'],
      ['--debug=cli'],
      ['--ui'],
      ['--ui-host=0.0.0.0'],
      ['--ui-port', '0'],
      ['--uiless'],
      ['merge-reports'],
    ];
    for (const env of environments) {
      for (const rest of commands) {
        const reporters = terminalRunSkip({ env, argv: ['node', 'cli.js', 'test', ...rest], terminal: true });
        expect(runsModule.desktopSkip(env, rest), JSON.stringify({ env, rest })).toBe(reporters);
      }
    }
  });

  it.skipIf(process.platform === 'win32')(
    'reads the run channel of a desktop app of this user that runs, on a socket of its own in a private folder',
    async () => {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-hub-'));
      fs.chmodSync(folder, 0o700);
      const socket = path.join(folder, 'hub.sock');
      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(socket, resolve));
      const file = path.join(folder, 'desktop.json');
      const env = { PIWI_DESKTOP_CONFIG: file };
      const token = 'abcdefghijklmnop1234';
      const write = (fields: Record<string, unknown>) =>
        fs.writeFileSync(
          file,
          JSON.stringify({
            url: 'http://127.0.0.1:3000',
            token: 'pd_x',
            pid: process.pid,
            hubSince: Date.now(),
            runsWindow: true,
            runChannel: { path: socket, token },
            send: { url: 'http://127.0.0.1:3000/api/desktop/send', token: 'sendtoken1234567890' },
            ...fields,
          }),
        );
      try {
        write({});
        expect(runsModule.desktopHub(env)).toEqual({
          runChannel: `${socket}#${token}`,
          send: 'http://127.0.0.1:3000/api/desktop/send#sendtoken1234567890',
        });
        write({ send: { url: 'http://example.com/send', token: 'sendtoken1234567890' } });
        expect(runsModule.desktopHub(env)?.send).toBeNull();
        write({ send: { url: 'http://127.0.0.1/send', token: 'sendtoken1234567890' } });
        expect(runsModule.desktopHub(env)?.send).toBeNull();
        // An app that does not open its Runs window for the run, or names no server.
        write({ runsWindow: undefined });
        expect(runsModule.desktopHub(env)).toBeNull();
        write({ token: '' });
        expect(runsModule.desktopHub(env)).toBeNull();
        // An app gone, a hub named before this machine started, a short token, a path that is no socket.
        write({ pid: 2 ** 22 + 7 });
        expect(runsModule.desktopHub(env)).toBeNull();
        write({ hubSince: Date.now() - os.uptime() * 1000 - 120_000 });
        expect(runsModule.desktopHub(env)).toBeNull();
        write({ runChannel: { path: socket, token: 'short' } });
        expect(runsModule.desktopHub(env)).toBeNull();
        write({ runChannel: { path: file, token } });
        expect(runsModule.desktopHub(env)).toBeNull();
        // A folder other users can enter.
        write({});
        fs.chmodSync(folder, 0o755);
        expect(runsModule.desktopHub(env)).toBeNull();
        expect(runsModule.desktopHub({ PIWI_DESKTOP_CONFIG: path.join(folder, 'missing.json') })).toBeNull();
      } finally {
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },
  );
});

describe('unattendedBy', () => {
  it('names why nobody attends the command: CI, whatever its terminal, or an output that goes to none', () => {
    expect(runsModule.unattendedBy({}, true)).toBeNull();
    expect(runsModule.unattendedBy({ PIWI_EDITOR: 'on' }, false)).toBeNull();
    expect(runsModule.unattendedBy({}, false)).toContain('PIWI_EDITOR=on');
    expect(runsModule.unattendedBy({ JENKINS_URL: 'http://ci', PIWI_EDITOR: 'on' }, true)).toBe('running under CI');
  });
});

describe('windowProblem', () => {
  it('tells a machine without a display from a Chromium that is not installed, and shows any other error', () => {
    const noDisplay = `browserType.launchPersistentContext: Target page, context or browser has been closed
Browser logs:

║ Looks like you launched a headed browser without having a XServer running. ║
Call log:
  - <launching> /chrome --a --b`;
    expect(runsModule.windowProblem(noDisplay)).toContain('no display');
    expect(runsModule.windowProblem("browserType.launch: Executable doesn't exist at /chrome")).toContain(
      'npx playwright install chromium',
    );
    const missing = `browserType.launch: \nHost system is missing dependencies to run browsers.\nCall log:\n  - x`;
    expect(runsModule.windowProblem(missing)).toBe(
      "the Runs window's Chromium did not start: browserType.launch: \nHost system is missing dependencies to run browsers.",
    );
  });
});

describe('piwi-server runs', () => {
  /** The command on a server that never answers and writes its process id in the temporary folder. */
  function startRuns(server: ReturnType<typeof serverWith>, name: string, env: NodeJS.ProcessEnv) {
    const cwd = project(name, { 'package.json': '{}', 'playwright.config.ts': '', 'reporter.js': '' });
    const child = spawn(process.execPath, [server.bin, 'runs', '--reporter-entry', path.join(cwd, 'reporter.js')], {
      cwd,
      env: plainEnv({ TMPDIR: server.temp, PIWI_DESKTOP_CONFIG: path.join(cwd, 'none.json'), ...env }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const ended = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
    return { child, ended, output: () => output };
  }
  const SILENT = `import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
writeFileSync(tmpdir() + '/server.pid', String(process.pid));
setInterval(() => {}, 1000);
`;
  const serverPid = (temp: string) => Number(fs.readFileSync(path.join(temp, 'server.pid'), 'utf8') || 0);
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const dataFolders = (temp: string) => fs.readdirSync(temp).filter((name) => name.startsWith('piwi-runs-'));

  it.skipIf(process.platform === 'win32').each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('ends at once on %s while its server starts, with the server and its data', async (signal, code) => {
    const server = serverWith(SILENT);
    try {
      const run = startRuns(server, `ends-${signal}`, { DISPLAY: ':0' });
      const pidFile = path.join(server.temp, 'server.pid');
      await until(() => fs.existsSync(pidFile) && serverPid(server.temp) > 0);
      const asked = Date.now();
      run.child.kill(signal);
      expect(await run.ended).toBe(code);
      expect(Date.now() - asked).toBeLessThan(5_000);
      expect(alive(serverPid(server.temp))).toBe(false);
      expect(dataFolders(server.temp)).toEqual([]);
    } finally {
      server.remove();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'leaves no server and no data behind when it is killed outright',
    { timeout: 30_000 },
    async () => {
      const server = serverWith(SILENT);
      try {
        const run = startRuns(server, 'killed', { DISPLAY: ':0' });
        await until(() => fs.existsSync(path.join(server.temp, 'server.pid')) && serverPid(server.temp) > 0);
        expect(dataFolders(server.temp)).toHaveLength(1);
        run.child.kill('SIGKILL');
        await until(() => !alive(serverPid(server.temp)));
        expect(dataFolders(server.temp)).toEqual([]);
      } finally {
        server.remove();
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'exits with 2 and says so on a machine without a display, starting no server',
    async () => {
      const server = serverWith(SILENT);
      try {
        const run = startRuns(server, 'no-display', {});
        expect(await run.ended).toBe(2);
        expect(run.output()).toMatch(/^\[piwi runs\] this machine has no display .*xvfb-run/);
        expect(fs.readdirSync(server.temp)).toEqual([]);
      } finally {
        server.remove();
      }
    },
  );
});

describe('piwi-server', () => {
  /** Runs the launcher in an empty folder, on a server that prints the settings it reads; what it left there. */
  function launch(args: string[], env: NodeJS.ProcessEnv = {}) {
    const names = ['NITRO_PORT', 'PORT', 'NITRO_HOST', 'HOST', 'PIWI_DATABASE_PATH', 'PIWI_STORAGE_PATH'];
    const server = serverWith(
      `console.log('settings ' + JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map((name) => [name, process.env[name]]))));`,
    );
    try {
      const cwd = fs.realpathSync(server.temp);
      const ran = spawnSync(process.execPath, [server.bin, ...args], { cwd, env: plainEnv(env), encoding: 'utf8' });
      const settings = /^settings (.*)$/m.exec(ran.stdout)?.[1];
      return {
        cwd,
        code: ran.status,
        stdout: ran.stdout,
        stderr: ran.stderr,
        settings: settings ? (JSON.parse(settings) as Record<string, string>) : null,
        files: fs.readdirSync(cwd),
      };
    } finally {
      server.remove();
    }
  }
  /** A port nothing listens on, and a program listening on it when `taken`. */
  async function port(taken = false): Promise<{ port: string; free(): void }> {
    const listener = net.createServer();
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const { port } = listener.address() as net.AddressInfo;
    if (!taken) await new Promise((resolve) => listener.close(resolve));
    return { port: String(port), free: () => listener.close() };
  }

  it('prints its help or its version, starting nothing and creating nothing', () => {
    const { version } = requireHere(path.join(serverPackage, 'package.json')) as { version: string };
    for (const args of [['--help'], ['-h'], ['--port', '1', '--help'], ['runs', '--help']]) {
      expect(launch(args)).toMatchObject({ code: 0, settings: null, files: [], stderr: '' });
    }
    for (const args of [['--version'], ['-v']]) {
      expect(launch(args)).toMatchObject({ code: 0, settings: null, files: [], stdout: `${version}\n` });
    }
  });

  it('exits with 2 on an option it does not know or a port that is none, naming the variable that holds it', () => {
    const refused = (args: string[], env: NodeJS.ProcessEnv, message: string) => {
      const ran = launch(args, env);
      expect(ran).toMatchObject({ code: 2, settings: null, files: [], stdout: '' });
      expect(ran.stderr).toContain(message);
    };
    refused(['--ports', '8080'], {}, "Unknown option '--ports'");
    refused(['start'], {}, "Unexpected argument 'start'");
    refused(['--data-dir='], {}, '--data-dir needs a value');
    refused(['--port', '80a'], {}, '--port is "80a", not a port');
    refused([], { PORT: 'abc' }, 'PORT is "abc", not a port');
    refused([], { NITRO_PORT: '65536', PORT: '8080' }, 'NITRO_PORT is "65536", not a port');
  });

  it('listens where its options say, over the environment, and names the address the server takes', async () => {
    const [asked, other] = [await port(), await port()];
    const byOption = launch(['--port', asked.port, '--host=127.0.0.1'], { PORT: other.port, HOST: '0.0.0.0' });
    expect(byOption.stdout).toContain(`Starting Piwi on http://localhost:${asked.port}\n`);
    expect(byOption).toMatchObject({ code: 0, settings: { NITRO_PORT: asked.port, NITRO_HOST: '127.0.0.1' } });
    expect(byOption.stderr).not.toContain('WARNING');
    // Nitro reads NITRO_PORT before PORT.
    const byVariable = launch([], { NITRO_PORT: asked.port, PORT: other.port });
    expect(byVariable.stdout).toContain(`Starting Piwi on http://localhost:${asked.port}\n`);
    expect(byVariable.settings).toMatchObject({ HOST: '127.0.0.1' });
  });

  it('exits with 1 when another program has the port', async () => {
    const taken = await port(true);
    const ran = launch(['--port', taken.port]);
    taken.free();
    expect(ran).toMatchObject({ code: 1, settings: null, files: [] });
    expect(ran.stderr).toContain(`another program listens on port ${taken.port}`);
  });

  it('keeps its data in the folder of --data-dir, else in .data, and says where the database and the files are', () => {
    const given = launch(['--port', '0', '--data-dir', 'kept/piwi'], { PIWI_DATABASE_PATH: '/elsewhere.db' });
    const folder = path.join(given.cwd, 'kept', 'piwi');
    const [database, storage] = [path.join(folder, 'piwi.db'), path.join(folder, 'storage')];
    expect(given).toMatchObject({
      settings: { PIWI_DATABASE_PATH: database, PIWI_STORAGE_PATH: storage },
      files: ['kept'],
    });
    expect(given.stdout).toContain(`Database: ${database}\nFiles: ${storage}\n`);

    const plain = launch(['--port', '0']);
    const data = path.join(plain.cwd, '.data');
    expect(plain.stdout).toContain(`Database: ${path.join(data, 'piwi.db')}\nFiles: ${path.join(data, 'storage')}\n`);

    const elsewhere = launch(['--port', '0'], {
      PIWI_DATABASE_URL: 'postgres://user:hidden@db/piwi',
      PIWI_STORAGE_TYPE: 's3',
      PIWI_S3_BUCKET: 'runs',
    });
    expect(elsewhere.stdout).toContain('Database: PostgreSQL (PIWI_DATABASE_URL)\nFiles: S3 bucket runs\n');
    expect(elsewhere.stdout).not.toContain('hidden');
  });
});

describe('moduleKind', () => {
  it('reads the extension, then the type of the nearest package.json', () => {
    const esm = project('kind-esm', { 'package.json': '{"type":"module"}' });
    const cjs = project('kind-cjs', { 'package.json': '{}' });
    expect(runsModule.moduleKind(path.join(cjs, 'playwright.config.cjs'))).toBe('commonjs');
    expect(runsModule.moduleKind(path.join(cjs, 'playwright.config.mts'))).toBe('module');
    expect(runsModule.moduleKind(path.join(esm, 'playwright.config.ts'))).toBe('module');
    expect(runsModule.moduleKind(path.join(cjs, 'playwright.config.ts'))).toBe('compiled');
  });
});

describe('findConfig', () => {
  it('takes the file named, the config in the folder named, else the one in the working folder', () => {
    const dir = project('find', { 'e2e/playwright.config.mjs': '', 'playwright.config.ts': '' });
    expect(runsModule.findConfig(dir, null)).toBe(path.join(dir, 'playwright.config.ts'));
    expect(runsModule.findConfig(dir, 'e2e')).toBe(path.join(dir, 'e2e', 'playwright.config.mjs'));
    expect(runsModule.findConfig(dir, 'e2e/playwright.config.mjs')).toBe(
      path.join(dir, 'e2e', 'playwright.config.mjs'),
    );
    expect(() => runsModule.findConfig(dir, 'missing.ts')).toThrow('no Playwright config at');
  });
});

describe('serverEnv', () => {
  it('keeps the window’s server off the settings, database and storage the shell names', () => {
    const env = runsModule.serverEnv('/tmp/piwi-runs-x', 4321, 'pd_token', {
      PATH: '/bin',
      PIWI_AUTH_ENABLED: 'true',
      PIWI_DATABASE_URL: 'postgres://db',
      PIWI_STORAGE_TYPE: 's3',
      NITRO_PORT: '80',
      NUXT_AI_PROVIDER: 'x',
    });
    expect(env).toMatchObject({
      PATH: '/bin',
      HOST: '127.0.0.1',
      PORT: '4321',
      PIWI_DATABASE_PATH: path.join('/tmp/piwi-runs-x', 'piwi.db'),
      PIWI_STORAGE_PATH: path.join('/tmp/piwi-runs-x', 'storage'),
      PIWI_DESKTOP_TOKEN: 'pd_token',
      NUXT_PUBLIC_DESKTOP: 'true',
    });
    expect(env.PIWI_SECRET_KEY).toMatch(/^[0-9a-f]{64}$/);
    for (const name of [
      'PIWI_AUTH_ENABLED',
      'PIWI_DATABASE_URL',
      'PIWI_STORAGE_TYPE',
      'NITRO_PORT',
      'NUXT_AI_PROVIDER',
    ]) {
      expect(env[name]).toBeUndefined();
    }
  });
});

describe('waitForServer', () => {
  const child = { exitCode: null, signalCode: null };

  /** A program on a loopback port that answers `/api/health` with the headers `answer` gives a challenge. */
  async function listen(answer: (challenge: string, port: number) => Promise<Record<string, string>>) {
    const server = http.createServer(async (request, response) => {
      const { port } = server.address() as net.AddressInfo;
      const challenge = String(request.headers[DESKTOP_CHALLENGE_HEADER]);
      response.writeHead(200, await answer(challenge, port)).end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    return { origin: `http://127.0.0.1:${port}`, close: () => server.close() };
  }

  it('makes the proof the desktop app makes', async () => {
    const challenge = newDesktopChallenge();
    expect(runsModule.tokenProof('pd_token', 4321, challenge)).toBe(
      await desktopTokenProof('pd_token', 4321, challenge),
    );
  });

  it('takes the server that proves it holds the token', async () => {
    const server = await listen(async (challenge, port) => ({
      [DESKTOP_PROOF_HEADER]: await desktopTokenProof('pd_token', port, challenge),
    }));
    await runsModule.waitForServer(server.origin, { child, output: () => '' }, 'pd_token');
    server.close();
  });

  it('refuses another program on the port, one that holds another token included', async () => {
    for (const headers of [
      async () => ({}),
      async (challenge: string, port: number) => ({
        [DESKTOP_PROOF_HEADER]: await desktopTokenProof('pd_other', port, challenge),
      }),
    ]) {
      const server = await listen(headers);
      await expect(runsModule.waitForServer(server.origin, { child, output: () => '' }, 'pd_token')).rejects.toThrow(
        /another program answers at/,
      );
      server.close();
    }
  });
});

describe('configCopy', () => {
  it('sits beside the config, names the reporter by path and gives `test` the capture fixtures', () => {
    const copy = runsModule.configCopy('/p/playwright.config.ts', '/r/dist/index.js');
    expect(path.dirname(copy.file)).toBe('/p');
    expect(path.basename(copy.file)).toMatch(/^\.piwi-runs-\d+\.ts$/);
    expect(copy.text).toContain('const reporterEntry = "/r/dist/index.js";');
    expect(copy.text).toContain('playwrightTest.test = piwi.extendPiwiFixtures(playwrightTest.test);');
  });

  it.skipIf(!fs.existsSync(reporter))(
    'runs a suite with the fixtures in a compiled, an ES module and a CommonJS config',
    { timeout: 120_000 },
    async () => {
      const compiled = project('compiled', {
        'package.json': '{}',
        'playwright.config.ts': `import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './tests' });\n`,
        'tests/a.spec.ts': SPEC_ESM,
      });
      const esm = project('esm', {
        'package.json': '{"type":"module"}',
        'playwright.config.js': `import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './tests' });\n`,
        'tests/a.spec.js': SPEC_ESM,
      });
      const cjs = project('cjs', {
        'package.json': '{}',
        'playwright.config.cjs': `const { defineConfig } = require('@playwright/test');\nmodule.exports = defineConfig({ testDir: './tests' });\n`,
        'tests/a.spec.cjs': SPEC_CJS,
      });
      const results = await Promise.all([
        runCopy(compiled, 'playwright.config.ts'),
        runCopy(esm, 'playwright.config.js'),
        runCopy(cjs, 'playwright.config.cjs'),
      ]);
      for (const result of results) {
        expect(result.output).toContain('1 passed');
        expect(result.code).toBe(0);
      }
    },
  );
});

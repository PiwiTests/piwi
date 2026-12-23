import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { WarmContact } from '../../src/warm-protocol';

const cli = join(__dirname, '..', '..', 'dist', 'cli.js');
const project = join(__dirname, 'cli-project');

/**
 * The environment of `piwi-turbo` in the CLI project: a cache in the test's output folder, and none of this run's
 * Playwright variables (but where the browsers are installed) or a compile cache or coverage set by the caller.
 */
function runEnv(cacheDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(
    ([key]) =>
      !/^(TEST_|PW_|PWTEST|PLAYWRIGHT(?!_BROWSERS_PATH$)|PIWI_|NODE_COMPILE_CACHE$|NODE_DISABLE_COMPILE_CACHE$|NODE_V8_COVERAGE$)/.test(
        key,
      ),
  );
  return {
    ...Object.fromEntries(inherited),
    PIWI_TURBO_DEBUG: '1',
    PIWI_TURBO_CACHE_DIR: cacheDir,
    CLI_PROJECT_OUTPUT: join(cacheDir, '..', 'results'),
    ...env,
  };
}

/**
 * Runs `piwi-turbo` in the CLI project. A run whose first worker was forked before the spare had loaded runs again, up
 * to three times in all: the tests check what a loaded spare and its early browser do. A command the warm daemon ran in
 * its own process runs once, since the daemon then warms a runner with that command's environment, which would take it.
 */
function run(args: string[], cacheDir: string, env: NodeJS.ProcessEnv = {}) {
  let output = '';
  let status: number | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: project,
      encoding: 'utf8',
      timeout: 60_000,
      env: runEnv(cacheDir, env),
    });
    output = `${result.stdout}${result.stderr}`;
    status = result.status;
    if (!/spare worker \d+ not used: it was still loading/.test(output) || /no warm runner/.test(output)) break;
  }
  return { status, output };
}

/** Whether a process with this id runs. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test.beforeAll(() => {
  if (!existsSync(cli)) throw new Error('Build the package first: npm run turbo:build');
});

test('runs the tests in the spare worker, with the environment Playwright gives a worker', () => {
  const cache = test.info().outputPath('cache');
  const cold = run(['test'], cache);
  expect(cold.status, cold.output).toBe(0);
  const versions = readdirSync(join(cache, 'code'));
  expect(versions).toHaveLength(1);
  expect(readdirSync(join(cache, 'code', versions[0])).length).toBeGreaterThan(0);
  expect(readdirSync(join(cache, 'compile')).length).toBeGreaterThan(0);

  const warm = run(['test'], cache);
  expect(warm.status, warm.output).toBe(0);
  expect(warm.output).toContain('3 passed');
  const handedOff = warm.output.match(/spare worker (\d+) handed off/)?.[1];
  expect(handedOff, warm.output).toBeDefined();
  expect(warm.output).toContain(`worker pid ${handedOff}`);
});

test('forks a worker as usual when the config changes a variable the spare read as it loaded', () => {
  const cache = test.info().outputPath('cache');
  run(['test'], cache);
  const result = run(['test'], cache, { CLI_PROJECT_CHANGE: 'CI' });
  expect(result.status, result.output).toBe(0);
  expect(result.output).toMatch(/spare worker \d+ not used: CI changed/);
  expect(result.output).toContain('3 passed');
});

test("the first worker takes the browser the last run's first worker launched", () => {
  const cache = test.info().outputPath('cache');
  const first = run(['test', '--config', 'browser.config.ts'], cache);
  expect(first.status, first.output).toBe(0);
  expect(first.output).toContain('early browser: false');
  const next = run(['test', '--config', 'browser.config.ts'], cache);
  expect(next.status, next.output).toBe(0);
  expect(next.output).toContain('early browser: true');
  const off = run(['test', '--config', 'browser.config.ts'], cache, { PIWI_TURBO_EARLY_BROWSER: '0' });
  expect(off.status, off.output).toBe(0);
  expect(off.output).toContain('early browser: false');
});

test('launches its own browser when the config sets a variable the launch reads', () => {
  const cache = test.info().outputPath('cache');
  run(['test', '--config', 'browser.config.ts'], cache);
  const zoned = run(['test', '--config', 'browser.config.ts'], cache, { CLI_PROJECT_SET: 'TZ=Asia/Tokyo' });
  expect(zoned.status, zoned.output).toBe(0);
  expect(zoned.output).toContain('early browser not used: TZ changed');
  expect(zoned.output).toContain('early browser: false');
  expect(zoned.output).toContain('page time zone: Asia/Tokyo');
  const legacy = run(['test', '--config', 'browser.config.ts'], cache, {
    CLI_PROJECT_SET: 'PLAYWRIGHT_LEGACY_SCREENSHOT=1',
  });
  expect(legacy.status, legacy.output).toBe(0);
  expect(legacy.output).toContain('early browser not used: PLAYWRIGHT_LEGACY_SCREENSHOT changed');
});

test('records no launch whose options an early browser does not take, and forgets the last one', () => {
  const cache = test.info().outputPath('cache');
  const records = () => readdirSync(join(cache, 'early-browser')).filter((file) => file.endsWith('.json'));
  run(['test', '--config', 'browser.config.ts'], cache);
  expect(records()).toHaveLength(1);
  const secret = 'a value only the launch options hold';
  const own = run(['test', '--config', 'browser.config.ts'], cache, { CLI_PROJECT_LAUNCH_ENV: secret });
  expect(own.status, own.output).toBe(0);
  expect(own.output).toContain(
    'early browser not used: the worker launches with options an early browser does not take',
  );
  expect(records()).toHaveLength(0);
  const next = run(['test', '--config', 'browser.config.ts'], cache, { CLI_PROJECT_LAUNCH_ENV: secret });
  expect(next.status, next.output).toBe(0);
  expect(next.output).toContain('early browser: false');
  expect(next.output).not.toContain('early browser not used');
  expect(records()).toHaveLength(0);
});

test('reads no record from a cache folder other users can write to', () => {
  test.skip(process.platform === 'win32', 'folders carry no such modes on Windows');
  const cache = test.info().outputPath('cache');
  run(['test', '--config', 'browser.config.ts'], cache);
  chmodSync(cache, 0o777);
  const result = run(['test', '--config', 'browser.config.ts'], cache);
  expect(result.status, result.output).toBe(0);
  expect(result.output.match(/runs without its caches: other users can write to/g)).toHaveLength(1);
  expect(result.output).toContain('early browser: false');
  expect(result.output).not.toContain('early browser not used');
});

test('a spare the runner does not use exits at once, with its early browser', async () => {
  const cache = test.info().outputPath('cache');
  run(['test', '--config', 'browser.config.ts'], cache);
  const child = spawn(process.execPath, [cli, 'test', '--config', 'browser.config.ts'], {
    cwd: project,
    env: runEnv(cache, { CLI_PROJECT_SET: 'CI=changed by the config', CLI_PROJECT_SLEEP: '10000' }),
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.on('exit', resolve));
  try {
    await expect
      .poll(() => output.match(/spare worker (\d+) not used: CI changed/)?.[1], { timeout: 30_000 })
      .toBeTruthy();
    const spare = Number(output.match(/spare worker (\d+) not used/)![1]);
    await expect.poll(() => running(spare), { timeout: 5_000 }).toBe(false);
    expect(child.exitCode, output).toBeNull();
  } finally {
    child.kill();
    await exited;
  }
});

test('starts no spare for other commands', () => {
  const result = run(['test', '--list'], test.info().outputPath('cache'));
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain('Total: 3 tests in 2 files');
  expect(result.output).not.toMatch(/spare worker \d+/);
});

test('answers its own options, and leaves the others to Playwright', () => {
  const cache = test.info().outputPath('cache');
  const version = run(['--version'], cache);
  expect(version.output).toMatch(/^@piwitests\/turbo \d+\.\d+\.\d+\nPlaywright \d+\.\d+\.\d+\n$/);
  expect(run(['--help'], cache).output).toContain('Usage: piwi-turbo');
  expect(run(['test', '--help'], cache).output).toContain('Usage: npx playwright test');
  const unknown = run(['--no-such-option'], cache);
  expect(unknown.status).not.toBe(0);
  expect(unknown.output).toContain("unknown option '--no-such-option'");
});

test('answers for its caches where no Playwright is installed, and refuses to run there', () => {
  const folder = mkdtempSync(join(tmpdir(), 'pt-none-'));
  try {
    const at = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { cwd: folder, encoding: 'utf8', env: runEnv(folder, {}) });
    expect(at('--version').stdout).toContain('Playwright: none installed in this folder');
    expect(at('--clear-cache').stdout).toContain('No caches in');
    const refused = at('test');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('install @playwright/test there');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('shows the caches it keeps, and clears them', () => {
  const cache = test.info().outputPath('cache');
  expect(run(['--status'], cache).output).toContain(`Caches: none yet in ${cache}`);
  expect(existsSync(cache)).toBe(false);
  run(['test'], cache);
  expect(run(['--status'], cache).output).toMatch(/ {2}compile: [\d.]+ (KB|MB)\n {2}code: [\d.]+ (KB|MB)\n/);
  expect(run(['--clear-cache'], cache).output).toMatch(/^Deleted [\d.]+ (KB|MB) of caches in /m);
  expect(run(['--status'], cache).output).toMatch(/ {2}compile: 0 B\n {2}code: 0 B\n/);
});

test('keeps nothing with PIWI_TURBO_CACHE=0', () => {
  const cache = test.info().outputPath('cache');
  const env = { PIWI_TURBO_CACHE: '0' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = run(['test', '--config', 'browser.config.ts'], cache, env);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('early browser: false');
    expect(result.output).not.toContain('without its caches');
  }
  expect(existsSync(cache)).toBe(false);
});

test('runs Playwright alone with PIWI_TURBO=0', () => {
  const cache = test.info().outputPath('cache');
  const result = run(['--warm', 'test'], cache, { PIWI_TURBO: '0' });
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain('3 passed');
  expect(result.output).not.toContain('[piwi-turbo]');
  expect(existsSync(cache)).toBe(false);
});

test('removes the code caches of other Playwright or Node versions, and nothing else', () => {
  const cache = test.info().outputPath('cache');
  for (const folder of ['1.0.0-v20.0.0-x64', 'notes']) {
    mkdirSync(join(cache, 'code', folder), { recursive: true });
    writeFileSync(join(cache, 'code', folder, 'kept.txt'), '');
  }
  expect(run(['test', '--list'], cache).status).toBe(0);
  const left = readdirSync(join(cache, 'code'));
  expect(left).not.toContain('1.0.0-v20.0.0-x64');
  expect(left).toContain('notes');
});

test('prints no warning of its own in an ES module project', () => {
  const result = run(['test', '--config', 'esm.config.mts'], test.info().outputPath('cache'));
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain('1 passed');
  expect(result.output).not.toContain('Warning');
});

test.describe('with --warm', () => {
  // A temporary folder for each test: its daemons are in no other test's reach, nor in the machine's own.
  let temporary: string;
  let env: NodeJS.ProcessEnv;
  let cache: string;
  test.beforeEach(() => {
    temporary = mkdtempSync(join(tmpdir(), 'pt-'));
    env = { TMPDIR: temporary, TEMP: temporary, TMP: temporary };
    cache = test.info().outputPath('cache');
  });
  test.afterEach(async () => {
    run(['--warm-stop', '--all'], cache, env);
    await expect.poll(contacts).toEqual([]);
    rmSync(temporary, { recursive: true, force: true });
  });

  /** The files that name a daemon. */
  function contacts(): string[] {
    const folder = readdirSync(temporary).find((name) => name.startsWith('piwi-turbo-'));
    if (!folder) return [];
    return readdirSync(join(temporary, folder))
      .filter((name) => /^warm-.*\.json$/.test(name))
      .map((name) => join(temporary, folder, name));
  }
  const contact = () => JSON.parse(readFileSync(contacts()[0], 'utf8')) as Required<WarmContact>;

  /** Runs `--warm` commands until one goes to a warm runner, as the daemon the first one started gets ready. */
  async function warmRun(args: string[], more: NodeJS.ProcessEnv = {}) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = run(['--warm', ...args], cache, { ...env, ...more });
      if (/warm runner \d+ runs the command/.test(result.output)) return result;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('no command went to a warm runner');
  }

  /** Starts `--warm test`, to act on while it runs. */
  function start(more: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [cli, '--warm', 'test'], {
      cwd: project,
      env: runEnv(cache, { ...env, ...more }),
    });
    const started = { child, output: '', ended: new Promise<unknown>((resolve) => child.once('close', resolve)) };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (started.output += chunk));
    return started;
  }

  /** Sends lines to the daemon; resolves to what it answers, once it closes the connection. */
  function answer(...lines: string[]): Promise<string> {
    return new Promise((resolve) => {
      const socket = connect(contact().address);
      let received = '';
      socket.on('data', (chunk) => (received += chunk));
      socket.on('error', () => {});
      socket.on('close', () => resolve(received));
      socket.on('connect', () => socket.write(lines.map((line) => `${line}\n`).join('')));
    });
  }

  test("runs a test command in a warm runner, with the caller's environment and exit code", async () => {
    await warmRun(['test'], { CLI_PROJECT_CALLER: 'the first caller' });
    const passed = await warmRun(['test'], { CLI_PROJECT_CALLER: 'the second caller' });
    expect(passed.status, passed.output).toBe(0);
    expect(passed.output).toContain('3 passed');
    expect(passed.output).toContain('caller: the second caller');
    const none = await warmRun(['test', '--grep', 'no test has this title']);
    expect(none.status, none.output).toBe(1);
    expect(none.output).toContain('No tests found');
  });

  test('runs the command in its own process when a variable the runner read as it loaded changed', async () => {
    await warmRun(['test'], { CI: 'one value' });
    const result = run(['--warm', 'test'], cache, { ...env, CI: 'another value' });
    expect(result.status, result.output).toBe(0);
    expect(result.output.match(/--warm leaves a process running/g)).toHaveLength(1);
    expect(result.output).toContain('no warm runner: CI changed');
    expect(result.output).toContain('3 passed');
  });

  for (const [changed, change, why] of [
    ['a variable of turbo', { PIWI_TURBO_EARLY_BROWSER: '0' }, 'PIWI_TURBO_EARLY_BROWSER changed'],
    ['the terminal', { PLAYWRIGHT_FORCE_TTY: '120' }, 'the terminal changed'],
  ] as const) {
    test(`runs the command in its own process when ${changed} changed`, async () => {
      await warmRun(['test']);
      const contactOf = contact();
      await expect.poll(async () => running(contactOf.pid)).toBe(true);
      const result = run(['--warm', 'test'], cache, { ...env, ...change });
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain(`no warm runner: ${why}`);
      expect(result.output).toContain('3 passed');
    });
  }

  test('says a daemon does not answer, and ends a command interrupted twice there', async () => {
    test.skip(process.platform === 'win32', 'no signal stops a process there');
    await warmRun(['test']);
    const { pid } = contact();
    process.kill(pid, 'SIGSTOP');
    try {
      expect(run(['--status'], cache, env).output).toContain(`${pid}, not answering, for `);
      const command = start();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      command.child.kill('SIGINT');
      await new Promise((resolve) => setTimeout(resolve, 1200));
      command.child.kill('SIGTERM');
      await command.ended;
      expect(command.child.signalCode, command.output).toBe('SIGINT');
      expect(run(['--warm-stop'], cache, env).output).toContain(`warm runner ${pid} does not answer`);
      expect(contacts()).toEqual([]);
    } finally {
      process.kill(pid, 'SIGCONT');
    }
    await expect.poll(() => running(pid), { timeout: 15_000 }).toBe(false);
  });

  test('answers no request without the token, and outlives lines that are no request', async () => {
    await warmRun(['test']);
    const { pid, token } = contact();
    const request = { type: 'run', token, args: ['test'], env: {}, cwd: project };
    const stream = { isTTY: false };
    const whole = { ...request, terminal: { force: '0', stdout: stream, stderr: stream }, stdinIsTTY: false };
    for (const other of ['not the token', 'x'.repeat(token.length), undefined])
      for (const asked of [whole, { type: 'status' }, { type: 'stop' }])
        expect(await answer(JSON.stringify({ ...asked, token: other }))).toBe('');
    // The same request with the token is one the daemon answers.
    expect(await answer(JSON.stringify(whole))).toContain('"type":');
    for (const line of ['null', '[]', '7', 'not JSON', '{}', '{"type":"run"}', '{"type":"signal","signal":"SIGNONE"}'])
      expect(await answer(line, JSON.stringify({ type: 'other', token }))).toBe('');
    for (const bad of [request, { ...request, env: null }, { ...request, args: 'test' }])
      expect(await answer(JSON.stringify(bad))).toBe('');
    expect(await answer(JSON.stringify({ type: 'status', token }))).toBe('{"type":"runs","count":0}\n');
    expect(running(pid)).toBe(true);
  });

  test('ends a command interrupted while its runner loads, and runs no test', async () => {
    test.skip(process.platform === 'win32', 'no signal reaches a process there but the end of it');
    const slow = { NODE_OPTIONS: `--require ${join(project, 'slow-runner.cjs')}` };
    run(['--warm', 'test'], cache, { ...env, ...slow });
    await expect.poll(contacts).toHaveLength(1);
    const command = start(slow);
    await expect.poll(() => answer(JSON.stringify({ type: 'status', token: contact().token }))).toContain('"count":1');
    command.child.kill('SIGINT');
    await command.ended;
    expect(command.child.signalCode, command.output).toBe('SIGINT');
    expect(command.output).not.toContain('Running');
  });

  test('lets its run wind down after one Ctrl+C that npm passes on as well', async () => {
    test.skip(process.platform === 'win32', 'no signal reaches a process there but the end of it');
    await warmRun(['test']);
    const command = start({ CLI_PROJECT_HOLD: '30000', CLI_PROJECT_TEARDOWN: '3000' });
    await expect.poll(() => command.output, { timeout: 20_000 }).toContain('the run holds');
    command.child.kill('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 50));
    command.child.kill('SIGINT');
    await command.ended;
    expect(command.output).toContain('the teardown ended');
  });

  test('ends as its run ended, when a signal ended it', async () => {
    test.skip(process.platform === 'win32', 'processes there end with a code alone');
    await warmRun(['test']);
    await expect
      .poll(
        async () => {
          const command = start({ CLI_PROJECT_KILL_RUNNER: '1' });
          await command.ended;
          return [/warm runner \d+ runs the command/.test(command.output), command.child.signalCode];
        },
        { timeout: 20_000 },
      )
      .toEqual([true, 'SIGKILL']);
  });

  test('stops once the command another terminal runs has ended, and says so', async () => {
    await warmRun(['test']);
    const { pid } = contact();
    const command = start({ CLI_PROJECT_HOLD: '4000' });
    await expect.poll(() => command.output, { timeout: 20_000 }).toContain('the run holds');
    expect(run(['--status'], cache, env).output).toContain(`${pid}, running 1 command, for `);
    const stopped = run(['--warm-stop'], cache, env);
    expect(stopped.output).toContain(`warm runner ${pid} stops once the command it runs ends`);
    expect(run(['--warm-stop'], cache, env).output).toContain('no warm runner to stop');
    await command.ended;
    expect(command.output).toContain('3 passed');
    expect(command.child.exitCode).toBe(0);
    await expect.poll(() => running(pid)).toBe(false);
  });

  test('stops when the file that names it names another daemon, and leaves the file', async () => {
    await warmRun(['test']);
    const { pid } = contact();
    const [file] = contacts();
    const other = JSON.stringify({ address: join(temporary, 'none.sock'), token: 'of another daemon' });
    writeFileSync(file, other);
    await expect.poll(() => running(pid), { timeout: 15_000 }).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(other);
  });

  test('leaves no runner behind when the daemon is killed', async () => {
    test.skip(process.platform !== 'linux', 'reads /proc');
    await warmRun(['test']);
    const { pid } = contact();
    const children = () => readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').split(' ').filter(Boolean);
    await expect.poll(children).toHaveLength(1);
    const [runner] = children().map(Number);
    process.kill(pid, 'SIGKILL');
    await expect.poll(() => running(runner)).toBe(false);
    // The next command finds nobody at the address, and starts a daemon.
    expect(run(['--warm', 'test'], cache, env).output).toContain('starting one for the next command');
    await expect.poll(() => contact().pid).not.toBe(pid);
  });

  test('works from a temporary folder too deep for a socket', async () => {
    test.skip(process.platform === 'win32', 'pipes there are in no folder');
    const deep = join(temporary, 'a-folder-of-forty-characters-in-its-name'.repeat(3));
    mkdirSync(deep);
    env = { ...env, TMPDIR: deep, TEMP: deep, TMP: deep };
    const result = await warmRun(['test']);
    expect(result.status, result.output).toBe(0);
    expect(run(['--warm-stop'], cache, env).output).toMatch(/warm runner \d+ stopped/);
  });
});

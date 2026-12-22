import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  childExitCode,
  playwrightInvocation,
  resolveNpmEntry,
  resolvePlaywrightCli,
  spawnPlaywright,
  stoppedBySignal,
} from '../src/internal/support/playwright-spawn.js';

const dirs: string[] = [];

/** A new empty directory, removed after the test. */
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-spawn-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('playwrightInvocation', () => {
  it("runs the project's Playwright CLI with this Node, whatever the platform", () => {
    const invocation = playwrightInvocation(['--grep', 'a & b'], { cwd: process.cwd(), platform: 'win32' });
    expect(invocation?.file).toBe(process.execPath);
    expect(invocation?.args.slice(1)).toEqual(['test', '--grep', 'a & b']);
    expect(fs.existsSync(invocation!.args[0]!)).toBe(true);
  });

  it('falls back to the package runner, without a shell, where no CLI resolves', () => {
    expect(playwrightInvocation(['x'], { cwd: tempDir(), runner: 'pnpm', platform: 'linux' })).toEqual({
      file: 'pnpm',
      args: ['playwright', 'test', 'x'],
    });
  });

  it('never lets npx download a Playwright the project does not have', () => {
    expect(playwrightInvocation(['x'], { cwd: tempDir(), platform: 'linux' })).toEqual({
      file: 'npx',
      args: ['--no-install', 'playwright', 'test', 'x'],
    });
  });

  it("starts npx through its JavaScript entry on Windows, and nothing it cannot start without a shell", () => {
    const cwd = tempDir();
    const npx = resolveNpmEntry('npx');
    expect(playwrightInvocation(['x'], { cwd, platform: 'win32' })).toEqual(
      npx ? { file: process.execPath, args: [npx, '--no-install', 'playwright', 'test', 'x'] } : null,
    );
    expect(playwrightInvocation(['x'], { cwd, runner: 'pnpm', platform: 'win32' })).toBeNull();
  });
});

describe('resolvePlaywrightCli', () => {
  it('finds @playwright/test’s CLI, else the bin of a project’s `playwright` alone', () => {
    expect(resolvePlaywrightCli(process.cwd())).toMatch(/@playwright[\\/]test[\\/]cli\.js$/);

    const project = tempDir();
    const pkg = path.join(project, 'node_modules', 'playwright');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(
      path.join(pkg, 'package.json'),
      JSON.stringify({ name: 'playwright', bin: { playwright: 'cli.js' }, exports: { './package.json': './package.json' } }),
    );
    fs.writeFileSync(path.join(pkg, 'cli.js'), '');
    expect(resolvePlaywrightCli(project)).toBe(path.join(pkg, 'cli.js'));
    expect(resolvePlaywrightCli(path.join(project, 'tests'))).toBe(path.join(pkg, 'cli.js'));
    expect(resolvePlaywrightCli(tempDir())).toBeNull();
  });
});

describe('resolveNpmEntry', () => {
  it('finds npx beside the Node binary (Windows) or under ../lib (Linux, macOS)', () => {
    const windows = tempDir();
    fs.mkdirSync(path.join(windows, 'node_modules', 'npm', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(windows, 'node_modules', 'npm', 'bin', 'npx-cli.js'), '');
    expect(resolveNpmEntry('npx', path.join(windows, 'node.exe'))).toBe(
      path.join(windows, 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    );

    const unix = tempDir();
    fs.mkdirSync(path.join(unix, 'bin'));
    fs.mkdirSync(path.join(unix, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(unix, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'), '');
    expect(resolveNpmEntry('npx', path.join(unix, 'bin', 'node'))).toBe(
      path.join(unix, 'bin', '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    );

    expect(resolveNpmEntry('npx', path.join(tempDir(), 'node'))).toBeNull();
  });
});

describe('childExitCode', () => {
  it("keeps the child's own code", () => {
    expect(childExitCode(0, null)).toBe(0);
    expect(childExitCode(1, null)).toBe(1);
  });

  it('reports a signal as a shell does', () => {
    expect(childExitCode(null, 'SIGTERM')).toBe(143);
    expect(childExitCode(null, 'SIGKILL')).toBe(137);
    expect(childExitCode(null, 'SIGINT')).toBe(130);
  });

  it('falls back to the could-not-start code without a code or a known signal', () => {
    expect(childExitCode(null, null)).toBe(2);
  });
});

describe('spawnPlaywright', () => {
  it.skipIf(process.platform === 'win32')('exits with 128 plus the signal that stopped Playwright', async () => {
    const project = tempDir();
    const cli = path.join(project, 'node_modules', 'playwright');
    fs.mkdirSync(cli, { recursive: true });
    fs.writeFileSync(path.join(cli, 'package.json'), JSON.stringify({ name: 'playwright', bin: { playwright: 'cli.js' } }));
    fs.writeFileSync(path.join(cli, 'cli.js'), "process.kill(process.pid, 'SIGTERM');\nsetTimeout(() => {}, 10000);\n");
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await spawnPlaywright([], process.env, { cwd: project, command: 'piwi rerun' })).toBe(143);
      expect(errors).toHaveBeenCalledWith('piwi rerun: Playwright was stopped by SIGTERM');
    } finally {
      errors.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')('passes a termination signal on to Playwright, and ends with it', async () => {
    const project = tempDir();
    const cli = path.join(project, 'node_modules', 'playwright');
    fs.mkdirSync(cli, { recursive: true });
    fs.writeFileSync(path.join(cli, 'package.json'), JSON.stringify({ name: 'playwright', bin: { playwright: 'cli.js' } }));
    // Ends on the signal, once it has said so in a file.
    fs.writeFileSync(
      path.join(cli, 'cli.js'),
      `const fs = require('node:fs');
process.on('SIGTERM', () => { fs.writeFileSync('stopped', ''); process.exit(7); });
fs.writeFileSync('ready', '');
setTimeout(() => {}, 20000);
`,
    );
    const before = process.listenerCount('SIGTERM');
    const running = spawnPlaywright([], process.env, { cwd: project, command: 'piwi run' });
    await vi.waitFor(() => expect(fs.existsSync(path.join(project, 'ready'))).toBe(true), { timeout: 10_000 });
    process.emit('SIGTERM', 'SIGTERM');
    expect(await running).toBe(7);
    expect(fs.existsSync(path.join(project, 'stopped'))).toBe(true);
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });
});

describe('stoppedBySignal', () => {
  it('tells a signal from an exit code of the program', () => {
    expect(stoppedBySignal(143)).toBe(true);
    expect(stoppedBySignal(1)).toBe(false);
  });
});

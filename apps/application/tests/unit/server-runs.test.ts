/**
 * `@piwitests/server/runs`, the half of `piwi runs` that is the server's: its arguments, how it sees a config's module
 * kind, and the config copy it writes, run through the project's real Playwright and the built reporter in each kind.
 */
import { execFile } from 'node:child_process';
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
  waitForServer(origin: string, server: unknown, token: string): Promise<void>;
};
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
    expect(runsModule.desktopSkip({ PIWI_EDITOR: ' OFF ' }, [])).toBe('PIWI_EDITOR=OFF');
    expect(runsModule.desktopSkip({ CI: 'true' }, [])).toBe('running under CI');
    expect(runsModule.desktopSkip({ PWDEBUG: '1' }, [])).toBe("Playwright's Inspector runs it");
    for (const flag of ['--ui', '--debug', '--ui-port=0', '--ui-host']) {
      expect(runsModule.desktopSkip({}, [flag])).toBe("Playwright's debugger or UI mode runs it");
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

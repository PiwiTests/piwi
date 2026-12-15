/**
 * `@piwitests/server/runs`, the half of `piwi runs` that is the server's: its arguments, how it sees a config's module
 * kind, and the config copy it writes, run through the project's real Playwright and the built reporter in each kind.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const requireHere = createRequire(import.meta.url);
const runsModule = requireHere('../../../../packages/server/bin/runs.cjs') as {
  RUNS_API: number;
  parseRunsArgs(args: string[]): { config: string | null; reporterEntry: string | null; rest: string[] };
  moduleKind(config: string): 'commonjs' | 'module' | 'compiled';
  configCopy(config: string, reporterEntry: string): { file: string; text: string };
  findConfig(cwd: string, named: string | null): string;
  serverEnv(dataDir: string, port: number, token: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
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
    ).toEqual({ config: 'e2e.config.ts', reporterEntry: '/r/dist/index.js', rest: ['--project', 'chromium'] });
    expect(runsModule.parseRunsArgs(['--config=a.ts', '--', '--config', 'b.ts'])).toEqual({
      config: 'a.ts',
      reporterEntry: null,
      rest: ['--config', 'b.ts'],
    });
    expect(() => runsModule.parseRunsArgs(['--config'])).toThrow('--config needs a value');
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

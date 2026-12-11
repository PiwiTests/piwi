/**
 * The browsers check of a run request: the folder's own Playwright reads its config and says which browsers the run's
 * projects need, and whether it finds each installed, here in a browsers folder of the test's own.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { browsersNeeded, configReadEnv, missingBrowsers, parseBrowsersLine } from '../src/request-browsers';

const NODE_MODULES = path.join(__dirname, '..', '..', '..', 'node_modules');

const CONFIG = `import { defineConfig, devices } from '@playwright/test';
export default defineConfig({
  projects: [
    { name: 'setup', testMatch: /global\\.setup\\.ts/ },
    { name: 'chromium', use: { ...devices['Desktop Chrome'] }, dependencies: ['setup'] },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { browserName: 'webkit' } },
    { name: 'edge', use: { ...devices['Desktop Edge'], channel: 'msedge' } },
    { name: 'headed', use: { headless: false } },
    { name: 'new-headless', use: { channel: 'chromium' } },
  ],
});
`;

let dir = '';
let configFile = '';
let browsersPath = '';

/** Where this repository's Playwright expects `browser` with the test's browsers folder. */
function executable(browser: 'chromium' | 'firefox' | 'webkit'): string {
  return execFileSync(
    process.execPath,
    ['-e', `process.stdout.write(require('playwright-core').${browser}.executablePath())`],
    {
      cwd: dir,
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsersPath },
      encoding: 'utf8',
    },
  );
}

/** Installs a stand-in for `browser`: its executable, as `playwright install` places it. */
function install(browser: 'chromium' | 'firefox' | 'webkit'): void {
  const file = executable(browser);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
}

/** Installs a stand-in for Chromium's headless shell, beside Chromium's folder. */
function installHeadlessShell(): void {
  const listed = JSON.parse(fs.readFileSync(path.join(NODE_MODULES, 'playwright-core', 'browsers.json'), 'utf8')) as {
    browsers: Array<{ name: string; revision: string }>;
  };
  const shell = listed.browsers.find((b) => b.name === 'chromium-headless-shell')!;
  const folder = path.join(browsersPath, `chromium_headless_shell-${shell.revision}`);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'INSTALLATION_COMPLETE'), '');
}

const read = (projects: string[], headed = false) =>
  browsersNeeded(configFile, projects, headed, { PLAYWRIGHT_BROWSERS_PATH: browsersPath });

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-browsers-check-')));
  fs.symlinkSync(NODE_MODULES, path.join(dir, 'node_modules'), 'dir');
  configFile = path.join(dir, 'playwright.config.ts');
  fs.writeFileSync(configFile, CONFIG);
  browsersPath = path.join(dir, 'browsers');
  fs.mkdirSync(browsersPath);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('browsersNeeded', () => {
  test('names the browser of each project the run takes, its dependencies with it, none installed yet', async () => {
    expect(await read(['chromium', 'firefox'])).toEqual([
      { project: 'chromium', browser: 'chromium', installed: false },
      { project: 'setup', browser: 'chromium', installed: false },
      { project: 'firefox', browser: 'firefox', installed: false },
    ]);
    // A branded browser of the system is not checked; with no project named, the run takes them all.
    const all = await read([]);
    expect(all?.map((need) => need.project)).toEqual([
      'setup',
      'chromium',
      'firefox',
      'webkit',
      'edge',
      'headed',
      'new-headless',
    ]);
    expect(all?.find((need) => need.project === 'edge')).toEqual({
      project: 'edge',
      browser: 'chromium',
      installed: null,
    });
    expect(await read(['no-such-project'])).toEqual([]);
  }, 30_000);

  test('finds a headless run’s Chromium in its headless shell, and a headed one’s in Chromium itself', async () => {
    install('chromium');
    install('firefox');
    expect(await read(['chromium'])).toEqual([
      { project: 'chromium', browser: 'chromium', installed: false },
      { project: 'setup', browser: 'chromium', installed: false },
    ]);
    expect(await read(['chromium'], true)).toEqual([
      { project: 'chromium', browser: 'chromium', installed: true },
      { project: 'setup', browser: 'chromium', installed: true },
    ]);
    expect(await read(['headed', 'new-headless', 'firefox'])).toEqual([
      { project: 'firefox', browser: 'firefox', installed: true },
      { project: 'headed', browser: 'chromium', installed: true },
      { project: 'new-headless', browser: 'chromium', installed: true },
    ]);
    installHeadlessShell();
    expect(await read(['chromium'])).toEqual([
      { project: 'chromium', browser: 'chromium', installed: true },
      { project: 'setup', browser: 'chromium', installed: true },
    ]);
  }, 30_000);

  test('says nothing when Playwright cannot read the config', async () => {
    const broken = path.join(dir, 'broken');
    fs.mkdirSync(broken);
    fs.symlinkSync(NODE_MODULES, path.join(broken, 'node_modules'), 'dir');
    fs.writeFileSync(path.join(broken, 'playwright.config.ts'), 'throw new Error("no config here");\n');
    expect(await browsersNeeded(path.join(broken, 'playwright.config.ts'), [], false)).toBeNull();
    expect(
      await browsersNeeded(path.join(os.tmpdir(), 'piwi-no-such-folder', 'playwright.config.ts'), [], false),
    ).toBeNull();
  }, 30_000);
});

describe('parseBrowsersLine', () => {
  test('reads the reporter’s line among Playwright’s output, keeping the needs that parse', () => {
    const line = `PIWI_BROWSERS ${JSON.stringify([
      { project: 'chromium', browser: 'chromium', installed: true },
      { project: 'edge', browser: 'chromium', installed: null },
      { project: 'odd', browser: 'netscape', installed: true },
      { project: 7, browser: 'webkit', installed: false },
      { project: 'maybe', browser: 'webkit', installed: 'yes' },
    ])}`;
    expect(parseBrowsersLine(`Listing tests:\n${line}\nTotal: 0 tests`)).toEqual([
      { project: 'chromium', browser: 'chromium', installed: true },
      { project: 'edge', browser: 'chromium', installed: null },
    ]);
    expect(parseBrowsersLine('Listing tests:\nTotal: 0 tests')).toBeNull();
    expect(parseBrowsersLine('PIWI_BROWSERS {"not":"a list"}')).toBeNull();
    expect(parseBrowsersLine('PIWI_BROWSERS [')).toBeNull();
  });
});

describe('missingBrowsers', () => {
  test('names each browser not installed once, in Playwright’s order, and never one not checked', () => {
    expect(
      missingBrowsers([
        { project: 'webkit', browser: 'webkit', installed: false },
        { project: 'a', browser: 'chromium', installed: false },
        { project: 'b', browser: 'chromium', installed: false },
        { project: 'edge', browser: 'chromium', installed: null },
        { project: 'firefox', browser: 'firefox', installed: true },
      ]),
    ).toEqual(['chromium', 'webkit']);
  });
});

describe('configReadEnv', () => {
  test('leaves out the desktop shell’s tokens, secret key and server, and keeps the rest', () => {
    expect(
      configReadEnv({
        PATH: '/bin',
        HOME: '/home/me',
        BASE_URL: 'http://localhost:3000',
        CI: '1',
        NODE_ENV: 'production',
        NODE_COMPILE_CACHE: '/cache',
        NUXT_PUBLIC_DESKTOP: 'true',
        NITRO_PORT: '7494',
        PIWI_DESKTOP_TOKEN: 'token',
        PIWI_SECRET_KEY: 'secret',
        PIWI_DATABASE_PATH: '/data/piwi.db',
      }),
    ).toEqual({ PATH: '/bin', HOME: '/home/me', BASE_URL: 'http://localhost:3000', CI: '1' });
  });
});

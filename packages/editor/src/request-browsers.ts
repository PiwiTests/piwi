/**
 * Which Playwright browsers a requested run needs, and whether the folder's Playwright finds each one installed. The
 * folder's own Playwright reads its config (`playwright test --list` with a filter no spec matches, so no test loads)
 * with a small reporter, `BROWSERS_REPORTER`, which takes the resolved `use` options of the projects the run names and
 * of the projects they depend on, and asks that Playwright where it expects each browser. Nothing is installed or
 * written in the folder.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { configFingerprint, listWithReporter } from './recorder/project-options';

/** A browser Playwright installs, by the name `playwright install` takes. */
export type PlaywrightBrowser = 'chromium' | 'firefox' | 'webkit';

/** A browser a project of the run needs: `installed` null when it is a branded browser (`channel`) not checked here. */
export interface BrowserNeed {
  project: string;
  browser: PlaywrightBrowser;
  installed: boolean | null;
}

/** What the reporter's line starts with. */
export const BROWSERS_LINE = 'PIWI_BROWSERS ';
/** The projects the run names, as JSON: none means every project of the config. */
export const BROWSER_PROJECTS_ENV = 'PIWI_BROWSER_PROJECTS';
/** `1` when the run is headed, which needs the full Chromium rather than its headless shell. */
export const BROWSER_HEADED_ENV = 'PIWI_BROWSER_HEADED';

/** How long Playwright may take to read the config for this check. */
const READ_TIMEOUT_MS = 20_000;

/** A spec filter no file matches: Playwright reads the config and loads no test. */
const NO_SPEC = '__piwi_no_such_spec__';

/**
 * The reporter, CommonJS with Node's own modules alone, as Playwright loads it by its path. Run in the config's
 * folder, it loads that folder's `@playwright/test` for its browser types: `executablePath()` names where that
 * Playwright expects each browser it installs. A headless run of Chromium without a channel takes the headless shell
 * when the Playwright lists one in its `browsers.json`, found beside Chromium's folder as `playwright install` puts
 * it. A project with another channel (`chrome`, `msedge`) uses a browser of the system, which is not checked.
 */
export const BROWSERS_REPORTER = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const BROWSERS = ['chromium', 'firefox', 'webkit'];

function wanted() {
  try {
    const names = JSON.parse(process.env.${BROWSER_PROJECTS_ENV} || '[]');
    return Array.isArray(names) ? names.filter((name) => typeof name === 'string') : [];
  } catch {
    return [];
  }
}

function projectsOfRun(config) {
  const names = wanted();
  const byName = new Map(config.projects.map((project) => [project.name, project]));
  const taken = new Set();
  const take = (project) => {
    if (!project || taken.has(project)) return;
    taken.add(project);
    for (const name of [...(project.dependencies || []), ...(project.teardown ? [project.teardown] : [])]) {
      take(byName.get(name));
    }
  };
  for (const project of config.projects) if (names.length === 0 || names.includes(project.name)) take(project);
  return [...taken];
}

function headlessShellDirectory(chromiumExecutable, folder) {
  const from = createRequire(path.join(folder, 'package.json'));
  const playwright = createRequire(from.resolve('@playwright/test/package.json'));
  const core = createRequire(playwright.resolve('playwright/package.json'));
  const listed = JSON.parse(fs.readFileSync(path.join(path.dirname(core.resolve('playwright-core/package.json')), 'browsers.json'), 'utf8'));
  const shell = (listed.browsers || []).find((browser) => browser.name === 'chromium-headless-shell');
  if (!shell) return null;
  for (let dir = path.dirname(chromiumExecutable); path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    if (/^chromium-\\d+$/.test(path.basename(dir))) {
      return path.join(path.dirname(dir), 'chromium_headless_shell-' + shell.revision);
    }
  }
  return undefined;
}

function installed(types, browser, channel, headed, folder) {
  if (channel && channel !== 'chromium') return null;
  const executable = types[browser].executablePath();
  if (browser !== 'chromium' || headed || channel) return fs.existsSync(executable);
  const shell = headlessShellDirectory(executable, folder);
  if (shell === undefined) return null;
  if (shell === null) return fs.existsSync(executable);
  return fs.existsSync(path.join(shell, 'INSTALLATION_COMPLETE'));
}

class BrowsersReporter {
  onBegin(config) {
    try {
      const folder = config.configFile ? path.dirname(config.configFile) : process.cwd();
      const types = createRequire(path.join(folder, 'package.json'))('@playwright/test');
      const headedRun = process.env.${BROWSER_HEADED_ENV} === '1';
      const needs = projectsOfRun(config).map((project) => {
        const use = project.use || {};
        const browser = [use.browserName, use.defaultBrowserType].find((b) => BROWSERS.includes(b)) || 'chromium';
        const launch = use.launchOptions && typeof use.launchOptions === 'object' ? use.launchOptions : {};
        const channel = typeof use.channel === 'string' && use.channel ? use.channel : typeof launch.channel === 'string' ? launch.channel : '';
        const headed = headedRun || use.headless === false;
        return { project: project.name, browser, installed: installed(types, browser, channel, headed, folder) };
      });
      process.stdout.write('${BROWSERS_LINE}' + JSON.stringify(needs) + '\\n');
    } catch {
      // The browsers are not checked: the run says what it misses.
    }
  }

  printsToStdio() {
    return true;
  }
}

module.exports = BrowsersReporter;
`;

/** The needs in the reporter's output, checked field by field; null when there is no line. */
export function parseBrowsersLine(output: string): BrowserNeed[] | null {
  const line = output.split(/\r?\n/).find((l) => l.startsWith(BROWSERS_LINE));
  if (!line) return null;
  let value: unknown;
  try {
    value = JSON.parse(line.slice(BROWSERS_LINE.length));
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  return value.flatMap((need): BrowserNeed[] => {
    if (typeof need !== 'object' || need === null) return [];
    const { project, browser, installed } = need as Record<string, unknown>;
    if (typeof project !== 'string' || !['chromium', 'firefox', 'webkit'].includes(browser as string)) return [];
    if (installed !== true && installed !== false && installed !== null) return [];
    return [{ project, browser: browser as PlaywrightBrowser, installed }];
  });
}

/** The reporter's file, in a folder only this user can read, written once per process and again if it went. */
let reporterFile: string | null = null;

function writtenReporter(): string {
  if (reporterFile && fs.existsSync(reporterFile)) return reporterFile;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-browsers-'));
  const file = path.join(dir, 'piwi-browsers-reporter.cjs');
  fs.writeFileSync(file, BROWSERS_REPORTER, { mode: 0o600 });
  reporterFile = file;
  return file;
}

/** What the desktop shell sets on the process that serves its requests, which no project's config reads. */
const SHELL_ONLY = new Set(['NODE_ENV', 'NODE_COMPILE_CACHE', 'NUXT_PUBLIC_DESKTOP']);

/**
 * `source` without what the desktop shell gave the process that reads a request (its tokens, its secret key, its
 * server's address and database): every `PIWI_*`, `NITRO_*` and `SHELL_ONLY` variable, a value of the person's own
 * under one of those names included, which the run the shell starts still has.
 */
export function configReadEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(source).filter(
      ([name]) => !SHELL_ONLY.has(name) && !name.startsWith('PIWI_') && !name.startsWith('NITRO_'),
    ),
  );
}

/** How long an answer with every browser installed is kept: a request is checked again as **Run** is clicked. */
const INSTALLED_TTL_MS = 60_000;

/** The answers with every browser installed, by config, its inputs, projects, headedness and environment. */
const installedAnswers = new Map<string, { expires: number; needs: BrowserNeed[] }>();

/**
 * The browsers the run of `projects` (none: every project of the config) needs, from `configFile`'s own Playwright,
 * with the run's environment over this process's (`env`); null when Playwright could not read the config, did not
 * answer in time, or is not installed: the other checks say so, and the run itself names what it misses. An answer
 * with every browser installed is kept a minute, while the config and the files it reads stay the same; one with a
 * browser missing is read again each time, so a check after `playwright install` finds it.
 */
export async function browsersNeeded(
  configFile: string,
  projects: string[],
  headed: boolean,
  env: Record<string, string> = {},
): Promise<BrowserNeed[] | null> {
  const key = JSON.stringify([configFingerprint(configFile), projects, headed, env]);
  const kept = installedAnswers.get(key);
  if (kept && Date.now() < kept.expires) return kept.needs;
  installedAnswers.delete(key);
  try {
    const { stdout } = await listWithReporter(configFile, writtenReporter(), [NO_SPEC], {
      timeoutMs: READ_TIMEOUT_MS,
      doing: `read ${path.basename(configFile)}`,
      baseEnv: configReadEnv(),
      env: {
        ...env,
        [BROWSER_PROJECTS_ENV]: JSON.stringify(projects),
        [BROWSER_HEADED_ENV]: headed ? '1' : '',
      },
    });
    const needs = parseBrowsersLine(stdout);
    if (needs && missingBrowsers(needs).length === 0) {
      installedAnswers.set(key, { expires: Date.now() + INSTALLED_TTL_MS, needs });
    }
    return needs;
  } catch {
    return null;
  }
}

/** The browsers of `needs` that are not installed, each named once, in Playwright's order. */
export function missingBrowsers(needs: readonly BrowserNeed[]): PlaywrightBrowser[] {
  const missing = new Set(needs.filter((need) => need.installed === false).map((need) => need.browser));
  return (['chromium', 'firefox', 'webkit'] as const).filter((browser) => missing.has(browser));
}

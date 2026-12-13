/**
 * The tests of a folder's Playwright config as Playwright's own JSON reporter lists them (`playwright test --list
 * --reporter=json`), for a host that ships no reporter of its own: the desktop app's Runs window. Each test once, with
 * the projects it runs in, the `describe` blocks around it and its tags, its file relative to the config's folder with
 * forward slashes. The projects listed are those a run without `--project` runs.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { listWithReporter, ProjectOptionsError } from './recorder/project-options.js';
import { CONFIG_NAMES } from './workspace.js';

/** A test as the JSON listing gives it. */
export interface JsonListedTest {
  /** Relative to the config's folder, with forward slashes. */
  file: string;
  /** From 1. */
  line: number;
  column: number;
  title: string;
  /** The `describe` blocks around it, outermost first, each with the line it starts on (from 1). */
  suites: Array<{ title: string; line: number }>;
  /** The projects it runs in, by name, in the order Playwright lists them (an unnamed project as ''). */
  projects: string[];
  /** Its tags, each with its `@`. */
  tags: string[];
}

export interface JsonListing {
  tests: JsonListedTest[];
  /** What Playwright could not load, a line each: a spec that throws, a config error. */
  errors: string[];
}

/** How long a listing may take. */
export const JSON_LISTING_TIMEOUT_MS = 60_000;

/** The most output a listing keeps: past it the JSON is cut and the listing fails. */
const MAX_LISTING_OUTPUT = 32 * 1024 * 1024;

/** The most errors a listing keeps. */
const MAX_ERRORS = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const lineOf = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 1);
const firstLine = (value: string) =>
  value
    .split('\n')
    .find((l) => l.trim())
    ?.trim() ?? '';

/** The JSON of a report, after what a config printed before it; null when there is none. */
function reportOf(stdout: string): unknown {
  for (let at = stdout.indexOf('{'); at !== -1; at = stdout.indexOf('\n{', at + 1)) {
    const start = stdout[at] === '{' ? at : at + 1;
    try {
      return JSON.parse(stdout.slice(start));
    } catch {
      // Output a config printed that starts with a brace: the report starts later.
    }
    if (at + 1 >= stdout.length) break;
  }
  return null;
}

/**
 * The tests of what `playwright test --list --reporter=json` printed; null when it printed no report. The report names
 * each file relative to its `config.rootDir`: given the config's folder, each is made relative to that folder.
 */
export function parseJsonListing(stdout: string, configFolder?: string): JsonListing | null {
  const report = reportOf(stdout);
  if (!isRecord(report) || !Array.isArray(report.suites)) return null;
  const rootDir = isRecord(report.config) ? text(report.config.rootDir) : '';
  const fromFolder = (file: string) =>
    configFolder && rootDir && file
      ? path.relative(configFolder, path.resolve(rootDir, file)).split(path.sep).join('/')
      : file;
  const tests: JsonListedTest[] = [];
  const walk = (suite: Record<string, unknown>, file: string, suites: JsonListedTest['suites']) => {
    for (const spec of Array.isArray(suite.specs) ? suite.specs : []) {
      if (!isRecord(spec)) continue;
      const projects = (Array.isArray(spec.tests) ? spec.tests : []).flatMap((t) =>
        isRecord(t) ? [text(t.projectName)] : [],
      );
      tests.push({
        file: fromFolder(text(spec.file) || file),
        line: lineOf(spec.line),
        column: lineOf(spec.column),
        title: text(spec.title),
        suites,
        projects: [...new Set(projects)],
        tags: (Array.isArray(spec.tags) ? spec.tags : []).flatMap((t) => (typeof t === 'string' && t ? [`@${t}`] : [])),
      });
    }
    for (const child of Array.isArray(suite.suites) ? suite.suites : []) {
      if (isRecord(child)) walk(child, file, [...suites, { title: text(child.title), line: lineOf(child.line) }]);
    }
  };
  for (const fileSuite of report.suites) {
    if (isRecord(fileSuite)) walk(fileSuite, text(fileSuite.file) || text(fileSuite.title), []);
  }
  const errors = (Array.isArray(report.errors) ? report.errors : [])
    .flatMap((e) => {
      if (!isRecord(e)) return [];
      const said = firstLine(text(e.message));
      const at = isRecord(e.location) ? `${path.basename(text(e.location.file))}:${lineOf(e.location.line)}` : '';
      return said ? [at ? `${at}: ${said}` : said] : [];
    })
    .slice(0, MAX_ERRORS);
  return { tests, errors };
}

/** The config Playwright reads in `folder` without `--config`; null when it holds none. */
export function folderConfig(folder: string): string | null {
  for (const name of CONFIG_NAMES) {
    const file = path.join(folder, name);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/**
 * Lists the tests of the config in `folder` with its own Playwright and Node. Rejects with a {@link ProjectOptionsError}
 * when the folder holds no config, Playwright is not installed, does not end in time, or prints no report.
 */
export async function listFolderTests(
  folder: string,
  options: { env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<JsonListing> {
  const config = folderConfig(folder);
  if (!config) throw new ProjectOptionsError('failed', `No Playwright config in ${folder}.`);
  const output = await listWithReporter(config, 'json', [], {
    timeoutMs: options.timeoutMs ?? JSON_LISTING_TIMEOUT_MS,
    doing: `list the tests of ${path.basename(config)}`,
    env: { NO_COLOR: '1', ...options.env },
    maxOutput: MAX_LISTING_OUTPUT,
  });
  const listing = parseJsonListing(output.stdout, folder);
  if (!listing) {
    const said = firstLine(output.stderr) || firstLine(output.stdout);
    throw new ProjectOptionsError('failed', said ? `Playwright listed no test: ${said}` : 'Playwright listed no test.');
  }
  return listing;
}

/**
 * The `checkBaseUrl` check: every `baseURL` the run's projects use must
 * answer before any test starts. Any HTTP answer counts, a redirect or a 404
 * included, except a 502, 503 or 504, which a gateway sends when the app
 * behind it is down. The request goes through Playwright's own request context
 * with the project's `ignoreHTTPSErrors` and `proxy`, so it reaches the app the
 * way the tests do, from this machine's network. A project whose browser runs
 * on another machine (`connectOptions`) reaches a base URL from that machine's
 * network unless its `exposeNetwork` rule covers the URL's host; the check's
 * messages say so for such a base URL.
 *
 * It runs in two stages. The global setup checks first, before the config's
 * own `globalSetup` and before it registers the run, the base URLs of the
 * top-level projects the run selects (`topLevelProjects`), but those the
 * command line's file filters leave with no test file for certain
 * (`ruledOutProjects`): it cannot know yet which of the others hold a test once
 * the grep filters apply, so it checks them all.
 * Where Playwright calls the reporter's `preprocess`, the reporter then checks
 * the projects the suite holds that the global setup did not: the dependencies
 * and teardown projects of the projects that hold a test, which Playwright
 * runs (`dependencyCheck`). Without Piwi's global setup, `preprocess` checks
 * every project the suite holds.
 *
 * A project with a `webServer` of its own (Playwright 1.66+) is left to
 * `preprocess`: Playwright starts that server after the global setups, and
 * before it loads the suite and calls `preprocess`.
 */
import * as net from 'node:net';
import { errorMessage } from './errors.js';
import { PIWI_ENV_KEYS, readBool } from '../config/env.js';
import type { Logger } from './logger.js';
import { playwrightVersionAtLeast } from './playwright-version.js';
import { isTestMcpServer, runnerArgv } from './run-mode.js';
import { fileFilterReader, type FileFilterReader } from './file-filter-projects.js';

/** How many times a base URL is tried before it counts as down. */
export const BASE_URL_CHECK_ATTEMPTS = 3;
/** How long one attempt waits for an answer. */
export const BASE_URL_CHECK_TIMEOUT_MS = 10_000;
/** The pause between two attempts. */
export const BASE_URL_CHECK_DELAY_MS = 2_000;

const GATEWAY_ANSWERS: Record<number, string> = {
  502: 'bad gateway',
  503: 'service unavailable',
  504: 'gateway timeout',
};

interface ProjectLike {
  name?: string;
  testDir?: unknown;
  testMatch?: unknown;
  testIgnore?: unknown;
  dependencies?: string[];
  /** The project Playwright runs after the projects that depend on this one. */
  teardown?: string;
  use?: { baseURL?: unknown; ignoreHTTPSErrors?: unknown; proxy?: unknown; connectOptions?: unknown };
  /** The project's own web servers (Playwright 1.66+), as an array in `FullProject`. */
  webServer?: unknown;
}

/**
 * Whether Playwright starts a web server for this project alone (`webServer` of a project, Playwright 1.66+): it
 * starts it after the global setups, so the global setup's check cannot reach the app yet.
 */
export function hasOwnWebServer(project: ProjectLike): boolean {
  const servers = project.webServer;
  return Array.isArray(servers) ? servers.length > 0 : typeof servers === 'object' && servers !== null;
}

/** The part of Playwright's `FullConfig` the check reads. */
export interface BaseUrlConfig {
  projects?: ProjectLike[];
  /**
   * The projects Playwright selected to run, before their dependencies
   * (Playwright 1.64+): the ones `--project` names, or every project not
   * declared `default: false`.
   */
  filteredProjects?: ProjectLike[];
  use?: ProjectLike['use'];
  /** Playwright's snapshot of the runner's command line (Playwright 1.61+, `runnerArgv`). */
  argv?: unknown;
}

type Proxy = { server: string; bypass?: string; username?: string; password?: string };

/** One base URL to check, with the request options of the projects that use it. */
export interface BaseUrlTarget {
  url: string;
  /** The names of the projects that use it. */
  projects: string[];
  ignoreHTTPSErrors: boolean;
  proxy?: Proxy;
  /**
   * A project that uses it drives a browser on another machine whose
   * `exposeNetwork` rule does not cover the URL's host: that browser reaches
   * the URL from its own machine's network, not from the one the check runs on.
   */
  remoteBrowser: boolean;
}

/**
 * The project names `--project` selects on a Playwright command line, or null
 * when it selects none and every project runs. A bare `--project` takes the
 * arguments after it up to the next option, as Playwright's command line does.
 * With no config to read the runner's command line from, `argv` is this
 * process's.
 */
export function cliProjectNames(argv: string[] = process.argv): string[] | null {
  let names: string[] | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--project=')) {
      (names ??= []).push(arg.slice('--project='.length));
    } else if (arg === '--project') {
      names ??= [];
      while (i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) names.push(argv[++i]!);
    }
  }
  return names;
}

function wildcard(pattern: string, flags = 'i'): RegExp {
  const escaped = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${escaped.join('.*')}$`, flags);
}

/**
 * The projects the run selects, and, unless `--no-deps` is given, the projects
 * they depend on and the teardown project of each, which Playwright runs after
 * the projects that depend on it. The selection is Playwright's own
 * `filteredProjects` when it is given (Playwright 1.64+), matched by identity
 * or, for a named project, by name. Otherwise it is read off the command line:
 * the projects `--project` names (case-insensitive, `*` as a wildcard), or
 * every project when `--project` is absent. With no config to read the
 * runner's command line from, `argv` is this process's. A project of `ruledOut`
 * (`ruledOutProjects`) is not selected, and brings in none it depends on.
 */
export function selectedProjects<T extends ProjectLike>(
  projects: T[],
  argv: string[] = process.argv,
  filtered?: ProjectLike[],
  ruledOut?: ReadonlySet<ProjectLike>,
): T[] {
  let chosen: Set<T>;
  if (Array.isArray(filtered)) {
    const names = new Set(filtered.map((p) => p.name).filter(Boolean));
    chosen = new Set(projects.filter((p) => filtered.includes(p) || (!!p.name && names.has(p.name))));
  } else {
    const names = cliProjectNames(argv);
    const patterns = names?.length ? names.map((name) => wildcard(name)) : null;
    chosen = new Set(projects.filter((p) => !patterns || patterns.some((re) => re.test(p.name ?? ''))));
  }
  for (const project of ruledOut ?? []) chosen.delete(project as T);
  if (!argv.includes('--no-deps')) {
    const byName = new Map(projects.map((p) => [p.name ?? '', p]));
    const queue = [...chosen];
    while (queue.length > 0) {
      const next = queue.shift()!;
      for (const dep of [...(next.dependencies ?? []), ...(next.teardown ? [next.teardown] : [])]) {
        const project = byName.get(dep);
        if (project && !chosen.has(project)) {
          chosen.add(project);
          queue.push(project);
        }
      }
    }
  }
  return projects.filter((p) => chosen.has(p));
}

/**
 * The top-level projects the run selects: the selected projects (`selectedProjects` without its closure) but those a
 * selected project depends on, or runs as its teardown, at any depth, which Playwright runs only when a project that
 * needs them holds a test. With `--no-deps`, Playwright runs no dependency and no teardown: every selected project is
 * top-level.
 */
export function topLevelProjects<T extends ProjectLike>(
  projects: T[],
  argv: string[] = process.argv,
  filtered?: ProjectLike[],
  ruledOut?: ReadonlySet<ProjectLike>,
): T[] {
  const selected = selectedProjects(projects, [...argv, '--no-deps'], filtered, ruledOut);
  if (argv.includes('--no-deps')) return selected;
  const byName = new Map(projects.map((p) => [p.name ?? '', p]));
  const needed = new Set<T>();
  const queue = [...selected];
  while (queue.length > 0) {
    const next = queue.shift()!;
    for (const dep of [...(next.dependencies ?? []), ...(next.teardown ? [next.teardown] : [])]) {
      const project = byName.get(dep);
      if (project && !needed.has(project)) {
        needed.add(project);
        queue.push(project);
      }
    }
  }
  return selected.filter((p) => !needed.has(p));
}

/** A project's base URL, when it is one the global setup's check probes. */
function probedUrl(project: ProjectLike): string | null {
  if (hasOwnWebServer(project)) return null;
  const url = project.use?.baseURL;
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}

/**
 * The projects the run selects that its file filters leave with no test file (`reader`). The reader is asked only of
 * a selected project with a base URL to check, or with `whole` one it brings in has. Those with a base URL no project
 * kept for certain checks already go first; one that shares a kept project's is asked after them, since a failure names
 * it and its remote browser adds a note, though it changes no check. One ruled out may leave a project it depends on
 * top-level, which is asked in turn. Once the reader gave up, the projects ruled out before the first of those that
 * change no check, none if there were none.
 */
export function ruledOutProjects<T extends ProjectLike>(
  projects: T[],
  argv: string[],
  filtered: ProjectLike[] | undefined,
  whole: boolean,
  reader: Pick<FileFilterReader, 'leavesEmpty' | 'gaveUp'>,
): Set<T> {
  const out = new Set<T>();
  const asked = new Set<T>();
  const roots = new Set(selectedProjects(projects, [...argv, '--no-deps'], filtered));
  const bringsIn = (project: T): T[] => (whole ? selectedProjects(projects, argv, [project]) : [project]);
  let beforeNaming: Set<T> | null = null;
  for (;;) {
    const chosen = whole
      ? selectedProjects(projects, argv, filtered, out)
      : topLevelProjects(projects, argv, filtered, out);
    const certain = new Set<string>();
    for (const project of chosen) {
      if (!roots.has(project) || !asked.has(project) || out.has(project)) continue;
      for (const brought of bringsIn(project)) {
        const url = probedUrl(brought);
        if (url) certain.add(url);
      }
    }
    const open = chosen.filter((project) => roots.has(project) && !asked.has(project));
    const urls = (project: T) => bringsIn(project).flatMap((brought) => probedUrl(brought) ?? []);
    let next = open.find((project) => urls(project).some((url) => !certain.has(url)));
    if (!next) {
      next = open.find((project) => urls(project).length > 0);
      if (next) beforeNaming ??= new Set(out);
    }
    if (!next) return out;
    asked.add(next);
    if (reader.leavesEmpty(next)) out.add(next);
    if (reader.gaveUp) return beforeNaming ?? new Set();
  }
}

function asProxy(value: unknown): Proxy | undefined {
  const proxy = value as Proxy | undefined;
  return proxy && typeof proxy === 'object' && typeof proxy.server === 'string' ? proxy : undefined;
}

/**
 * Whether Playwright's `exposeNetwork` rule sends a browser's request to `url`
 * back through the connection, to be opened from the runner's network. The
 * rule is Playwright's SOCKS proxy pattern: a comma-separated list of hosts,
 * each with an optional `:port`, where `*` matches every host, `<loopback>`
 * matches `localhost`, `*.localhost`, `127.0.0.1` and `[::1]`, an IP address
 * matches itself only, and a host name may hold `*` wildcards (a leading `.`
 * stands for `*.`) and never matches an IP address. A token Playwright cannot
 * read (one holding a line break) covers nothing.
 */
export function exposeNetworkCovers(rule: string | undefined, url: string): boolean {
  if (!rule) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  return rule.split(',').some((token) => {
    const match = token.match(/^(.*?)(?::(\d+))?$/);
    if (!match) return false;
    if (match[2] !== undefined && Number(match[2]) !== port) return false;
    const tokenHost = match[1]!;
    if (tokenHost === '<loopback>') {
      return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]';
    }
    if (tokenHost === '*') return true;
    if (net.isIP(tokenHost)) return host === tokenHost;
    if (net.isIP(host)) return false;
    return wildcard(tokenHost.startsWith('.') ? `*${tokenHost}` : tokenHost, '').test(host);
  });
}

/**
 * Whether a project's browser reaches `url` from another machine's network:
 * it connects to a remote browser, through `use.connectOptions` or, when the
 * project leaves that unset, `PW_TEST_CONNECT_WS_ENDPOINT`, and the
 * `exposeNetwork` rule that goes with that connection does not cover the URL.
 */
function reachedRemotely(use: ProjectLike['use'], url: string, env: NodeJS.ProcessEnv): boolean {
  if (use?.connectOptions === undefined) {
    return !!env.PW_TEST_CONNECT_WS_ENDPOINT && !exposeNetworkCovers(env.PW_TEST_CONNECT_EXPOSE_NETWORK, url);
  }
  const connect = use.connectOptions as { wsEndpoint?: unknown; exposeNetwork?: unknown } | null;
  if (!connect || typeof connect !== 'object' || typeof connect.wsEndpoint !== 'string') return false;
  return !exposeNetworkCovers(typeof connect.exposeNetwork === 'string' ? connect.exposeNetwork : undefined, url);
}

/**
 * The projects of a suite Playwright hands a reporter, once each: the projects the run runs, when it is the suite of
 * `preprocess`, which holds each project with a test after the filters and their dependencies and teardown projects.
 */
export function suiteProjects<T extends ProjectLike>(suite: { suites: Array<{ project(): T | undefined }> }): T[] {
  const projects: T[] = [];
  for (const child of suite.suites) {
    const project = child.project();
    if (project && !projects.includes(project)) projects.push(project);
  }
  return projects;
}

/**
 * The distinct base URLs of the top-level projects the run selects (`topLevelProjects`), or with `whole` of the
 * projects it selects with their dependencies and teardown projects (`selectedProjects`), each with the projects that
 * use it. `argv` is the runner's command line (`runnerArgv`). With `ran`, the projects the run runs
 * (`suiteProjects`), those are checked, in the config's order, and nothing is read off the command line. A project of
 * `ruledOut` (`ruledOutProjects`) is left out as the run selects them. Without `ran`, the global setup's stage, none is
 * checked while a project the run selects has a web server of its own (`hasOwnWebServer`): Playwright starts it after
 * the global setups, and it may serve any project's base URL.
 */
export function baseUrlTargets(
  config: BaseUrlConfig,
  argv: string[] = runnerArgv(config),
  env: NodeJS.ProcessEnv = process.env,
  ran?: ProjectLike[],
  whole = false,
  ruledOut?: ReadonlySet<ProjectLike>,
): BaseUrlTarget[] {
  const projects: ProjectLike[] = config.projects?.length ? config.projects : [{ name: '', use: config.use }];
  const filtered = config.projects?.length ? config.filteredProjects : undefined;
  const chosen = ran
    ? projects.filter((project) => ran.includes(project))
    : whole
      ? selectedProjects(projects, argv, filtered, ruledOut)
      : topLevelProjects(projects, argv, filtered, ruledOut);
  if (!ran && (whole ? chosen : selectedProjects(projects, argv, filtered, ruledOut)).some(hasOwnWebServer)) return [];
  const targets = new Map<string, BaseUrlTarget>();
  for (const project of chosen) {
    const url = project.use?.baseURL;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue;
    const remoteBrowser = reachedRemotely(project.use, url, env);
    const target = targets.get(url);
    if (target) {
      if (project.name) target.projects.push(project.name);
      target.remoteBrowser ||= remoteBrowser;
      continue;
    }
    targets.set(url, {
      url,
      projects: project.name ? [project.name] : [],
      ignoreHTTPSErrors: project.use?.ignoreHTTPSErrors === true,
      proxy: asProxy(project.use?.proxy),
      remoteBrowser,
    });
  }
  return [...targets.values()];
}

/** What one request to a base URL got: a status, or the error that stopped it. */
export type ProbeOutcome = { status: number } | { error: string };

/** Sends one request; the default goes through Playwright's request context. */
export type BaseUrlProbe = (target: BaseUrlTarget, timeoutMs: number) => Promise<ProbeOutcome>;

/** The first line of a Playwright request error, without its `apiRequestContext.get:` prefix. */
function requestError(error: unknown): string {
  const first = errorMessage(error).split('\n')[0]!.trim();
  return first.replace(/^apiRequestContext\.\w+:\s*/, '');
}

const playwrightProbe: BaseUrlProbe = async (target, timeoutMs) => {
  const { request } = await import('@playwright/test');
  const context = await request.newContext({ ignoreHTTPSErrors: target.ignoreHTTPSErrors, proxy: target.proxy });
  try {
    const response = await context.get(target.url, { timeout: timeoutMs, maxRedirects: 0, failOnStatusCode: false });
    return { status: response.status() };
  } catch (error) {
    return { error: requestError(error) };
  } finally {
    await context.dispose().catch(() => {});
  }
};

export interface BaseUrlCheckOptions {
  attempts?: number;
  timeoutMs?: number;
  delayMs?: number;
  probe?: BaseUrlProbe;
}

/** Why a base URL counts as down, or null when it answered. */
export async function checkBaseUrl(target: BaseUrlTarget, options: BaseUrlCheckOptions = {}): Promise<string | null> {
  const attempts = Math.max(1, options.attempts ?? BASE_URL_CHECK_ATTEMPTS);
  const timeoutMs = options.timeoutMs ?? BASE_URL_CHECK_TIMEOUT_MS;
  const delayMs = options.delayMs ?? BASE_URL_CHECK_DELAY_MS;
  const probe = options.probe ?? playwrightProbe;
  let reason = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const outcome = await probe(target, timeoutMs);
    if ('status' in outcome) {
      const gateway = GATEWAY_ANSWERS[outcome.status];
      if (!gateway) return null;
      reason = `${outcome.status} ${gateway}`;
    } else {
      reason = outcome.error;
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return `${reason} (${attempts} ${attempts === 1 ? 'attempt' : 'attempts'})`;
}

/**
 * For a base URL a remote browser reaches from its own network, the sentence
 * saying so; null for any other.
 */
export function remoteBrowserNote(target: BaseUrlTarget): string | null {
  if (!target.remoteBrowser) return null;
  const { host } = new URL(target.url);
  return `The check ran from this machine's network, but a project's remote browser reaches ${host} from its own, since its exposeNetwork rule does not cover that address.`;
}

/**
 * Check every base URL the run's projects use, all at once: those of `projects`
 * when given (`suiteProjects`), else those of the top-level projects the config
 * and the command line select, with `fileFilters` but those its file filters
 * leave with no test file (`ruledOutProjects`), with their dependency and
 * teardown projects too when `whole`; but the ones `skip` names, checked
 * already.
 * Throws an error naming each one that did not answer, so Playwright stops
 * before any test starts; resolves when there is nothing to check or every one
 * answered.
 */
export async function checkBaseUrls(
  config: BaseUrlConfig,
  options: BaseUrlCheckOptions & {
    argv?: string[];
    env?: NodeJS.ProcessEnv;
    projects?: ProjectLike[];
    skip?: readonly string[];
    whole?: boolean;
    /** Rule out the projects the file filters leave with no test file: no setup runs after this check to add one. */
    fileFilters?: boolean;
  } = {},
): Promise<BaseUrlTarget[]> {
  const argv = options.argv ?? runnerArgv(config);
  const env = options.env ?? process.env;
  const reader =
    options.fileFilters && !options.projects && config.projects?.length ? fileFilterReader(argv, { env }) : null;
  const ruledOut = reader
    ? ruledOutProjects(config.projects!, argv, config.filteredProjects, options.whole === true, reader)
    : undefined;
  const targets = baseUrlTargets(config, argv, env, options.projects, options.whole, ruledOut).filter(
    (target) => !options.skip?.includes(target.url),
  );
  const reasons = await Promise.all(targets.map((target) => checkBaseUrl(target, options)));
  const down = targets.flatMap((target, i) => (reasons[i] ? [{ target, reason: reasons[i]! }] : []));
  if (down.length === 0) return targets;
  const lines = down.map(({ target, reason }) => {
    const used = target.projects.length > 0 ? ` (${target.projects.join(', ')})` : '';
    const note = remoteBrowserNote(target);
    return `  ${target.url}${used}: ${reason}${note ? `\n    ${note}` : ''}`;
  });
  const message = [
    `[Piwi Dashboard] The app under test did not answer, so no test ran:`,
    ...lines,
    `Bring the environment back and run again, or set checkBaseUrl: false (PIWI_CHECK_BASE_URL=false) to run the tests anyway.`,
  ].join('\n');
  const error = new Error(message);
  // Playwright prints the stack of a failed global setup; the message says everything.
  error.stack = message;
  throw error;
}

/** Say each base URL that answered: a line of the run's output for one a remote browser reaches from its own network. */
export function sayAnswered(checked: BaseUrlTarget[], logger: Logger): void {
  for (const target of checked) {
    const note = remoteBrowserNote(target);
    if (note) {
      logger.info(
        `Base URL answered: ${target.url}. ${note} A navigation failure from that browser can mean its machine cannot reach the app, not that the app is down.`,
      );
    } else {
      logger.debug(`Base URL answered: ${target.url}`);
    }
  }
}

/** The first Playwright that calls a reporter's `preprocess`. */
const PREPROCESS_SINCE = '1.62';

/**
 * Whether a Piwi reporter entry's options turn the check on, as the reporter reads them: the option, else
 * `PIWI_CHECK_BASE_URL`.
 */
export function checkBaseUrlOn(raw: { checkBaseUrl?: unknown }, env: NodeJS.ProcessEnv = process.env): boolean {
  if (raw.checkBaseUrl !== undefined) return raw.checkBaseUrl === true;
  return readBool(env[PIWI_ENV_KEYS.checkBaseUrl]) === true;
}

/**
 * Whether a Piwi reporter's `preprocess` checks the dependency and teardown projects of the run: one of the run's Piwi
 * reporter entries turns the check on (`entries`, each entry's own options), Playwright builds the config's reporters
 * (never in its test MCP server) and calls `preprocess` (Playwright 1.62 and later, read off `config.version`, the one
 * sign a global setup has). Otherwise the global setup checks them itself.
 */
export function reporterChecksDependencies(
  config: BaseUrlConfig & { version?: string },
  entries: Array<{ checkBaseUrl?: unknown }>,
  argv: string[] = runnerArgv(config),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    entries.some((entry) => checkBaseUrlOn(entry, env)) &&
    !isTestMcpServer(argv) &&
    playwrightVersionAtLeast(config.version, PREPROCESS_SINCE)
  );
}

/** The global setup and the reporter are two bundles in one process: what the global setup checked waits here. */
const PENDING = Symbol.for('piwi.baseUrlCheck.pending');
/** The base URLs each run checked, by its suite. */
const RUNS = Symbol.for('piwi.baseUrlCheck.runs');

type Store = Record<symbol, unknown>;

/** Keep the base URLs Piwi's global setup found answering, for the next run's `preprocess` (`checkedInRun`). */
export function recordTopLevelCheck(checked: readonly string[]): void {
  (globalThis as Store)[PENDING] = [...checked];
}

/**
 * The base URLs checked in the run whose suite `preprocess` was handed, which every Piwi reporter entry of the run
 * shares and adds to, so each is probed once a run. The run's first `preprocess` takes what the global setup recorded
 * and clears it: a later run of a long-lived runner (watch mode, a test server) starts from none.
 */
export function checkedInRun(suite: object): Set<string> {
  const store = globalThis as Store;
  const runs = (store[RUNS] ??= new WeakMap<object, Set<string>>()) as WeakMap<object, Set<string>>;
  let checked = runs.get(suite);
  if (!checked) {
    const pending = store[PENDING];
    delete store[PENDING];
    checked = new Set(Array.isArray(pending) ? (pending as string[]) : []);
    runs.set(suite, checked);
  }
  return checked;
}

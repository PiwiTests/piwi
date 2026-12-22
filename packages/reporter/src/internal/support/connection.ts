/**
 * The dashboard a command talks to, from its flags, the environment, the
 * workspace `.env` files, then the desktop app's discovery file, in that order
 * (`resolvePiwiConnection` in `@piwitests/core/dotenv` keeps each key with the
 * URL it came with). `PIWI_DESKTOP_APP` places the desktop app with the
 * reporter's three modes: `off` never adopts it (the file is still read for its
 * token when a key is set, so a key equal to it is held to the proof), `prefer`
 * puts it before the environment and the `.env` outside CI (a `--server-url`
 * flag still wins), and
 * `fallback`, the default, uses it only when no flag, variable or `.env` names
 * a URL or an API key. The `desktopApp` option of the Playwright config is not
 * read: the mode comes from `PIWI_DESKTOP_APP` alone.
 */
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolvePiwiConnection, type PiwiConnection } from '@piwitests/core/dotenv';
import { proveDesktopServer, shareInFlight, type DesktopProof } from '@piwitests/core/desktop-proof';
import { WIRE_HEADER } from '@piwitests/core/wire-version';
import { PIWI_COMMAND_CONNECTION_ENV, type CommandConnection } from '../config/command-connection.js';
import { defaultDesktopConfigPath, readDesktopConfig, readDesktopToken } from '../config/desktop.js';
import { readDotEnv } from '../config/dotenv.js';
import { PIWI_DESKTOP_CONFIG_ENV, PIWI_ENV_KEYS, desktopAppMode } from '../config/env.js';
import { DesktopNotProvenError } from '../transport/http-client.js';
import { isLoopbackHost } from '../transport/loopback.js';
import { wireHeaders, wireWarningFor } from '../transport/wire-check.js';
import { detectCi } from './ci.js';
import { findPlaywrightConfig } from './playwright-config-file.js';

/**
 * The directory of the nearest Playwright config at or above `from`, looking
 * no higher than `root` when it is given; null when there is none.
 */
export function findPlaywrightRoot(from: string, root?: string | null): string | null {
  const top = root ? path.resolve(root) : null;
  let dir = path.resolve(from);
  for (;;) {
    if (findPlaywrightConfig(dir)) return dir;
    const parent = path.dirname(dir);
    if (dir === top || parent === dir) return null;
    dir = parent;
  }
}

/** The root of the git repository holding `cwd`; null outside one. */
export function gitRoot(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out ? path.resolve(out) : null;
  } catch {
    return null;
  }
}

/**
 * The folders whose `.env` a command run from `cwd` reads, first first: the
 * nearest Playwright config's folder within the repository, `cwd`, then the
 * repository root.
 */
export function connectionFolders(cwd: string): string[] {
  const root = gitRoot(cwd);
  const dirs = [findPlaywrightRoot(cwd, root) ?? cwd, cwd, root];
  return [...new Set(dirs.filter((dir): dir is string => dir !== null).map((dir) => path.resolve(dir)))];
}

/** The project variable of a source, alone. */
function projectOf(source: Record<string, string | undefined>): Record<string, string> {
  const project = source[PIWI_ENV_KEYS.projectName];
  return project ? { [PIWI_ENV_KEYS.projectName]: project } : {};
}

/**
 * The connection variables of the `.env` files of `dirs`: the URL and the key
 * of the first file that names a URL, as a pair, so a file's key never goes
 * with another file's URL, and the project of the first file that sets one.
 * An empty value counts as unset.
 */
function readDotEnvConnection(dirs: string[]): { vars: Record<string, string>; anyKey: boolean } {
  const files = dirs.map((dir) => readDotEnv(path.join(dir, '.env')));
  const withUrl = files.find((file) => file[PIWI_ENV_KEYS.serverUrl]);
  const vars: Record<string, string> = {};
  if (withUrl) {
    vars[PIWI_ENV_KEYS.serverUrl] = withUrl[PIWI_ENV_KEYS.serverUrl]!;
    if (withUrl[PIWI_ENV_KEYS.apiKey]) vars[PIWI_ENV_KEYS.apiKey] = withUrl[PIWI_ENV_KEYS.apiKey]!;
  }
  const project = files.find((file) => file[PIWI_ENV_KEYS.projectName])?.[PIWI_ENV_KEYS.projectName];
  if (project) vars[PIWI_ENV_KEYS.projectName] = project;
  return { vars, anyKey: files.some((file) => file[PIWI_ENV_KEYS.apiKey]) };
}

/**
 * The connection of a command. `dirs` are the folders whose `.env` it reads,
 * first first (see `readDotEnvConnection`). When an `--api-key` flag is given
 * and the URL comes from a `.env` or the desktop app, the key is not sent and
 * one line on stderr, prefixed with `command`, says so.
 */
export function resolveCliConnection(
  flags: { serverUrl?: string; apiKey?: string; project?: string },
  env: NodeJS.ProcessEnv,
  dirs: string[],
  command = 'piwi',
): PiwiConnection | null {
  const { vars: dotEnv, anyKey } = readDotEnvConnection(dirs);
  const mode = desktopAppMode(undefined, env[PIWI_ENV_KEYS.desktopApp]);
  const preferLocally = mode === 'prefer' && !flags.serverUrl && !detectCi(env);
  const urlSet = Boolean(flags.serverUrl || env[PIWI_ENV_KEYS.serverUrl] || dotEnv[PIWI_ENV_KEYS.serverUrl]);
  const keySet = Boolean(flags.apiKey || env[PIWI_ENV_KEYS.apiKey] || anyKey);
  const readDesktop = mode !== 'off' && (preferLocally || urlSet || !keySet);
  const discoveryPath = env[PIWI_DESKTOP_CONFIG_ENV] || defaultDesktopConfigPath();
  const desktop = readDesktop ? readDesktopConfig(discoveryPath) : null;
  // A key equal to the file's token is the app's even when the app that wrote it is gone.
  const desktopToken = keySet ? readDesktopToken(discoveryPath) : (desktop?.token ?? null);
  const preferDesktop = desktop !== null && preferLocally;
  const connection = resolvePiwiConnection(
    preferDesktop
      ? { flags, env: projectOf(env), dotEnv: projectOf(dotEnv), desktop, desktopToken }
      : { flags, env, dotEnv, desktop, desktopToken },
  );
  if (connection && flags.apiKey && connection.apiKey !== flags.apiKey) {
    const from = !preferDesktop && dotEnv[PIWI_ENV_KEYS.serverUrl] ? 'a .env file' : 'the desktop app';
    console.error(
      `${command}: --api-key is not sent to ${connection.serverUrl}, which comes from ${from}: a key goes only to the URL given with it. Pass --server-url to name the instance the key is for.`,
    );
  }
  if (connection?.desktop && connection.apiKey) desktopKeys.add(keyAt(connection.serverUrl, connection.apiKey));
  return connection;
}

/**
 * What a run a command starts takes from the command's own flags, so it reports to the dashboard and the project the
 * command names: the URL with the key that goes with it, or none, and a project named by its name. The reporter reads
 * it from `PIWI_COMMAND_CONNECTION_ENV`, and a config that looks at the plain variables finds the same there. Nothing
 * the flags do not name is set: the reporter reads it where the command did.
 */
export function flagsEnv(
  flags: { serverUrl?: string; apiKey?: string; project?: string },
  connection: Pick<PiwiConnection, 'serverUrl' | 'apiKey'>,
): NodeJS.ProcessEnv {
  const named: CommandConnection = {};
  if (flags.serverUrl || (flags.apiKey && flags.apiKey === connection.apiKey)) {
    named.serverUrl = connection.serverUrl;
    named.apiKey = connection.apiKey;
  }
  if (flags.project && !/^\d+$/.test(flags.project)) named.project = flags.project;
  if (Object.keys(named).length === 0) return {};
  return {
    [PIWI_COMMAND_CONNECTION_ENV]: JSON.stringify(named),
    ...(named.serverUrl
      ? {
          [PIWI_ENV_KEYS.serverUrl]: named.serverUrl,
          [PIWI_ENV_KEYS.apiKey]: named.apiKey ?? undefined,
          [PIWI_ENV_KEYS.username]: undefined,
          [PIWI_ENV_KEYS.password]: undefined,
        }
      : {}),
    ...(named.project ? { [PIWI_ENV_KEYS.projectName]: named.project } : {}),
  };
}

/** The desktop app's keys the commands resolved, each with the server it belongs to. */
const desktopKeys = new Set<string>();
const proofsInFlight = shareInFlight<DesktopProof>();

function keyAt(serverUrl: string, key: string): string {
  try {
    return `${new URL(serverUrl).origin}\n${key}`;
  } catch {
    return `${serverUrl}\n${key}`;
  }
}

/** A request's headers, in the form they were given, with the wire version the commands speak added. */
function withWireHeader(headers: RequestInit['headers']): NonNullable<RequestInit['headers']> {
  if (headers instanceof Headers) {
    const added = new Headers(headers);
    for (const [name, value] of Object.entries(wireHeaders())) if (!added.has(name)) added.set(name, value);
    return added;
  }
  if (Array.isArray(headers)) return [...Object.entries(wireHeaders()), ...headers];
  return { ...wireHeaders(), ...headers };
}

/** The redirects a request that carries a key follows before it fails. */
const MAX_REDIRECTS = 5;
/** The statuses `fetch` follows as redirects. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** The origins already warned of: a key sent in plain text, or held back from a redirect. */
const warnedOrigins = new Set<string>();

function warnOnce(key: string, line: string): void {
  if (warnedOrigins.has(key)) return;
  warnedOrigins.add(key);
  console.error(`piwi: ${line}`);
}

/** Whether a key may follow a redirect from `from` to `to`: the same origin, or the same host moved to https. */
function keyFollows(from: URL, to: URL): boolean {
  if (from.origin === to.origin) return true;
  return (
    from.protocol === 'http:' &&
    to.protocol === 'https:' &&
    from.hostname === to.hostname &&
    (from.port === '' || from.port === '80') &&
    to.port === ''
  );
}

/**
 * `fetch` that follows a redirect itself, its key headers (`X-API-Key`, `Authorization`) dropped on a redirect
 * {@link keyFollows} refuses. As `fetch` does, it follows 301, 302, 303, 307 and 308 to an http or https URL only,
 * and makes a 301 or 302 of a POST, or a 303, a GET without a body.
 */
async function fetchKeepingKey(
  input: string | URL,
  init: RequestInit,
): Promise<{ response: Response; redirected: boolean }> {
  let target: string | URL = input;
  let url = new URL(input);
  let request: RequestInit = { ...init, redirect: 'manual' };
  for (let hop = 0; ; hop++) {
    const response = await fetch(target, request);
    const location = response.headers.get('location');
    if (!REDIRECT_STATUSES.has(response.status) || !location) return { response, redirected: hop > 0 };
    await response.body?.cancel().catch(() => undefined);
    if (hop === MAX_REDIRECTS) throw new TypeError(`${String(input)} redirected more than ${MAX_REDIRECTS} times`);
    const next = new URL(location, url);
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new TypeError(`${url.origin} redirected to a ${next.protocol} URL, which is not followed`);
    }
    const headers = new Headers(request.headers);
    if (!keyFollows(url, next) && (headers.has('x-api-key') || headers.has('authorization'))) {
      headers.delete('x-api-key');
      headers.delete('authorization');
      warnOnce(
        `redirect ${url.origin} ${next.origin}`,
        `${url.origin} redirected to ${next.origin}: the API key is not sent there. Point the dashboard URL at ${next.origin} if it is your dashboard.`,
      );
    }
    const method = (request.method ?? 'GET').toUpperCase();
    const toGet =
      response.status === 303
        ? method !== 'GET' && method !== 'HEAD'
        : [301, 302].includes(response.status) && method === 'POST';
    if (toGet) {
      headers.delete('content-type');
      headers.delete('content-length');
      request = { ...request, method: 'GET', body: undefined };
    }
    request = { ...request, headers };
    url = next;
    target = next.href;
  }
}

/**
 * `fetch` for the commands. A request that carries the desktop app's key, in `X-API-Key` or as a bearer token, goes
 * out only after the server behind the URL proved it holds that key, a proof of its own for each request; otherwise it
 * throws and nothing is sent, and a redirect is not followed. Any other key follows a redirect only to the same origin
 * (or the same host on https), and is told on stderr, once per dashboard, when it goes in plain `http:` to another
 * machine. Each request names the wire version the commands speak, and a gap with the dashboard is told on stderr,
 * once per dashboard.
 */
export async function cliFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  const keys = [headers.get('x-api-key'), /^Bearer\s+(.+)$/i.exec(headers.get('authorization') ?? '')?.[1]];
  const sentKeys = new Set(keys.filter((value): value is string => !!value));
  let carriesDesktopKey = false;
  for (const key of sentKeys) {
    const target = keyAt(String(input), key);
    if (!desktopKeys.has(target)) continue;
    carriesDesktopKey = true;
    const serverUrl = new URL(input).origin;
    const proof = await proofsInFlight(target, () => proveDesktopServer(serverUrl, key));
    if (proof !== 'proven') throw new DesktopNotProvenError(serverUrl, proof);
  }
  const url = new URL(input);
  if (sentKeys.size > 0 && url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    warnOnce(
      `plain ${url.origin}`,
      `${url.origin} uses plaintext http:// — the API key goes unencrypted. Use https:// for any non-local dashboard.`,
    );
  }
  const request = { ...init, headers: withWireHeader(init?.headers) };
  const { response, redirected } = carriesDesktopKey
    ? { response: await fetch(input, { ...request, redirect: 'error' }), redirected: false }
    : sentKeys.size > 0
      ? await fetchKeepingKey(input, request)
      : { response: await fetch(input, request), redirected: false };
  const wireWarning = wireWarningFor(
    String(input),
    response.status,
    response.headers.get(WIRE_HEADER),
    redirected || response.redirected,
  );
  if (wireWarning) console.error(`piwi: ${wireWarning}`);
  return response;
}

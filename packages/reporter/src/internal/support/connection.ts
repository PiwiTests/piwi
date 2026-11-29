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
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolvePiwiConnection, type PiwiConnection } from '@piwitests/core/dotenv';
import { proveDesktopServer, shareInFlight, type DesktopProof } from '@piwitests/core/desktop-proof';
import { refusalOf } from '@piwitests/core/refusal';
import { WIRE_HEADER } from '@piwitests/core/wire-version';
import { defaultDesktopConfigPath, readDesktopConfig, readDesktopToken } from '../config/desktop.js';
import { readDotEnv } from '../config/dotenv.js';
import { PIWI_DESKTOP_CONFIG_ENV, PIWI_ENV_KEYS, desktopAppMode } from '../config/env.js';
import { DesktopNotProvenError } from '../transport/http-client.js';
import { wireHeaders, wireWarningFor } from '../transport/wire-check.js';
import { detectCi } from './ci.js';

const CONFIG_NAMES = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs'];

/**
 * The directory of the nearest Playwright config at or above `from`, looking
 * no higher than `root` when it is given; null when there is none.
 */
export function findPlaywrightRoot(from: string, root?: string | null): string | null {
  const top = root ? path.resolve(root) : null;
  let dir = path.resolve(from);
  for (;;) {
    if (CONFIG_NAMES.some((name) => fs.existsSync(path.join(dir, name)))) return dir;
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

/**
 * What a refusal says, for a command's line: the `message` of a JSON body (the dashboard's own sentence, that it is
 * read-only or past its storage quota), else the first line of a plain text body, else null (no body, or a page such
 * as a proxy's error page).
 */
export async function refusalText(response: Response): Promise<string | null> {
  const text = (await response.text().catch(() => '')).trim();
  const message = refusalOf(text).message;
  if (message) return message.slice(0, 400);
  if (!text || text.startsWith('<')) return null;
  return text.split(/\r?\n/, 1)[0]!.slice(0, 400);
}

/** `line`, then what the answer's refusal says, when it says something: a command's error for a failed answer. */
export async function failedAnswerText(line: string, response: Response): Promise<string> {
  const said = await refusalText(response);
  return said ? `${line}: ${said}` : line;
}

/**
 * `fetch` for the commands. A request that carries the desktop app's key, in `X-API-Key` or as a bearer token, goes
 * out only after the server behind the URL proved it holds that key, a proof of its own for each request; otherwise it
 * throws and nothing is sent, and a redirect is not followed. Any other request is `fetch`. Each request names the wire
 * version the commands speak, and a gap with the dashboard is told on stderr, once per dashboard.
 */
export async function cliFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  const keys = [headers.get('x-api-key'), /^Bearer\s+(.+)$/i.exec(headers.get('authorization') ?? '')?.[1]];
  let carriesDesktopKey = false;
  for (const key of new Set(keys.filter((value): value is string => !!value))) {
    const target = keyAt(String(input), key);
    if (!desktopKeys.has(target)) continue;
    carriesDesktopKey = true;
    const serverUrl = new URL(input).origin;
    const proof = await proofsInFlight(target, () => proveDesktopServer(serverUrl, key));
    if (proof !== 'proven') throw new DesktopNotProvenError(serverUrl, proof);
  }
  const response = await fetch(input, {
    ...init,
    headers: withWireHeader(init?.headers),
    ...(carriesDesktopKey ? { redirect: 'error' as const } : {}),
  });
  const wireWarning = wireWarningFor(
    String(input),
    response.status,
    response.headers.get(WIRE_HEADER),
    response.redirected,
  );
  if (wireWarning) console.error(`piwi: ${wireWarning}`);
  return response;
}

/**
 * The Runs window the language server's hub serves on its own port (`RunHub`'s `serve`), for the editors and Piwi
 * Picker to host: the page's files under `RUNS_WINDOW_PATH` (the `runs-window/` folder beside the service's bundle,
 * built from `apps/runs-window`), and the window's stream and commands (`DESKTOP_RUN_EVENTS_PATH`,
 * `DESKTOP_RUN_COMMANDS_PATH`), the same routes a desktop shell's host serves (`./shell-runs-http.ts`). The hub's own
 * checks come first: `127.0.0.1` alone, a `Host` naming this machine at the hub's port or one the client forwards.
 * The page's files are the same for everyone and hold no secret. The stream and the commands need the hub's token as
 * `Authorization: Bearer`, compared in constant time, from the page's own origin or none, a header a page of another
 * origin cannot send here without a preflight this server never answers. The page's address carries a pass in its
 * fragment (`runsWindowUrl`), never the token: the page trades it once, within `RUNS_PAGE_PASS_MS`, for the token
 * (`RUNS_WINDOW_PASS_PATH`), so the address a browser keeps in its history opens nothing.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as path from 'node:path';
import { headersOf } from './host-guard';
import type { RunWindows } from './hub-windows';
import { RUNS_PAGE_PASS, RUNS_PAGE_PASS_MS } from '@piwitests/core/run-hub';
import { sameToken } from './recorder/handoff';
import { readJsonBody } from './run-target-http';
import { pathnameOf } from './run-target-routes';
import { DESKTOP_RUN_COMMANDS_PATH, DESKTOP_RUN_EVENTS_PATH } from './shell-run-events';
import { serveRunEvents } from './shell-runs-http';
import { answerRunCommand } from './shell-runs-routes';

/** Where the hub serves the Runs window's page. */
export const RUNS_WINDOW_PATH = '/runs/';

/** Where the page trades its pass for the hub's token. */
export const RUNS_WINDOW_PASS_PATH = '/api/runs-window/pass';

/** The most passes given and not yet traded: the oldest goes past it. */
const MAX_PASSES = 16;

/** The passes to the page given and not yet traded, each for `RUNS_PAGE_PASS_MS` at most and once. */
export class RunsWindowPasses {
  private given: Array<{ pass: string; until: number }> = [];

  constructor(private readonly now: () => number = Date.now) {}

  /** A new pass. */
  give(): string {
    this.forgetOld();
    const pass = randomBytes(24).toString('base64url');
    this.given.push({ pass, until: this.now() + RUNS_PAGE_PASS_MS });
    this.given.splice(0, Math.max(0, this.given.length - MAX_PASSES));
    return pass;
  }

  /** Whether `pass` was given, not traded yet and still holds; it holds no more. */
  take(pass: string): boolean {
    this.forgetOld();
    const at = this.given.findIndex((given) => sameToken(given.pass, pass));
    if (at < 0) return false;
    this.given.splice(at, 1);
    return true;
  }

  private forgetOld(): void {
    const now = this.now();
    this.given = this.given.filter((given) => given.until > now);
  }
}

/** The folder of the page's files, beside the service's bundle. */
export const RUNS_WINDOW_FOLDER = 'runs-window';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

export interface RunsWindowHost {
  /** The hub's token, which the stream and the commands need. */
  token: string;
  /** The passes to the page, each traded once for the token. */
  passes: RunsWindowPasses;
  /** The window streams of the hub. */
  windows: RunWindows;
  /** The folder of the page's files; null when the service was built without them. */
  root: string | null;
}

/**
 * The address of the Runs window of the hub at `port`, a pass to it in the fragment (`RunsWindowPasses`); `ref` names
 * a run to show first. `origin` is where the person's browser reaches the hub: `http://127.0.0.1:<port>`, or the
 * address a forwarded port gives it.
 */
export function runsWindowUrl(origin: string, pass: string, ref?: string | null): string {
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  return `${origin.replace(/\/$/, '')}${RUNS_WINDOW_PATH}${query}#pass=${encodeURIComponent(pass)}`;
}

/** The folder of the page's files beside `distDir`, when it holds the page; null otherwise. */
export function runsWindowRoot(distDir: string): string | null {
  const root = path.join(distDir, RUNS_WINDOW_FOLDER);
  return fs.existsSync(path.join(root, 'index.html')) ? root : null;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** Whether a request comes from the page's own origin, or names none: a process of this machine. */
function ownOrigin(headers: Record<string, string | undefined>): boolean {
  const origin = headers.origin;
  return origin === undefined || origin === `http://${headers.host}`;
}

/** Whether a request presents the hub's token as `Authorization: Bearer`. */
function presentsHubToken(headers: Record<string, string | undefined>, token: string): boolean {
  const presented = headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  return !!presented && sameToken(presented, token);
}

/** The file of the page a path names under `root`, or null for one outside it or missing. */
export function runsWindowFile(root: string, pathname: string): string | null {
  const rest = pathname.slice(RUNS_WINDOW_PATH.length);
  let name: string;
  try {
    name = decodeURIComponent(rest);
  } catch {
    return null;
  }
  if (name.includes('\0')) return null;
  const file = path.resolve(root, name || 'index.html');
  if (file !== root && !file.startsWith(`${root}${path.sep}`)) return null;
  try {
    if (fs.statSync(file).isFile()) return file;
  } catch {
    // Missing.
  }
  // A path of the page itself (no extension) is the page; a missing file, or a route of an API, is not found.
  return path.extname(name) || /^(api|_nuxt)(\/|$)/.test(name) ? null : path.join(root, 'index.html');
}

function serveFile(req: IncomingMessage, res: ServerResponse, root: string | null, pathname: string): void {
  req.resume();
  const file = root ? runsWindowFile(root, pathname) : null;
  if (!file) {
    send(res, 404, { message: root ? 'Not found' : 'This build of the service has no Runs window' });
    return;
  }
  const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    // The page changes with the service; its hashed scripts never do.
    'Cache-Control': file.includes(`${path.sep}_nuxt${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(file)
    .on('error', () => res.destroy())
    .pipe(res);
}

/**
 * Answers a request of the Runs window on the hub's port: its page, its stream or its commands; false, having written
 * nothing, for any other. `forwarded`: it came through a port the client forwards.
 */
export async function serveRunsWindow(
  req: IncomingMessage,
  res: ServerResponse,
  forwarded: boolean,
  host: RunsWindowHost,
): Promise<boolean> {
  const method = req.method ?? 'GET';
  const raw = (req.url ?? '/').split('?')[0]!;
  if ((method === 'GET' || method === 'HEAD') && raw === RUNS_WINDOW_PATH.slice(0, -1)) {
    req.resume();
    const query = (req.url ?? '').slice(raw.length);
    res.writeHead(308, { Location: `${RUNS_WINDOW_PATH}${query}`, 'Content-Length': '0' });
    res.end();
    return true;
  }
  if ((method === 'GET' || method === 'HEAD') && raw.startsWith(RUNS_WINDOW_PATH)) {
    serveFile(req, res, host.root, raw);
    return true;
  }
  const pathname = pathnameOf(raw);
  const events = method === 'GET' && pathname === DESKTOP_RUN_EVENTS_PATH;
  const commands = method === 'POST' && pathname === DESKTOP_RUN_COMMANDS_PATH;
  const pass = method === 'POST' && pathname === RUNS_WINDOW_PASS_PATH;
  if (!events && !commands && !pass) return false;
  const headers = headersOf(req.headers);
  if (!ownOrigin(headers)) {
    req.resume();
    send(res, 403, { message: 'The Runs window’s own page alone reads its runs' });
    return true;
  }
  if (pass) {
    const body = await readJsonBody(req, 1024);
    const given = body && typeof body === 'object' ? (body as { pass?: unknown }).pass : undefined;
    if (typeof given === 'string' && RUNS_PAGE_PASS.test(given) && host.passes.take(given)) {
      send(res, 200, { token: host.token });
    } else {
      if (body === false) req.resume();
      send(res, 401, { message: 'This pass was used or is too old: open the Runs window again.' });
    }
    return true;
  }
  if (!presentsHubToken(headers, host.token)) {
    req.resume();
    send(res, 401, { message: 'The hub’s token is required' });
    return true;
  }
  if (events) {
    await serveRunEvents(req, res, host.windows, forwarded);
    return true;
  }
  const body = await readJsonBody(req);
  if (body === false) {
    req.resume();
    send(res, 413, { message: 'The body is too large' });
    return true;
  }
  const answer = await answerRunCommand(host.windows, body);
  send(res, answer.status, answer.body);
  return true;
}

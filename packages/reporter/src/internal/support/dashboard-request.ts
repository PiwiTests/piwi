/**
 * The commands' requests to a dashboard: `cliFetch` (the desktop app's proof, the redirects, the wire version) with a
 * time limit, a second and a third try at an answer that did not come, and an error that says what happened: which
 * dashboard did not answer and why, or what it answered.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { refusalOf } from '@piwitests/core/refusal';
import { cliFetch } from './connection.js';
import { DesktopNotProvenError, serverUrlProblem } from '../transport/http-client.js';
import { isLoopbackHost } from '../transport/loopback.js';

/** The dashboard a request goes to, and the key it carries. */
export interface Dashboard {
  serverUrl: string;
  apiKey?: string | null;
}

export interface DashboardRequest {
  method?: 'GET' | 'POST';
  /** Sent as JSON. */
  body?: unknown;
  headers?: Record<string, string>;
  /** How long one try may take, its body read included. */
  timeoutMs?: number;
}

/** How long one try of a request may take. */
const REQUEST_TIMEOUT_MS = 60_000;
/** The waits before the second and the third try. */
const RETRY_DELAYS_MS = [1_000, 3_000];
/** The longest wait a `Retry-After` header gets. */
const MAX_RETRY_AFTER_MS = 30_000;
/** The answers of a proxy with no dashboard behind it, of one starting, and of a rate limit. */
const RETRIED_STATUSES = new Set([429, 502, 503, 504]);
/** The network errors a later try may not meet. */
const RETRIED_CODES = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/** A request the dashboard refused, or did not answer. The message is the line to show. */
export class DashboardError extends Error {
  constructor(
    message: string,
    /** The status it answered with; null when no answer came. */
    readonly status: number | null,
    /** The code its answer names (`errorCode`); null when it names none. */
    readonly errorCode: string | null = null,
    /** How long to wait before another try; null when another would come to the same. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'DashboardError';
  }

  /** Whether the dashboard could not answer, as opposed to refusing what it was asked. */
  get unavailable(): boolean {
    return this.status === null || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

/** Whether `error` says the dashboard could not answer: a command may then do without it. */
export function isUnavailable(error: unknown): boolean {
  return error instanceof DashboardError && error.unavailable;
}

/** The network error behind a failed `fetch`: its message and code. */
function networkCause(error: unknown): { message: string; code: string | null } | null {
  let cause = (error as { cause?: unknown }).cause;
  // Every address of a host refused: the first says it as well as the others.
  if (cause instanceof AggregateError && cause.errors.length > 0) cause = cause.errors[0];
  if (!cause || typeof cause !== 'object') return null;
  const { message, code } = cause as { message?: unknown; code?: unknown };
  const text = typeof message === 'string' && message ? message : typeof code === 'string' ? code : null;
  return text === null ? null : { message: text, code: typeof code === 'string' ? code : null };
}

/** What to add to an unreachable dashboard's error when the environment names a proxy Node does not use. */
function proxyNote(env: NodeJS.ProcessEnv): string {
  const proxy = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].find((name) => env[name]?.trim());
  if (!proxy || env.NODE_USE_ENV_PROXY === '1') return '';
  return ` (${proxy} is set: Node goes through it only with NODE_USE_ENV_PROXY=1)`;
}

/** The error of a try that got no answer. */
function noAnswer(error: unknown, serverUrl: string, timeoutMs: number): DashboardError {
  const { name, message } = error as Error;
  if (name === 'TimeoutError') {
    return new DashboardError(`${serverUrl} did not answer within ${Math.round(timeoutMs / 1000)} s`, null);
  }
  if (error instanceof DesktopNotProvenError) return new DashboardError(message, null);
  const cause = networkCause(error);
  if (!cause) return new DashboardError(`could not reach ${serverUrl}: ${message}`, null);
  const { hostname } = new URL(serverUrl);
  // Nothing listens on a port of this machine that refuses: another try would come to the same.
  const settled = cause.code === 'ECONNREFUSED' && isLoopbackHost(hostname);
  return new DashboardError(
    `could not reach ${serverUrl}: ${cause.message}${isLoopbackHost(hostname) ? '' : proxyNote(process.env)}`,
    null,
    null,
    !settled && cause.code !== null && RETRIED_CODES.has(cause.code) ? 0 : null,
  );
}

/** The most characters of an answer's own words an error shows. */
const MAX_SAID = 400;

/**
 * The error of an answer that is not a success, with what it says: the `message` of a JSON body (the dashboard's own
 * sentence, that it is read-only or past its storage quota), else the first line of a plain text body, and nothing of a
 * page, such as a proxy's. A 401 also says what to do about the key the request carried or did not (`apiKey`).
 */
export async function refusedAnswer(response: Response, apiKey?: string | null): Promise<DashboardError> {
  const text = (await response.text().catch(() => '')).trim();
  const refusal = refusalOf(text);
  const said = refusal.message ?? (text.startsWith('<') ? '' : text.split(/\r?\n/, 1)[0]!);
  const seconds = Number(response.headers.get('retry-after'));
  const wait = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : 0;
  const advice = apiKey ? ' (check the API key)' : ' (pass --api-key or set PIWI_API_KEY)';
  return new DashboardError(
    `the dashboard answered ${response.status}${said ? `: ${said.slice(0, MAX_SAID)}` : ''}${response.status === 401 ? advice : ''}`,
    response.status,
    refusal.code ?? null,
    RETRIED_STATUSES.has(response.status) ? wait : null,
  );
}

async function send<T>(
  dashboard: Dashboard,
  path: string,
  request: DashboardRequest,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const timeoutMs = request.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const headers: Record<string, string> = { ...request.headers };
  if (request.body !== undefined) headers['Content-Type'] = 'application/json';
  if (dashboard.apiKey) headers['X-API-Key'] = dashboard.apiKey;
  try {
    const response = await cliFetch(`${dashboard.serverUrl}${path}`, {
      method: request.method ?? (request.body === undefined ? 'GET' : 'POST'),
      headers,
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw await refusedAnswer(response, dashboard.apiKey);
    return await read(response);
  } catch (error) {
    throw error instanceof DashboardError ? error : noAnswer(error, dashboard.serverUrl, timeoutMs);
  }
}

/**
 * Send a request and read its answer. Throws a {@link DashboardError} for an answer that is not a success and for none,
 * once the tries are spent: a network error, a proxy's 502, 503 or 504 and a rate limit are tried again, the dashboard
 * taking the same request twice as once. A request that ran out of time is not.
 */
async function request<T>(
  dashboard: Dashboard,
  path: string,
  options: DashboardRequest,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const problem = serverUrlProblem(dashboard.serverUrl);
  if (problem) throw new Error(problem);
  const { username, password } = new URL(dashboard.serverUrl);
  if (username || password) {
    throw new Error('the dashboard URL holds a user or a password, which the commands do not send: leave them out');
  }
  for (let tried = 0; ; tried++) {
    try {
      return await send(dashboard, path, options, read);
    } catch (error) {
      const delay = RETRY_DELAYS_MS[tried];
      if (!(error instanceof DashboardError) || error.retryAfterMs === null || delay === undefined) throw error;
      const wait = Math.max(delay, error.retryAfterMs);
      console.error(`piwi: ${error.message}; trying again in ${Math.round(wait / 1000)} s`);
      await sleep(wait);
    }
  }
}

/** The JSON a dashboard answers a request with. */
export function dashboardJson<T>(dashboard: Dashboard, path: string, options: DashboardRequest = {}): Promise<T> {
  return request(dashboard, path, options, async (response) => {
    const text = await response.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      const type = response.headers.get('content-type') ?? 'no content type';
      throw new DashboardError(
        `the answer to ${path.split('?')[0]} is not JSON (${type}): check that ${dashboard.serverUrl} is the dashboard's address and that no sign-in page or proxy answers in its place`,
        response.status,
      );
    }
  });
}

/** The bytes and the headers a dashboard answers a request with. */
export function dashboardBytes(
  dashboard: Dashboard,
  path: string,
  options: DashboardRequest = {},
): Promise<{ bytes: Uint8Array; headers: Headers }> {
  return request(dashboard, path, options, async (response) => ({
    bytes: new Uint8Array(await response.arrayBuffer()),
    headers: response.headers,
  }));
}

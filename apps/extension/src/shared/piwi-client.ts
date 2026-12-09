import { proveDesktopServer, type DesktopProof } from '@piwitests/core/desktop-proof';
import {
  EDITOR_HELLO_PATH,
  EDITOR_PAIRING_SECRET_HEADER,
  EDITOR_PAIRINGS_PATH,
  editorPairingProof,
  parseEditorHello,
  type EditorPairingStart,
  type FoundEditor,
} from '@piwitests/core/editor-pairing';
import type { EditorPairing, EditorSendPayload } from '@piwitests/core/editor-send';
import type { TestFunctionEntry } from '@piwitests/core/function-match';
import type { LocatorIndex } from '@piwitests/core/locator-index';
import { LIVE_STREAM_TYPE } from '@piwitests/core/live-view';
import {
  APP_KEY_ONLY_CODE,
  NOT_FOUND_CODE,
  notRunning,
  QUOTA_FILES_CODE,
  READ_ONLY_CODE,
  refusalCode,
} from '@piwitests/core/refusal';
import { liveUrlOf, parseLiveAnswer, type LiveHub } from '@piwitests/core/run-hub';
import {
  getInstanceApiKey,
  isDesktopApiKey,
  type ConnectionSettings,
  type ServerPatternsAnswer,
} from './connection-settings.js';
import type { ClientInfo } from './client-info.js';
import type { ConnectPoll } from './connect-flow.js';
import { desktopOrigin, getDesktopSettings, type DesktopSettings } from './desktop-settings.js';
import type { PiwiSteps } from '@piwitests/core/steps';
import { bugReportUrl, normalizeBaseUrl } from './instance-links.js';
import { proveEditor, type EditorProof } from './editor-proof.js';
import { noteWireAnswer, wireHeaders } from './wire-gap.js';
import { t } from './i18n.js';

/**
 * Talks to a Piwi instance, and to the desktop app and the editor Piwi Picker
 * is paired with — the only place in this extension that makes a network call.
 * Called from the options page (connecting, saving, reading and adding URL
 * patterns, pairing the desktop app) and the background service worker
 * (`piwi-refresh-catalog`, `piwi-refresh-locator-index`, `piwi-send-to-editor`,
 * the bug-report messages: `piwi-bug-send-target`, `piwi-send-bug-report` once
 * the reporter has confirmed the preview, `piwi-list-bug-reports`,
 * `piwi-get-bug-report`, `piwi-replay-step-view` and `piwi-share-reproduction`,
 * and the desktop app's: `piwi-desktop-repro` once the developer confirmed its
 * preview, `piwi-desktop-repro-status`, and the hub of its runs for the Runs
 * window, `fetchDesktopHubs`; and the CI runs in progress the Runs window lists
 * while it is open, `fetchActiveRuns`, `fetchRunMetadata` and `openRunStream`, and
 * the CI lane it watches, `openLiveWatch`, `changeLiveWatch`, `letGoCiTest` and `controlCiTest`) only,
 * never from a content script, so the API key is never reachable from a web
 * page's JS context (matches `extension/AGENTS.md`'s standalone stance:
 * connected mode is opt-in and clearly separated). The key is read here from
 * the secret area (`getInstanceApiKey`), and only for the origin it was given
 * for; no request follows a redirect, so neither it nor the desktop app's token
 * goes anywhere but the address asked.
 *
 * These requests need a host permission for the instance's origin: the
 * dashboard API sends no CORS headers, and `X-API-Key` makes them non-simple
 * so the browser preflights them. The options page requests that permission
 * inside its own click handler — the worker has no user gesture to do so.
 */

export interface ProjectOption {
  id: number;
  name: string;
  label: string | null;
}

/** The list a dashboard list endpoint answers: `{ items }`, or a bare array. */
function listItems<T>(body: unknown): T[] {
  if (Array.isArray(body)) return body as T[];
  const items = (body as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? (items as T[]) : [];
}

/**
 * The key header for the instance `settings` names: the key given for that origin, or `apiKey` when one is passed.
 * When that key is the paired desktop app's token, the program at the address proves it holds it first
 * (`proveDesktopKey`), and a failed proof throws the message to show instead. Read before the request is sent, outside
 * the `try` that turns a network error into "unreachable", so that message reaches the user.
 */
async function authHeaders(settings: ConnectionSettings, apiKey?: string): Promise<Record<string, string>> {
  const key = (apiKey ?? (await getInstanceApiKey(settings.instanceUrl))).trim();
  if (!key) return {};
  await proveDesktopKey(settings.instanceUrl, key);
  return { 'X-API-Key': key };
}

/**
 * `fetch` to a dashboard (an instance or the desktop app) that refuses a redirect rather than following it with the
 * request's headers. It names the wire version Piwi Picker speaks, and keeps the gap the answer shows (`noteWireAnswer`).
 */
async function request(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, {
    ...init,
    headers: { ...wireHeaders(), ...(init.headers as Record<string, string> | undefined) },
    redirect: 'error',
  });
  void noteWireAnswer(url, response).catch(() => undefined);
  return response;
}

/** `fetch` to a paired editor, which is no dashboard, refusing a redirect. */
function editorRequest(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, redirect: 'error' });
}

/**
 * How long to wait on an instance before giving up.
 *
 * Every call here is either something the user is watching (the options page's
 * Connect, or Save and test) or a background revalidation whose caller has
 * already rendered from cache. Neither has anything to gain from waiting indefinitely,
 * and an unresponsive host — a stale URL, a VPN-only address, a hung server —
 * would leave the options page's status stuck on "Testing…" with no way
 * forward but a reload.
 */
const REQUEST_TIMEOUT_MS = 10_000;

function timeout(): AbortSignal {
  return AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

/**
 * The JSON an instance answered. Anything else (a sign-in page in front of the
 * instance, another site at that address) throws a message saying so.
 */
async function instanceJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch (err) {
    throw new Error(err instanceof SyntaxError ? t('common_instanceNotPiwi') : t('common_instanceUnreachable'));
  }
}

/**
 * Why a request to `url` got no answer: a redirect, which no request here
 * follows, told apart by asking again without the key and without following
 * it; else the instance is out of reach.
 */
async function unreachableReason(err: unknown, url: string): Promise<string> {
  if (err instanceof TypeError) {
    const probe = await fetch(url, { redirect: 'manual', signal: timeout() }).catch(() => null);
    if (probe?.type === 'opaqueredirect') return t('common_instanceRedirects');
  }
  return t('common_instanceUnreachable');
}

export type ConnectionCheckResult = { ok: true } | { ok: false; error: string };

/**
 * Hits `/api/projects/menu` — cheap, always available, and exercises auth the
 * same way the rest of the client does. `apiKey` is a key typed and not kept
 * yet; without it, the kept one is sent.
 */
export async function testConnection(settings: ConnectionSettings, apiKey?: string): Promise<ConnectionCheckResult> {
  if (!settings.instanceUrl.trim()) return { ok: false, error: t('common_enterInstanceUrl') };
  const url = `${normalizeBaseUrl(settings.instanceUrl)}/api/projects/menu`;
  let headers: Record<string, string>;
  try {
    headers = await authHeaders(settings, apiKey);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  let res: Response;
  try {
    res = await request(url, { headers, signal: timeout() });
  } catch (err) {
    return { ok: false, error: await unreachableReason(err, url) };
  }
  if (res.status === 401) return { ok: false, error: t('common_apiKeyRejected') };
  if (!res.ok) return { ok: false, error: await failedAnswer(res) };
  try {
    await instanceJson(res);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function fetchProjects(settings: ConnectionSettings): Promise<ProjectOption[]> {
  if (!settings.instanceUrl.trim()) return [];
  const res = await request(`${normalizeBaseUrl(settings.instanceUrl)}/api/projects/menu`, {
    headers: await authHeaders(settings),
    signal: timeout(),
  });
  if (!res.ok) {
    throw new Error(
      (await forbidden(res)) ?? (await namedRefusal(res)) ?? t('common_projectsFailed', { status: res.status }),
    );
  }
  return listItems<ProjectOption>(await instanceJson(res));
}

/**
 * A run in progress as the instance lists it (`GET /api/test-runs/recent`): its project, its branch, what launched it
 * (`origin`, absent from an older instance) and its counts.
 */
export interface ActiveRun {
  id: number;
  projectId: number;
  projectName: string;
  branch: string | null;
  status: string;
  startTime: string;
  origin?: unknown;
  totalTests?: unknown;
  passedTests?: unknown;
  failedTests?: unknown;
  skippedTests?: unknown;
  didNotRunTests?: unknown;
  flakyTests?: unknown;
}

const ACTIVE_STATUSES = new Set(['running', 'initializing', 'finalizing']);

/**
 * The runs in progress of the projects the key may read, as the dashboard's home lists them
 * (`GET /api/test-runs/recent`, the latest runs that ended left out), for the Runs window's CI runs.
 */
export async function fetchActiveRuns(settings: ConnectionSettings): Promise<ActiveRun[]> {
  if (!settings.instanceUrl.trim()) return [];
  const headers = await authHeaders(settings);
  let res: Response;
  try {
    res = await request(`${normalizeBaseUrl(settings.instanceUrl)}/api/test-runs/recent`, {
      headers,
      signal: timeout(),
    });
  } catch {
    throw new Error(t('common_instanceUnreachable'));
  }
  if (!res.ok) throw new Error(await failedAnswer(res));
  return listItems<ActiveRun>(await instanceJson(res)).filter(
    (run) =>
      typeof run?.id === 'number' &&
      typeof run.projectId === 'number' &&
      typeof run.status === 'string' &&
      ACTIVE_STATUSES.has(run.status),
  );
}

/**
 * What launched a run, as its details keep it (`GET /api/test-runs/:id`'s `metadata`), for an instance whose list names
 * no `origin`; null when it names nothing.
 */
export async function fetchRunMetadata(settings: ConnectionSettings, runId: number): Promise<unknown> {
  const headers = await authHeaders(settings);
  let res: Response;
  try {
    res = await request(`${normalizeBaseUrl(settings.instanceUrl)}/api/test-runs/${runId}`, {
      headers,
      signal: timeout(),
    });
  } catch {
    throw new Error(t('common_instanceUnreachable'));
  }
  if (!res.ok) throw new Error(await failedAnswer(res));
  return ((await instanceJson(res)) as { metadata?: unknown } | null)?.metadata ?? null;
}

/**
 * One run's event stream (`GET /api/test-runs/:id/stream`), open until `signal` aborts: the Runs window's CI runs read
 * whether their lanes can be watched and each lane as it stands.
 */
export async function openRunStream(
  settings: ConnectionSettings,
  runId: number,
  signal: AbortSignal,
): Promise<Response> {
  const headers = await authHeaders(settings);
  return request(`${normalizeBaseUrl(settings.instanceUrl)}/api/test-runs/${runId}/stream`, {
    headers: { ...headers, Accept: 'text/event-stream' },
    signal,
  });
}

/**
 * A watch of a live run (`GET /api/test-runs/:id/live-view/watch`), open until `signal` aborts: a CI lane the Runs
 * window watches, read-only, its live messages read with `@piwitests/core/live-view`'s reader.
 */
export async function openLiveWatch(
  settings: ConnectionSettings,
  runId: number,
  query: URLSearchParams,
  signal: AbortSignal,
): Promise<Response> {
  const headers = await authHeaders(settings);
  return request(`${normalizeBaseUrl(settings.instanceUrl)}/api/test-runs/${runId}/live-view/watch?${query}`, {
    headers: { ...headers, Accept: LIVE_STREAM_TYPE },
    signal,
  });
}

/** Change what a watch of a live run shows (`POST /api/test-runs/:id/live-view/watch`): another lane of the run. */
export async function changeLiveWatch(
  settings: ConnectionSettings,
  runId: number,
  body: Record<string, unknown>,
): Promise<Response> {
  const headers = await authHeaders(settings);
  return request(`${normalizeBaseUrl(settings.instanceUrl)}/api/test-runs/${runId}/live-view/watch`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: timeout(),
  });
}

/**
 * **Let it go** on a CI test held at its failure (`POST /api/test-runs/:id/live-view/let-go`), on the watch of its lane
 * `body` names.
 */
export async function letGoCiTest(
  settings: ConnectionSettings,
  runId: number,
  body: Record<string, unknown>,
): Promise<Response> {
  const headers = await authHeaders(settings);
  return request(`${normalizeBaseUrl(settings.instanceUrl)}/api/test-runs/${runId}/live-view/let-go`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: timeout(),
  });
}

/**
 * **Pause**, **Resume** or **End the test** of a CI test (`POST /api/test-runs/:id/live-view/control`), on the watch of
 * its lane `body` names.
 */
export async function controlCiTest(
  settings: ConnectionSettings,
  runId: number,
  body: Record<string, unknown>,
): Promise<Response> {
  const headers = await authHeaders(settings);
  return request(`${normalizeBaseUrl(settings.instanceUrl)}/api/test-runs/${runId}/live-view/control`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: timeout(),
  });
}

/**
 * One project's function catalog, ready to hand to
 * `rankFunctionMatches`/`matchFunctionAt`/`renderSpec`. A connection maps
 * many projects (`ConnectionSettings.projectMappings`), so the caller names
 * one: the options page once per mapped project, the background worker the
 * project a panel asks about.
 */
export async function fetchCatalog(settings: ConnectionSettings, projectId: number): Promise<TestFunctionEntry[]> {
  if (!settings.instanceUrl.trim()) return [];
  const headers = await authHeaders(settings);
  let res: Response;
  try {
    res = await request(`${normalizeBaseUrl(settings.instanceUrl)}/api/projects/${projectId}/test-functions`, {
      headers,
      signal: timeout(),
    });
  } catch {
    throw new Error(t('common_instanceUnreachable'));
  }
  if (!res.ok) {
    throw new Error(
      (await forbidden(res)) ?? (await namedRefusal(res)) ?? t('common_catalogFailed', { status: res.status }),
    );
  }
  const body = (await instanceJson(res)) as { testFunctions?: unknown } | null;
  const rows = listItems<{ entry: TestFunctionEntry }>(Array.isArray(body?.testFunctions) ? body.testFunctions : body);
  return rows.map((row) => row?.entry).filter(Boolean);
}

/**
 * How long the locator index may take: it carries every chain a project's
 * tests used, so it is larger than the other responses. Still bounded — the
 * caller has already rendered whatever was cached.
 */
const LOCATOR_INDEX_TIMEOUT_MS = 30_000;

/**
 * One project's locator index: every chain its tests used, with the tests that
 * use it, as seen on `branch` (null for the default branch, `*` for every
 * branch). An instance older than branch support answers one index mixing
 * every branch, read as such.
 */
export async function fetchLocatorIndex(
  settings: ConnectionSettings,
  projectId: number,
  branch: string | null = null,
): Promise<LocatorIndex> {
  if (!settings.instanceUrl.trim()) throw new Error(t('common_notConnected'));
  const query = branch ? `?branch=${encodeURIComponent(branch)}` : '';
  const headers = await authHeaders(settings);
  let res: Response;
  try {
    res = await request(`${normalizeBaseUrl(settings.instanceUrl)}/api/projects/${projectId}/locator-index${query}`, {
      headers,
      signal: AbortSignal.timeout(LOCATOR_INDEX_TIMEOUT_MS),
    });
  } catch {
    throw new Error(t('common_instanceUnreachable'));
  }
  if (res.status === 401) throw new Error(t('common_projectKeyRejected'));
  if (res.status === 404) throw new Error(t('common_noLocatorIndex'));
  if (!res.ok) {
    throw new Error(
      (await forbidden(res)) ?? (await namedRefusal(res)) ?? t('common_locatorIndexStatus', { status: res.status }),
    );
  }
  const body = (await instanceJson(res)) as LocatorIndex | null;
  const wellFormed =
    !!body &&
    Array.isArray(body.locators) &&
    Array.isArray(body.tests) &&
    body.locators.every((entry) => !!entry && typeof entry === 'object' && Array.isArray(entry.uses));
  if (!wellFormed) throw new Error(t('common_locatorIndexInvalid'));
  const defaultBranch = typeof body.defaultBranch === 'string' ? body.defaultBranch : '';
  return {
    ...body,
    branch: typeof body.branch === 'string' ? body.branch : null,
    defaultBranch,
    branches: Array.isArray(body.branches) ? body.branches : [],
    locators: body.locators.map((entry) => ({
      ...entry,
      uses: entry.uses.map((use) => ({ ...use, branches: Array.isArray(use?.branches) ? use.branches : [] })),
    })),
  };
}

/** What `POST /api/extension/connect` answers: the codes of a new connect request. */
export interface ConnectStart {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  interval: number;
  expiresIn: number;
}

async function postJson(url: string, body: unknown, to: 'dashboard' | 'editor' = 'dashboard'): Promise<Response> {
  return (to === 'editor' ? editorRequest : request)(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: timeout(),
  });
}

/**
 * Starts connecting: the instance answers the code to show and the page where
 * the user allows it. Throws a message to show when it cannot.
 */
export async function startConnect(instanceUrl: string, client: ClientInfo): Promise<ConnectStart> {
  if (!instanceUrl.trim()) throw new Error(t('common_enterInstanceUrl'));
  const url = `${normalizeBaseUrl(instanceUrl)}/api/extension/connect`;
  let res: Response;
  try {
    res = await postJson(url, client);
  } catch (err) {
    throw new Error(await unreachableReason(err, url));
  }
  if (res.status === 404 || res.status === 405) throw new Error(t('options_connectUnsupported'));
  if (res.status === 429) throw new Error(t('options_connectTooMany'));
  if (await refusedConnectAsReadOnly(res)) throw new Error(t('options_connectReadOnly'));
  if (!res.ok) throw new Error(await failedAnswer(res));
  const body = ((await instanceJson(res)) ?? {}) as Partial<ConnectStart>;
  if (
    typeof body.deviceCode !== 'string' ||
    typeof body.userCode !== 'string' ||
    typeof body.verificationUrl !== 'string' ||
    !/^https?:\/\//i.test(body.verificationUrl)
  ) {
    throw new Error(t('options_connectUnsupported'));
  }
  return {
    deviceCode: body.deviceCode,
    userCode: body.userCode,
    verificationUrl: body.verificationUrl,
    interval: typeof body.interval === 'number' && body.interval > 0 ? body.interval : 5,
    expiresIn: typeof body.expiresIn === 'number' && body.expiresIn > 0 ? body.expiresIn : 600,
  };
}

/**
 * One poll of a connect request. Throws on a network error or an unexpected answer, which the caller retries; a refusal
 * as read-only ends the wait (`refused`).
 */
export async function pollConnect(instanceUrl: string, deviceCode: string): Promise<ConnectPoll> {
  const res = await postJson(`${normalizeBaseUrl(instanceUrl)}/api/extension/connect/token`, { deviceCode });
  if (res.status === 429) return { status: 'slow_down', interval: 30 };
  if (await refusedConnectAsReadOnly(res)) return { status: 'refused', message: t('options_connectReadOnly') };
  if (!res.ok) throw new Error(await failedAnswer(res));
  const body = ((await instanceJson(res)) ?? {}) as {
    status?: unknown;
    interval?: unknown;
    apiKey?: unknown;
    user?: unknown;
  };
  switch (body.status) {
    case 'pending':
    case 'denied':
    case 'expired':
      return { status: body.status };
    case 'slow_down':
      return { status: 'slow_down', interval: typeof body.interval === 'number' ? body.interval : 10 };
    case 'approved': {
      const name = (body.user as { name?: unknown } | null)?.name;
      return {
        status: 'approved',
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
        user: typeof name === 'string' ? { name } : null,
      };
    }
    default:
      throw new Error(t('options_connectUnsupported'));
  }
}

/** Every URL pattern of the projects the key's user can see, with those projects and the user's name. */
export async function fetchServerPatterns(settings: ConnectionSettings): Promise<ServerPatternsAnswer> {
  if (!settings.instanceUrl.trim()) throw new Error(t('common_enterInstanceUrl'));
  const headers = await authHeaders(settings);
  let res: Response;
  try {
    res = await request(`${normalizeBaseUrl(settings.instanceUrl)}/api/extension/url-patterns`, {
      headers,
      signal: timeout(),
    });
  } catch {
    throw new Error(t('common_instanceUnreachable'));
  }
  if (res.status === 401) throw new Error(t('common_apiKeyRejected'));
  if (res.status === 404) throw new Error(t('options_serverUnsupported'));
  if (!res.ok) throw new Error(await failedAnswer(res));
  const body = ((await instanceJson(res)) ?? {}) as Partial<ServerPatternsAnswer>;
  return {
    user: body.user && typeof body.user.name === 'string' ? { name: body.user.name } : null,
    items: Array.isArray(body.items) ? body.items : [],
    projects: Array.isArray(body.projects) ? body.projects : [],
  };
}

/** Adds a URL pattern to a project on the instance. Throws a message to show when it cannot. */
export async function addServerPattern(
  settings: ConnectionSettings,
  projectId: number,
  input: {
    pattern: string;
    environment?: string | null;
    branch?: string | null;
    pathPrefix?: string | null;
    testPathPrefix?: string | null;
  },
): Promise<void> {
  const headers = await authHeaders(settings);
  let res: Response;
  try {
    res = await request(`${normalizeBaseUrl(settings.instanceUrl)}/api/projects/${projectId}/url-patterns`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: timeout(),
    });
  } catch {
    throw new Error(t('common_instanceUnreachable'));
  }
  if (res.ok) return;
  if (res.status === 401) throw new Error(t('common_apiKeyRejected'));
  const denied = await forbidden(res, t('options_addForbidden'));
  if (denied) throw new Error(denied);
  if (res.status === 409) throw new Error((await namedRefusal(res)) ?? t('options_addDuplicate'));
  if (res.status === 400) throw new Error(t('options_addInvalid'));
  throw new Error(await failedAnswer(res));
}

/**
 * Whether the program on the paired editor's port holds the pairing's token (`proveEditor`), asked on the live
 * endpoint beside `…/send`, which answers a request without a body in both editors: a JetBrains IDE's send endpoint
 * takes a POST alone.
 */
export function provePairedEditor(pairing: EditorPairing): Promise<EditorProof> {
  return proveEditor(liveUrlOf(pairing.url) ?? pairing.url, pairing.token);
}

/**
 * Post a locator or a recording to the paired editor, on this computer's
 * loopback interface; the editor inserts it at its cursor. Needs the host
 * permission for the editor's origin, requested when pairing. The program on
 * the paired port proves it holds the token first (`provePairedEditor`).
 */
export async function postToEditor(
  pairing: EditorPairing,
  payload: EditorSendPayload,
): Promise<{ ok: true; file: string | null } | { ok: false; error: string }> {
  // The token goes only to the program that proves it holds it: never to another one that took the paired port.
  const proof = await provePairedEditor(pairing);
  if (proof === 'unreachable') return { ok: false, error: t('common_editorUnreachable') };
  if (proof === 'outdated') return { ok: false, error: t('common_editorOutdated') };
  if (proof !== 'proven') return { ok: false, error: t('common_editorNotProven') };
  try {
    const res = await editorRequest(pairing.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairing.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: timeout(),
    });
    const body = (await res.json().catch(() => null)) as { file?: string | null; error?: string } | null;
    if (!res.ok) return { ok: false, error: body?.error ?? String(res.status) };
    return { ok: true, file: body?.file ?? null };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** What Send to Piwi sends: the report as JSON, the language it is written in, and its PNG screenshots. */
export interface BugReportSend {
  report: unknown;
  language: string | null;
  /** Ask for an issue in the project's tracker. */
  createIssue: boolean;
  screenshots: Array<{ name: string; bytes: Uint8Array }>;
  /** The screenshot of each step, as JPEGs named as `evidence.stepShots` names them (`002.jpg`). */
  stepShots?: Array<{ name: string; bytes: Uint8Array }>;
}

/** The multipart parts of a bug report, as the instance reads them. */
const BUG_REPORT_PARTS = {
  report: 'report',
  language: 'language',
  createIssue: 'createIssue',
  screenshot: 'screenshot',
  stepShot: 'stepShot',
} as const;

/**
 * The sentence for a refusal the instance names in its answer: that it is read-only for now, that its storage is full
 * and it takes no files, or (a page in front of it says) that it is not running; null for any other answer. Reads a
 * copy of the body, which stays the caller's to read.
 */
export async function namedRefusal(res: Response): Promise<string | null> {
  if (res.status !== 409 && res.status !== 503) return null;
  const code = refusalCode(
    await res
      .clone()
      .text()
      .catch(() => ''),
  );
  if (res.status === 409 && code === READ_ONLY_CODE) return t('common_instanceReadOnly');
  if (res.status === 409 && code === QUOTA_FILES_CODE) return t('common_instanceQuotaFiles');
  if (notRunning(res.status, code)) return t('common_instanceNotRunning');
  return null;
}

/**
 * The sentence for a 403 answer of the dashboard's own, read from the code of its refusal: the key refused when the code
 * names it (`APP_KEY_ONLY`, a connected app's key, refused on every route but that app's), else `missing`, a permission
 * the key's owner lacks (`Insufficient permissions`, `No access to this project`), the key accepted. Null for a 403
 * without a code, from something else at the address, and for any other answer. Reads a copy of the body.
 */
async function forbidden(res: Response, missing: string = t('common_permissionMissing')): Promise<string | null> {
  if (res.status !== 403) return null;
  const code = refusalCode(
    await res
      .clone()
      .text()
      .catch(() => ''),
  );
  if (code === APP_KEY_ONLY_CODE) return t('common_apiKeyRejected');
  return code ? missing : null;
}

/** The sentence for an answer that is not a success: the refusal it names, else its status. */
async function failedAnswer(res: Response): Promise<string> {
  return (await forbidden(res)) ?? (await namedRefusal(res)) ?? t('common_instanceStatus', { status: res.status });
}

/** Whether the instance refused a connect request because it is read-only for now: an API key still connects. */
async function refusedConnectAsReadOnly(res: Response): Promise<boolean> {
  return (await namedRefusal(res)) === t('common_instanceReadOnly');
}

/**
 * The sentence for a refusal every request words alike: one the instance names, the key rejected, or `missing`, a
 * permission the account lacks. Null for any other answer.
 */
async function sharedRefusal(res: Response, missing: string): Promise<string | null> {
  const named = await namedRefusal(res);
  if (named) return named;
  if (res.status === 401) return t('common_apiKeyRejected');
  return forbidden(res, missing);
}

/** The instance's own message in a refusal's body, cut short, else its status. */
async function refusalMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
  return typeof body?.message === 'string' ? body.message.slice(0, 300) : String(res.status);
}

/**
 * Why the instance refused a read of bug reports, as a sentence to show. A 404 of the instance's own (the code it names)
 * says what the read names is not there, as `gone`, where the route can answer one; any other 404 is a route the
 * instance does not have.
 */
async function readRefusal(res: Response, gone: string | null): Promise<string> {
  const shared = await sharedRefusal(res, t('common_readForbidden'));
  if (shared) return shared;
  if (res.status === 404) {
    const code = refusalCode(
      await res
        .clone()
        .text()
        .catch(() => ''),
    );
    return gone !== null && code === NOT_FOUND_CODE ? gone : t('common_bugReportsUnsupported');
  }
  if (res.status === 400) return t('common_readRefused', { error: await refusalMessage(res) });
  return t('common_instanceStatus', { status: res.status });
}

/** Why the instance refused a send, as a sentence to show. */
async function refusal(res: Response): Promise<string> {
  const shared = await sharedRefusal(res, t('common_sendForbidden'));
  if (shared) return shared;
  if (res.status === 404) return t('common_bugReportsUnsupported');
  if (res.status === 413) return t('common_sendTooLarge');
  if (res.status === 400) return t('common_sendRefused', { error: await refusalMessage(res) });
  return t('common_instanceStatus', { status: res.status });
}

/**
 * Sends a bug report to a project (`POST /api/projects/:id/bug-reports`, multipart).
 * Only the background worker calls it, after the reporter confirmed the preview.
 */
export async function sendBugReport(
  settings: ConnectionSettings,
  projectId: number,
  send: BugReportSend,
): Promise<{ id: number; url: string; issue: SentIssue | null }> {
  const form = new FormData();
  form.append(BUG_REPORT_PARTS.report, JSON.stringify(send.report));
  if (send.language) form.append(BUG_REPORT_PARTS.language, send.language);
  if (send.createIssue) form.append(BUG_REPORT_PARTS.createIssue, String(true));
  for (const shot of send.screenshots) {
    form.append(BUG_REPORT_PARTS.screenshot, new Blob([shot.bytes as BlobPart], { type: 'image/png' }), shot.name);
  }
  for (const shot of send.stepShots ?? []) {
    form.append(BUG_REPORT_PARTS.stepShot, new Blob([shot.bytes as BlobPart], { type: 'image/jpeg' }), shot.name);
  }
  const headers = await authHeaders(settings);
  let res: Response;
  try {
    res = await request(`${normalizeBaseUrl(settings.instanceUrl)}/api/projects/${projectId}/bug-reports`, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new Error(t('common_instanceUnreachable'));
  }
  if (!res.ok) throw new Error(await refusal(res));
  const body = ((await instanceJson(res)) ?? {}) as {
    id?: unknown;
    issue?: { status?: unknown; key?: unknown } | null;
  };
  if (typeof body.id !== 'number') throw new Error(t('common_instanceStatus', { status: res.status }));
  const issue =
    body.issue && typeof body.issue.status === 'string'
      ? { status: body.issue.status, key: typeof body.issue.key === 'string' ? body.issue.key : null }
      : null;
  return { id: body.id, url: bugReportUrl(settings.instanceUrl, body.id), issue };
}

/** What became of the issue a send asked for: created (with its key), queued, or refused. */
export interface SentIssue {
  status: string;
  key: string | null;
}

/** What a send to a project will do with its tracker (`GET /api/projects/:id/bug-reports/intake`). */
export interface BugReportIntake {
  tracker: 'jira' | null;
  projectKey: string | null;
  canCreate: boolean;
  fileEvery: boolean;
  /** How many step screenshots a send may carry; 0 from an instance that takes none. */
  stepShots: number;
}

/** The intake, or no tracker when the instance cannot say (an older one, or unreachable). */
export async function fetchBugReportIntake(settings: ConnectionSettings, projectId: number): Promise<BugReportIntake> {
  const none: BugReportIntake = { tracker: null, projectKey: null, canCreate: false, fileEvery: false, stepShots: 0 };
  try {
    const res = await request(
      `${normalizeBaseUrl(settings.instanceUrl)}/api/projects/${projectId}/bug-reports/intake`,
      {
        headers: await authHeaders(settings),
        signal: timeout(),
      },
    );
    if (!res.ok) return none;
    const body = (await res.json()) as Partial<BugReportIntake>;
    return {
      tracker: body.tracker === 'jira' ? 'jira' : null,
      projectKey: typeof body.projectKey === 'string' ? body.projectKey : null,
      canCreate: body.canCreate === true,
      fileEvery: body.fileEvery === true,
      stepShots: Number.isInteger(body.stepShots) && (body.stepShots as number) > 0 ? (body.stepShots as number) : 0,
    };
  } catch {
    return none;
  }
}

/** One of a project's bug reports, as Replay lists them. */
export interface BugReportSummary {
  id: number;
  title: string;
  status: string;
  path: string | null;
}

/** A project's bug reports that are still to be fixed: open, test committed, or looking fixed. */
export async function fetchBugReports(settings: ConnectionSettings, projectId: number): Promise<BugReportSummary[]> {
  const headers = await authHeaders(settings);
  let res: Response;
  try {
    res = await request(`${normalizeBaseUrl(settings.instanceUrl)}/api/projects/${projectId}/bug-reports`, {
      headers,
      signal: timeout(),
    });
  } catch {
    throw new Error(t('common_instanceUnreachable'));
  }
  if (!res.ok) throw new Error(await readRefusal(res, null));
  return listItems<BugReportSummary>(await instanceJson(res)).filter(
    (r) => typeof r?.id === 'number' && r.status !== 'closed' && r.status !== 'dismissed',
  );
}

/** A bug report's steps document, with the report's title, for Replay, and the project the report belongs to. */
export async function fetchBugReportSteps(
  settings: ConnectionSettings,
  id: number,
): Promise<{ steps: unknown; projectId: number | null }> {
  const headers = await authHeaders(settings);
  let res: Response;
  try {
    res = await request(`${normalizeBaseUrl(settings.instanceUrl)}/api/bug-reports/${id}`, {
      headers,
      signal: timeout(),
    });
  } catch {
    throw new Error(t('common_instanceUnreachable'));
  }
  if (!res.ok) throw new Error(await readRefusal(res, t('common_bugReportGone')));
  const body = ((await instanceJson(res)) ?? {}) as { title?: unknown; steps?: unknown; projectId?: unknown };
  return {
    steps: { ...(body.steps as object), title: typeof body.title === 'string' ? body.title : null },
    projectId: typeof body.projectId === 'number' ? body.projectId : null,
  };
}

/**
 * The screenshot of one step of a report on the instance, with where its
 * element was and the viewport it shows: its entry in the report's
 * `evidence.stepShots`, and the JPEG. Null when the report has none for that
 * step, or the instance keeps no step screenshots.
 */
export async function fetchBugReportStepShot(
  settings: ConnectionSettings,
  id: number,
  step: number,
): Promise<{
  dataUrl: string;
  box: { x: number; y: number; width: number; height: number } | null;
  viewport: { width: number; height: number } | null;
} | null> {
  const base = normalizeBaseUrl(settings.instanceUrl);
  try {
    const detail = await request(`${base}/api/bug-reports/${id}`, {
      headers: await authHeaders(settings),
      signal: timeout(),
    });
    if (!detail.ok) return null;
    const body = (await detail.json()) as {
      evidence?: { stepShots?: Array<{ step?: unknown; box?: unknown; viewport?: unknown }> };
    };
    const shot = body.evidence?.stepShots?.find((s) => s.step === step);
    if (!shot) return null;
    const image = await request(`${base}/api/bug-reports/${id}/step-shots/${step}`, {
      headers: await authHeaders(settings),
      signal: timeout(),
    });
    if (!image.ok || image.headers.get('content-type') !== 'image/jpeg') return null;
    const bytes = new Uint8Array(await image.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return {
      dataUrl: `data:image/jpeg;base64,${btoa(binary)}`,
      box: (shot.box as { x: number; y: number; width: number; height: number } | null) ?? null,
      viewport: (shot.viewport as { width: number; height: number } | null) ?? null,
    };
  } catch {
    return null;
  }
}

/** A reproduction of a report, as Share result sends it. */
export interface ReproductionSend {
  source: 'replay' | 'desktop';
  verdict: 'reproduced' | 'not-reproduced' | 'diverged';
  divergedAt: number | null;
  origin: string | null;
  userAgent: string | null;
}

/** Records a reproduction on a report (`POST /api/bug-reports/:id/reproductions`), after the developer's click. */
export async function sendReproduction(
  settings: ConnectionSettings,
  id: number,
  send: ReproductionSend,
): Promise<void> {
  const headers = await authHeaders(settings);
  let res: Response;
  try {
    res = await request(`${normalizeBaseUrl(settings.instanceUrl)}/api/bug-reports/${id}/reproductions`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(send),
      signal: timeout(),
    });
  } catch {
    throw new Error(t('common_instanceUnreachable'));
  }
  if (!res.ok) throw new Error(await refusal(res));
}

// ---------------------------------------------------------------------------
// The paired desktop app

function desktopHeaders(desktop: DesktopSettings): Record<string, string> {
  return { 'x-piwi-token': desktop.token };
}

/** The JSON the desktop app answered; anything else is not the app. */
async function desktopJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw new Error(t('common_desktopUnsupported'));
  }
}

function desktopRefusal(res: Response): string {
  if (res.status === 401) return t('common_desktopRejected');
  if (res.status === 404) return t('common_desktopUnsupported');
  return t('common_desktopStatus', { status: res.status });
}

/**
 * Throws a message to show unless the program at the paired address proves it
 * holds the paired token (`@piwitests/core/desktop-proof`): `/api/health`
 * answers a new random challenge with a proof bound to the address's port.
 * Called before every request that carries the token, so an app that moved to
 * another port, or another program that took this one, never receives it.
 */
async function proveDesktop(desktop: DesktopSettings): Promise<void> {
  const proof = await desktopProof(desktop);
  if (proof === 'unreachable') throw new Error(t('common_desktopUnreachable'));
  if (proof === 'unproven') throw new Error(t('common_desktopNotProven'));
}

/** Whether the program at the paired address proved it holds the paired token, did not, or did not answer. */
function desktopProof(desktop: DesktopSettings): Promise<DesktopProof> {
  return proveDesktopServer(desktop.url, desktop.token, { request, timeoutMs: REQUEST_TIMEOUT_MS });
}

/** What the paired desktop app answered for the hub of the runs its shell starts, or why it gave none. */
export type DesktopHubsAnswer = { hubs: LiveHub[] } | { failure: 'unreachable' | 'unproven' | 'refused' | 'outdated' };

/**
 * The hub of the runs the paired desktop app's shell starts, which its server is: `GET /api/desktop/live`, which
 * answers in the shape of an editor's live endpoint, asked with the app's token once the app proved it holds it
 * (`proveDesktop`). The app names its own token as the hub's, which goes in `hello`: a hub named with another token is
 * left out, so the extension sends the app's token alone, and only to the app's own hub.
 */
export async function fetchDesktopHubs(desktop: DesktopSettings): Promise<DesktopHubsAnswer> {
  const proof = await desktopProof(desktop);
  if (proof !== 'proven') return { failure: proof };
  let res: Response;
  try {
    res = await request(`${desktop.url}/api/desktop/live`, { headers: desktopHeaders(desktop), signal: timeout() });
  } catch {
    return { failure: 'unreachable' };
  }
  if (res.status === 401 || res.status === 403) return { failure: 'refused' };
  // An app that predates the hub of its runs.
  if (res.status === 404) return { failure: 'outdated' };
  const hubs = res.ok ? parseLiveAnswer(await res.json().catch(() => null)) : null;
  if (!hubs) return { failure: 'unreachable' };
  return { hubs: hubs.filter((hub) => hub.token === desktop.token) };
}

/**
 * Throws a message to show unless `key`, about to go to the instance at
 * `instanceUrl`, is safe to send. The desktop app's token is its server's API
 * key (Use the desktop app as your instance), so it goes out on an instance's
 * request only after the program at that address proves it holds it, on every
 * request, as on the app's own requests. A key is the app's token when the
 * secret area marks it so (`isDesktopApiKey`), which outlives Unpair, or when
 * the address and the key are the paired app's. The proof is asked of the
 * address the request goes to, which must then be the app's own 127.0.0.1
 * origin: `localhost` may reach another program on the IPv6 loopback. Any
 * other key goes out as it is.
 */
async function proveDesktopKey(instanceUrl: string, key: string): Promise<void> {
  const origin = desktopOrigin(instanceUrl);
  if (!origin) return;
  if (!(await isDesktopApiKey(instanceUrl, key))) {
    const paired = await getDesktopSettings();
    if (paired?.url !== origin || paired.token !== key) return;
  }
  if (new URL(instanceUrl.trim()).origin !== origin) throw new Error(t('common_desktopNotProven'));
  await proveDesktop({ url: origin, token: key });
}

/**
 * Checks the pairing: the app proves it holds the token, then
 * `GET /api/desktop/reporter-config` answers only with the app's token.
 */
export async function testDesktop(desktop: DesktopSettings): Promise<ConnectionCheckResult> {
  try {
    await proveDesktop(desktop);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  try {
    const res = await request(`${desktop.url}/api/desktop/reporter-config`, {
      headers: desktopHeaders(desktop),
      signal: timeout(),
    });
    return res.ok ? { ok: true } : { ok: false, error: desktopRefusal(res) };
  } catch {
    return { ok: false, error: t('common_desktopUnreachable') };
  }
}

/** A pairing's start as the desktop app or an editor answers it: the request and its secret; null for anything else. */
function pairingStartOf(body: unknown): EditorPairingStart | null {
  const b = (body ?? {}) as Partial<EditorPairingStart>;
  if (typeof b.id !== 'string' || !/^[0-9a-f]{16}$/.test(b.id) || typeof b.secret !== 'string') return null;
  return {
    id: b.id,
    secret: b.secret,
    interval: typeof b.interval === 'number' && b.interval > 0 ? b.interval : 2,
    expiresIn: typeof b.expiresIn === 'number' && b.expiresIn > 0 ? b.expiresIn : 300,
  };
}

/**
 * One poll's answer of a pairing, the desktop app's or an editor's, in the shape the connect flow waits on: `approved`
 * carries the token as `apiKey`. Null for an answer that is none of its statuses.
 */
function pairingPollOf(body: unknown): ConnectPoll | null {
  const b = (body ?? {}) as { status?: unknown; token?: unknown };
  switch (b.status) {
    case 'waiting':
      return { status: 'pending' };
    case 'denied':
      return { status: 'denied' };
    case 'expired':
    case 'claimed':
      return { status: 'expired' };
    case 'allowed':
      return typeof b.token === 'string' && b.token ? { status: 'approved', apiKey: b.token, user: null } : null;
    default:
      return null;
  }
}

/** A pairing the desktop app started: the code both sides show, and the secret only this extension polls with. */
export interface DesktopPairingStart {
  id: string;
  secret: string;
  code: string;
  interval: number;
  expiresIn: number;
  /** False when no window of the app is open to show the request. */
  windowOpen: boolean;
}

/**
 * Asks the desktop app at `url` to pair: its window shows the request with the
 * code this answers. Throws a message to show when it cannot.
 */
export async function startDesktopPairing(url: string, client: ClientInfo): Promise<DesktopPairingStart> {
  let res: Response;
  try {
    res = await postJson(`${url}/api/desktop/picker-pairings`, client);
  } catch {
    throw new Error(t('options_desktopPairUnreachable', { url }));
  }
  if (res.status === 429) throw new Error(t('options_desktopPairTooMany'));
  if (!res.ok) throw new Error(t('options_desktopPairUnsupported', { url }));
  const body = (await res.json().catch(() => ({}))) as { windowOpen?: unknown; code?: unknown };
  const start = pairingStartOf(body);
  if (!start || typeof body.code !== 'string') throw new Error(t('options_desktopPairUnsupported', { url }));
  return { ...start, code: body.code, windowOpen: body.windowOpen !== false };
}

/**
 * One poll of a pairing, in the shape the connect flow waits on: `approved`
 * carries the app's token as `apiKey`. Throws on a network error or an
 * unexpected answer, which the caller retries.
 */
export async function pollDesktopPairing(url: string, pairing: DesktopPairingStart): Promise<ConnectPoll> {
  const res = await request(`${url}/api/desktop/picker-pairings/${pairing.id}`, {
    headers: { 'x-pairing-secret': pairing.secret },
    signal: timeout(),
  });
  // Gone: the app restarted and lost it, as good as expired.
  if (res.status === 404) return { status: 'expired' };
  if (!res.ok) throw new Error(t('common_desktopStatus', { status: res.status }));
  const poll = pairingPollOf(await desktopJson(res));
  if (!poll) throw new Error(t('options_desktopPairUnsupported', { url }));
  return poll;
}

/** How long an editor may take to say what it is, on one of the ports Piwi Picker looks at. */
const EDITOR_HELLO_TIMEOUT_MS = 1500;

/**
 * The editors of this computer that answer `…/hello` at `bases` (`editorPairingBases()`, with the paired editor's),
 * each base once, in their order. Nothing answering, or something that is not an editor, is left out. Needs the host
 * permission for their origins, asked inside Pair's click.
 */
export async function findEditors(bases: readonly string[]): Promise<FoundEditor[]> {
  const found = await Promise.all(
    [...new Set(bases)].map(async (base): Promise<FoundEditor | null> => {
      try {
        const res = await editorRequest(`${base}${EDITOR_HELLO_PATH}`, {
          signal: AbortSignal.timeout(EDITOR_HELLO_TIMEOUT_MS),
        });
        const hello = res.ok ? parseEditorHello(await res.json()) : null;
        return hello ? { ...hello, base } : null;
      } catch {
        return null;
      }
    }),
  );
  return found.filter((editor): editor is FoundEditor => editor !== null);
}

/**
 * Asks the editor at `base` to pair: it shows the request with the code this answers, which the person allows there.
 * Throws a message to show when it cannot.
 */
export async function startEditorPairing(base: string, client: ClientInfo): Promise<EditorPairingStart> {
  let res: Response;
  try {
    res = await postJson(`${base}${EDITOR_PAIRINGS_PATH}`, client, 'editor');
  } catch {
    throw new Error(t('options_editorPairUnreachable', { url: base }));
  }
  if (res.status === 429) throw new Error(t('options_editorPairTooMany'));
  if (!res.ok) throw new Error(t('options_editorPairUnsupported', { url: base }));
  const start = pairingStartOf(await res.json().catch(() => null));
  if (!start) throw new Error(t('options_editorPairUnsupported', { url: base }));
  return start;
}

/** One poll of an editor's pairing request: the connect flow's answers, or a token whose proof is not of the code. */
export type EditorPairingPollAnswer = ConnectPoll | { status: 'wrong-code' };

/**
 * One poll of an editor's pairing request. `approved` carries the Send to editor token as `apiKey`, once its proof is
 * the one `code`, shown here and typed in the editor, makes (`editorPairingProof`); `wrong-code` when it is not, the
 * token then dropped. Throws on a network error or an unexpected answer, which the caller retries.
 */
export async function pollEditorPairing(
  base: string,
  pairing: EditorPairingStart,
  code: string,
): Promise<EditorPairingPollAnswer> {
  const res = await editorRequest(`${base}${EDITOR_PAIRINGS_PATH}/${pairing.id}`, {
    headers: { [EDITOR_PAIRING_SECRET_HEADER]: pairing.secret },
    signal: timeout(),
  });
  // Gone: the editor restarted and lost it, as good as expired.
  if (res.status === 404) return { status: 'expired' };
  if (!res.ok) throw new Error(t('options_editorPairUnsupported', { url: base }));
  const body = (await res.json().catch(() => null)) as { proof?: unknown } | null;
  const poll = pairingPollOf(body);
  if (!poll) throw new Error(t('options_editorPairUnsupported', { url: base }));
  if (poll.status !== 'approved') return poll;
  const expected = await editorPairingProof(code, pairing.id, poll.apiKey);
  return typeof body?.proof === 'string' && expected !== null && sameText(body.proof, expected)
    ? poll
    : { status: 'wrong-code' };
}

/** Whether two texts are the same, taking as long whatever character differs. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let differ = 0;
  for (let i = 0; i < a.length; i++) differ |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return differ === 0;
}

export interface ReproRequestSend {
  steps: PiwiSteps;
  title: string | null;
  options: { headed: boolean; trace: boolean };
  bugReportId: number | null;
  instanceUrl: string | null;
}

/** Asks the desktop app to run steps with Playwright; the developer confirms it in the app's window. */
export async function sendReproRequest(
  desktop: DesktopSettings,
  send: ReproRequestSend,
): Promise<{ id: string; windowOpen: boolean }> {
  await proveDesktop(desktop);
  let res: Response;
  try {
    res = await request(`${desktop.url}/api/desktop/repro-requests`, {
      method: 'POST',
      headers: { ...desktopHeaders(desktop), 'Content-Type': 'application/json' },
      body: JSON.stringify(send),
      signal: timeout(),
    });
  } catch {
    throw new Error(t('common_desktopUnreachable'));
  }
  if (!res.ok) throw new Error(desktopRefusal(res));
  const body = ((await desktopJson(res)) ?? {}) as { id?: unknown; windowOpen?: unknown };
  if (typeof body.id !== 'string') throw new Error(t('common_desktopStatus', { status: res.status }));
  return { id: body.id, windowOpen: body.windowOpen === true };
}

/** What the desktop app says about a request: its status and, once run, the verdict. */
export interface ReproRequestState {
  status: 'waiting' | 'running' | 'done' | 'declined' | 'expired';
  verdict:
    | { kind: 'reproduced'; step: number; found: string | null }
    | { kind: 'not-reproduced' }
    | { kind: 'diverged'; step: number; reason: string }
    | { kind: 'completed' }
    | { kind: 'stopped' }
    | null;
}

export async function fetchReproRequest(desktop: DesktopSettings, id: string): Promise<ReproRequestState> {
  await proveDesktop(desktop);
  let res: Response;
  try {
    res = await request(`${desktop.url}/api/desktop/repro-requests/${encodeURIComponent(id)}`, {
      headers: desktopHeaders(desktop),
      signal: timeout(),
    });
  } catch {
    throw new Error(t('common_desktopUnreachable'));
  }
  if (res.status === 404) return { status: 'expired', verdict: null };
  if (!res.ok) throw new Error(desktopRefusal(res));
  const body = ((await desktopJson(res)) ?? {}) as Partial<ReproRequestState>;
  return { status: body.status ?? 'expired', verdict: body.verdict ?? null };
}

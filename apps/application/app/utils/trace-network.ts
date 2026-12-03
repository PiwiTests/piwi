/**
 * The trace's request list: the type a request is filed under, the text and type filters, the sort, the action each
 * request started under, and the request written out as a cURL command, a `fetch` call, a Playwright call or a HAR
 * file. Every value comes from the masked list the server sends: what it hid stays hidden.
 */
import type { TraceNetworkEntry } from '~~/types/api';
import { foldText } from '#shared/utils/fold-text';
import { actionAt, type TraceActionRow } from './trace-action-list';

/** The types the list narrows to, in the trace viewer's order. */
export const NETWORK_TYPES = [
  { value: 'all', label: 'All' },
  { value: 'fetch', label: 'Fetch' },
  { value: 'html', label: 'HTML' },
  { value: 'js', label: 'JS' },
  { value: 'css', label: 'CSS' },
  { value: 'font', label: 'Font' },
  { value: 'image', label: 'Image' },
  { value: 'ws', label: 'WS' },
] as const;
export type NetworkType = (typeof NETWORK_TYPES)[number]['value'];

const BY_RESOURCE_TYPE: Record<string, Exclude<NetworkType, 'all'>> = {
  fetch: 'fetch',
  xhr: 'fetch',
  eventsource: 'fetch',
  document: 'html',
  script: 'js',
  stylesheet: 'css',
  font: 'font',
  image: 'image',
  websocket: 'ws',
};

/** The type a request is filed under: by its resource type, else its content type; null for any other. */
export function networkTypeOf(entry: Pick<TraceNetworkEntry, 'resourceType' | 'mimeType' | 'api'>): NetworkType | null {
  const byType = entry.resourceType ? BY_RESOURCE_TYPE[entry.resourceType] : undefined;
  if (byType) return byType;
  if (entry.api) return 'fetch';
  const mime = entry.mimeType ?? '';
  if (mime.includes('html')) return 'html';
  if (mime.includes('javascript')) return 'js';
  if (mime.includes('css')) return 'css';
  if (mime.startsWith('font/') || mime.includes('woff')) return 'font';
  if (mime.startsWith('image/')) return 'image';
  if (mime.includes('json')) return 'fetch';
  return null;
}

/** Whether a request's method, address, status or content type holds the query, ignoring case and accents. */
export function matchesNetworkText(entry: TraceNetworkEntry, query: string): boolean {
  const wanted = foldText(query.trim());
  if (!wanted) return true;
  return foldText(`${entry.method} ${entry.url} ${entry.status} ${entry.mimeType ?? ''}`).includes(wanted);
}

/** The orders the list sorts by. */
export const NETWORK_SORTS = [
  { value: 'start', label: 'Start' },
  { value: 'name', label: 'Name' },
  { value: 'method', label: 'Method' },
  { value: 'status', label: 'Status' },
  { value: 'type', label: 'Content type' },
  { value: 'duration', label: 'Duration' },
  { value: 'size', label: 'Size' },
  { value: 'route', label: 'Route' },
] as const;
export type NetworkSort = (typeof NETWORK_SORTS)[number]['value'];

/** A request's address without its query: what the list shows; the address itself when it is not absolute. */
export function requestPath(url: string): string {
  try {
    return new URL(url).pathname || url;
  } catch {
    return url;
  }
}

const SORT_VALUE: Record<NetworkSort, (entry: TraceNetworkEntry) => string | number> = {
  start: (e) => e.start,
  name: (e) => requestPath(e.url),
  method: (e) => e.method,
  status: (e) => e.status,
  type: (e) => e.mimeType ?? '',
  duration: (e) => e.duration,
  size: (e) => e.responseBodySize ?? -1,
  route: (e) => (e.api ? 'api' : (e.route ?? '')),
};

/** The requests in an order, the list's own order breaking ties. */
export function sortRequests(
  requests: readonly TraceNetworkEntry[],
  by: NetworkSort,
  descending: boolean,
): TraceNetworkEntry[] {
  const value = SORT_VALUE[by] ?? SORT_VALUE.start;
  return [...requests].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
    return (descending ? -order : order) || a.index - b.index;
  });
}

/** The action a request started under, and whether it was still running then (else it had ended before). */
export interface RequestAction {
  id: string;
  title: string;
  during: boolean;
}

/**
 * The action each request started under, by the request's index: the innermost action of its page running when it
 * started, else the last one of its page that started before it (`actionAt`). A request of the test's API client
 * reads the actions of no page. None without `origin`, the list's zero on the actions' clock.
 */
export function requestActions(
  requests: readonly TraceNetworkEntry[],
  rows: readonly TraceActionRow[],
  origin: number | undefined,
): Map<number, RequestAction> {
  const actions = new Map<number, RequestAction>();
  if (origin === undefined || !rows.length) return actions;
  const byId = new Map(rows.map((row) => [row.action.id, row.action]));
  const byPage = new Map<string | null, TraceActionRow[]>();
  for (const row of rows) {
    const page = row.action.pageId ?? null;
    const list = byPage.get(page);
    if (list) list.push(row);
    else byPage.set(page, [row]);
  }
  for (const request of requests) {
    const at = origin + request.start;
    const id = actionAt(byPage.get(request.pageId ?? null) ?? [], at) ?? actionAt(rows, at);
    const action = id ? byId.get(id) : undefined;
    if (!action) continue;
    const during = at <= (action.end ?? Number.POSITIVE_INFINITY);
    actions.set(request.index, { id: action.id, title: action.title, during });
  }
  return actions;
}

/** The indexes of the requests an action started: those that started under it or under an action it ran. */
export function requestsStartedBy(
  actions: ReadonlyMap<number, RequestAction>,
  rows: readonly TraceActionRow[],
  actionId: string,
): Set<number> {
  const parentOf = new Map(rows.map((row) => [row.action.id, row.action.parentId]));
  const under = (id: string | undefined): boolean => {
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      if (id === actionId) return true;
      seen.add(id);
      id = parentOf.get(id);
    }
    return false;
  };
  const started = new Set<number>();
  for (const [index, action] of actions) if (under(action.id)) started.add(index);
  return started;
}

/** Headers the client sets itself, which a copied request leaves out. */
const CLIENT_HEADERS: ReadonlySet<string> = new Set(['content-length', 'accept-encoding', 'host', 'connection']);

/** The headers a copied request sends: all but HTTP/2's pseudo-headers and those the client sets itself. */
function copiedHeaders(entry: TraceNetworkEntry): { name: string; value: string }[] {
  return entry.requestHeaders.filter((h) => !h.name.startsWith(':') && !CLIENT_HEADERS.has(h.name.toLowerCase()));
}

/** Whether the request accepted a compressed response: the copy then asks for one and decompresses it. */
function acceptsCompressed(entry: TraceNetworkEntry): boolean {
  return entry.requestHeaders.some((h) => h.name.toLowerCase() === 'accept-encoding');
}

const shellQuote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** The request as a cURL command for a POSIX shell, every value it holds quoted. */
export function requestAsCurl(entry: TraceNetworkEntry): string {
  const parts = [`curl ${shellQuote(entry.url)}`];
  // With a body, curl sends a POST unless told otherwise.
  if (entry.method !== 'GET' || entry.requestPostData) parts.push(`-X ${shellQuote(entry.method)}`);
  for (const header of copiedHeaders(entry)) parts.push(`-H ${shellQuote(`${header.name}: ${header.value}`)}`);
  if (entry.requestPostData) parts.push(`--data-raw ${shellQuote(entry.requestPostData)}`);
  if (acceptsCompressed(entry)) parts.push('--compressed');
  return parts.join(' \\\n  ');
}

/**
 * The options object of a `fetch` or Playwright call: method, headers, and the body under `bodyKey`; `fetch` sends
 * none with a GET or a HEAD.
 */
function callOptions(entry: TraceNetworkEntry, bodyKey: 'body' | 'data'): string | null {
  const lines: string[] = [];
  if (entry.method !== 'GET') lines.push(`  method: ${JSON.stringify(entry.method)},`);
  const headers = copiedHeaders(entry);
  if (headers.length) {
    lines.push('  headers: {');
    for (const header of headers) lines.push(`    ${JSON.stringify(header.name)}: ${JSON.stringify(header.value)},`);
    lines.push('  },');
  }
  const bodyless = bodyKey === 'body' && (entry.method === 'GET' || entry.method === 'HEAD');
  if (entry.requestPostData && !bodyless) lines.push(`  ${bodyKey}: ${JSON.stringify(entry.requestPostData)},`);
  return lines.length ? `{\n${lines.join('\n')}\n}` : null;
}

/** The request as a `fetch` call. */
export function requestAsFetch(entry: TraceNetworkEntry): string {
  const options = callOptions(entry, 'body');
  return `await fetch(${JSON.stringify(entry.url)}${options ? `, ${options}` : ''});`;
}

/** The request as a Playwright call: through the page's request context, or the test's API client for its own. */
export function requestAsPlaywright(entry: TraceNetworkEntry): string {
  const options = callOptions(entry, 'data');
  const client = entry.api ? 'request' : 'page.request';
  return `await ${client}.fetch(${JSON.stringify(entry.url)}${options ? `, ${options}` : ''});`;
}

/**
 * The requests as a HAR 1.2 log: their masked headers, addresses and posted data, their timings and sizes, the pages
 * they name, no response body. A request whose start the trace did not record is placed by `origin` when the list has
 * one, else by a request whose start it did.
 */
export function requestsAsHar(requests: readonly TraceNetworkEntry[], origin?: number): string {
  const known = requests.find((entry) => entry.startedDateTime);
  const zero = origin ?? (known ? Date.parse(known.startedDateTime!) - known.start : 0);
  const startedOf = (entry: TraceNetworkEntry): string =>
    entry.startedDateTime ?? new Date(zero + entry.start).toISOString();
  const pages = new Map<string, string>();
  for (const entry of requests) {
    if (entry.pageId && !pages.has(entry.pageId)) pages.set(entry.pageId, startedOf(entry));
  }
  const entries = requests.map((entry) => {
    const contentType = entry.requestHeaders.find((h) => h.name.toLowerCase() === 'content-type')?.value;
    return {
      startedDateTime: startedOf(entry),
      time: entry.duration,
      request: {
        method: entry.method,
        url: entry.url,
        httpVersion: '',
        cookies: [],
        headers: entry.requestHeaders,
        queryString: [],
        headersSize: -1,
        bodySize: entry.requestBodySize ?? -1,
        ...(entry.requestPostData
          ? { postData: { mimeType: contentType ?? 'application/octet-stream', text: entry.requestPostData } }
          : {}),
      },
      response: {
        status: entry.status,
        statusText: entry.statusText ?? '',
        httpVersion: '',
        cookies: [],
        headers: entry.responseHeaders,
        content: { size: entry.responseBodySize ?? -1, mimeType: entry.mimeType ?? '' },
        redirectURL: '',
        headersSize: -1,
        bodySize: -1,
        ...(entry.transferSize != null ? { _transferSize: entry.transferSize } : {}),
      },
      cache: {},
      timings: {
        blocked: -1,
        dns: entry.timings?.dns ?? -1,
        connect: entry.timings?.connect ?? -1,
        ssl: entry.timings?.ssl ?? -1,
        send: Math.max(0, entry.timings?.send ?? 0),
        wait: Math.max(0, entry.timings?.wait ?? entry.duration),
        receive: Math.max(0, entry.timings?.receive ?? 0),
      },
      ...(entry.resourceType ? { _resourceType: entry.resourceType } : {}),
      ...(entry.pageId ? { pageref: entry.pageId } : {}),
    };
  });
  const log = {
    version: '1.2',
    creator: { name: 'Piwi', version: '' },
    pages: [...pages].map(([id, startedDateTime]) => ({ startedDateTime, id, title: '', pageTimings: {} })),
    entries,
  };
  return JSON.stringify({ log }, null, 2);
}

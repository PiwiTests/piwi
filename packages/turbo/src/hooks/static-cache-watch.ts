// keepStaticCache: what a reused context received since its last reset, and whether its HTTP cache can stay.

import { cacheVerdict } from '../static-cache';
import { IncompatibleError, type ServerPage } from './playwright';
import { state } from './state';

/** What a reused context received since its last reset, as keepStaticCache judges it. */
interface CacheWatch {
  responses: ServerPage[];
  /** Its requests that have no response yet. */
  waiting: Set<ServerPage>;
  /**
   * On Chromium, by protocol id, from every session of its tabs and service workers: the responses the browser received
   * over the network (each hop's status and raw headers), the requests' raw headers, and the responses a page or
   * worker received.
   */
  answered: Map<string, Array<{ status: number; headers: Record<string, string> }>>;
  requestHeaders: Map<string, Record<string, string>>;
  delivered: Set<string>;
  /**
   * The requests Chromium sent that have no response, end or failure of their own yet. Playwright reports a request
   * as failed once its document is gone, while a request that outlives its document is still on its way.
   */
  pending: Set<string>;
  /**
   * The requests Playwright counts as favicons and reports no event for: the method of each hop from the first whose URL
   * ends in `/favicon.ico`, and whether the request has finished or failed.
   */
  favicons: Map<string, { methods: Set<string>; done: boolean }>;
  /** Not Chromium: no events show a response the browser cached without a page receiving it. */
  blind: boolean;
}

/** What each reused context received since its last reset, which keepStaticCache judges at the next. */
const watches = new WeakMap<object, CacheWatch>();

/** The protocol sessions keepStaticCache listens to. */
const watchedSessions = new WeakSet<object>();

/** The protocol's headers as `cacheVerdict` reads them: names in lower case, a repeated header's values in one list. */
function lowerCased(headers: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), String(value).replace(/\n/g, ', ')]),
  );
}

type HeaderList = Array<{ name: string; value: string }>;

const headerMap = (list: HeaderList) => Object.fromEntries(list.map(({ name, value }) => [name.toLowerCase(), value]));

/** A promise, or `null` after a second: raw headers that never come count as unknown. */
const withinASecond = <T>(promise: Promise<T>) =>
  Promise.race([promise, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000))]);

/**
 * keepStaticCache: records the requests and responses of a reused context in Playwright's server, from now until each
 * reset judges them, so a response that arrives once its test has ended counts too, and a request still waiting for
 * its response at the reset clears the cache.
 */
export function watchStaticCache(serverContext: ServerPage): void {
  if (watches.has(serverContext)) return;
  const browserName = serverContext._browser?.options?.name;
  if (typeof browserName !== 'string')
    throw new IncompatibleError("Playwright's server context no longer names its browser");
  const received: CacheWatch = {
    responses: [],
    waiting: new Set(),
    answered: new Map(),
    requestHeaders: new Map(),
    delivered: new Set(),
    pending: new Set(),
    favicons: new Map(),
    blind: browserName !== 'chromium',
  };
  watches.set(serverContext, received);
  serverContext.on('request', (request: ServerPage) => received.waiting.add(request));
  serverContext.on('response', (response: ServerPage) => {
    received.responses.push(response);
    if (typeof response?.request !== 'function')
      state.error ??= new IncompatibleError("Playwright's server responses no longer have request()");
    else received.waiting.delete(response.request());
  });
  serverContext.on('requestfailed', (request: ServerPage) => received.waiting.delete(request));
  if (received.blind) return;
  for (const page of serverContext.pages()) watchNetworkManager(page?.delegate?._networkManager, serverContext);
  for (const worker of serviceWorkersOf(serverContext))
    if (worker._networkManager) watchNetworkManager(worker._networkManager, serverContext);
  serverContext.on('page', (page: ServerPage) => {
    try {
      watchNetworkManager(page?.delegate?._networkManager, serverContext);
    } catch (error) {
      state.error ??= error as Error;
    }
  });
}

function serviceWorkersOf(serverContext: ServerPage): ServerPage[] {
  if (typeof serverContext.serviceWorkers !== 'function')
    throw new IncompatibleError("Playwright's server context no longer lists its service workers");
  return serverContext.serviceWorkers();
}

/**
 * A response the browser receives over the network can enter its cache although no page receives it: a request the
 * page aborts as its headers arrive, or one a document makes while the reset replaces it. Chromium's own events show
 * it on the session the request went through, a tab's, a worker's, an out-of-process frame's or a service worker's,
 * all of which Playwright's network managers hold. A request a document starts in `pagehide`, `unload` or
 * `visibilitychange` as it is replaced shows in none of them.
 */
function watchNetworkManager(manager: ServerPage, context: ServerPage): void {
  const sessions = manager?._sessions as Map<ServerPage, unknown> | undefined;
  if (!(sessions instanceof Map) || typeof manager.addSession !== 'function')
    throw new IncompatibleError("Playwright's Chromium network manager no longer holds its sessions");
  hookNetworkSessions(Object.getPrototypeOf(manager));
  for (const session of sessions.keys()) watchSession(session, context);
}

let networkSessionsHooked = false;

/** Watches the sessions a network manager adds later: workers, out-of-process frames, a service worker's own. */
function hookNetworkSessions(proto: ServerPage): void {
  if (networkSessionsHooked) return;
  const addSession = proto.addSession as ((session: ServerPage, ...rest: unknown[]) => Promise<unknown>) | undefined;
  if (typeof addSession !== 'function')
    throw new IncompatibleError("Playwright's Chromium network manager no longer adds its sessions");
  proto.addSession = function (this: ServerPage, session: ServerPage, ...rest: unknown[]) {
    const context = this._page?.browserContext ?? this._serviceWorker?.browserContext;
    try {
      if (context && watches.has(context)) watchSession(session, context);
    } catch (error) {
      state.error ??= error as Error;
    }
    return addSession.call(this, session, ...rest);
  };
  networkSessionsHooked = true;
}

type ProtocolEvent = {
  requestId?: string;
  request?: { url?: string; method?: string };
  headers?: Record<string, string>;
  statusCode?: number;
};

function watchSession(session: ServerPage, context: ServerPage): void {
  if (watchedSessions.has(session)) return;
  if (typeof session?.on !== 'function')
    throw new IncompatibleError("Playwright's Chromium sessions no longer emit the protocol's events");
  watchedSessions.add(session);
  const watch = () => watches.get(context);
  // Playwright's rule, carried across redirects: the request id stays the same from hop to hop.
  session.on('Network.requestWillBeSent', (event: ProtocolEvent) => {
    const received = watch();
    if (!received || !event?.requestId) return;
    received.pending.add(event.requestId);
    const method = event.request?.method ?? 'GET';
    const favicon = received.favicons.get(event.requestId);
    if (favicon) favicon.methods.add(method);
    else if (event.request?.url?.endsWith('/favicon.ico'))
      received.favicons.set(event.requestId, { methods: new Set([method]), done: false });
  });
  const finished = (event: ProtocolEvent) => {
    const received = watch();
    if (!received || !event?.requestId) return;
    received.pending.delete(event.requestId);
    const favicon = received.favicons.get(event.requestId);
    if (favicon) favicon.done = true;
  };
  session.on('Network.loadingFinished', finished);
  session.on('Network.loadingFailed', finished);
  // Each hop's headers join those of the hops before it: a cookie sent on any hop marks the request credentialed.
  session.on('Network.requestWillBeSentExtraInfo', (event: ProtocolEvent) => {
    const received = watch();
    if (!received || !event?.requestId) return;
    const sent = received.requestHeaders.get(event.requestId);
    received.requestHeaders.set(event.requestId, { ...sent, ...lowerCased(event.headers) });
  });
  session.on('Network.responseReceivedExtraInfo', (event: ProtocolEvent) => {
    const received = watch();
    if (!received || !event?.requestId) return;
    const hops = received.answered.get(event.requestId) ?? [];
    hops.push({ status: event.statusCode ?? 0, headers: lowerCased(event.headers) });
    received.answered.set(event.requestId, hops);
  });
  session.on('Network.responseReceived', (event: ProtocolEvent) => {
    const received = watch();
    if (!received || !event?.requestId) return;
    received.delivered.add(event.requestId);
    received.pending.delete(event.requestId);
  });
}

/**
 * Whether the responses a context received since its last reset left nothing in the HTTP cache but static assets.
 * A response that may be static is judged again with its raw headers: the request's cookie and credentials, and the
 * cookie the response sets.
 */
async function onlyStaticAssets(responses: ServerPage[]): Promise<boolean> {
  for (const response of responses) {
    const request = response.request?.();
    if (
      typeof request?.method !== 'function' ||
      typeof request.internalRawRequestHeaders !== 'function' ||
      typeof response.headers !== 'function' ||
      typeof response.internalRawResponseHeaders !== 'function'
    )
      throw new IncompatibleError("Playwright's server responses no longer have the methods keepStaticCache reads");
    const verdict = cacheVerdict(request.method(), response.status(), headerMap(response.headers()));
    if (verdict === 'reusable') return false;
    if (verdict !== 'static') continue;
    const [raw, rawRequest] = await Promise.all([
      withinASecond(response.internalRawResponseHeaders() as Promise<HeaderList>),
      withinASecond(request.internalRawRequestHeaders() as Promise<HeaderList>),
    ]);
    if (!raw || !rawRequest) return false;
    const judged = cacheVerdict(request.method(), response.status(), headerMap(raw), headerMap(rawRequest));
    if (judged !== 'static' && judged !== 'revalidated') return false;
  }
  return true;
}

/** Whether the requests of a context are watched. */
export const watchesStaticCache = (serverContext: ServerPage): boolean => watches.has(serverContext);

/** Whether what a watched context received since its last reset left nothing in the HTTP cache but static assets. */
export async function leftOnlyStaticAssets(serverContext: ServerPage): Promise<boolean> {
  const received = watches.get(serverContext)!;
  // What arrives from here on counts at the next reset.
  const judged = { ...received, waiting: [...received.waiting] };
  received.responses = [];
  received.waiting = new Set();
  received.answered = new Map();
  received.requestHeaders = new Map();
  received.delivered = new Set();
  received.pending = new Set();
  received.favicons = new Map();
  // A request still waiting for its response, a response the browser received that no page received, a favicon
  // still loading or one the browser may serve again (Playwright reports no event for favicons), or a service
  // worker whose network goes unwatched, may have left anything in the cache.
  const unsafeFavicon = [...judged.favicons].some(
    ([id, favicon]) =>
      !favicon.done ||
      (judged.answered.get(id) ?? []).some((hop) =>
        [...favicon.methods].some(
          (method) => cacheVerdict(method, hop.status, hop.headers, judged.requestHeaders.get(id)) === 'reusable',
        ),
      ),
  );
  const unwatchedWorker =
    !judged.blind &&
    serviceWorkersOf(serverContext).some(
      (worker) =>
        ![...((worker._networkManager?._sessions as Map<object, unknown> | undefined)?.keys() ?? [])].some((session) =>
          watchedSessions.has(session),
        ),
    );
  return (
    !judged.blind &&
    !unsafeFavicon &&
    !unwatchedWorker &&
    judged.waiting.length === 0 &&
    judged.pending.size === 0 &&
    [...judged.answered.keys()].every((id) => judged.delivered.has(id)) &&
    (await onlyStaticAssets(judged.responses))
  );
}

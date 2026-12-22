// Experimental hooks into Playwright's server, which runs inside each test worker for a browser the worker launches:
//
//   fast screenshots  adds CDP's `optimizeForSpeed` to Chromium's `Page.captureScreenshot` for PNGs (same pixels,
//                     faster encoding, larger files)
//   retry intervals   replaces the backoff of Playwright's retry loop (assertions, waits, element resolution)
//   fail fast         ends a failing web-first assertion once nothing can change the page before its timeout
//   fast reset        when Playwright resets a reused context, clears the storage of the origins the test visited
//                     through CDP, so the reset has no origin to load, moves the mouse away only from a tab a
//                     pointer acted in, and leaves out the tab's second load of about:blank and its emulation
//                     updates when the test changed neither, left no clock or WebAuthn script, and the next test asks
//                     for the same context options
//   early injection   creates Playwright's injected script and utility script in the utility world of a tab's new
//                     document as soon as its context exists, while the document loads, instead of at its first call
//   fast traces       on Chromium, a traced call returns while its DOM snapshots are taken
//   skip stability wait  pointer actions stop waiting for the element to keep still for two animation frames; the
//                     visible, enabled and hit-target checks stay
//   fast stack traces the worker's stack traces format the frames of Node and of node_modules without looking up a
//                     source map, and with other hooks on, Playwright's server captures no stack for an evaluation's
//                     race against its context's destruction nor for the error of a run's timeout, and one frame
//                     for the error of a Chromium command's failure
//   fast actions      an action's lookup returns its element and is read by a command sent behind it, in place of
//                     three calls; the element's preview waits for a client to be given the handle; and on Chromium
//                     a pointer action asks for its click point behind its last scroll
//   keep static cache when Playwright resets a reused context, leaves its HTTP cache when the last test loaded
//                     nothing the browser could reuse without asking the server but static assets
//   screenshot matches  a screenshot assertion passes without decoding its first capture when that capture's bytes
//                     are the baseline's, or those of a capture that matched the same baseline with the same options
//
// They wrap private internals, so they install only on the Playwright versions they were tested with, check the shape
// of what they wrap, and throw instead of falling back when anything differs.
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { defaultCacheRoot, privateFolder } from './cache-folder';
import { cacheVerdict } from './static-cache';
import { TESTED_VERSIONS } from './versions';

const STOCK_BACKOFF = '[20, 50, 100, 100, 500]';

/* eslint-disable @typescript-eslint/no-explicit-any -- Playwright's server classes have no public types. */
type ServerPage = any;
type Progress = { timeout?: number; log?: (message: string) => void };
type RetryAction = (...args: any[]) => Promise<unknown>;
/* eslint-enable @typescript-eslint/no-explicit-any */

/** What the hooks do in this process right now, and what they have done. */
export const state = {
  installed: false,
  fastScreenshots: false,
  /** Screenshot assertions in progress with no baseline to compare with: what they take becomes the baseline. */
  baselinesBeingWritten: 0,
  retryIntervals: undefined as number[] | undefined,
  failFast: false,
  skipStabilityWait: false,
  fastReset: false,
  keepStaticCache: false,
  /** What each reused context received since its last reset, which keepStaticCache judges at the next. */
  staticCacheResponses: new WeakMap<object, CacheWatch>(),
  screenshotMatches: false,
  earlyInjection: false,
  fastTraces: false,
  fastActions: false,
  /** fastStackTraces' server part: an evaluation's race against its context's destruction captures no stack. */
  lightRaces: false,
  /** fastStackTraces' server part: a call starts with no stack captured for the error of its timeout. */
  lightTimeouts: false,
  /** fastStackTraces' server part, on Chromium: a command is sent with one frame captured for the error of its failure. */
  lightCommands: false,
  /** source-map-support's formatter, which fastStackTraces calls for the frames that may have a source map. */
  sourceMappedStackTrace: undefined as ((error: Error, stack: NodeJS.CallSite[]) => string) | undefined,
  /** Server pages seen in this process: zero after a page was created means the browser runs elsewhere. */
  pagesSeen: 0,
  /** The first internal that did not have the expected shape. */
  error: undefined as Error | undefined,
  frameHooked: false,
  sessionHooked: false,
  tracerHooked: false,
  injectedScriptHooked: false,
  raceHooked: false,
  runHooked: false,
  counters: {
    optimizedScreenshots: 0,
    shortenedRetries: 0,
    failedFast: 0,
    skippedStabilityWaits: 0,
    fastResets: 0,
    skippedPointerResets: 0,
    screenshotMatches: 0,
    rememberedScreenshots: 0,
    keptCaches: 0,
    lightPageResets: 0,
    earlyInjections: 0,
    deferredSnapshots: 0,
    lightRaces: 0,
    lightTimeouts: 0,
    lightCommands: 0,
    fastLookups: 0,
    repeatedLookupReads: 0,
    deferredPreviews: 0,
    earlyPoints: 0,
  },
  elementHooked: false,
  /** Why the element handle's hooks did not fit: the reason the actions of a test that asked for one end with. */
  elementHookFailure: undefined as Error | undefined,
  handleHooked: false,
  /** Why the lookup handle's hook did not fit: the reason the actions of a test with fastActions end with. */
  lookupHookFailure: undefined as Error | undefined,
};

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

/** The protocol's headers as `cacheVerdict` reads them: names in lower case, a repeated header's values in one list. */
function lowerCased(headers: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), String(value).replace(/\n/g, ', ')]),
  );
}

class IncompatibleError extends Error {
  constructor(message: string) {
    super(
      `@piwitests/turbo: ${message}. Turn the experimental hooks off (the \`experimental\` options, or a preset ` +
        'other than max) to run on stock Playwright.',
    );
    this.name = 'TurboIncompatibleError';
  }
}

/** Returns `intervals` when it is a usable retry backoff, throws otherwise. */
export function validIntervals(intervals: unknown): number[] | undefined {
  if (intervals === undefined) return undefined;
  if (
    !Array.isArray(intervals) ||
    !intervals.length ||
    intervals.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0)
  ) {
    throw new Error(
      `@piwitests/turbo: retryIntervals must be a non-empty list of milliseconds, got ${JSON.stringify(intervals)}`,
    );
  }
  return intervals as number[];
}

/** Throws unless `version` is one the hooks were tested with, or `allowUntested`. */
export function checkVersion(version: string, allowUntested = false): void {
  if (TESTED_VERSIONS.includes(version) || allowUntested) return;
  throw new IncompatibleError(
    `the experimental hooks are tested with playwright-core ${TESTED_VERSIONS.join(', ')}, and ${version} is installed. ` +
      'Set PIWI_TURBO_ALLOW_UNTESTED=1 to run them on it anyway',
  );
}

/**
 * A function's source as the shape checks read it: without the numbers esbuild adds to a variable another one's name
 * collides with (`progress2`, `arg: arg2`), which differ from one build of the same code to the next.
 */
export function sourceOf(fn: unknown): string {
  return String(fn)
    .replace(/(?<![.\w$])([A-Za-z_$][\w$]*?)\d+(?![\w$])/g, '$1')
    .replace(/(?<![.\w$])([\w$]+): \1(?![\w$])/g, '$1');
}

/** Requires from the playwright-core instance the installed @playwright/test runs on. */
function playwrightCore(): { version: string; load: NodeJS.Require } {
  const fromTest = createRequire(require.resolve('@playwright/test'));
  const load = createRequire(fromTest.resolve('playwright/package.json'));
  return { version: (load('playwright-core/package.json') as { version: string }).version, load };
}

function loadCore(): { version: string; core: ServerPage } {
  const { version, load } = playwrightCore();
  return { version, core: load('playwright-core/lib/coreBundle') };
}

/** Thrown inside the retry loop to end an assertion the page can no longer satisfy. */
class FailFastError extends Error {
  constructor() {
    super('@piwitests/turbo: nothing can change the page before the timeout');
    this.name = 'FailFastError';
  }
}

const IDLE_CHECK_MS = 250;
/**
 * How long a page must look idle, with nothing happening in it, before an assertion ends: long enough for a message,
 * an event or a frame on its way, which no tracker shows, to arrive.
 */
const IDLE_FOR_MS = 500;
const NO_INFLIGHT_REQUESTS = "Playwright's frames no longer keep their requests in flight in _inflightRequests";

/** The calls from a page into Node code (`exposeFunction`, `exposeBinding`) that have not returned, by page. */
const bindingCalls = new WeakMap<object, number>();

/**
 * What the pages of `frame`'s context have been through, when nothing can change them within `remaining` milliseconds:
 * the same text at two polls means that nothing happened in between. `undefined` when something can change them.
 */
async function idleMark(frame: ServerPage, remaining: number): Promise<string | undefined> {
  // Every page of the context: a popup or another tab can post to the page, or change what it shows.
  const pages: ServerPage[] = frame._page.browserContext.pages();
  if (pages.some((page) => bindingCalls.get(page))) return undefined;
  const frames: ServerPage[] = pages.flatMap((page) => page.frames());
  // Checked as the hook installs: a frame without it here is reported at the next test, and this assertion waits.
  if (frames.some((each) => !(each._inflightRequests instanceof Set))) {
    state.error ??= new IncompatibleError(NO_INFLIGHT_REQUESTS);
    return undefined;
  }
  if (frames.some((each) => each._inflightRequests.size)) return undefined;
  const checks = frames.map(async (each): Promise<number | false> => {
    const context = await each.context('main');
    const injected = await context.injectedScript();
    return await injected.evaluate(
      (_: unknown, ms: number) =>
        (globalThis as { __piwiTurboIdle?: (ms: number) => number | false }).__piwiTurboIdle?.(ms) ?? false,
      remaining,
    );
  });
  const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), IDLE_CHECK_MS));
  try {
    return await Promise.race([
      Promise.all(checks).then((marks) => (marks.includes(false) ? undefined : marks.join())),
      timeout,
    ]);
  } catch {
    return undefined;
  }
}

function hookFailFast(frame: ServerPage, proto: ServerPage): void {
  const { expect, _expectInternal: expectInternal, isNonRetriableError } = proto;
  if (!(frame._inflightRequests instanceof Set)) throw new IncompatibleError(NO_INFLIGHT_REQUESTS);
  if (
    typeof expect !== 'function' ||
    typeof expectInternal !== 'function' ||
    typeof isNonRetriableError !== 'function'
  ) {
    throw new IncompatibleError("Playwright's frame has no expect/_expectInternal/isNonRetriableError");
  }
  const source = sourceOf(expect);
  if (!source.includes('retryWithProgressAndBackoff') || !source.includes('_expectInternal')) {
    throw new IncompatibleError("Playwright's frame.expect no longer polls through _expectInternal");
  }
  const pageProto = Object.getPrototypeOf(frame._page);
  const onBindingCalled = pageProto.onBindingCalled as ((...args: unknown[]) => Promise<void>) | undefined;
  if (typeof onBindingCalled !== 'function' || !sourceOf(onBindingCalled).includes('await PageBinding.dispatch('))
    throw new IncompatibleError("Playwright's server Page no longer awaits a binding's call in onBindingCalled()");
  pageProto.onBindingCalled = async function (this: ServerPage, ...args: unknown[]) {
    bindingCalls.set(this, (bindingCalls.get(this) ?? 0) + 1);
    try {
      return await onBindingCalled.apply(this, args);
    } finally {
      bindingCalls.set(this, bindingCalls.get(this)! - 1);
    }
  };
  const startedAt = new WeakMap<object, number>();
  const idle = new WeakMap<object, { mark: string; since: number }>();
  proto.expect = function (this: ServerPage, progress: Progress, ...rest: unknown[]) {
    startedAt.set(progress, Date.now());
    return expect.call(this, progress, ...rest);
  };
  proto._expectInternal = async function (
    this: ServerPage,
    progress: Progress,
    selector: unknown,
    options: { isNot: boolean },
    lastIntermediateResult: unknown,
    noAbort: boolean,
  ) {
    const result = await expectInternal.call(this, progress, selector, options, lastIntermediateResult, noAbort);
    if (!state.failFast || noAbort || result.matches !== options.isNot) return result;
    const started = startedAt.get(progress);
    const remaining = progress.timeout && started !== undefined ? started + progress.timeout - Date.now() : Infinity;
    const mark = await idleMark(this, remaining);
    const before = idle.get(progress);
    if (mark === undefined) {
      idle.delete(progress);
      return result;
    }
    if (before?.mark !== mark) idle.set(progress, { mark, since: Date.now() });
    if (before?.mark !== mark || Date.now() - before.since < IDLE_FOR_MS) return result;
    state.counters.failedFast++;
    (progress as { log?: (message: string) => void }).log?.(
      '  @piwitests/turbo: nothing can change the page before the timeout, failing now',
    );
    throw new FailFastError();
  };
  // A hook that does not fit ends the action with its reason: Playwright's retry polls through any other error
  // until the timeout.
  proto.isNonRetriableError = function (this: ServerPage, error: unknown) {
    return (
      error instanceof FailFastError || error instanceof IncompatibleError || isNonRetriableError.call(this, error)
    );
  };
}

const CLEARED_STORAGE =
  'local_storage,indexeddb,cache_storage,service_workers,file_systems,websql,shared_storage,storage_buckets';

/** A screenshot assertion without a baseline writes what it takes as the baseline: in the stock encoding. */
function hookBaselines(Page: ServerPage): void {
  const expectScreenshot = Page.prototype.expectScreenshot as
    | ((progress: unknown, options: { expected?: unknown }) => Promise<unknown>)
    | undefined;
  if (typeof expectScreenshot !== 'function')
    throw new IncompatibleError("Playwright's server Page has no expectScreenshot()");
  Page.prototype.expectScreenshot = async function (
    this: ServerPage,
    progress: unknown,
    options: { expected?: unknown },
  ) {
    if (options?.expected) return expectScreenshot.call(this, progress, options);
    state.baselinesBeingWritten++;
    try {
      return await expectScreenshot.call(this, progress, options);
    } finally {
      state.baselinesBeingWritten--;
    }
  };
}

const sha1 = (data: Buffer | string) => createHash('sha1').update(data).digest('hex');

/**
 * The captures known to match a baseline, by a key of the baseline's bytes, the comparison's options and Playwright's
 * version: in memory, and in the cache folder when only this user can write to it.
 */
export const screenshotMatchStore = {
  /** The cache folder; `defaultCacheRoot()` unless set. */
  root: undefined as string | undefined,
  folder: undefined as string | null | undefined,
  known: new Map<string, Set<string>>(),
  /** Forgets what this process read, and keeps the store in `root` from now on. */
  reset(root?: string): void {
    this.root = root;
    this.folder = undefined;
    this.known.clear();
  },
  directory(): string | null {
    if (this.folder === undefined) {
      const root = this.root ?? defaultCacheRoot();
      this.folder = privateFolder(root) ? join(root, 'screenshot-matches') : null;
    }
    return this.folder;
  },
  hashes(key: string): Set<string> {
    let hashes = this.known.get(key);
    if (!hashes) {
      hashes = new Set();
      const folder = this.directory();
      try {
        if (folder) for (const hash of readFileSync(join(folder, key), 'utf8').split('\n')) if (hash) hashes.add(hash);
      } catch {}
      this.known.set(key, hashes);
    }
    return hashes;
  },
  add(key: string, hash: string): void {
    const hashes = this.hashes(key);
    if (hashes.has(hash)) return;
    hashes.add(hash);
    const folder = this.directory();
    try {
      if (folder) {
        mkdirSync(folder, { recursive: true });
        appendFileSync(join(folder, key), `${hash}\n`);
      }
    } catch {}
  },
};

type ScreenshotOptions = { expected?: Buffer; isNot?: boolean; locator?: { frame: ServerPage; selector: string } };

/** Names what the store holds: another number leaves the captures remembered under this one aside. */
const MATCH_FORMAT = '2';

/** The key of a baseline and the options of its comparison; the options that are objects only shape the capture. */
function matchKey(version: string, options: ScreenshotOptions): string {
  const primitives = Object.entries(options)
    .filter(([, value]) => value === null || typeof value !== 'object')
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return sha1([MATCH_FORMAT, version, sha1(options.expected!), JSON.stringify(primitives)].join('\0'));
}

/** The first capture of each screenshot assertion in progress, by its options, and the captures it has asked for. */
const firstCaptures = new WeakMap<object, { capture: Buffer | undefined; asked: number }>();
/** The classes whose captures are hooked. */
const captureClasses = new WeakSet<object>();

/** Gives an assertion its first capture, when it is known, the first time the assertion asks for one. */
function hookCapture(owner: ServerPage, method: string): void {
  const proto = Object.getPrototypeOf(owner);
  if (captureClasses.has(proto)) return;
  const capture = proto[method] as ((...args: unknown[]) => Promise<Buffer>) | undefined;
  if (typeof capture !== 'function') throw new IncompatibleError(`Playwright's screenshots have no ${method}()`);
  // The assertion's options are the last argument, the same object all along: assertions on one page can overlap.
  proto[method] = async function (this: ServerPage, ...args: unknown[]) {
    const first = firstCaptures.get(args[args.length - 1] as object);
    if (first && ++first.asked === 1 && first.capture) return first.capture;
    return capture.apply(this, args);
  };
  captureClasses.add(proto);
}

/**
 * A screenshot assertion against a baseline takes its first capture here, as Playwright's own first attempt takes it,
 * and passes without decoding it when its bytes are the baseline's or those of a capture that matched the same
 * baseline with the same options before. Otherwise Playwright's comparison runs and receives that capture as its
 * first: a capture that passes there at the first attempt is remembered.
 */
function hookScreenshotMatches(Page: ServerPage, version: string): void {
  const expectScreenshot = Page.prototype.expectScreenshot as (
    progress: Progress,
    options: ScreenshotOptions,
  ) => Promise<unknown>;
  Page.prototype.expectScreenshot = async function (this: ServerPage, progress: Progress, options: ScreenshotOptions) {
    if (!state.screenshotMatches || !Buffer.isBuffer(options?.expected) || options.isNot)
      return expectScreenshot.call(this, progress, options);
    // The capture Playwright's first attempt takes: the element's, or the page's after the pre-action checks.
    const owner = options.locator ? options.locator.frame : this.screenshotter;
    const method = options.locator ? 'rafrafTimeoutScreenshotElementWithProgress' : 'screenshotPage';
    hookCapture(owner, method);
    let capture: Buffer | undefined;
    try {
      if (options.locator) capture = await owner[method](progress, options.locator.selector, 0, options);
      else {
        await this.performActionPreChecks(progress);
        capture = await owner[method](progress, options);
      }
    } catch {}
    const key = matchKey(version, options);
    const hash = capture && sha1(capture);
    if (capture && hash && (capture.equals(options.expected) || screenshotMatchStore.hashes(key).has(hash))) {
      state.counters.screenshotMatches++;
      return {};
    }
    // Playwright's comparison takes the capture above as its first, and its own after that.
    const first = { capture, asked: 0 };
    firstCaptures.set(options, first);
    try {
      const result = await expectScreenshot.call(this, progress, options);
      if (hash && first.asked === 1) {
        screenshotMatchStore.add(key, hash);
        state.counters.rememberedScreenshots++;
      }
      return result;
    } finally {
      firstCaptures.delete(options);
    }
  };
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
  if (state.staticCacheResponses.has(serverContext)) return;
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
  state.staticCacheResponses.set(serverContext, received);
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
      if (context && state.staticCacheResponses.has(context)) watchSession(session, context);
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
  const watch = () => state.staticCacheResponses.get(context);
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

/** The protocol sessions keepStaticCache listens to. */
const watchedSessions = new WeakSet<object>();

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

function hookContextReset(core: ServerPage): void {
  const proto = core.server?.BrowserContext?.prototype;
  const resetForReuse = proto?.resetForReuse as ((progress: unknown, params: unknown) => Promise<unknown>) | undefined;
  const setStorageState = proto?.setStorageState as
    | ((progress: unknown, storageState: unknown, mode: string) => Promise<unknown>)
    | undefined;
  if (typeof resetForReuse !== 'function' || typeof setStorageState !== 'function')
    throw new IncompatibleError("Playwright's server BrowserContext has no resetForReuse()/setStorageState()");
  if (!sourceOf(setStorageState).includes('this.clearCache()'))
    throw new IncompatibleError("Playwright's context reset no longer clears the HTTP cache through clearCache()");
  const setStorage = setStorageState;
  const reset = sourceOf(resetForReuse);
  const blank = reset.indexOf('gotoImpl(progress, "about:blank", {})');
  const storage = reset.indexOf('setStorageState(progress, this._options.storageState, "resetForReuse")');
  if (blank < 0 || storage < blank || !sourceOf(setStorageState).includes('this._origins'))
    throw new IncompatibleError("Playwright's context reset no longer runs the steps fastReset expects");
  // fastReset: whether the next test asks for the context options the last one had, which the tab's own reset applies
  // again otherwise, and whether the test left the clock's or WebAuthn's page scripts, which leave the context only after
  // its reset loaded about:blank, so that document still runs them (hookPageReset).
  proto.resetForReuse = function (this: ServerPage, progress: unknown, params: unknown) {
    if (state.fastReset) {
      const options = JSON.stringify(params ?? null);
      sameOptions.set(this, lastOptions.get(this) === options);
      lastOptions.set(this, options);
      pageScriptsLeft.set(this, pageScriptsInstalled(this));
    }
    return resetForReuse.call(this, progress, params);
  };
  // keepStaticCache: the reset leaves the HTTP cache of a context whose last test loaded static assets only.
  proto.setStorageState = async function (this: ServerPage, progress: unknown, storageState: unknown, mode: string) {
    restoringStorage++;
    try {
      const received = state.staticCacheResponses.get(this);
      if (mode !== 'resetForReuse' || !state.keepStaticCache || !received)
        return await resetStorage.call(this, progress, storageState, mode);
      if (state.error) throw state.error;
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
        serviceWorkersOf(this).some(
          (worker) =>
            ![...((worker._networkManager?._sessions as Map<object, unknown> | undefined)?.keys() ?? [])].some(
              (session) => watchedSessions.has(session),
            ),
        );
      const keep =
        !judged.blind &&
        !unsafeFavicon &&
        !unwatchedWorker &&
        judged.waiting.length === 0 &&
        judged.pending.size === 0 &&
        [...judged.answered.keys()].every((id) => judged.delivered.has(id)) &&
        (await onlyStaticAssets(judged.responses));
      if (!keep) return await resetStorage.call(this, progress, storageState, mode);
      this.clearCache = async () => {
        state.counters.keptCaches++;
      };
      try {
        return await resetStorage.call(this, progress, storageState, mode);
      } finally {
        delete this.clearCache;
      }
    } finally {
      restoringStorage--;
    }
  };
  // Playwright's reset restores the storage once the test's other pages are closed and its tab is on about:blank. The
  // storage of every origin the test visited, the tab's session storage included, is cleared here through CDP, so
  // Playwright loads only the configured storage state's origins. With no page left, Playwright opens one and loads
  // each origin to clear it, all but its Cache Storage, cleared after.
  async function resetStorage(this: ServerPage, progress: unknown, storageState: unknown, mode: string) {
    const origins = this._origins as Set<string> | undefined;
    if (mode !== 'resetForReuse' || !state.fastReset || !(origins instanceof Set))
      return setStorage.call(this, progress, storageState, mode);
    const visited = [...origins];
    const session = mainSession(this);
    if (session) {
      state.counters.fastResets++;
      for (const origin of visited)
        await session.send('Storage.clearDataForOrigin', { origin, storageTypes: CLEARED_STORAGE });
      origins.clear();
      return setStorage.call(this, progress, storageState, mode);
    }
    const result = await setStorage.call(this, progress, storageState, mode);
    const opened = mainSession(this);
    if (opened) {
      for (const origin of visited)
        await opened.send('Storage.clearDataForOrigin', { origin, storageTypes: 'cache_storage' });
    }
    return result;
  }
}

/** The context options each reused context was last reset with, as JSON. */
const lastOptions = new WeakMap<object, string>();
/** Whether each reused context's last reset asked for the options of the reset before it. */
const sameOptions = new WeakMap<object, boolean>();
/** Whether each reused context had the clock's or WebAuthn's page scripts when its last reset began. */
const pageScriptsLeft = new WeakMap<object, boolean>();

/** Whether the clock or the WebAuthn credentials of a server context have scripts installed in its pages. */
function pageScriptsInstalled(context: ServerPage): boolean {
  const clockScripts = context.clock?._initScripts;
  const credentials = context.credentials;
  const dispose = sourceOf(credentials?.dispose);
  if (!Array.isArray(clockScripts) || !dispose.includes('this._initScript') || !dispose.includes('this._binding'))
    throw new IncompatibleError(
      "Playwright's clock and WebAuthn credentials no longer keep their page scripts as read",
    );
  return clockScripts.length > 0 || !!credentials._initScript || !!credentials._binding;
}
/** Storage restores in progress: they load documents that run no action. */
let restoringStorage = 0;

/** Whether the test left the tab's own viewport, media and extra headers alone. */
function untouchedEmulation(page: ServerPage): boolean {
  const media = (page._emulatedMedia ?? {}) as Record<string, unknown>;
  return (
    page._emulatedSize === undefined &&
    page._extraHTTPHeaders === undefined &&
    Object.values(media).every((value) => value === undefined)
  );
}

/**
 * fastReset: the context's reset has just loaded about:blank in the tab, so the tab's own reset loads it again and
 * applies the context's viewport and media to it again only when the test changed them, left the clock's or WebAuthn's
 * scripts in that document, or the next test asks for other context options. Its mouse reset always runs.
 */
function hookPageReset(Page: ServerPage): void {
  const reset = Page.prototype.resetForReuse as ((progress: unknown) => Promise<void>) | undefined;
  const source = sourceOf(reset);
  if (
    typeof reset !== 'function' ||
    !source.includes('gotoImpl(progress, "about:blank", {})') ||
    !source.includes('this.delegate.resetForReuse(progress)') ||
    !['_emulatedSize', '_emulatedMedia', '_extraHTTPHeaders'].every((field) => source.includes(`this.${field} =`))
  ) {
    throw new IncompatibleError("Playwright's page reset no longer loads about:blank, then resets emulation and input");
  }
  Page.prototype.resetForReuse = function (this: ServerPage, progress: unknown) {
    if (
      state.fastReset &&
      isChromium(this) &&
      sameOptions.get(this.browserContext) &&
      pageScriptsLeft.get(this.browserContext) === false &&
      untouchedEmulation(this) &&
      this.mainFrame().url() === 'about:blank'
    ) {
      state.counters.lightPageResets++;
      return this.delegate.resetForReuse(progress);
    }
    return reset.call(this, progress);
  };
}

/** The selector registry each injected script created early was built with, until its first call. */
const earlyScripts = new WeakMap<object, string>();

/** The custom selector engines and test id attribute an injected script built in `context` now holds. */
function registryOf(context: ServerPage): string {
  const registry = context.frame._page.browserContext.selectors();
  return `${[...registry._engines.keys()].join(',')}\0${registry.testIdAttributeName()}`;
}

/**
 * Playwright builds the selector engines and test id attribute registered at that moment into an injected script, and
 * never updates it. An injected script created early whose registry changed before its first call is created again at
 * that call, as Playwright creates it.
 */
function hookInjectedScript(proto: ServerPage): void {
  const injectedScript = proto.injectedScript as (() => Promise<ServerPage>) | undefined;
  const source = sourceOf(injectedScript);
  if (
    typeof injectedScript !== 'function' ||
    !source.includes('selectorsRegistry._engines') ||
    !source.includes('selectorsRegistry.testIdAttributeName()') ||
    !source.includes('this._injectedScriptPromise')
  ) {
    throw new IncompatibleError("Playwright's injected script no longer reads the selector registry as it is created");
  }
  proto.injectedScript = function (this: ServerPage) {
    const built = earlyScripts.get(this);
    if (built !== undefined) {
      earlyScripts.delete(this);
      if (built !== registryOf(this)) {
        const stale = this._injectedScriptPromise as Promise<ServerPage> | undefined;
        this._injectedScriptPromise = undefined;
        stale?.then((handle) => handle.dispose()).catch(() => {});
      }
    }
    return injectedScript.call(this);
  };
  state.injectedScriptHooked = true;
}

/**
 * earlyInjection: the utility world of a tab's new document, where Playwright's actions and assertions run, gets its
 * injected script and utility script as soon as it exists, while the document loads, rather than at its first call.
 */
function hookEarlyInjection(proto: ServerPage): void {
  const contextCreated = proto.contextCreated as ((world: string, context: ServerPage) => void) | undefined;
  if (typeof contextCreated !== 'function') throw new IncompatibleError("Playwright's frame has no contextCreated()");
  proto.contextCreated = function (this: ServerPage, world: string, context: ServerPage) {
    contextCreated.call(this, world, context);
    if (!state.earlyInjection || world !== 'utility' || restoringStorage || this.url() === 'about:blank') return;
    if (this !== this._page?.mainFrame?.()) return;
    if (typeof context?.injectedScript !== 'function' || typeof context._utilityScript !== 'function') {
      state.error ??= new IncompatibleError("Playwright's execution context has no injectedScript()/_utilityScript()");
      return;
    }
    try {
      if (!state.injectedScriptHooked) hookInjectedScript(Object.getPrototypeOf(context));
    } catch (error) {
      state.error ??= error as Error;
      return;
    }
    state.counters.earlyInjections++;
    // A document replaced before they are created rejects them: its context is gone with it.
    context
      .injectedScript()
      .then(() => context._utilityScript())
      .catch(() => {});
    earlyScripts.set(context, registryOf(context));
  };
}

/** Whether Playwright shows its internal stack frames in the errors it gives (`PWDEBUGIMPL`, its own tests). */
export function internalFramesShown(): boolean {
  const utils = playwrightCore().load('playwright-core/lib/coreBundle').utils as
    | { showInternalStackFrames?: () => boolean; isUnderTest?: () => boolean }
    | undefined;
  if (typeof utils?.showInternalStackFrames !== 'function' || typeof utils.isUnderTest !== 'function')
    throw new IncompatibleError('playwright-core has no showInternalStackFrames()/isUnderTest()');
  return utils.showInternalStackFrames() || utils.isUnderTest();
}

/**
 * fastStackTraces, with other hooks on: every evaluation in a page races its context's destruction, and the race
 * captures a stack of the server's frames as it starts (Playwright 1.64 and 1.65 format it there too), in case it must
 * clone the destruction's error with it. The client gives a failed call the test's own frames, so the test's error
 * reads the same without it; a trace records the server's error with no internal frames. The race captures no stack
 * instead.
 */
function hookContextRaces(proto: ServerPage): void {
  const contextCreated = proto.contextCreated as ((world: string, context: ServerPage) => void) | undefined;
  if (typeof contextCreated !== 'function') throw new IncompatibleError("Playwright's frame has no contextCreated()");
  proto.contextCreated = function (this: ServerPage, world: string, context: ServerPage) {
    if (!state.raceHooked) {
      try {
        hookContextRace(context);
      } catch (error) {
        state.error ??= error as Error;
      }
    }
    return contextCreated.call(this, world, context);
  };
}

function hookContextRace(context: ServerPage): void {
  let owner = context && Object.getPrototypeOf(context);
  while (owner && !Object.prototype.hasOwnProperty.call(owner, 'raceAgainstContextDestroyed'))
    owner = Object.getPrototypeOf(owner);
  const race = owner?.raceAgainstContextDestroyed as ((promise: Promise<unknown>) => Promise<unknown>) | undefined;
  const scope = context?._contextDestroyedScope;
  const scopeRace = scope && Object.getPrototypeOf(scope)._race;
  const scopeSource = sourceOf(scopeRace);
  // 1.64 and 1.65 format the stack at once (`new Error().stack`), 1.66 keeps the error and formats it as it clones it.
  const capture = scopeSource.indexOf('new Error()');
  if (
    typeof race !== 'function' ||
    !sourceOf(race).includes('this._contextDestroyedScope.race(promise)') ||
    !sourceOf(Object.getPrototypeOf(scope).race).includes('return this._race(') ||
    typeof scopeRace !== 'function' ||
    capture < 0
  ) {
    throw new IncompatibleError(
      "Playwright's race against a destroyed context no longer captures its stack as it starts",
    );
  }
  // The stack is captured before the race's first await: everything the race runs until then runs at a limit of 0,
  // its stack capture and the promises it creates.
  if (scopeSource.slice(0, capture).includes('await '))
    throw new IncompatibleError("Playwright's race against a destroyed context awaits before it captures its stack");
  owner.raceAgainstContextDestroyed = function (this: ServerPage, promise: Promise<unknown>) {
    if (!state.lightRaces) return race.call(this, promise);
    state.counters.lightRaces++;
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try {
      return race.call(this, promise);
    } finally {
      Error.stackTraceLimit = limit;
    }
  };
  state.raceHooked = true;
}

/**
 * fastStackTraces, in Playwright's server: for each run that has a timeout, Playwright prepares the error of that
 * timeout, whose stack only a run that times out reports: the instrumentation before and after every call, and the
 * call itself when it has a timeout. The call runner is reached from the first one a dispatcher creates.
 */
function hookCallRunners(core: ServerPage): void {
  let owner = core.server?.PageDispatcher?.prototype;
  while (owner && !Object.prototype.hasOwnProperty.call(owner, 'createProgressController'))
    owner = Object.getPrototypeOf(owner);
  const create = owner?.createProgressController as ((...args: unknown[]) => ServerPage) | undefined;
  if (typeof create !== 'function')
    throw new IncompatibleError("Playwright's dispatchers have no createProgressController()");
  owner.createProgressController = function (this: ServerPage, ...args: unknown[]) {
    const controller = create.apply(this, args);
    if (!state.runHooked) {
      try {
        hookCallRunner(Object.getPrototypeOf(controller));
      } catch (error) {
        state.error ??= error as Error;
      }
    }
    return controller;
  };
}

function hookCallRunner(proto: ServerPage): void {
  const run = proto?.run as ((task: (progress: unknown) => unknown, timeout?: number) => Promise<unknown>) | undefined;
  const source = sourceOf(run);
  const prepared = source.indexOf('new TimeoutError(');
  const started = source.indexOf('await task(');
  // The error is made before the task starts, and the run awaits nothing before the task.
  if (typeof run !== 'function' || prepared < 0 || started < prepared || source.indexOf('await ') !== started)
    throw new IncompatibleError("Playwright's calls no longer prepare their timeout's error before their task starts");
  proto.run = function (this: ServerPage, task: (progress: unknown) => unknown, timeout?: number) {
    // A run without a timeout prepares no error.
    if (!state.lightTimeouts || !timeout) return run.call(this, task, timeout);
    state.counters.lightTimeouts++;
    const limit = Error.stackTraceLimit;
    let restored = false;
    // The limit is back before the task runs: the errors it makes capture their stack.
    const restore = () => {
      if (restored) return;
      restored = true;
      Error.stackTraceLimit = limit;
    };
    Error.stackTraceLimit = 0;
    try {
      return run.call(
        this,
        (progress: unknown) => {
          restore();
          return task(progress);
        },
        timeout,
      );
    } finally {
      restore();
    }
  };
  state.runHooked = true;
}

/** fastTraces: wraps the DOM snapshots of the trace of a server page's context (`hookSnapshots`). */
function hookTracer(page: ServerPage): void {
  hookSnapshots(page.browserContext?.tracing);
  state.tracerHooked = true;
}

/** At most this many DOM snapshots of a trace in flight: one more is taken the stock way, holding its call. */
const MAX_PENDING_SNAPSHOTS = 20;
/** How long a snapshot in flight holds the calls that wait for it, as long as Playwright waits for one. */
const SNAPSHOT_WAIT_MS = 3_000;
/**
 * The calls whose own before-snapshot may be left in flight. Each acts on its frame through that frame's protocol
 * session, after the snapshot's request, or sends input only after the snapshot Playwright awaits right before input
 * or a round trip to the page, so the page takes the snapshot first.
 */
const SNAPSHOT_FREE_CALLS = new Set([
  ...['Frame', 'ElementHandle'].flatMap((type) =>
    [
      'check',
      'click',
      'dblclick',
      'dispatchEvent',
      'evalOnSelector',
      'evalOnSelectorAll',
      'evaluateExpression',
      'evaluateExpressionHandle',
      'fill',
      'focus',
      'getAttribute',
      'hover',
      'innerHTML',
      'innerText',
      'inputValue',
      'isChecked',
      'isDisabled',
      'isEditable',
      'isEnabled',
      'isHidden',
      'isVisible',
      'press',
      'querySelector',
      'querySelectorAll',
      'selectOption',
      'setInputFiles',
      'tap',
      'textContent',
      'type',
      'uncheck',
      'waitForSelector',
    ].map((method) => `${type}.${method}`),
  ),
  'Frame.blur',
  'Frame.content',
  'Frame.expect',
  'Frame.queryCount',
  'Frame.waitForFunction',
  'Frame.waitForTimeout',
  'ElementHandle.boundingBox',
  'ElementHandle.scrollIntoViewIfNeeded',
  'ElementHandle.waitForElementState',
  'JSHandle.evaluateExpression',
  'JSHandle.evaluateExpressionHandle',
]);
/**
 * The calls that wait for the snapshots in flight before they start: those that reach the page outside the order of
 * its protocol session (navigation, closing, the page's own input, rendering, emulation, a CDP session the test
 * opened), and the trace's stop, which writes what the trace holds.
 */
const SNAPSHOT_BARRIER_CALLS = new Set([
  'Frame.goto',
  'Frame.dragAndDrop',
  'Frame.drop',
  'Page.reload',
  'Page.goBack',
  'Page.goForward',
  'Page.close',
  'Page.keyboardDown',
  'Page.keyboardUp',
  'Page.keyboardInsertText',
  'Page.keyboardType',
  'Page.keyboardPress',
  'Page.mouseMove',
  'Page.mouseDown',
  'Page.mouseUp',
  'Page.mouseClick',
  'Page.mouseWheel',
  'Page.touchscreenTap',
  'Page.screenshot',
  'Page.expectScreenshot',
  'ElementHandle.screenshot',
  'Page.setViewportSize',
  'Page.emulateMedia',
  'BrowserContext.close',
  'CDPSession.send',
  'Tracing.tracingStopChunk',
  'Tracing.tracingStop',
]);
/** The DOM snapshots in flight, per trace recorder; each leaves the set when taken, or after `SNAPSHOT_WAIT_MS`. */
const pendingSnapshots = new WeakMap<object, Set<Promise<void>>>();
/** The trace recorder prototypes hookSnapshots has wrapped. */
const snapshotsHooked = new WeakSet<object>();

/**
 * fastTraces, on Chromium: the DOM snapshot a trace takes after a call, and before a call in `SNAPSHOT_FREE_CALLS`, is
 * left in flight rather than awaited, when it is the only capture of that phase (no screen or aria snapshots, no
 * coverage). A call in `SNAPSHOT_BARRIER_CALLS` waits for the snapshots in flight first. The snapshot taken right
 * before an action's input is awaited as in stock.
 */
function hookSnapshots(tracing: ServerPage): void {
  const proto = tracing && Object.getPrototypeOf(tracing);
  if (proto && snapshotsHooked.has(proto)) return;
  const capture = proto?._captureSnapshot as
    | ((progress: ServerPage, sdkObject: ServerPage, phase: string) => Promise<void>)
    | undefined;
  const onBeforeCall = proto?.onBeforeCall as ((...args: unknown[]) => Promise<void>) | undefined;
  const captureSource = sourceOf(capture);
  if (
    typeof capture !== 'function' ||
    typeof onBeforeCall !== 'function' ||
    !sourceOf(onBeforeCall).includes('return this._captureSnapshot(progress, sdkObject, "before")') ||
    !sourceOf(proto.onAfterCall).includes('return this._captureSnapshot(progress, sdkObject, "after")') ||
    !sourceOf(proto.onBeforeInputAction).includes('return this._captureSnapshot(progress, sdkObject, "action")') ||
    !captureSource.includes('this._snapshotter.captureSnapshot(page, progress.metadata.id, phase') ||
    !captureSource.includes('const options = this._state?.options;') ||
    !captureSource.includes('options?.snapshotScreen') ||
    !captureSource.includes('options?.snapshotAria') ||
    !captureSource.includes('this._captureCoverage(') ||
    !sourceOf(proto._captureCoverage).includes('this._coverageRecorder')
  ) {
    throw new IncompatibleError(
      "Playwright's trace recorder no longer takes its DOM snapshots the way fastTraces expects",
    );
  }
  proto._captureSnapshot = function (this: ServerPage, progress: ServerPage, sdkObject: ServerPage, phase: string) {
    const { type, method } = progress.metadata ?? {};
    const options = this._state?.options;
    let pending = pendingSnapshots.get(this);
    if (
      !state.fastTraces ||
      (phase !== 'after' && !(phase === 'before' && SNAPSHOT_FREE_CALLS.has(`${type}.${method}`))) ||
      !isChromium(sdkObject.attribution?.page ?? {}) ||
      options?.snapshotScreen ||
      options?.snapshotAria ||
      this._coverageRecorder ||
      (pending?.size ?? 0) >= MAX_PENDING_SNAPSHOTS
    ) {
      return capture.call(this, progress, sdkObject, phase);
    }
    if (!pending) pendingSnapshots.set(this, (pending = new Set()));
    const snapshots = pending;
    state.counters.deferredSnapshots++;
    const snapshot = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, SNAPSHOT_WAIT_MS);
      timer.unref();
      void capture
        .call(this, progress, sdkObject, phase)
        .catch(() => {})
        .then(() => {
          clearTimeout(timer);
          resolve();
        });
    });
    snapshots.add(snapshot);
    void snapshot.then(() => snapshots.delete(snapshot));
    return Promise.resolve();
  };
  proto.onBeforeCall = function (this: ServerPage, progress: ServerPage, ...rest: unknown[]) {
    const { type, method } = progress.metadata ?? {};
    const pending = pendingSnapshots.get(this);
    if (!pending?.size || !SNAPSHOT_BARRIER_CALLS.has(`${type}.${method}`))
      return onBeforeCall.call(this, progress, ...rest);
    return Promise.all(pending).then(() => onBeforeCall.call(this, progress, ...rest));
  };
  snapshotsHooked.add(proto);
}

/** The CDP session of a server context's first page, on Chromium. */
function mainSession(context: ServerPage): ServerPage {
  return context.pages?.()[0]?.delegate?._mainFrameSession?._client;
}

function hookElementHandle(handle: ServerPage): void {
  const proto = Object.getPrototypeOf(handle);
  const evaluateInUtility = proto.evaluateInUtility as ((fn: unknown, arg: unknown) => Promise<unknown>) | undefined;
  if (typeof evaluateInUtility !== 'function' || typeof proto._performPointerAction !== 'function') {
    throw new IncompatibleError("Playwright's element handle has no evaluateInUtility/_performPointerAction");
  }
  if (!sourceOf(proto._performPointerAction).includes('checkElementStates(node, elementStates')) {
    throw new IncompatibleError("Playwright's pointer action no longer checks its element states in one call");
  }
  proto.evaluateInUtility = function (this: ServerPage, fn: unknown, arg: unknown) {
    const states = (arg as { elementStates?: unknown } | undefined)?.elementStates;
    if (state.skipStabilityWait && Array.isArray(states) && states.includes('stable')) {
      state.counters.skippedStabilityWaits++;
      return evaluateInUtility.call(this, fn, {
        ...(arg as object),
        elementStates: states.filter((each) => each !== 'stable'),
      });
    }
    return evaluateInUtility.call(this, fn, arg);
  };
  hookPreviews(handle, proto);
  hookClickPoint(proto);
  state.elementHooked = true;
}

/** The element handles whose preview waits for a client to be given the handle. */
const deferredPreviews = new WeakSet<object>();

/**
 * fastActions: Playwright asks the page for a preview of every element handle it creates, the element of each action
 * included. The handles of its utility world are its own: theirs is asked for when a client is given one, and
 * before a file chooser is made of one.
 */
function hookPreviews(handle: ServerPage, proto: ServerPage): void {
  const initialize = proto._initializePreview as (() => Promise<void>) | undefined;
  const setCallback = Object.getPrototypeOf(proto)?._setPreviewCallback as ((callback: unknown) => void) | undefined;
  if (
    typeof initialize !== 'function' ||
    typeof setCallback !== 'function' ||
    !sourceOf(handle.constructor).includes('this._initializePreview()')
  )
    throw new IncompatibleError("Playwright's element handles no longer ask for their preview as they are created");
  const page = handle._page ? Object.getPrototypeOf(handle._page) : undefined;
  const fileChooserOpened = page?._onFileChooserOpened as ((opened: ServerPage) => Promise<void>) | undefined;
  if (typeof fileChooserOpened !== 'function' || !sourceOf(fileChooserOpened).includes('new FileChooser(handle'))
    throw new IncompatibleError("Playwright's page no longer makes a file chooser of the element handle it is given");
  proto._initializePreview = function (this: ServerPage) {
    if (!state.fastActions || this._context?.world !== 'utility') return initialize.call(this);
    state.counters.deferredPreviews++;
    deferredPreviews.add(this);
    return Promise.resolve();
  };
  proto._setPreviewCallback = function (this: ServerPage, callback: unknown) {
    setCallback.call(this, callback);
    if (deferredPreviews.delete(this)) initialize.call(this).catch(() => {});
  };
  // A file chooser's element is given to the client as the chooser opens: its preview is there before.
  page._onFileChooserOpened = async function (this: ServerPage, opened: ServerPage) {
    if (deferredPreviews.delete(opened)) await initialize.call(opened).catch(() => {});
    return fileChooserOpened.call(this, opened);
  };
}

/**
 * The pointer actions in progress: the click point each asked for behind its last scroll, and the scrolls it makes
 * before that one.
 */
const pointerActions = new WeakMap<object, { point?: Promise<unknown>; earlier: number }>();

/**
 * fastActions, on Chromium: a pointer action scrolls its element into view, waits for the answer, then asks for the
 * point to click. Both commands go to the same session, which runs them in order: the point is asked for right
 * behind the scroll, and both answers arrive together.
 */
function hookClickPoint(proto: ServerPage): void {
  const perform = proto._performPointerAction as (...args: unknown[]) => Promise<unknown>;
  const scroll = proto._scrollRectIntoViewIfNeeded as
    | ((progress: unknown, rect: unknown) => Promise<unknown>)
    | undefined;
  const clickablePoint = proto._clickablePoint as ((progress: unknown) => Promise<unknown>) | undefined;
  const action = sourceOf(perform);
  const scrolled = action.lastIndexOf('await doScrollIntoView(');
  if (
    typeof scroll !== 'function' ||
    typeof clickablePoint !== 'function' ||
    !action.includes('return await this._scrollRectIntoViewIfNeeded(') ||
    scrolled < 0 ||
    action.indexOf('await this._clickablePoint(progress)') < scrolled ||
    action.split('await doScrollIntoView(').length !== 3 ||
    !/if \(this\._frame\.parentFrame\(\)\) \{\s*await doScrollIntoView\(/.test(action) ||
    !sourceOf(scroll).includes('this._page.delegate.scrollRectIntoViewIfNeeded(this, rect)') ||
    !sourceOf(clickablePoint).includes('this._page.delegate.getContentQuads(this)')
  )
    throw new IncompatibleError("Playwright's pointer action no longer scrolls, then asks for its click point");
  proto._performPointerAction = async function (this: ServerPage, ...args: unknown[]) {
    if (!state.fastActions || !isChromium(this._page ?? {})) return perform.apply(this, args);
    // In a child frame, a first scroll brings the element into view before its states are checked.
    pointerActions.set(this, { earlier: this._frame?.parentFrame?.() ? 1 : 0 });
    try {
      return await perform.apply(this, args);
    } finally {
      pointerActions.delete(this);
    }
  };
  proto._scrollRectIntoViewIfNeeded = function (this: ServerPage, progress: unknown, rect: unknown) {
    const result = scroll.call(this, progress, rect);
    const pointer = pointerActions.get(this);
    if (pointer && pointer.earlier > 0) {
      pointer.earlier--;
    } else if (pointer) {
      // The point of a scroll before this one is that of another position.
      pointer.point = rect === undefined ? clickablePoint.call(this, progress) : undefined;
      pointer.point?.catch(() => {});
    }
    return result;
  };
  proto._clickablePoint = function (this: ServerPage, progress: unknown) {
    const pointer = pointerActions.get(this);
    const early = pointer?.point;
    if (!pointer || !early) return clickablePoint.call(this, progress);
    pointer.point = undefined;
    state.counters.earlyPoints++;
    return early;
  };
}

/** What an action's lookup found, beside its element. */
type Found = { log: string; success: boolean; box?: unknown };

/** The lookups in flight, by token: the reads sent behind each, one for each frame the lookup ran in. */
const lookupReads = new Map<
  number,
  Array<{ injected: ServerPage; read: Promise<{ found?: Found; error?: unknown }> }>
>();
let lastLookup = 0;

/** The result of the page function of an action's lookup, as Playwright writes it. */
const LOOKUP_RESULT = /success: !!\w+, element: \w+, box:/;

/** In the page: what the lookup of `token` kept there, taken out. */
const takeFound = (injected: { __piwiTurboFound?: Map<number, Found> }, token: number): Found | undefined => {
  const found = injected.__piwiTurboFound?.get(token);
  injected.__piwiTurboFound?.delete(token);
  return found;
};

/**
 * In the page: Playwright's own lookup function, whose element is the result, and whose log and box stay in the page
 * under the lookup's token.
 */
const lookupInPage = (text: string) =>
  `(scope, wrapped) => { const found = (${text})(scope, wrapped.arg); ` +
  '(scope.injected.__piwiTurboFound ??= new Map()).set(wrapped.piwiTurboLookup, ' +
  '{ log: found.log, success: found.success, box: found.box }); return found.element; }';

/**
 * fastActions: an action looks its element up, then reads the lookup's result in two more calls: its log and box,
 * then its element. The lookup returns the element itself, and what Playwright logs about it is read by a command
 * sent right behind the lookup, so both answers arrive together.
 */
function hookLookup(frame: ServerPage, retryIfNotConnected: unknown): void {
  const proto = frame.selectors ? Object.getPrototypeOf(frame.selectors) : undefined;
  const callOnSelectorHandle = proto?.callOnSelectorHandle as
    | ((target: unknown, pageFunction: unknown, arg: unknown) => Promise<ServerPage>)
    | undefined;
  if (typeof callOnSelectorHandle !== 'function' || typeof proto._callOnSelectorInternal !== 'function')
    throw new IncompatibleError("Playwright's frame selectors have no callOnSelectorHandle/_callOnSelectorInternal");
  const internal = sourceOf(proto._callOnSelectorInternal);
  const reader = sourceOf(retryIfNotConnected);
  if (
    !internal.includes('functionText: String(pageFunction), arg') ||
    !internal.includes('injected.eval("(" + params.functionText + ")")') ||
    !internal.includes('func({ injected, elements') ||
    !internal.includes('}, params.arg)')
  )
    throw new IncompatibleError("Playwright's selector calls no longer pass their function and argument to the page");
  if (
    !LOOKUP_RESULT.test(String(retryIfNotConnected)) ||
    !reader.includes('.evaluate((r) => ({ log: r.log, success: r.success, box: r.box }))') ||
    !reader.includes('.evaluateHandle((r) => r.element)')
  )
    throw new IncompatibleError("Playwright's actions no longer read their lookup's log, box and element in two calls");
  proto.callOnSelectorHandle = async function (this: ServerPage, target: unknown, pageFunction: unknown, arg: unknown) {
    const text = state.fastActions ? String(pageFunction) : '';
    if (!LOOKUP_RESULT.test(text)) return callOnSelectorHandle.call(this, target, pageFunction, arg);
    // The handle class is reached from the result of the first lookup.
    if (!state.handleHooked) {
      const resolved = await callOnSelectorHandle.call(this, target, pageFunction, arg);
      if (resolved?.result) {
        if (!state.lookupHookFailure) {
          try {
            hookLookupHandle(resolved.result);
          } catch (error) {
            state.lookupHookFailure = error as Error;
            state.error ??= state.lookupHookFailure;
          }
        }
        if (state.lookupHookFailure) {
          resolved.result.dispose();
          throw state.lookupHookFailure;
        }
      }
      return resolved;
    }
    const token = ++lastLookup;
    const reads: NonNullable<ReturnType<typeof lookupReads.get>> = [];
    lookupReads.set(token, reads);
    try {
      const inPage = { toString: () => lookupInPage(text) };
      const resolved = await callOnSelectorHandle.call(this, target, inPage, { piwiTurboLookup: token, arg });
      if (!resolved) return resolved;
      const element = resolved.result;
      let taken = false;
      try {
        // A lookup through several frames is read in the frame that answered: another may never answer.
        const answered = reads.filter(({ injected }) => injected._context?.frame === resolved.frame);
        const found = await foundBy(answered.length ? answered : reads, token);
        state.counters.fastLookups++;
        // What Playwright reads from the lookup's result: its log and box, then its element.
        const result = {
          evaluate: async () => found,
          evaluateHandle: async () => {
            taken = true;
            return element;
          },
          dispose: () => {
            if (!taken) element.dispose();
          },
        };
        return { ...resolved, result };
      } catch (error) {
        element.dispose();
        if (error instanceof IncompatibleError) state.error ??= error;
        throw error;
      }
    } finally {
      lookupReads.delete(token);
    }
  };
}

/** What the lookup of `token` found, from the reads sent behind it. */
async function foundBy(reads: NonNullable<ReturnType<typeof lookupReads.get>>, token: number): Promise<Found> {
  let failure: unknown;
  for (const { read } of reads) {
    const { found, error } = await read;
    if (found) return found;
    failure ??= error;
  }
  if (failure) throw failure;
  // A read that ran before its lookup found nothing: it is sent again.
  state.counters.repeatedLookupReads++;
  for (const { injected } of reads) {
    const found = (await injected.evaluate(takeFound, token)) as Found | undefined;
    if (found) return found;
  }
  throw new IncompatibleError("Playwright's action lookup kept nothing in the page for fastActions to read");
}

/** The handle classes whose evaluateHandle sends the read of a lookup. */
const lookupHandles = new WeakSet<object>();

/** Sends the read of what a lookup found right behind the lookup, on the injected script's handle. */
function hookLookupHandle(handle: ServerPage): void {
  const proto = Object.getPrototypeOf(handle);
  // Lookups that overlap before the class is hooked each reach here with it.
  if (lookupHandles.has(proto)) {
    state.handleHooked = true;
    return;
  }
  const evaluateHandle = proto?.evaluateHandle as
    | ((pageFunction: unknown, arg: unknown) => Promise<unknown>)
    | undefined;
  if (
    typeof evaluateHandle !== 'function' ||
    typeof proto.evaluate !== 'function' ||
    typeof proto.dispose !== 'function'
  )
    throw new IncompatibleError("Playwright's handles have no evaluate/evaluateHandle/dispose");
  proto.evaluateHandle = function (this: ServerPage, pageFunction: unknown, arg: unknown) {
    const result = evaluateHandle.call(this, pageFunction, arg);
    const token = (arg as { arg?: { piwiTurboLookup?: number } } | undefined)?.arg?.piwiTurboLookup;
    const reads = token === undefined ? undefined : lookupReads.get(token);
    if (reads) {
      const read = (this.evaluate(takeFound, token) as Promise<Found | undefined>).then(
        (found) => ({ found }),
        (error: unknown) => ({ error }),
      );
      reads.push({ injected: this, read });
    }
    return result;
  };
  lookupHandles.add(proto);
  state.handleHooked = true;
}

function hookFrame(frame: ServerPage): void {
  const proto = Object.getPrototypeOf(frame);
  const original = proto.retryWithProgressAndBackoff as
    | ((progress: Progress, action: RetryAction) => Promise<unknown>)
    | undefined;
  if (typeof original !== 'function' || typeof proto.retryWithProgressAndTimeouts !== 'function') {
    throw new IncompatibleError("Playwright's frame has no retryWithProgressAndBackoff/retryWithProgressAndTimeouts");
  }
  if (!sourceOf(original).includes(STOCK_BACKOFF))
    throw new IncompatibleError(`Playwright's retry backoff is not ${STOCK_BACKOFF}`);
  proto.retryWithProgressAndBackoff = function retryWithProgressAndBackoff(
    this: ServerPage,
    progress: Progress,
    action: RetryAction,
  ) {
    if (!state.retryIntervals) return original.call(this, progress, action);
    state.counters.shortenedRetries++;
    const intervals = [...state.retryIntervals];
    // As in stock Playwright: no interval longer than a fifth of the timeout.
    if (progress.timeout) {
      while (intervals.length > 1 && intervals[intervals.length - 1]! > progress.timeout / 5) intervals.pop();
    }
    return this.retryWithProgressAndTimeouts(progress, intervals, action);
  };
  hookFailFast(frame, proto);
  hookEarlyInjection(proto);
  hookContextRaces(proto);
  const retryIfNotConnected = proto._retryWithProgressIfNotConnected as
    | ((progress: Progress, target: unknown, options: unknown, action: RetryAction) => Promise<unknown>)
    | undefined;
  if (typeof retryIfNotConnected !== 'function') {
    throw new IncompatibleError("Playwright's frame has no _retryWithProgressIfNotConnected");
  }
  hookLookup(frame, retryIfNotConnected);
  // The element handle class is reached from the first action's handle.
  proto._retryWithProgressIfNotConnected = function (
    this: ServerPage,
    progress: Progress,
    target: unknown,
    options: unknown,
    action: RetryAction,
  ) {
    return retryIfNotConnected.call(
      this,
      progress,
      target,
      options,
      (inner: unknown, handle: unknown, ...rest: unknown[]) => {
        if (!state.elementHooked) {
          if (!state.elementHookFailure) {
            try {
              hookElementHandle(handle);
            } catch (error) {
              state.elementHookFailure = error as Error;
              state.error ??= state.elementHookFailure;
            }
          }
          if (state.elementHookFailure && (state.skipStabilityWait || state.fastActions))
            throw state.elementHookFailure;
        }
        return action(inner, handle, ...rest);
      },
    );
  };
  state.frameHooked = true;
}

function hookChromiumSession(page: ServerPage): void {
  const delegate = page.delegate;
  const session = delegate?._mainFrameSession?._client;
  if (!session) throw new IncompatibleError("Chromium's page has no main frame CDP session");
  if (!sourceOf(delegate.takeScreenshot).includes('"Page.captureScreenshot"')) {
    throw new IncompatibleError("Chromium's screenshot no longer calls Page.captureScreenshot");
  }
  const proto = Object.getPrototypeOf(session);
  const original = proto.send as ((method: string, params?: Record<string, unknown>) => Promise<unknown>) | undefined;
  if (typeof original !== 'function') throw new IncompatibleError("Chromium's CDP session has no send()");
  // fastStackTraces: with each command, Playwright prepares the error of its failure, whose stack only a failed
  // command reports. The command is written and the error made before send() returns.
  const source = sourceOf(original);
  if (!source.includes('new ProtocolError("error"') || source.includes('await '))
    throw new IncompatibleError("Chromium's CDP session no longer prepares a command's error as it sends it");
  proto.send = function send(this: ServerPage, method: string, params?: Record<string, unknown>) {
    if (
      state.fastScreenshots &&
      !state.baselinesBeingWritten &&
      method === 'Page.captureScreenshot' &&
      params?.format === 'png'
    ) {
      state.counters.optimizedScreenshots++;
      params = { ...params, optimizeForSpeed: true };
    }
    if (!state.lightCommands) return original.call(this, method, params);
    state.counters.lightCommands++;
    const limit = Error.stackTraceLimit;
    // One frame: Playwright sets a failed command's message into a stack that holds a frame.
    Error.stackTraceLimit = 1;
    try {
      return original.call(this, method, params);
    } finally {
      Error.stackTraceLimit = limit;
    }
  };
  hookPointerReset(delegate);
  state.sessionHooked = true;
}

/** The CDP clients of the Chromium tabs a pointer acted in since their last reset. */
const pointerUsed = new WeakSet<object>();

/** With fastReset, the reset of a tab no pointer acted in since its last one skips moving the mouse away. */
function hookPointerReset(delegate: ServerPage): void {
  const client = delegate._mainFrameSession._client;
  const mouse = delegate.rawMouse;
  const touchscreen = delegate.rawTouchscreen;
  if (mouse?._client !== client || touchscreen?._client !== client)
    throw new IncompatibleError("Chromium's raw mouse and touchscreen no longer use the page's CDP session");
  const reset = Object.getPrototypeOf(delegate).resetForReuse as ((progress: unknown) => Promise<void>) | undefined;
  const source = sourceOf(reset);
  if (!source.includes('this.rawMouse.move(progress, -1, -1') || source.split('await ').length !== 2)
    throw new IncompatibleError("Chromium's page reset no longer only moves the mouse away");
  const inputs: Array<[object, string[]]> = [
    [Object.getPrototypeOf(mouse), ['move', 'down', 'up', 'wheel']],
    [Object.getPrototypeOf(touchscreen), ['tap']],
  ];
  for (const [proto, names] of inputs) {
    for (const name of names) {
      const original = (proto as Record<string, (...args: unknown[]) => unknown>)[name];
      if (typeof original !== 'function') throw new IncompatibleError(`Chromium's raw input has no ${name}()`);
      (proto as Record<string, unknown>)[name] = function (this: ServerPage, ...args: unknown[]) {
        pointerUsed.add(this._client);
        return original.apply(this, args);
      };
    }
  }
  Object.getPrototypeOf(delegate).resetForReuse = async function (this: ServerPage, progress: unknown) {
    const tab = this._mainFrameSession?._client;
    // The mouse was never over this tab's content since its last reset: no hover state to clear.
    if (state.fastReset && tab && !pointerUsed.has(tab)) {
      state.counters.skippedPointerResets++;
      return;
    }
    await reset!.call(this, progress);
    pointerUsed.delete(tab);
  };
}

function isChromium(page: ServerPage): boolean {
  return typeof page.delegate?._mainFrameSession === 'object';
}

/**
 * Installs the hooks in this process. Each stays inert until its flag in `state` is set.
 * Throws when the installed Playwright is not a tested version, unless `allowUntested` (for compatibility testing).
 */
export function installHooks({ allowUntested = process.env.PIWI_TURBO_ALLOW_UNTESTED === '1' } = {}): void {
  if (state.installed) return;
  const { version, core } = loadCore();
  checkVersion(version, allowUntested);
  const Page = core.server?.Page;
  if (typeof Page?.prototype?.reportAsNew !== 'function')
    throw new IncompatibleError("Playwright's server Page has no reportAsNew()");
  hookContextReset(core);
  hookCallRunners(core);
  hookPageReset(Page);
  hookBaselines(Page);
  hookScreenshotMatches(Page, version);
  const reportAsNew = Page.prototype.reportAsNew;
  // Every new page passes through reportAsNew: the first one gives access to the classes to wrap.
  Page.prototype.reportAsNew = function (this: ServerPage, ...args: unknown[]) {
    hookClassesOf(this);
    return reportAsNew.apply(this, args);
  };
  state.installed = true;
}

/** Wraps the frame class and, on Chromium, the CDP session class, reached through a server page. */
function hookClassesOf(page: ServerPage): void {
  state.pagesSeen++;
  try {
    if (!state.frameHooked) hookFrame(page.mainFrame());
    if (!state.sessionHooked && isChromium(page)) hookChromiumSession(page);
    if (!state.tracerHooked) hookTracer(page);
  } catch (error) {
    state.error ??= error as Error;
  }
}

/**
 * Hooks the classes through a page created before the hooks were installed, such as the tab a reused context keeps,
 * which never passes through reportAsNew again. Only a browser running in this process has a server page to reach.
 */
export function hookExistingPage(page: unknown): void {
  if (state.frameHooked && state.sessionHooked) return;
  const connection = (page as { _connection?: { toImpl?: (object: unknown) => ServerPage } })._connection;
  const server = connection?.toImpl?.(page);
  if (server) hookClassesOf(server);
}

/** Throws the first incompatibility a hook ran into, and checks that the browser runs in this process. */
export function assertHooksWork({ needsChromium }: { needsChromium: boolean }): void {
  if (state.error) throw state.error;
  if (state.pagesSeen === 0) {
    throw new IncompatibleError(
      'no page was created in the test worker, so the browser runs elsewhere (a remote or connected browser)',
    );
  }
  if (needsChromium && !state.sessionHooked) throw new IncompatibleError('fastScreenshots works on Chromium only');
}

const LIBRARY_FILE = /^node:|[\\/]node_modules[\\/]/;

type CallSitePosition = { name?: string } | null;
type WrapCallSite = (
  frame: NodeJS.CallSite,
  position: { nextPosition: CallSitePosition; curPosition: CallSitePosition },
) => NodeJS.CallSite;

/**
 * Formats this worker's stack traces as source-map-support does, without looking up a source map for the frames of
 * Node and of `node_modules`, which have none: Playwright captures a stack of 50 frames for every API call.
 */
export function installFastStackTraces({ allowUntested = process.env.PIWI_TURBO_ALLOW_UNTESTED === '1' } = {}): void {
  if (state.sourceMappedStackTrace) return;
  const { version, load } = playwrightCore();
  checkVersion(version, allowUntested);
  const sourceMapped = Error.prepareStackTrace;
  if (typeof sourceMapped !== 'function' || !sourceOf(sourceMapped).includes('wrapCallSite(stack[')) {
    throw new IncompatibleError("the worker's stack traces are not formatted by source-map-support");
  }
  const wrapCallSite = (load('playwright-core/lib/utilsBundle') as { sourceMapSupport?: { wrapCallSite?: unknown } })
    .sourceMapSupport?.wrapCallSite as WrapCallSite | undefined;
  if (typeof wrapCallSite !== 'function')
    throw new IncompatibleError('playwright-core has no sourceMapSupport.wrapCallSite');
  // source-map-support's own frame formatter, taken from a frame it wrapped.
  Error.prepareStackTrace = (_error, stack) => stack;
  const sample = (new Error().stack as unknown as NodeJS.CallSite[])[0];
  Error.prepareStackTrace = sourceMapped;
  const formatFrame = wrapCallSite(sample, { nextPosition: null, curPosition: null }).toString;
  if (formatFrame === Object.prototype.toString) {
    throw new IncompatibleError("source-map-support's wrapped frames no longer format themselves");
  }
  state.sourceMappedStackTrace = sourceMapped;
  // source-map-support's loop: a frame takes the name its caller's source map gives it, so such a frame is wrapped.
  Error.prepareStackTrace = (error: Error, stack: NodeJS.CallSite[]) => {
    const position = { nextPosition: null as CallSitePosition, curPosition: null as CallSitePosition };
    const lines: string[] = [];
    for (let i = stack.length - 1; i >= 0; i--) {
      const frame = stack[i];
      const file = frame.getFileName();
      if (file && LIBRARY_FILE.test(file) && !frame.isNative() && !frame.isEval() && !position.nextPosition?.name) {
        lines.push(`\n    at ${formatFrame.call(frame)}`);
        position.curPosition = null;
      } else {
        lines.push(`\n    at ${wrapCallSite(frame, position)}`);
      }
      position.nextPosition = position.curPosition;
    }
    return `${error?.name || 'Error'}: ${error?.message || ''}${lines.reverse().join('')}`;
  };
}

import type { Page } from '@playwright/test';
import { cutText, hideKnownValues, hideSecretsInUrl } from '@piwitests/core/mask';
import { LatestPacer, MAX_LANE_PAGES, MAX_LANE_PAGE_URL, fitViewSize, type LanePage } from '@piwitests/core/run-view';
import { knownSecrets } from './lane-layers.js';
import { maskSecretFields, type SecretFieldMask } from './live-mask.js';
import { openPageView, type PageFrame, type PageView } from './page-view.js';
import { outsideCalls } from './quiet-capture.js';

/**
 * The worker's lane, as every viewer outside the page sees it: the test it runs (Playwright's id), the page that test
 * shows, and the stop it stands at with that stop's page. The page shown is the stop's while the worker stands at one
 * (its own page when the stop names none), else the running test's; none between two tests. A test shows its `page`
 * fixture's page once it opens; a test without one shows the page its latest call or wait landed on (`laneCalled`),
 * whichever context it belongs to, and before its first call, or once that page closed, the page the browser opened
 * last that is still open, in a `beforeAll` or an earlier test included. Only a page the browser opened
 * (`laneSawPage`) shows. Views open and listeners hear a change outside the Playwright call that caused it
 * (`outsideCalls`), so a read of theirs is never a part of the test's call.
 *
 * One live view of each page a sink asks for (`openPageView`) feeds every sink that asks for it: the page shown for a
 * sink that follows the lane, the page it pinned for one that pinned a page of the lane (`LaneSink.pin`): the editor's
 * views of a stop and of the lane through the run connection (`run-channel.ts`), and the team instance's
 * (`live-view.ts`). A pinned page shows while a test runs, until it closes. Each page has an id of the worker's
 * (`lanePageId`), and the lane lists its open pages (`lanePages`, `onLanePages`). Its frames are masked once (`live-mask.ts`: the page's secret fields, and the masks every sink names), a headed stop's pause bar
 * painted over in the same pass (`page-view.ts`), each sink then taking them at its own pace (`LatestPacer`), the
 * latest alone while its way out is busy. A viewer's press on that bar's band is not played (`laneBarBand`). The view
 * asks the page for the largest size and the highest quality and pace a sink asks, keeps each frame within the
 * smallest size in bytes one takes, and opens again when the page shown or what the sinks ask changes. Nothing runs
 * while no sink subscribes, and nothing here stores a frame: each sink keeps the latest it was given, in memory, for a
 * viewer that comes later.
 */

/** How long closing the view may take before the test goes on without waiting for it. */
const CLOSE_MS = 1000;

/**
 * A frame of the lane: the page's, the test it shows (null for a stop held outside a test), and the stop the worker
 * stands at (null while it runs).
 */
interface LaneFrame extends PageFrame {
  test: string | null;
  stop: number | null;
  /** The id of the page it shows (`lanePageId`). */
  page: string;
}

/** Where the lane stands as an image goes, or as the view says none goes. */
export interface LaneAt {
  test: string | null;
  stop: number | null;
}

/** What a sink asks of the lane's frames, and where they go. */
export interface LaneSink {
  /** The largest frame it takes, in pixels: the page's viewport scaled down to fit (`fitViewSize`). */
  maxWidth: number;
  maxHeight: number;
  /** The JPEG quality it asks. */
  quality: number;
  /**
   * The JPEG quality it takes, at most, of a page whose frames ran longer than the sinks take at the quality they ask,
   * while that page stays open; `quality` when left out.
   */
  heavyQuality?: number;
  /** The most frames it takes a second. */
  fps: number;
  /** The least time after a frame it took before the next one, when longer than a frame's interval. */
  spacing?(frame: PageFrame): number;
  /** The longest frame it takes, in bytes. */
  maxFrameBytes: number;
  /**
   * The JPEG quality of the sharper image it takes of a page that stood still (`PageFrame.still`); a sink that leaves
   * it out takes none.
   */
  stillQuality?: number;
  /**
   * The quality of the lighter image taken in place of a frame too long, and how often at most; `shotMs` is also how
   * long a view waits, after a frame that did not go, before it takes an image of a still page.
   */
  lightQuality: number;
  shotMs: number;
  /**
   * The locators it paints over beyond the page's secret fields; null for masks this reporter cannot read, which holds
   * every image back. A sink that names none leaves it out.
   */
  masks?(): readonly string[] | null;
  /** The page of the lane it shows in place of the page shown, until it closes; the page shown when left out. */
  pin?: Page;
  /** Whether its way out is backed up: the latest frame alone waits. */
  busy(): boolean;
  send(frame: LaneFrame): void;
  /** No image goes, and why: `why`, or each image of the page is too long, a lighter one included. */
  refuse(why: string | undefined, at: LaneAt): void;
}

/** A sink's hold on the lane's frames. */
export interface LaneSubscription {
  /** The view the sink is fed from now, once open: null when the page shown could not be read, or none is. */
  ready(): Promise<PageView | null>;
  /** Send the sink the latest frame it took again, or why none goes: a still page paints no other. */
  resend(): void;
  /** The latest frame of where the lane stands now, masked, which this sink took or would take; null for none. */
  latest(): PageFrame | null;
  /**
   * Forget the latest frame of every sink, and take an image of the page now: the masks changed. Why none goes, when
   * it is the view's latest word, stands until that image goes, is refused again or is dropped with no reason.
   */
  refresh(): void;
  /**
   * What the sink asks changed (its size, its pace): its frames go at its new pace from now on, and the view opens
   * again when what the sinks ask together changed.
   */
  asked(): void;
  close(): Promise<void>;
}

interface LaneTest {
  id: string;
  /** The `page` fixture's page, which it shows first. */
  fixture: Page | null;
  /** The page its latest call landed on, among the pages the browser opened. */
  called: Page | null;
}

/** The latest frame given, or why none goes. */
type Kept = LaneFrame | { refused: string | undefined; at: LaneAt };

interface Subscriber {
  sink: LaneSink;
  pacer: LatestPacer<LaneFrame>;
  last: Kept | null;
  /** The page it was fed from as the views last opened or closed: its frames of another page go nowhere. */
  fed: Page | null;
}

interface Source {
  page: Page;
  /** What the sinks asked as it opened. */
  asked: string;
  view: Promise<PageView | null>;
  mask: SecretFieldMask;
  onClose: () => void;
  /** The latest frame it gave the sinks, or why none goes: a sink that comes later is given it. */
  latest: Kept | null;
}

let test: LaneTest | null = null;
let stop: { id: number; page: Page | null } | null = null;
/** The pages the browser opened in this worker that may still be open, oldest first. */
const opened: Page[] = [];
const subscribers = new Set<Subscriber>();
/** Who hears the page shown change (`onLanePage`), and the page they heard last. */
const pageListeners = new Set<() => void>();
let pageTold: Page | null | undefined;
/** Who hears the lane's pages change (`onLanePages`): one opens, closes, navigates, or the lane shows another. */
const pagesListeners = new Set<() => void>();
/** The view of each page a sink asks for now. */
const sources = new Map<Page, Source>();
/** The id of each page the browser opened, by the order it was seen in. */
const pageIds = new WeakMap<Page, string>();
let pagesSeen = 0;
/** The close of each page's views still settling: a view of that page opens once it settled. */
const closingOf = new WeakMap<Page, Promise<void>>();
/** The pages whose frames ran longer than the sinks take, at the quality they asked (`LaneSink.heavyQuality`). */
const heavyPages = new WeakSet<Page>();

/** A test with Playwright's id `id` begins: its page shows once known. */
export function laneTestBegan(id: string): void {
  test = { id, fixture: null, called: null };
  void sync();
  tellPage();
  tellPages();
}

/** The running test's `page` fixture: the page it shows. */
export function lanePage(page: Page): void {
  if (!test || test.fixture === page) return;
  test.fixture = page;
  void sync();
  tellPage();
  tellPages();
}

/**
 * A page the browser opened, during a test or outside one: a test with no `page` fixture shows it while no call of the
 * test has landed on a page still open, or once a call lands on it.
 */
export function laneSawPage(page: Page): void {
  if (opened.includes(page)) return;
  opened.push(page);
  if (typeof page.once === 'function') {
    page.once('close', () => {
      const at = opened.indexOf(page);
      if (at >= 0) opened.splice(at, 1);
      tellPage();
      tellPages();
    });
  }
  if (typeof page.on === 'function') {
    page.on('framenavigated', (frame) => {
      if (typeof page.mainFrame !== 'function' || frame === page.mainFrame()) tellPages();
    });
  }
  tellPages();
  if (!test) return;
  void sync();
  tellPage();
}

/**
 * A call or a wait of the running test landed on `page`: a test with no `page` fixture shows it, when the browser
 * opened it.
 */
export function laneCalled(page: Page): void {
  if (!test || test.called === page || !opened.includes(page)) return;
  test.called = page;
  void sync();
  tellPage();
  tellPages();
}

/** The running test ended: its view closes, `CLOSE_MS` at most. */
export async function laneTestEnded(): Promise<void> {
  test = null;
  stop = null;
  tellPage();
  tellPages();
  await within(sync(), CLOSE_MS);
}

/** The worker stands at the stop `id` from now on, on `page` (null when the stop names none). */
export function laneStopped(id: number, page: Page | null): void {
  stop = { id, page };
  void sync();
  restamp();
  tellPage();
  tellPages();
}

/** The stop `id` ended: the running test's page shows again. */
export function laneWentOn(id: number): void {
  if (stop?.id !== id) return;
  stop = null;
  void sync();
  restamp();
  tellPage();
  tellPages();
}

/** The page the lane shows now (`lanePageShown`), for a layer of it; null between two tests or with none open. */
export function lanePageNow(): Page | null {
  return lanePageShown();
}

/** The id of a page of this worker: `p` and the order it was first named in, the same for its whole life. */
export function lanePageId(page: Page): string {
  let id = pageIds.get(page);
  if (!id) {
    id = `p${++pagesSeen}`;
    pageIds.set(page, id);
  }
  return id;
}

/** An open page of the lane, and whether the lane shows it now. */
export interface LanePageNow {
  page: Page;
  id: string;
  shown: boolean;
}

/**
 * The open pages of the lane while a test runs or the worker stands at a stop, at most `max`, the page shown always
 * among them; none between two tests. The pages the browser opened come oldest first, the newest kept past `max`; the
 * page shown comes last when it is not among them or the list is cut.
 */
export function lanePages(max: number): LanePageNow[] {
  const shown = lanePageShown();
  if (!test && !stop) return [];
  const open = opened.filter((page) => !page.isClosed());
  if (shown && !open.includes(shown)) open.push(shown);
  let kept = open;
  if (open.length > max) {
    kept = shown ? [...open.filter((page) => page !== shown).slice(-(max - 1)), shown] : open.slice(-max);
  }
  return kept.map((page) => ({ page, id: lanePageId(page), shown: page === shown }));
}

/**
 * The open pages of the lane as a viewer reads them (`lanePages`, `MAX_LANE_PAGES` at most): each page's id, its
 * address with its credentials hidden, cut to `MAX_LANE_PAGE_URL` and the attempt's known secrets hidden in it, its
 * viewport, and whether the lane shows it.
 */
export function describeLanePages(): LanePage[] {
  const secrets = knownSecrets();
  return lanePages(MAX_LANE_PAGES).map(({ page, id, shown }) => {
    const viewport = page.viewportSize();
    return {
      page: id,
      url: hideKnownValues(cutText(hideSecretsInUrl(page.url()), MAX_LANE_PAGE_URL), secrets),
      width: viewport?.width ?? null,
      height: viewport?.height ?? null,
      shown,
    };
  });
}

/** An open page of the lane by its id (`lanePageId`); null for none. */
export function lanePageById(id: string): Page | null {
  return opened.find((page) => !page.isClosed() && pageIds.get(page) === id) ?? null;
}

/** Hear each change of the lane's pages; returns what stops hearing them. */
export function onLanePages(listener: () => void): () => void {
  pagesListeners.add(listener);
  return () => pagesListeners.delete(listener);
}

/** Tell the listeners the lane's pages may have changed, outside the call that changed them. */
function tellPages(): void {
  if (!pagesListeners.size) return;
  outsideCalls(() => {
    for (const listener of pagesListeners) listener();
  });
}

/** Hear each change of the page the lane shows, a page closing included; returns what stops hearing them. */
export function onLanePage(listener: () => void): () => void {
  pageListeners.add(listener);
  // What was told while nobody listened is not known: the next change is told.
  pageTold = undefined;
  return () => pageListeners.delete(listener);
}

/**
 * Tell the listeners the page shown changed, when it did since they last heard, outside the call that changed it;
 * nothing is read while none listens.
 */
function tellPage(): void {
  if (!pageListeners.size) return;
  let page: Page | null;
  try {
    page = lanePageShown();
  } catch {
    return;
  }
  if (page === pageTold) return;
  pageTold = page;
  outsideCalls(() => {
    for (const listener of pageListeners) listener();
  });
}

/** The page a subscriber is fed from now: the one it pinned while a test runs and it is open, else the page shown. */
function pageOf(own: Subscriber): Page | null {
  const pin = own.sink.pin;
  if (!pin) return lanePageShown();
  return (test || stop) && !pin.isClosed() ? pin : null;
}

/** The subscribers fed from `page` now. */
function subscribersOf(page: Page): Subscriber[] {
  return [...subscribers].filter((subscriber) => pageOf(subscriber) === page);
}

/** The view a subscriber is fed from now; undefined for none. */
function sourceOf(own: Subscriber): Source | undefined {
  const page = pageOf(own);
  return page ? sources.get(page) : undefined;
}

/**
 * The view goes on showing the same page as the worker stops or goes on: the latest frame it gave, which a still page
 * paints no other after, or why none goes, which the view does not say again, names where the lane stands now, and
 * goes to every sink again.
 */
function restamp(): void {
  for (const shown of sources.values()) {
    const kept = shown.latest;
    if (!kept) continue;
    const fed = subscribersOf(shown.page);
    if ('refused' in kept) {
      if (kept.at.test !== (test?.id ?? null)) continue;
      const restamped = { refused: kept.refused, at: laneAt() };
      shown.latest = restamped;
      for (const subscriber of fed) give(subscriber, restamped);
      continue;
    }
    if (kept.test !== (test?.id ?? null)) continue;
    const framed: LaneFrame = { ...kept, stop: stop?.id ?? null };
    shown.latest = framed;
    for (const subscriber of fed) give(subscriber, framed);
  }
}

/** Where the lane stands now: its test and its stop. */
export function laneAt(): LaneAt {
  return { test: test?.id ?? null, stop: stop?.id ?? null };
}

/** Whether `kept` shows where the lane stands now: a frame of a test or a stop it left goes nowhere. */
function current(kept: Kept): boolean {
  const at = 'refused' in kept ? kept.at : kept;
  return at.test === (test?.id ?? null) && at.stop === (stop?.id ?? null);
}

/**
 * The page shown now: the stop's, else the running test's (its `page` fixture's, else the page of its latest call,
 * else the page the browser opened last); null between two tests or with none open.
 */
function lanePageShown(): Page | null {
  const open = (page: Page | null): Page | null => (page && !page.isClosed() ? page : null);
  const own = open(stop?.page ?? null);
  if (own) return own;
  if (!test) return null;
  return open(test.fixture) ?? open(test.called) ?? lastOpened();
}

/** The page the browser opened last that is still open; null for none. */
function lastOpened(): Page | null {
  for (let at = opened.length - 1; at >= 0; at--) {
    const page = opened[at]!;
    if (!page.isClosed()) return page;
  }
  return null;
}

/** A subscriber's pace: the latest frame alone waits, and one of where the lane no longer stands never goes. */
function pacerOf(own: Subscriber): LatestPacer<LaneFrame> {
  return new LatestPacer<LaneFrame>({
    intervalMs: 1000 / own.sink.fps,
    ...(own.sink.spacing ? { spacing: own.sink.spacing } : {}),
    busy: () => own.sink.busy(),
    send: (frame) => {
      if (!subscribers.has(own) || !current(frame)) return;
      own.last = frame;
      own.sink.send(frame);
    },
  });
}

/** Whether a subscriber takes `kept`: a sharper image of a still page goes only to a sink that asks for one. */
function takes(own: Subscriber, kept: Kept | null): kept is Kept {
  return !!kept && ('refused' in kept || !kept.still || !!own.sink.stillQuality);
}

/**
 * Give a subscriber a frame at its pace, or why none goes at once. A still page's image it does not take never goes,
 * and leaves the frame waiting in its place.
 */
function give(own: Subscriber, kept: Kept): void {
  if (!takes(own, kept)) return;
  if (!('refused' in kept)) return own.pacer.offer(kept);
  own.last = kept;
  own.sink.refuse(kept.refused, kept.at);
}

/** Feed `sink` the lane's frames from now on, until the subscription closes. */
export function subscribeLane(sink: LaneSink): LaneSubscription {
  const own = { sink, last: null, fed: null } as Subscriber;
  own.pacer = pacerOf(own);
  subscribers.add(own);
  void sync();
  // A view already open gives the latest frame it gave: a still page paints no other.
  const already = sourceOf(own)?.latest;
  if (already && current(already)) give(own, already);
  return {
    ready: async () => {
      // The view the sink is fed from once the page it is fed from and what the sinks ask settled.
      for (;;) {
        const shown = sourceOf(own);
        const view = await (shown ? shown.view : Promise.resolve(null));
        if (shown === sourceOf(own)) return view;
      }
    },
    resend: () => {
      const latest = sourceOf(own)?.latest ?? null;
      const kept = own.last ?? (takes(own, latest) ? latest : null);
      if (!subscribers.has(own) || !kept || !current(kept)) return;
      if ('refused' in kept) sink.refuse(kept.refused, kept.at);
      else sink.send(kept);
    },
    latest: () => {
      const latest = sourceOf(own)?.latest ?? null;
      const kept = (takes(own, latest) ? latest : null) ?? own.last ?? null;
      return subscribers.has(own) && kept && !('refused' in kept) && current(kept) ? kept : null;
    },
    refresh: () => {
      // No frame masked before goes: the ones waiting are dropped with the latest kept. Why none goes stands, while it
      // is a view's latest word, until the view's image taken now goes, is refused again or is dropped (`withdraw`).
      for (const subscriber of subscribers) forgetFrames(subscriber);
      for (const shown of sources.values()) {
        const standing = shown.latest && 'refused' in shown.latest ? shown.latest : null;
        if (standing) for (const subscriber of subscribersOf(shown.page)) subscriber.last = standing;
        shown.latest = standing;
        void shown.view.then((view) => view?.refresh());
      }
    },
    asked: () => {
      if (!subscribers.has(own)) return;
      own.pacer.close();
      own.pacer = pacerOf(own);
      void sync();
      // A view that stays as it was paints nothing new for the sink: it gets the latest frame at its new pace.
      const kept = sourceOf(own)?.latest;
      if (kept && current(kept)) give(own, kept);
    },
    close: async () => {
      if (!subscribers.delete(own)) return;
      own.pacer.close();
      await within(sync(), CLOSE_MS);
    },
  };
}

/** What the sinks ask together. */
type Asked = Pick<
  LaneSink,
  'maxWidth' | 'maxHeight' | 'quality' | 'fps' | 'maxFrameBytes' | 'lightQuality' | 'shotMs'
> & { still: { quality: number; maxBytes: number } | null };

/**
 * What `fed` ask together of `page`: the largest size, the highest quality and pace, the smallest frame in bytes; and
 * of a page that stood still, the highest quality the sinks that take one ask, within the smallest frame they take. Of
 * a page whose frames ran too long, each sink asks its `heavyQuality` at most.
 */
function asked(page: Page, fed: Subscriber[]): Asked {
  const sinks = fed.map((subscriber) => subscriber.sink);
  const heavy = heavyPages.has(page);
  const qualityOf = (sink: LaneSink): number =>
    heavy ? Math.min(sink.quality, sink.heavyQuality ?? sink.quality) : sink.quality;
  const sharp = sinks.filter((sink) => sink.stillQuality);
  return {
    still: sharp.length
      ? {
          quality: Math.max(...sharp.map((sink) => sink.stillQuality!)),
          maxBytes: Math.min(...sharp.map((sink) => sink.maxFrameBytes)),
        }
      : null,
    maxWidth: Math.max(...sinks.map((sink) => sink.maxWidth)),
    maxHeight: Math.max(...sinks.map((sink) => sink.maxHeight)),
    quality: Math.max(...sinks.map(qualityOf)),
    fps: Math.max(...sinks.map((sink) => sink.fps)),
    maxFrameBytes: Math.min(...sinks.map((sink) => sink.maxFrameBytes)),
    lightQuality: Math.min(...sinks.map((sink) => sink.lightQuality)),
    shotMs: Math.min(...sinks.map((sink) => sink.shotMs)),
  };
}

/** Drop the frames a subscriber kept and the ones waiting to go to it. */
function forgetFrames(subscriber: Subscriber): void {
  subscriber.last = null;
  subscriber.pacer.close();
  subscriber.pacer = pacerOf(subscriber);
}

/**
 * Open a view of each page a sink is fed from, close the views no sink is fed from, open one again on another ask,
 * outside the call that changed them; settles once the views it closed did. A frame of another page goes to no sink
 * that was fed from it, now or again.
 */
function sync(): Promise<void> {
  const wanted = new Map<Page, Subscriber[]>();
  for (const subscriber of subscribers) {
    const page = pageOf(subscriber);
    if (subscriber.fed !== page) {
      if (subscriber.fed) forgetFrames(subscriber);
      subscriber.fed = page;
    }
    if (page) wanted.set(page, [...(wanted.get(page) ?? []), subscriber]);
  }
  const keyOf = (page: Page): string => JSON.stringify(asked(page, wanted.get(page)!));
  const stale = [...sources.values()].filter((shown) => !wanted.has(shown.page) || shown.asked !== keyOf(shown.page));
  const fresh = [...wanted.keys()].filter((page) => sources.get(page)?.asked !== keyOf(page));
  if (!stale.length && !fresh.length) return Promise.resolve();
  return outsideCalls(() => {
    const closed = Promise.all(stale.map(close)).then(() => undefined);
    for (const page of fresh) sources.set(page, open(page, asked(page, wanted.get(page)!), keyOf(page)));
    return closed;
  });
}

function close(shown: Source): Promise<void> {
  if (sources.get(shown.page) === shown) sources.delete(shown.page);
  shown.page.off('close', shown.onClose);
  const closed = shown.view
    .then((view) => view?.close())
    .then(
      () => undefined,
      () => undefined,
    );
  const settling = Promise.all([closingOf.get(shown.page), closed]).then(() => undefined);
  closingOf.set(shown.page, settling);
  void settling.then(() => {
    if (closingOf.get(shown.page) === settling) closingOf.delete(shown.page);
  });
  return closed;
}

function open(page: Page, options: Asked, key: string): Source {
  // A sink whose masks this reporter cannot read (null) holds every image back: the page may show what it masks.
  const masks = (): string[] | null => {
    const all = new Set<string>();
    for (const { sink } of subscribers) {
      if (!sink.masks) continue;
      const named = sink.masks();
      if (named === null) return null;
      for (const locator of named) all.add(locator);
    }
    return [...all];
  };
  const mask = maskSecretFields(page, {
    masks,
    quality: options.quality,
    lightQuality: options.lightQuality,
    heavy: () => weighs(shown),
    maxBytes: options.maxFrameBytes,
    size: (viewport) => fitViewSize(viewport, options.maxWidth, options.maxHeight),
  });
  const shown: Source = {
    page,
    asked: key,
    mask,
    view: Promise.resolve(null),
    latest: null,
    onClose: () => {
      if (sources.get(page) === shown) void sync();
      tellPage();
    },
  };
  // The page's screencast is free once the views of the page closing now let it go.
  const free = closingOf.get(page) ?? Promise.resolve();
  shown.view = within(free, CLOSE_MS).then(() => (sources.get(page) === shown ? openView(shown, options) : null));
  page.once('close', shown.onClose);
  return shown;
}

/**
 * The frames of a page shown ran longer than the sinks take: its view opens again at the quality each sink takes of
 * such a page (`LaneSink.heavyQuality`), when that is lower, until the page closes.
 */
function weighs(shown: Source): void {
  if (sources.get(shown.page) !== shown || heavyPages.has(shown.page)) return;
  heavyPages.add(shown.page);
  void sync();
}

function openView(shown: Source, options: Asked): Promise<PageView | null> {
  const live = (): boolean => sources.get(shown.page) === shown;
  const sinks = () => subscribersOf(shown.page).map((subscriber) => subscriber.sink);
  const id = lanePageId(shown.page);
  return openPageView(shown.page, {
    size: (viewport) => fitViewSize(viewport, options.maxWidth, options.maxHeight),
    quality: options.quality,
    fps: options.fps,
    // A frame no sink takes yet is not masked: the view waits as long as the sink that waits least.
    spacing: (frame) => {
      const all = sinks();
      return all.every((sink) => sink.spacing) ? Math.min(...all.map((sink) => sink.spacing!(frame))) : 0;
    },
    maxFrameBytes: options.maxFrameBytes,
    ...(options.still ? { still: options.still } : {}),
    lightQuality: options.lightQuality,
    heavy: () => weighs(shown),
    shotMs: options.shotMs,
    busy: () => shown.mask.resting || sinks().every((sink) => sink.busy()),
    live,
    screen: (frame, also) => shown.mask.screen(frame, also),
    owesReason: () => shown.mask.owesReason,
    send: (frame) => {
      if (!live()) return;
      const framed: LaneFrame = { ...frame, test: test?.id ?? null, stop: stop?.id ?? null, page: id };
      shown.latest = framed;
      for (const subscriber of subscribersOf(shown.page)) give(subscriber, framed);
    },
    refuse: (why) => {
      if (!live()) return;
      const kept = { refused: why, at: laneAt() };
      shown.latest = kept;
      for (const subscriber of subscribersOf(shown.page)) give(subscriber, kept);
    },
    withdraw: () => {
      if (!live() || !shown.latest || !('refused' in shown.latest)) return;
      const withdrawn = shown.latest;
      shown.latest = null;
      for (const subscriber of subscribers) if (subscriber.last === withdrawn) subscriber.last = null;
    },
  }).catch(() => null);
}

/**
 * The bottom edge of the pause bar's band in the lane's frames of `page`, in the pixels they name its viewport in,
 * while the bar shows there and the view paints it over (`PageView.barBand`); null otherwise.
 */
export async function laneBarBand(page: Page): Promise<number | null> {
  const shown = sources.get(page);
  if (!shown) return null;
  const view = await shown.view;
  return view ? view.barBand() : null;
}

/** `run`, for `ms` at most: settles once it did or they passed, never throwing. */
async function within(run: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    run.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

import {
  LIVE_STREAM_TYPE,
  MAX_LIVE_FRAME,
  createLiveMessageReader,
  readLiveViewSize,
  readLiveViewerMessage,
  readLiveWorkerId,
  type LiveViewEnd,
  type LiveViewerMessage,
  type LiveWorkerId,
} from '@piwitests/core/live-view';
import { LANE_LAYERS, readLaneLayers, type LaneLayer } from '@piwitests/core/live-layers';
import { isLanePageId } from '@piwitests/core/run-view';
import { readHiddenTiles } from '#shared/live-view';

/**
 * The run page's one watch of a live run (`/api/test-runs/:id/live-view/watch`): a streamed GET of live messages read
 * through `fetch` with `@piwitests/core/live-view`'s reader, which carries every image the page shows. What it shows
 * (`LiveWatchAsk`: one worker in full, at the size the page shows it, and each worker's tile) changes on the same
 * stream, by a POST that names the watch by the id it opened with (`hello`); a watch that shows tiles opens without
 * its full view and asks for it once open, so a worker that left refuses the full view alone. What the watch shows is
 * what the instance last said it shows (the stream's query as it opened, then each change's answer), never what was
 * asked and not answered: a change that fails is asked again a little later, `CHANGE_RETRY_MS.length` times in a row,
 * then the stream is dropped and opened again, its query asking for the whole of it. The full view also names the
 * layers it takes beside its images (`@piwitests/core/live-layers`: the page's events, its text, the test's filmstrip),
 * those the lane panel shows, and asks the worker shown in full for its page's text now (`text: true`) as the page asks
 * (`askText`) and as each stream that takes the text opens, and whether it has **Inspect** open (`inspect`), the worker
 * then sending its page's snapshots, whose pages the watch's id (`id`) names. It opens as soon as something is wanted, and closes once
 * nothing is. A stream that drops, breaks its framing or brings nothing for `STALL_MS` (the instance sends a heartbeat
 * every 15 s) is let go, its request aborted, and opens again, waiting longer each time, `RETRY_MS.length` times in a
 * row at most: a stream open `STEADY_MS` counts the tries afresh. A stream that brings nothing for `QUIET_MS` makes the
 * watch quiet (`LiveWatchEvents.quiet`), as a proxy that buffers the stream leaves it, through the streams opened
 * again, until one brings more than what came as it opened. One the instance refuses, or that ends saying why, or
 * that gave up, stays closed until the page asks again (`resume`).
 * Nothing is kept: each message goes to the page as it comes.
 */

/** What the page wants the watch to show. */
export interface LiveWatchAsk {
  /** The worker shown in full: with its lane (`slot`), the worker of that lane, followed through its next tests. */
  focus: LiveWorkerId | null;
  tiles: boolean;
  /**
   * The workers whose tiles the page shows nowhere now (`liveWorkerKey`), told by a change once the stream opened: their
   * tiles come no more, and a worker no watch shows sends none.
   */
  hidden?: string[];
  /** The size the page shows the full view at, in device pixels. */
  size: { width: number; height: number } | null;
  /** The layers the full view takes beside its images: those the lane panel shows, in `LANE_LAYERS`' order. */
  layers: LaneLayer[];
  /** Whether the full view has Inspect open: the worker shown in full sends its page's snapshots. */
  inspect?: boolean;
  /**
   * The page of the focused worker's lane the full view shows (a tab, as its `pages` list it), null or absent for the
   * page the lane shows.
   */
  page?: string | null;
}

/**
 * What the instance says a watch shows: `layers`, `inspect` and `hidden` null, and `page` absent, from an answer that
 * does not say them.
 */
export type LiveWatchShown = Omit<LiveWatchAsk, 'layers' | 'inspect' | 'hidden' | 'page'> & {
  hidden: string[] | null;
  layers: LaneLayer[] | null;
  inspect: boolean | null;
  page?: string | null;
};

/** How the watch stands: nothing wanted, opening (again), open, or closed with why. */
export type LiveWatchState =
  | { kind: 'idle' }
  | { kind: 'connecting'; again: boolean }
  | { kind: 'open' }
  | { kind: 'closed'; status: number | null; reason: LiveViewEnd | null };

/** What the watch tells the page. */
export interface LiveWatchEvents {
  /** A message of the stream: a worker's, or the end of the full view or of the whole watch. */
  message(message: LiveViewerMessage): void;
  state(state: LiveWatchState): void;
  /** The full view asked for could not be shown (`status`, the instance's answer; null for none): the watch stays. */
  focusRefused(focus: LiveWorkerId, status: number | null): void;
  /** The full view shows `page` in place of the tab asked (the page closed, or its worker streams enough): null for the lane's. */
  pageShown(page: string | null): void;
  /** Whether the watch's streams bring nothing, not even the instance's heartbeat (`QUIET_MS`). */
  quiet?(quiet: boolean): void;
}

/**
 * A page's watch of a live run, as `useLiveWatch` drives it: `LiveWatch` on an instance, the demo's watch of its
 * simulated workers in the demo (`app/demo/live-watch.ts`).
 */
export interface LiveWatchConnection {
  /** Show `ask` from now on; nothing wanted closes the watch. */
  want(ask: LiveWatchAsk): void;
  /** Ask the worker shown in full for its page's text now. */
  askText(): void;
  /** The id the open watch is named by, which the address of a page Inspect shows carries; null while none is open. */
  readonly id: string | null;
  /** Open a watch that closed saying why again. */
  resume(): void;
  close(): void;
}

/** How long the watch waits before it opens again after a drop, each try in a row; then it gives up. */
const RETRY_MS = [1000, 2000, 4000, 8000, 16000];
/** How long the watch waits before it asks again for a change that failed, each try in a row; then it opens again. */
const CHANGE_RETRY_MS = [500, 1000, 2000];
/** How long a stream may bring nothing, its heartbeats included, before it counts as dropped. */
export const STALL_MS = 45_000;
/**
 * How long a stream may bring nothing before the watch is quiet: past two of the heartbeats the instance sends every
 * 15 s, and before `STALL_MS` lets the stream go.
 */
export const QUIET_MS = 35_000;
/** How long a stream stays open before it counts as one that held: the next drop starts the tries again. */
export const STEADY_MS = 30_000;

/** Whether two workers are the same one to a full view: the same lane when it names one, else the same worker. */
export function sameWorker(a: LiveWorkerId, b: LiveWorkerId): boolean {
  if (a.shard !== b.shard) return false;
  return a.slot !== undefined && b.slot !== undefined ? a.slot === b.slot : a.worker === b.worker;
}

function sameAsk(a: LiveWatchAsk['focus'], b: LiveWatchAsk['focus']): boolean {
  if (a === null || b === null) return a === b;
  return a.shard === b.shard && a.worker === b.worker && a.slot === b.slot;
}

function sameSize(a: LiveWatchAsk['size'], b: LiveWatchAsk['size']): boolean {
  return a?.width === b?.width && a?.height === b?.height;
}

/** Whether two lists of hidden tiles name the same workers. */
function sameHidden(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key) => b.includes(key));
}

function sameLayers(a: readonly LaneLayer[], b: readonly LaneLayer[]): boolean {
  return a.length === b.length && a.every((layer, i) => layer === b[i]);
}

/** The layers a full view takes as the instance holds them: those a worker posts beside its call log, in order. */
export function heldLayers(layers: readonly LaneLayer[]): LaneLayer[] {
  return LANE_LAYERS.filter((layer) => layer !== 'calls' && layers.includes(layer));
}

/** A size as the instance holds it: whole device pixels within a tile's and the largest view's; null for none. */
function heldSize(size: LiveWatchAsk['size']): LiveWatchAsk['size'] {
  return size ? readLiveViewSize(Math.round(size.width), Math.round(size.height)) : null;
}

/** What the watch shows, as a change's answer says it (`watch`, or `data.watch` of a refusal); null for none. */
export function readLiveWatchShown(answer: unknown): LiveWatchShown | null {
  const body = answer as { watch?: unknown; data?: { watch?: unknown } } | null;
  const value = (body?.watch ?? body?.data?.watch) as Record<string, unknown> | null | undefined;
  if (!value || typeof value !== 'object' || typeof value.tiles !== 'boolean') return null;
  const size = readLiveViewSize(value.width, value.height);
  const raw = value.focus as Record<string, unknown> | null | undefined;
  const focus = raw ? readLiveWorkerId(raw.shard, raw.worker, raw.slot) : null;
  if (!size || (raw && !focus)) return null;
  const layers = readLaneLayers(value.layers);
  const inspect = typeof value.inspect === 'boolean' ? value.inspect : null;
  const hidden = 'hidden' in value ? readHiddenTiles(value.hidden) : null;
  const shown = { focus, tiles: value.tiles, hidden, size, layers: layers ? heldLayers(layers) : null, inspect };
  if (value.page === null || isLanePageId(value.page)) return { ...shown, page: value.page };
  return shown;
}

/** Whether a watch shows anything. */
function wanted(ask: LiveWatchAsk): boolean {
  return ask.tiles || ask.focus !== null;
}

/**
 * The query of a watch's stream: its full view (unless it shows tiles), its tiles, the full view's size and layers, and
 * whether it has Inspect open.
 */
export function liveWatchQuery(ask: LiveWatchAsk): URLSearchParams {
  const query = new URLSearchParams();
  if (ask.focus && !ask.tiles) {
    query.set('worker', String(ask.focus.worker));
    if (ask.focus.shard !== null) query.set('shard', String(ask.focus.shard));
    if (ask.focus.slot !== undefined) query.set('slot', String(ask.focus.slot));
  }
  if (ask.tiles) query.set('tiles', '1');
  if (ask.size) {
    query.set('width', String(ask.size.width));
    query.set('height', String(ask.size.height));
  }
  if (ask.layers.length) query.set('layers', ask.layers.join(','));
  if (ask.inspect) query.set('inspect', '1');
  return query;
}

export class LiveWatch implements LiveWatchConnection {
  private ask: LiveWatchAsk = { focus: null, tiles: false, size: null, layers: [], inspect: false };
  /** What the instance shows now, as the watch's stream opened or the last change said. */
  private shown: LiveWatchAsk | null = null;
  private controller: AbortController | null = null;
  private watchId: string | null = null;
  private changing = false;
  /** How many times the page's text was asked for, and how many of those asks the instance took. */
  private textAsks = 0;
  private textTaken = 0;
  /** The changes that failed in a row, and the wait before the next try. */
  private changeFailures = 0;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Counts the tries afresh once the stream open stayed so `STEADY_MS`. */
  private steady: ReturnType<typeof setTimeout> | null = null;
  /** The watch closed saying why (refused, ended, given up): it opens again only as the page asks (`resume`). */
  private halted = false;
  /** A stream brought nothing for `QUIET_MS`, and none since brought more than what came as it opened. */
  private quiet = false;

  constructor(
    private readonly url: string,
    private readonly events: LiveWatchEvents,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
  ) {}

  /**
   * Show `ask` from now on: open the watch, change what it shows, or close it once nothing is wanted. A watch that
   * closed saying why stays closed until `resume`.
   */
  want(ask: LiveWatchAsk): void {
    this.ask = {
      ...ask,
      focus: ask.focus ? { ...ask.focus } : null,
      size: heldSize(ask.size),
      layers: heldLayers(ask.layers),
      inspect: ask.inspect === true,
      page: ask.focus ? (ask.page ?? null) : null,
    };
    if (!wanted(this.ask)) return this.close();
    if (this.halted) return;
    if (!this.controller && !this.timer) {
      this.retries = 0;
      return void this.open(false);
    }
    void this.change();
  }

  /**
   * Ask the worker shown in full for its page's text now, for a full view that takes the text: once the watch is open,
   * with the change that asks for the text when one waits.
   */
  askText(): void {
    this.textAsks++;
    void this.change();
  }

  /** The id the instance named the open stream's watch by (`hello`); null while none is open. */
  get id(): string | null {
    return this.watchId;
  }

  /** Open a watch that closed saying why again, as the page asks: what it wants shown now. */
  resume(): void {
    this.halted = false;
    this.want(this.ask);
  }

  /** Close the watch: nothing more comes. */
  close(): void {
    this.halted = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.controller?.abort();
    this.controller = null;
    this.forgetWatch();
    this.hush(false);
    this.events.state({ kind: 'idle' });
  }

  private hush(quiet: boolean): void {
    if (this.quiet === quiet) return;
    this.quiet = quiet;
    this.events.quiet?.(quiet);
  }

  /** The stream open is done with: its id, what it showed, and the changes asked of it go. */
  private forgetWatch(): void {
    this.watchId = null;
    this.shown = null;
    this.changeFailures = 0;
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = null;
    if (this.steady) clearTimeout(this.steady);
    this.steady = null;
  }

  private async open(again: boolean): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    this.forgetWatch();
    const ask = this.ask;
    this.events.state({ kind: 'connecting', again });
    let response: Response;
    try {
      response = await this.fetcher(`${this.url}?${liveWatchQuery(ask)}`, {
        headers: { Accept: LIVE_STREAM_TYPE },
        signal: controller.signal,
      });
    } catch {
      return this.dropped(controller);
    }
    if (this.controller !== controller) return;
    if (!response.ok || !response.body) {
      this.controller = null;
      this.halted = true;
      const status = response.status || null;
      // A full view the instance would not open, beside no tiles: the full view alone is refused.
      if (ask.focus && !ask.tiles) this.events.focusRefused(ask.focus, status);
      this.events.state({ kind: 'closed', status, reason: null });
      return;
    }
    // The stream opens with no tile hidden and the lane's page: a change tells the ones the page hides and the tab.
    this.shown = { ...ask, focus: ask.tiles ? null : ask.focus, hidden: [], page: null };
    const read = createLiveMessageReader({ maxData: MAX_LIVE_FRAME });
    const reader = response.body.getReader();
    let ended: LiveViewEnd | null = null;
    /** Let the stream go: what it still brings is read no more, and its request ends. */
    const letGo = (): void => {
      void reader.cancel().catch(() => {});
      controller.abort();
    };
    // A stream that brings nothing, not even its heartbeat, is quiet, then half open: it is dropped.
    let stall: ReturnType<typeof setTimeout> | null = null;
    let silent: ReturnType<typeof setTimeout> | null = null;
    let reads = 0;
    const alive = (): void => {
      if (stall) clearTimeout(stall);
      if (silent) clearTimeout(silent);
      stall = setTimeout(letGo, STALL_MS);
      silent = setTimeout(() => {
        if (this.controller === controller) this.hush(true);
      }, QUIET_MS);
    };
    try {
      alive();
      for (;;) {
        const { done, value } = await reader.read();
        if (done || this.controller !== controller) break;
        alive();
        // What a buffering proxy holds back comes after what came with the stream's opening.
        if (++reads > 1) this.hush(false);
        for (const raw of read(value)) {
          const message = readLiveViewerMessage(raw);
          if (!message) continue;
          if (message.type === 'hello') {
            this.watchId = message.watch;
            if (this.steady) clearTimeout(this.steady);
            this.steady = setTimeout(() => {
              this.steady = null;
              this.retries = 0;
            }, STEADY_MS);
            this.events.state({ kind: 'open' });
            // A worker reads its page's text as the first of its full views takes it: each stream asks for it now.
            if (this.ask.layers.includes('text')) this.textAsks++;
            void this.change();
            continue;
          }
          if (message.type === 'end' && message.worker === undefined) ended = message.reason;
          else if (message.type === 'end' && this.shown) {
            // The instance shows no full view any more: one asked again is asked anew.
            this.shown = { ...this.shown, focus: null, page: null };
            if (this.ask.focus && sameWorker(this.ask.focus, message as LiveWorkerId)) {
              this.ask = { ...this.ask, focus: null };
            }
          }
          this.events.message(message);
        }
      }
    } catch {
      // A stream cut short, or one that broke its framing: it is let go, and opens again.
      letGo();
    } finally {
      if (stall) clearTimeout(stall);
      if (silent) clearTimeout(silent);
    }
    if (this.controller !== controller) return;
    if (ended) {
      this.controller = null;
      this.forgetWatch();
      this.halted = true;
      this.events.state({ kind: 'closed', status: null, reason: ended });
      return;
    }
    this.dropped(controller);
  }

  /** The stream dropped: it opens again a little later, `RETRY_MS.length` times in a row at most. */
  private dropped(controller: AbortController): void {
    if (this.controller !== controller) return;
    this.controller = null;
    this.forgetWatch();
    if (this.retries >= RETRY_MS.length) {
      this.halted = true;
      this.events.state({ kind: 'closed', status: null, reason: null });
      return;
    }
    this.events.state({ kind: 'connecting', again: true });
    this.timer = setTimeout(
      () => {
        this.timer = null;
        if (wanted(this.ask)) void this.open(true);
      },
      RETRY_MS[this.retries++],
    );
  }

  /**
   * Tell the instance what changed of what the watch shows, one change at a time, the latest after the one before;
   * what the watch shows is what its answer says, the layers and the hidden tiles as asked from an answer that does
   * not say them. The page's text asked for goes with it, while the full view takes the text. A full view the
   * instance refuses is no longer asked, and the page hears why. A change it did not answer (no answer, an error, too
   * many changes) is asked again a little later, then, after `CHANGE_RETRY_MS.length` failures in a row, or at once
   * for a watch it no longer holds, the stream is opened again with the whole ask.
   */
  private async change(): Promise<void> {
    if (this.changing || this.changeTimer || !this.watchId || !this.shown || !this.controller) return;
    const ask = this.ask;
    const body: Record<string, unknown> = { watch: this.watchId };
    if (!sameAsk(ask.focus, this.shown.focus)) body.focus = ask.focus;
    if (ask.tiles !== this.shown.tiles) body.tiles = ask.tiles;
    if (ask.tiles && !sameHidden(ask.hidden ?? [], this.shown.hidden ?? [])) body.hidden = ask.hidden ?? [];
    if (ask.size && !sameSize(ask.size, this.shown.size)) {
      body.width = ask.size.width;
      body.height = ask.size.height;
    }
    if (!sameLayers(ask.layers, this.shown.layers)) body.layers = ask.layers;
    if (!!ask.inspect !== !!this.shown.inspect) body.inspect = !!ask.inspect;
    // A new focus starts on the lane's page: a tab picked goes with it.
    const pageShown = 'focus' in body ? null : (this.shown.page ?? null);
    if (ask.focus && (ask.page ?? null) !== pageShown) body.page = ask.page ?? null;
    // A text asked while the full view takes none is not asked any more.
    if (!ask.layers.includes('text')) this.textTaken = this.textAsks;
    const textAsks = this.textAsks;
    if (textAsks > this.textTaken) body.text = true;
    if (Object.keys(body).length === 1) {
      this.changeFailures = 0;
      return;
    }
    this.changing = true;
    const controller = this.controller;
    let status: number | null = null;
    let shown: LiveWatchShown | null = null;
    try {
      const response = await this.fetcher(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      status = response.status;
      shown = readLiveWatchShown(await response.json().catch(() => null));
    } catch {
      status = null;
    }
    this.changing = false;
    if (this.controller !== controller || !this.shown) return;
    const ok = status !== null && status >= 200 && status < 300;
    if (shown || ok) {
      this.changeFailures = 0;
      if (body.text) this.textTaken = Math.max(this.textTaken, textAsks);
      const layers = 'layers' in body ? ask.layers : this.shown.layers;
      const inspect = 'inspect' in body ? !!ask.inspect : !!this.shown.inspect;
      const hidden = 'hidden' in body ? [...(ask.hidden ?? [])] : this.shown.hidden;
      // An instance that shows no tabs says no page: the tab asked counts as shown, so it is not asked again.
      const page = 'page' in body ? (ask.page ?? null) : 'focus' in body ? null : (this.shown.page ?? null);
      this.shown = shown
        ? {
            ...shown,
            layers: shown.layers ?? layers,
            inspect: shown.inspect ?? inspect,
            hidden: shown.hidden ?? hidden,
            page: shown.page === undefined ? page : shown.page,
          }
        : {
            focus: 'focus' in body ? (ask.focus ? { ...ask.focus } : null) : this.shown.focus,
            tiles: 'tiles' in body ? ask.tiles : this.shown.tiles,
            hidden,
            size: 'width' in body ? ask.size : this.shown.size,
            layers,
            inspect,
            page,
          };
      // The tab asked is not shown: it is no longer asked, and the page hears which shows.
      const pageNow = this.shown.page ?? null;
      if ('page' in body && pageNow !== (ask.page ?? null) && (this.ask.page ?? null) === (ask.page ?? null)) {
        this.ask = { ...this.ask, page: pageNow };
        this.events.pageShown(pageNow);
      }
      // The full view asked is not shown: refused, it is no longer asked, and the page hears why.
      if (!ok && ask.focus && 'focus' in body && !sameAsk(this.shown.focus, ask.focus)) {
        if (sameAsk(this.ask.focus, ask.focus)) this.ask = { ...this.ask, focus: null };
        this.events.focusRefused(ask.focus, status);
      }
      return void this.change();
    }
    this.changeFailures++;
    // A watch the instance no longer holds, or a change that keeps failing: the stream opens again with the whole ask.
    if (status === 404 || this.changeFailures > CHANGE_RETRY_MS.length) {
      controller.abort();
      return this.dropped(controller);
    }
    this.changeTimer = setTimeout(
      () => {
        this.changeTimer = null;
        void this.change();
      },
      CHANGE_RETRY_MS[this.changeFailures - 1],
    );
  }
}

import * as http from 'node:http';
import * as https from 'node:https';
import type { Page, WorkerInfo } from '@playwright/test';
import {
  LIVE_CALL_LOGS_PER_SECOND,
  LIVE_FRAME_BYTE_RATE,
  LIVE_FRAME_FPS,
  LIVE_FRAME_HEIGHT,
  LIVE_FRAME_QUALITY,
  LIVE_FRAME_TYPE,
  LIVE_FRAME_WIDTH,
  LIVE_SHARE_MISSING,
  LIVE_HOLD_FEATURE,
  LIVE_PAUSE_FEATURE,
  LIVE_SHARE_UNKNOWN,
  LIVE_VIEW_AFTER_PARAM,
  LIVE_VIEW_ENV,
  LIVE_VIEW_FEATURES_PARAM,
  MAX_LIVE_FRAME,
  encodeLiveMessage,
  liveFrameHeader,
  liveRunPage,
  liveShareRefusal,
  parseInstanceToWorker,
  parseLiveViewEnv,
  parseLiveViewMissing,
  type LiveCall,
  type LiveCallLog,
  type LiveStop,
  type LiveViewAddress,
  type LiveWorkerId,
  type WorkerToInstance,
  type LiveTestOutcome,
  type InstanceToWorker,
  liveThumbHeader,
} from '@piwitests/core/live-view';
import { LANE_THUMBS_PER_SECOND, MAX_FILMSTRIP, type LaneLayer } from '@piwitests/core/live-layers';
import type { RunLiveState } from '@piwitests/core/run-channel';
import { MAX_LANE_PAGES, STILL_QUALITY } from '@piwitests/core/run-view';
import { PIWI_RUN_LOG_ENV, PIWI_SHARE_LIVE_ENV } from '../config/env.js';
import { detectCi } from '../support/ci.js';
import { printRunLine } from '../support/run-log.js';
import { resolveShardInfo } from '../support/shard-info.js';
import { READ_ONLY_CODE, refusalCode } from '@piwitests/core/refusal';
import { followCallLog } from './live-call-log.js';
import { LiveByteBudget, LiveInspect } from './live-inspect.js';
import {
  describeLanePages,
  lanePageById,
  lanePageNow,
  lanePages,
  onLanePage,
  onLanePages,
  subscribeLane,
  type LaneSink,
  type LaneSubscription,
} from './lane-feed.js';
import {
  LaneFilmstrip,
  LaneTexts,
  followTraceText,
  knownSecrets,
  layersTitleOf,
  shownThumb,
  shownTitle,
  subscribePageEvents,
  takeLaneText,
  type KeptThumb,
  type WatchedLane,
} from './lane-layers.js';
import type { PageFrame } from './page-view.js';
import { wireHeaders } from '../transport/wire-check.js';

/**
 * The worker's connection to the team instance for the run page's live view (`@piwitests/core/live-view`), when the
 * run's environment names it (`PIWI_LIVE_VIEW`, which the reporter sets in `onBegin` for a run of a project that
 * turned the live view on). In a CI run, opened once per worker before its first test, as an event stream on which the
 * instance says how many people watch this worker; closed as the worker ends. Outside CI, the worker holds the key and
 * opens nothing until a person shares the run (**Share live**, `shareLiveView` from the run channel's `share`), and
 * closes the stream as they stop sharing it, the viewers hearing why (`unshared`); `liveViewState` says how it stands,
 * and why a run without a key cannot be shared (`none:<why>` in place of the address), for the run channel to tell.
 * Nothing goes to the instance while the run is not shared. While someone watches, the page the lane shows for the
 * running test (`lane-feed.ts`: its `page` fixture's, else the page of its latest call, else the page opened last)
 * goes out as its screencast, following that page as it changes (`page-view.ts`, through internal calls: nothing shows
 * among the test's steps), at the size and pace the instance says its viewers ask (`view`: the largest image one of
 * them shows, within 1280 by 800 device pixels, and `LIVE_FRAME_FPS` frames a second for a full view, one for tiles
 * alone), else at most
 * `LIVE_FRAME_WIDTH` by `LIVE_FRAME_HEIGHT` and `LIVE_FRAME_FPS` frames a second, at `LIVE_FRAME_QUALITY` and
 * `LIVE_FRAME_BYTE_RATE` bytes a second at most; a page whose video records keeps the video's size, its screencast's
 * first client. Each frame is
 * posted with the call it was taken at, one post in flight, the latest frame alone waiting: as its JPEG's bytes behind
 * a JSON header (`LIVE_FRAME_TYPE`) to an instance that says `view`, in base64 inside JSON to an older one. Before a frame goes, the page's secret fields and the elements its project masks (`masks`, which the
 * instance sends on the stream) are painted over in it, or it does not go (`live-mask.ts`), and a headed stop's pause
 * bar in the same pass (`page-view.ts`). Nobody watching, no screencast runs and no frame goes. The view stops as nobody watches any more, as
 * the test ends (the viewers hear it, `ended`) and as its page closes; someone who watches while no test runs hears
 * why no image shows. Each frame names its test, so a view opened from one test's row ends at the next test's first
 * frame. The worker also posts when its test stops and goes on (`stop`), and the stop it holds again on each stream
 * it opens, since the instance forgets a stream's stop as it closes. In a CI run, while someone watches it in full
 * (`view`'s `full`; an instance that does not say it counts as one whose viewers do), it also follows and posts the
 * call its test is in as Playwright logs it (`call-log`, `live-call-log.ts`), a few a second at most, the latest again
 * for a viewer that comes later or that the instance asks for (`resend`), and only then posts the test's end
 * (`ended`): a worker only tiles show turns no call stream on. Every call named goes through
 * `hideSecretsInText`. A test never waits on any of it: a connection that fails is tried again a few times, then, in a
 * CI run, every 30 to 60 seconds while the worker lasts, the run's log saying once that the view is lost and once that
 * it is back (`printRunLine`); outside CI, it is given up until a person shares the run again. A key the instance does
 * not take now (401), or a project with the live view off (404), skips the quick retries: an instance started again,
 * or the setting turned on again, takes the key back. A key refused (403), a run no longer live (410), or a post
 * refused as the instance is read-only (409, `READ_ONLY`), gives it up at once, for the worker's life. The key is out
 * of the worker's environment from the connection's opening to its close (`hideKey`).
 *
 * In a run something may pause (`mayPause`), or outside CI, the call log comes from Playwright's in-process
 * instrumentation (`live-call-log.ts`'s `listener`), which moves no stop, in place of the call stream. Beside the
 * images, a full view may ask for layers (`view`'s `layers`, `lane-layers.ts`), each posted while asked alone: the page's
 * events (`page-event`, `MAX_PAGE_EVENTS_PER_SECOND` at most), its text (`text`: as the trace writes it, and taken as the
 * instance asks, `text` on the stream, one take at a time, `LANE_TEXTS_PER_SECOND` at most, `LaneTexts`, masked with
 * the project's masks too), and the test's filmstrip (`thumb`, a live message whose data is the JPEG): while anyone
 * watches, the view's own masked image shortly after each call of the test ended, scaled down, kept in memory for the
 * test alone (`LaneFilmstrip`) until the project's masks change, all of them posted again to a viewer that asks later
 * (`resend`, or the layer asked anew), `LANE_THUMBS_PER_SECOND` at most, `MAX_FILMSTRIP` waiting at most. None is
 * stored. While a full view has Inspect open (`view`'s `inspect`), the page's DOM snapshots and the resources they name
 * go too (`live-inspect.ts`), sharing the frames' bytes a second (`LiveByteBudget`: each of its posts waits once, a
 * second at most, and the frames after it are spaced by its bytes, a second at most), and Inspect opens again as the
 * project's masks change.
 *
 * A CI worker says on its stream that it can hold (`LIVE_HOLD_FEATURE`), and hears how long its project holds a
 * failing CI test for its controllers (`hold`, null while the setting is off) and whether a person who may control
 * the run watches it in full (`view`'s `controller`). A test that fails while both stand waits at its failure
 * (`liveViewHold`, which the capture fixtures' held failure takes), and ends that wait at the hold's length, at
 * **Let it go** (`let-go`, taken on its own stream alone and only while the setting is on), as the instance says no
 * controller watches it in full any more, as the setting turns off, as the stream that opens again is answered that
 * the run's live view is not there now (404, 409), and as its stream closes for good. A new length applies to the
 * hold that runs, its held stop posted again with its new end.
 *
 * It says it can pause too (`LIVE_PAUSE_FEATURE`), and hears whether its project lets its controllers pause a CI test
 * (`hold`'s `pause`); while it does, the call log comes from the instrumentation (`liveViewMayPause`), as in a run a
 * person may pause. Only then, on its own stream open now, and while a controller watches it in full, **Pause**
 * (`pause`) asks the running test to stop at its next call (`onLiveViewPause`), the worker saying it took it or why
 * not (`pause-asked`): the stop that comes waits (`liveViewPause`), as a hold does and with the same length, posted as
 * a stop of kind `pause` with its end, until **Resume** (`resume`), **End the test** (`end-test`, with who asked),
 * which fails the test there, or any of a hold's ends. A Pause no call took yet is dropped, saying why, at those ends,
 * at a Resume, and as its test's function ends.
 */

/** How long the worker waits before it opens its stream again, after each failure in a row. */
const RETRY_MS = [1000, 2000, 4000, 8000, 16000];
/** Past those, in a CI run: the least wait before the stream opens again, and the most added to it at random. */
const SLOW_RETRY_MS = 30_000;
const SLOW_RETRY_JITTER_MS = 30_000;
/** A stream open this long counts as working: the next failure starts the retries again. */
const STEADY_MS = 30_000;
/** How long the stream may stay silent: the instance writes a comment every 15 seconds. */
const STREAM_IDLE_MS = 45_000;
/** How long a post may take. */
const POST_TIMEOUT_MS = 10_000;
/** The most bytes one event of the stream may hold while it is read. */
const MAX_EVENT_TEXT = 64 * 1024;
/** The most posts of a stop's start and end that wait their turn; one more is dropped. */
const MAX_STATES_WAITING = 8;
/** The JPEG quality of the image sent in place of a frame longer than `MAX_LIVE_FRAME`, and how often at most. */
const LIGHT_QUALITY = 30;
const SHOT_MS = 1000;
/** The least time between two call logs a worker posts: `LIVE_CALL_LOGS_PER_SECOND` at most. */
const LOG_SPACING_MS = Math.ceil(1000 / LIVE_CALL_LOGS_PER_SECOND);
/** How long ending the view may take before the test goes on without waiting for it. */
const VIEW_END_MS = 1000;
/** The most page events posted at once. */
const MAX_EVENT_POSTS = 8;
/** The statuses that give the connection up for the worker's life: the key refused, or the run no longer live. */
const GIVE_UP = new Set([403, 410]);
/**
 * The statuses an instance started again, or the project's live view turned on again, lifts: the key unknown, the
 * live view off.
 */
const NOT_NOW = new Set([401, 404]);
/** The answers that say the run's live view is not there now: the project's live view off, the run not live. */
const GONE_NOW = new Set([404, 409]);
/** The most characters of a refused post's answer read for the code it names (`refusalCode`). */
const MAX_REFUSAL_TEXT = 4096;
/** Why the instance takes no live view while it is read-only, as a person reads it, and as the run's log says it. */
const READ_ONLY_REFUSAL = 'Sharing stopped: the instance is read-only, so it takes no live view for now.';
const READ_ONLY_CAUSE = 'the instance is read-only';

const TOO_HEAVY =
  `This page is too heavy for the live view: each image of it is over ${MAX_LIVE_FRAME / 1024} KB, ` +
  'a lighter one included.';
const NO_PAGE = 'This test has no page to show yet.';
const NO_TEST = 'No test runs on this worker now: the next one shows once it opens its page.';

interface Link {
  address: LiveViewAddress;
  id: LiveWorkerId;
  client: typeof http | typeof https;
  agent: http.Agent;
  stream: http.ClientRequest | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** The failures in a row since a stream last stayed open `STEADY_MS`. */
  retries: number;
  /** The worker ended: nothing opens any more. */
  ended: boolean;
  /** Why the instance will not take the key again, as a person reads it: nothing opens any more. */
  refused: string | null;
  /** Whether the stream is wanted: from the start in a CI run, while a person shares the run outside one. */
  sharing: boolean;
  /** The run on the instance this one continues (`LIVE_VIEW_AFTER_PARAM`), named on each stream it opens. */
  after: number | null;
  /** Why the sharing stopped though nobody asked: the instance did not answer after the retries, or took no key. */
  lost: string | null;
  /** A CI run's: the file the global setup reads the worker's lines from for the run's log (`PIWI_RUN_LOG`). */
  runLog: string | null;
  /** The run's log says the view is lost: the next stream that stays open `STEADY_MS` says it is back. */
  dark: boolean;
  /** Says the view is back once the stream that opened while it was lost has stayed open `STEADY_MS`. */
  backTimer: ReturnType<typeof setTimeout> | null;
  /** The instance's latest answer that opened no stream, since one last opened: what the retries end on. */
  answered: number | null;
  viewers: number;
  /** The posts of a stop's start and end, one after the other, and how many wait. */
  states: Promise<unknown>;
  statesWaiting: number;
  /** The stop the worker's test holds now, posted again each time the stream opens. */
  stop: LiveStop | null;
  /** How many frames' posts are in flight: a resend posts the lane's and each pinned page's at once. */
  posting: number;
  /** The frames' posts in flight, which the test's end waits for, so the end goes after its last frame. */
  framePost: Promise<unknown> | null;
  /** A CI run's: the call log is followed while someone watches (`live-call-log.ts`). */
  ci: boolean;
  /** The call log shown now, whether one is posting, when the last one went, and the pause before the next goes. */
  log: LiveCallLog | null;
  logPosting: boolean;
  logSentAt: number;
  logTimer: ReturnType<typeof setTimeout> | null;
  /** The instance does not take call logs (it answered 400): none goes any more. */
  logRefused: boolean;
  /**
   * The project's own locators masked in each image, beside the secret fields, as the instance last said; null when it
   * named some this reporter cannot read, and no image goes.
   */
  masks: string[] | null;
  /**
   * What the viewers ask of the images, as the stream open now last said (`view`): null from an instance that never
   * says it, which takes frames in base64 inside JSON alone, and shows the worker in full alone.
   */
  asked: Extract<InstanceToWorker, { type: 'view' }> | null;
  /** How long its project holds a failing CI test for its controllers, in ms, as the instance said; null for not. */
  hold: number | null;
  /** Whether its project lets its controllers pause a CI test, as the instance said beside `hold`. */
  pause: boolean;
  /** A controller asked to pause the running test, and no call took the Pause yet. */
  pauseAsked: boolean;
}

/** How a CI test's wait for its controllers ended: **End the test** (`end`), or any other way (`resume`). */
export type LiveWaitEnd = 'resume' | 'end';

/** Why a worker drops a Pause it was asked, as the instance tells the person who asked. */
export const PAUSE_DROPPED = {
  noTest: 'No test runs on this worker now.',
  stopped: "This worker's test stands at a stop.",
  left: 'Nobody who may control the run watches this worker in full now.',
  off: "The project's setting is off.",
  resumed: 'Resume came before the test paused.',
  ended: 'The test ended before its next call.',
  functionEnded: "The test's function ended before its next call.",
} as const;

/**
 * A CI test waiting for its controllers, held at its failure or paused at a call: when it ends at the latest, what
 * resolves as it ends, for whichever reason, who ended it at **End the test** (`by`, null when the instance named
 * nobody), and what ends it now (as on Resume).
 */
export interface LiveWait {
  /** When the wait ends at the latest, in epoch ms. */
  until: number;
  ended: Promise<LiveWaitEnd>;
  readonly by: string | null;
  end: () => void;
}

/** A failing CI test's hold. */
export type LiveHold = LiveWait;

/** The running test's wait, while it waits: held at its failure (`held`) or paused (`pause`). */
let waiting: {
  kind: 'held' | 'pause';
  began: number;
  until: number;
  timer: ReturnType<typeof setTimeout>;
  end: (how?: LiveWaitEnd, by?: string | null) => void;
  ended: Promise<LiveWaitEnd>;
  by: string | null;
  over: boolean;
} | null = null;

/**
 * What the capture fixtures do as a controller pauses the running test (`pause`: why it cannot take it, null when it
 * took it), and as a Pause no call took is dropped.
 */
export interface LivePauseHandlers {
  pause: () => string | null;
  drop: () => void;
}

let pauseHandlers: LivePauseHandlers | null = null;

/** Hear each Pause a controller asks of the running test, and each drop of one no call took; null hears none. */
export function onLiveViewPause(handlers: LivePauseHandlers | null): void {
  pauseHandlers = handlers;
}

/**
 * What runs for the layers the full views ask: the page's events, the trace's text, the filmstrip's posts, and Inspect
 * of the view's page.
 */
const layerRuns: {
  events: (() => void) | null;
  text: (() => void) | null;
  texts: LaneTexts | null;
  thumbs: ReturnType<typeof setInterval> | null;
  inspect: LiveInspect | null;
} = { events: null, text: null, texts: null, thumbs: null, inspect: null };
/** The bytes a second the view's frames and Inspect share. */
const budget = new LiveByteBudget();
/** The resources Inspect posted to the run on the stream open now, by name: each goes once. */
const inspectSent = new Set<string>();
/** The view and its test now, counted: a text taken for another one goes nowhere. */
let textGeneration = 0;
/** The test's filmstrip, taken from the view's own masked images while someone watches. */
let filmstrip: LaneFilmstrip | null = null;
/** The filmstrip's images waiting to be posted, in order, each with its test, and whether one is in flight. */
const thumbPosts: { queue: Array<KeptThumb & { test: string }>; posting: boolean } = { queue: [], posting: false };
/** The page events posted now. */
let eventPosts = 0;

/** Whether the full views ask for `layer` now, while the view runs. */
function layerAsked(own: Link, layer: LaneLayer): boolean {
  return (
    !!view && own === link && active(own) && own.viewers > 0 && shownInFull(own) && !!own.asked?.layers.includes(layer)
  );
}

/** Whether a full view has Inspect open now, while the view runs. */
function inspectAsked(own: Link): boolean {
  return !!view && own === link && active(own) && own.viewers > 0 && shownInFull(own) && !!own.asked?.inspect;
}

/** Whether a viewer shows the worker in full: only then do its call log and its test's end go. */
function shownInFull(own: Link): boolean {
  return own.asked?.full ?? true;
}

let link: Link | null = null;
/** What stops hearing the lane's page change, while the worker holds a key. */
let unhearLane: (() => void) | null = null;
/** Why the worker's run cannot be shared, while it holds no key; null with one, and before the worker opened. */
let missing: string | null = null;
/** Who hears each change of `liveViewState`: the run channel. */
const changes = new Set<() => void>();
/** The shares and their ends a person asks for, one after the other. */
let shareTurn: Promise<unknown> = Promise.resolve();

/** The test the worker runs: its title, and the call it is on. */
interface RunningTest {
  title: string;
  call: () => LiveCall | null;
  /** Something may pause it: its call log is not followed, which would move where the debugger stops. */
  mayPause: boolean;
  began: number;
}

let running: RunningTest | null = null;
/**
 * The view of the page the lane shows for the running test, while someone watches: that page, which changes as the
 * lane's does, and its hold on the lane's frames.
 */
let view: {
  page: Page;
  frames: LaneSubscription;
  onClose: () => void;
  /** What stops following the page's call log, in a CI run. */
  following: Promise<(() => void) | null> | null;
} | null = null;

/** `PIWI_LIVE_VIEW` while the worker runs without it, and the listener that puts it back for Playwright's look. */
let hidden: { env: NodeJS.ProcessEnv; value: string; onStop: (message: unknown) => void } | null = null;

/**
 * Take the key out of the worker's environment until `showKey`, so no process the worker's hooks, fixtures or tests
 * start gets it. Playwright compares a worker's environment as it stops (its `__stop__` message) with the one it
 * started with, and hands what changed to the projects that depend on its own: the key is back for that look alone.
 */
function hideKey(env: NodeJS.ProcessEnv): void {
  const value = env[LIVE_VIEW_ENV];
  if (value === undefined || hidden) return;
  delete env[LIVE_VIEW_ENV];
  const onStop = (message: unknown): void => {
    if ((message as { method?: unknown } | null)?.method !== '__stop__') return;
    env[LIVE_VIEW_ENV] = value;
    process.nextTick(() => {
      if (hidden?.onStop === onStop) delete env[LIVE_VIEW_ENV];
    });
  };
  process.prependListener('message', onStop);
  hidden = { env, value, onStop };
}

/** Put the key back in the worker's environment, as its connection closes. */
function showKey(): void {
  const own = hidden;
  hidden = null;
  if (!own) return;
  process.off('message', own.onStop);
  own.env[LIVE_VIEW_ENV] = own.value;
}

/** Whether the worker holds the run's live view key, shared or not. */
export function liveViewOpen(): boolean {
  return link !== null;
}

/**
 * Whether the worker holds a key of a run a person may pause, whose call log the listener follows: outside CI, or in a
 * CI run whose project lets its controllers pause a CI test.
 */
export function liveViewMayPause(): boolean {
  return link !== null && (!link.ci || (link.hold !== null && link.pause));
}

/** Whether the worker's stream is wanted now and may open: it holds a key the instance takes, and the run is shared. */
function active(own: Link): boolean {
  return !own.ended && own.refused === null && own.sharing;
}

/** The run channel hears that `liveViewState` changed. */
function changed(): void {
  for (const listener of changes) listener();
}

/** Hear each change of `liveViewState`; returns what stops hearing them. */
export function onLiveViewChange(listener: () => void): () => void {
  changes.add(listener);
  return () => changes.delete(listener);
}

/**
 * How the worker's run stands on the instance's live view, for the surfaces that share it: whether it can be shared
 * and is, how many people watch this worker, the run's page, and why it cannot be or why its sharing stopped.
 */
export function liveViewState(): RunLiveState {
  const own = link;
  if (!own) return { can: false, on: false, viewers: 0, page: null, why: missing ?? LIVE_SHARE_UNKNOWN };
  const page = liveRunPage(own.address);
  if (own.refused) return { can: false, on: false, viewers: 0, page, why: own.refused };
  const on = active(own);
  return { can: true, on, viewers: on ? own.viewers : 0, page, why: own.lost };
}

/**
 * Open the worker's connection to the instance when the run's environment names one, and take the key out of that
 * environment until the connection closes. In a CI run (`ci`) the stream opens at once, in the background; outside
 * one, only once the run is shared (`shareLiveView`). Returns at once, whether it named one. Never throws.
 */
export function openLiveView(
  worker: Pick<WorkerInfo, 'workerIndex' | 'config'> & { parallelIndex?: number },
  env: NodeJS.ProcessEnv = process.env,
  ci = detectCi(env),
): boolean {
  if (link) return false;
  const value = env[LIVE_VIEW_ENV];
  const address = parseLiveViewEnv(value);
  hideKey(env);
  if (!address) {
    const why = parseLiveViewMissing(value);
    missing = why ? LIVE_SHARE_MISSING[why] : LIVE_SHARE_UNKNOWN;
    changed();
    return false;
  }
  missing = null;
  const secure = address.url.startsWith('https:');
  const client = secure ? https : http;
  link = {
    address,
    id: {
      shard: resolveShardInfo(worker.config, env)?.current ?? null,
      worker: worker.workerIndex,
      // The lane, which a worker Playwright starts again after a failure keeps, so a view follows it.
      ...(typeof worker.parallelIndex === 'number' ? { slot: worker.parallelIndex } : {}),
    },
    client,
    // The stream, and a frame, a call log and a stop or an end in flight at once: none waits behind another.
    agent: new client.Agent({ keepAlive: true, maxSockets: 4 }),
    stream: null,
    timer: null,
    retries: 0,
    ended: false,
    refused: null,
    // A run outside CI shares from its start when it was asked to (`PIWI_SHARE_LIVE`), as a CI run does.
    sharing: ci || env[PIWI_SHARE_LIVE_ENV] === 'true',
    after: null,
    ci,
    lost: null,
    runLog: ci ? env[PIWI_RUN_LOG_ENV] || null : null,
    dark: false,
    backTimer: null,
    answered: null,
    viewers: 0,
    states: Promise.resolve(),
    statesWaiting: 0,
    stop: null,
    posting: 0,
    framePost: null,
    log: null,
    logPosting: false,
    logSentAt: 0,
    logTimer: null,
    logRefused: false,
    masks: [],
    asked: null,
    hold: null,
    pause: false,
    pauseAsked: false,
  };
  if (link.sharing) connect(link);
  unhearLane = onLanePage(lanePageChanged);
  inspectSent.clear();
  filmstrip?.close();
  filmstrip = new LaneFilmstrip(watchedLane, (kept, test) => {
    if (!link || !layerAsked(link, 'filmstrip')) return;
    thumbPosts.queue.push({ ...kept, test });
    thumbPosts.queue.splice(0, Math.max(0, thumbPosts.queue.length - MAX_FILMSTRIP));
  });
  changed();
  return true;
}

/** Close the worker's connection, as the worker ends. */
export function closeLiveView(): void {
  letWaitGo(PAUSE_DROPPED.noTest);
  const own = link;
  link = null;
  running = null;
  missing = null;
  unhearLane?.();
  unhearLane = null;
  filmstrip?.close();
  filmstrip = null;
  thumbPosts.queue = [];
  showKey();
  void stopView();
  if (!own) return;
  own.ended = true;
  if (own.timer) clearTimeout(own.timer);
  stopBackTimer(own);
  own.stream?.destroy();
  own.agent.destroy();
}

/**
 * A person shares the run from now on (`on`): the stream opens, its retries counted afresh, after a sharing that
 * stopped on its own too; or stops sharing it: the view stops, the viewers hear why their view ends (`unshared`), and
 * the stream closes, so nothing more goes to the instance. Each one waits for the one before. Nothing happens for a
 * worker without a key, or whose key the instance refused for good.
 */
export function shareLiveView(on: boolean, after: number | null = null): Promise<void> {
  const turn = shareTurn.then(() => (on ? startSharing(after) : stopSharing()));
  shareTurn = turn.catch(() => undefined);
  return turn;
}

function startSharing(after: number | null): void {
  const own = link;
  if (!own || own.ended || own.refused || own.sharing) return;
  own.sharing = true;
  own.after = after;
  own.lost = null;
  own.answered = null;
  own.retries = 0;
  connect(own);
  changed();
}

async function stopSharing(): Promise<void> {
  const own = link;
  if (!own || own.ended || !own.sharing) return;
  const streamed = own.stream !== null && own.refused === null;
  own.sharing = false;
  own.lost = null;
  if (own.timer) clearTimeout(own.timer);
  own.timer = null;
  await stopView();
  // The viewers hear why their view ends before the stream closes, which the run page hears as the worker leaving.
  if (streamed) await send(own, { type: 'unshared', ...own.id });
  own.stream?.destroy();
  own.stream = null;
  own.viewers = 0;
  changed();
}

/**
 * A test titled `title` begins: `call` names the call it is on, for each frame; `mayPause` when it may pause. The page
 * the lane shows for it is watched from now on, at once when someone already watches.
 */
export function liveViewTestBegan(title: string, call: () => LiveCall | null, mayPause = false): void {
  if (!link) return;
  running = { title, call, mayPause, began: Date.now() };
  textGeneration++;
  filmstrip?.forget();
  thumbPosts.queue = [];
  lanePageChanged();
}

/**
 * The page the lane shows changed (`onLanePage`), or the running test began: while someone watches, the view starts on
 * it, moves to it, or stops as the test shows no page any more.
 */
function lanePageChanged(): void {
  const own = link;
  if (!own || !running || !active(own) || own.viewers === 0) return;
  const page = lanePageNow();
  if (view?.page === page) return;
  if (!view) {
    if (page) startView();
  } else if (!page) {
    void stopView();
  } else {
    moveView(own, page);
  }
}

/** The test ended (`status`, Playwright's): its view stops, and the people watching hear how it ended. */
export async function liveViewTestEnded(status?: LiveTestOutcome['status']): Promise<void> {
  if (!running) return;
  const ended = running;
  running = null;
  if (link) dropPause(link, PAUSE_DROPPED.ended);
  const outcome = status ? { test: ended.title, status, ms: Math.max(0, Date.now() - ended.began) } : null;
  await stopView();
  const own = link;
  if (!own) return;
  await own.framePost;
  if (own.viewers > 0 && active(own) && shownInFull(own)) void post(own, { type: 'ended', ...own.id, outcome });
}

/**
 * The running test stopped at `stop`: the run page shows it paused until the function returned is called, while the
 * run is shared; a run shared during the stop shows it from then on.
 */
export function liveViewStopped(stop: LiveStop): () => void {
  const own = link;
  if (!own || own.ended) return () => undefined;
  own.stop = stop;
  postState(own, { type: 'stop', ...own.id, stop: shownStop(stop) });
  return () => {
    if (own.stop === stop) own.stop = null;
    postState(own, { type: 'stop', ...own.id, stop: null });
  };
}

/** A call as the run page shows it: its kept title shown as `shownTitle` shows it, with the values the attempt knows now. */
function hideCallSecrets(call: LiveCall): LiveCall {
  return { ...call, title: shownTitle(call.title) };
}

/** A stop as the run page shows it, kept as given: its call's title hidden as `hideCallSecrets` hides it, as it is posted. */
function shownStop(stop: LiveStop): LiveStop {
  return { ...stop, call: hideCallSecrets(stop.call) };
}

/** Post a stop's start or end after the ones before it, a few waiting at most, while the run is shared. */
function postState(own: Link, message: WorkerToInstance): void {
  if (!active(own) || own.statesWaiting >= MAX_STATES_WAITING) return;
  own.statesWaiting++;
  own.states = own.states
    .then(() => post(own, message))
    .finally(() => {
      own.statesWaiting--;
    });
}

/** Open the stream, and open it again after a failure (`retry`). */
function connect(own: Link): void {
  if (!active(own)) return;
  const url = new URL(own.address.url);
  url.searchParams.set('worker', String(own.id.worker));
  if (own.id.shard !== null) url.searchParams.set('shard', String(own.id.shard));
  if (own.id.slot !== undefined) url.searchParams.set('slot', String(own.id.slot));
  if (own.after !== null) url.searchParams.set(LIVE_VIEW_AFTER_PARAM, String(own.after));
  if (own.ci) url.searchParams.set(LIVE_VIEW_FEATURES_PARAM, `${LIVE_HOLD_FEATURE},${LIVE_PAUSE_FEATURE}`);
  let openedAt: number | null = null;
  let dropped = false;
  /**
   * The stream closed: `status` is the instance's refusal, null for a connection that failed or closed. A stream
   * already replaced or closed for good is done with: nothing is tried again for it.
   */
  const drop = (status: number | null): void => {
    if (dropped) return;
    dropped = true;
    if (own.stream !== request) return;
    own.stream = null;
    stopBackTimer(own);
    setViewers(own, 0);
    if (!active(own)) return;
    if (openedAt !== null && Date.now() - openedAt >= STEADY_MS) own.retries = 0;
    if (status !== null) own.answered = status;
    if (status !== null && GIVE_UP.has(status)) return void refuse(own, status);
    // The run's live view is not there now (the project's live view off, the run not live): no controller can see a wait.
    if (status !== null && GONE_NOW.has(status) && own === link) letWaitGo(PAUSE_DROPPED.left);
    retry(own, status !== null && NOT_NOW.has(status));
  };
  const request = own.client.request(url, {
    method: 'GET',
    agent: own.agent,
    headers: {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${own.address.key}`,
      'Cache-Control': 'no-cache',
      ...wireHeaders(),
    },
  });
  own.stream = request;
  // The stream never keeps the worker alive.
  request.on('socket', (socket) => socket.unref());
  request.setTimeout(STREAM_IDLE_MS, () => request.destroy());
  request.on('error', () => drop(null));
  request.on('close', () => drop(null));
  request.on('response', (response) => {
    if (response.statusCode !== 200) {
      response.resume();
      return drop(response.statusCode ?? null);
    }
    openedAt = Date.now();
    own.answered = null;
    // The form this stream's instance takes frames in, and what its viewers ask, it says on this stream.
    own.asked = null;
    if (own === link) closePins();
    // An instance started again holds none of the resources Inspect posted before.
    inspectSent.clear();
    if (own.dark) {
      own.backTimer = setTimeout(() => {
        own.backTimer = null;
        if (own.stream !== request || !own.dark) return;
        own.dark = false;
        printRunLine(own.runLog, `${workerName(own.id)}: live view back.`);
      }, STEADY_MS);
      own.backTimer.unref?.();
    }
    // The instance forgets a stream's stop as it closes: a stream opened again hears it again.
    if (own.stop) postState(own, { type: 'stop', ...own.id, stop: shownStop(own.stop) });
    response.setEncoding('utf8');
    let text = '';
    response.on('data', (chunk: string) => {
      text += chunk;
      if (text.length > MAX_EVENT_TEXT && !text.includes('\n\n')) return void request.destroy();
      let end: number;
      while ((end = text.indexOf('\n\n')) >= 0) {
        const block = text.slice(0, end);
        text = text.slice(end + 2);
        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        const message = data ? parseInstanceToWorker(data) : null;
        if (message?.type === 'masks') setMasks(own, message.locators);
        else if (message?.type === 'view') setAsked(own, message);
        else if (message?.type === 'resend') resendView(own);
        else if (message?.type === 'text') sendText(own);
        else if (message?.type === 'hold') setHold(own, message.ms, message.pause === true);
        else if (message?.type === 'let-go' || message?.type === 'pause') control(own, request, message.type);
        else if (message?.type === 'resume') control(own, request, 'resume');
        else if (message?.type === 'end-test') control(own, request, 'end-test', message.by ?? null);
        else if (message) setViewers(own, message.count);
        if (message?.type === 'view' || message?.type === 'viewers') keepHold(own, message);
      }
    });
    response.on('error', () => drop(null));
    response.on('close', () => drop(null));
  });
  request.end();
}

/**
 * Open the stream again after a failure: soon, a few times, waiting longer each time; past them, in a CI run, every
 * 30 to 60 seconds while the worker lasts, the run's log saying once that the view is lost; outside CI, the sharing
 * stops. A key the instance does not take now (`notNow`: a 401 or 404) skips the quick retries.
 */
function retry(own: Link, notNow: boolean): void {
  if (!notNow && own.retries < RETRY_MS.length) return void later(own, RETRY_MS[own.retries++]!);
  if (!own.ci) return void giveUp(own);
  goDark(own, 'Trying again every 30 to 60 s while the run lasts.');
  later(own, SLOW_RETRY_MS + Math.random() * SLOW_RETRY_JITTER_MS);
}

/**
 * The run's log says once that the worker's view is lost, why (`cause`, by default what the instance last answered),
 * and what follows (`next`), until it is back.
 */
function goDark(own: Link, next: string, cause: string = lostCause(own.answered)): void {
  if (own.dark) return;
  own.dark = true;
  printRunLine(own.runLog, `${workerName(own.id)}: live view lost: ${cause}. ${next}`);
}

function stopBackTimer(own: Link): void {
  if (own.backTimer) clearTimeout(own.backTimer);
  own.backTimer = null;
}

/** Open the stream `wait` milliseconds from now. */
function later(own: Link, wait: number): void {
  own.timer = setTimeout(() => {
    own.timer = null;
    connect(own);
  }, wait);
  own.timer.unref?.();
}

/** The worker as the run page names it: by its lane, from 1, and its shard. */
function workerName(id: LiveWorkerId): string {
  const worker = `Worker ${id.slot === undefined ? id.worker : id.slot + 1}`;
  return id.shard === null ? worker : `${worker} of shard ${id.shard}`;
}

/** What the instance last answered (`status`; null for nothing), as the run's log says why the view is lost. */
function lostCause(status: number | null): string {
  switch (status) {
    case null:
      return 'the instance did not answer';
    case 401:
      return "the instance does not take the run's live view key now";
    case 404:
      return "the project's live view is off";
    case 403:
      return "the instance refuses the run's live view key";
    case 409:
      return 'the instance holds the run as interrupted';
    case 410:
      return 'the run is no longer live on the instance';
    default:
      return `the instance answered ${status}`;
  }
}

/**
 * The instance refused the key for good (`status`), or a post as it is read-only (`readOnly`): nothing more is tried
 * for the worker's life; the run says why.
 */
function refuse(own: Link, status: number, readOnly = false): void {
  if (own.refused !== null) return;
  if (own === link) letWaitGo(PAUSE_DROPPED.left);
  own.refused = readOnly ? READ_ONLY_REFUSAL : liveShareRefusal(status);
  own.answered = status;
  if (own.ci) goDark(own, 'It stays off for this worker.', readOnly ? READ_ONLY_CAUSE : undefined);
  own.viewers = 0;
  own.stream?.destroy();
  own.agent.destroy();
  void stopView();
  changed();
}

/**
 * The retries are over, or the instance took no key: the sharing stops, saying what the instance last answered
 * (nothing, that the run is interrupted, the key unknown or the live view off), and its stream closes; a person may
 * share the run again.
 */
function giveUp(own: Link): void {
  if (own === link) letWaitGo(PAUSE_DROPPED.left);
  own.sharing = false;
  own.lost = liveShareRefusal(own.answered);
  own.viewers = 0;
  if (own.timer) clearTimeout(own.timer);
  own.timer = null;
  own.stream?.destroy();
  own.stream = null;
  void stopView();
  changed();
}

/**
 * How many people watch the worker now: the view starts with the first, sends its latest frame again for a later one,
 * and stops with the last.
 */
function setViewers(own: Link, count: number): void {
  const before = own.viewers;
  own.viewers = count;
  if (own !== link) return;
  if (count !== before) changed();
  if (count === 0) return void stopView();
  if (count > before) resendView(own);
  else if (active(own) && running && !view) startView();
}

/**
 * A viewer came, or the instance asks again: the view starts, or sends its latest frame again, each pinned page's
 * too, and, to a full view, its call log; between two tests, or in a hook outside them, the viewers hear why no image
 * shows.
 */
function resendView(own: Link): void {
  if (own !== link || !active(own) || own.viewers === 0) return;
  if (!running) return void post(own, { type: 'frame', ...own.id, refused: NO_TEST });
  if (!view) return startView();
  view.frames.resend();
  for (const pinned of pinViews.values()) pinned.frames.resend();
  if (own.log && shownInFull(own)) postLog(own, own.log);
  if (layerAsked(own, 'filmstrip')) queueStrip(own);
}

/**
 * The project holds a failing CI test for its controllers `ms` long from now on, or not (null), and lets them pause one
 * (`pause`) or not: off ends a hold, and the pause setting off ends a pause and drops a Pause no call took.
 */
function setHold(own: Link, ms: number | null, pause: boolean): void {
  own.hold = ms;
  own.pause = ms !== null && pause;
  if (own !== link) return;
  if (!own.pause) dropPause(own, PAUSE_DROPPED.off);
  const wait = waiting;
  if (!wait) return;
  if (ms === null || (wait.kind === 'pause' && !own.pause)) return endWait();
  // A new length applies to the wait that runs: it ends its new length after it began, at once when that is past.
  const until = wait.began + ms;
  if (until <= Date.now()) return endWait();
  clearTimeout(wait.timer);
  wait.until = until;
  wait.timer = setTimeout(() => endWait(), until - Date.now());
  if (own.stop?.reason === wait.kind) {
    own.stop.until = until;
    postState(own, { type: 'stop', ...own.id, stop: shownStop(own.stop) });
  }
}

/**
 * A command of a controller, on the stream `request`, taken on a CI worker's own stream open now alone, while the
 * project holds failing CI tests: **Let it go** ends a hold; with the pause setting on, **Pause** asks the running test
 * to stop at its next call while a controller watches the worker in full, the worker saying it took it or why not
 * (`pause-asked`), and **Resume** and **End the test** (`by`, who asked) end a pause, Resume dropping a Pause no call
 * took.
 */
function control(
  own: Link,
  request: http.ClientRequest,
  command: 'let-go' | 'pause' | 'resume' | 'end-test',
  by: string | null = null,
): void {
  if (own !== link || !own.ci || own.stream !== request || own.hold === null) return;
  if (command === 'let-go') {
    if (waiting?.kind === 'held') endWait();
    return;
  }
  if (!own.pause) return;
  if (command === 'pause') {
    if (own.pauseAsked) return;
    const why = waiting
      ? PAUSE_DROPPED.stopped
      : !running || !active(own)
        ? PAUSE_DROPPED.noTest
        : !controllerWatches(own)
          ? PAUSE_DROPPED.left
          : pauseHandlers
            ? pauseHandlers.pause()
            : PAUSE_DROPPED.noTest;
    if (why) return void postState(own, { type: 'pause-asked', ...own.id, waiting: false, why });
    own.pauseAsked = true;
    postState(own, { type: 'pause-asked', ...own.id, waiting: true });
  } else if (waiting?.kind === 'pause') {
    endWait(command === 'end-test' ? 'end' : 'resume', by);
  } else if (command === 'resume') {
    dropPause(own, PAUSE_DROPPED.resumed);
  }
}

/** Drop a Pause no call took yet, telling the instance why. */
function dropPause(own: Link, why: string): void {
  if (!own.pauseAsked) return;
  own.pauseAsked = false;
  pauseHandlers?.drop();
  postState(own, { type: 'pause-asked', ...own.id, waiting: false, why });
}

/** The running test's function ended: a Pause no call took is dropped, its failure held as any other. */
export function liveViewTestFunctionEnded(): void {
  if (link) dropPause(link, PAUSE_DROPPED.functionEnded);
}

/** Whether a controller watches the worker in full now, as the instance last said. */
function controllerWatches(own: Link): boolean {
  return own.viewers > 0 && !!own.asked?.full && own.asked.controller === true;
}

/**
 * The instance said who watches: a wait ends, and a Pause no call took is dropped, as it says no controller shows the
 * worker in full (`view`), or nobody watches it (`viewers`).
 */
function keepHold(
  own: Link,
  message: Extract<InstanceToWorker, { type: 'view' }> | Extract<InstanceToWorker, { type: 'viewers' }>,
): void {
  const left = message.type === 'view' ? !message.full || message.controller !== true : message.count === 0;
  if (own === link && left) letWaitGo(PAUSE_DROPPED.left);
}

/** End the running test's wait, if one waits: as on Resume, or as on End the test (`end`), by `by`. */
function endWait(how: LiveWaitEnd = 'resume', by: string | null = null): void {
  waiting?.end(how, by);
}

/** End the running test's wait, if one waits, and drop a Pause no call took (`why`): nobody can see either any more. */
function letWaitGo(why: string): void {
  endWait();
  if (link) dropPause(link, why);
}

/**
 * Whether a test failing now would be held for its controllers: in a CI run whose project holds failing tests
 * (`hold`), while the stream is open, a test runs, and a controller watches the worker in full.
 */
export function liveViewMayHold(): boolean {
  const own = link;
  return !!own && own.ci && !waiting && !!running && active(own) && own.hold !== null && controllerWatches(own);
}

/** Start the running test's wait of `kind`, `ms` long at most. */
function startWait(kind: 'held' | 'pause', ms: number): LiveWait {
  let resolve!: (how: LiveWaitEnd) => void;
  const ended = new Promise<LiveWaitEnd>((settle) => (resolve = settle));
  const began = Date.now();
  const wait: NonNullable<typeof waiting> = {
    kind,
    began,
    until: began + ms,
    timer: setTimeout(() => endWait(), ms),
    ended,
    by: null,
    over: false,
    end: (how = 'resume', by = null) => {
      // A wait ends once: what ended it first stands.
      if (wait.over) return;
      wait.over = true;
      clearTimeout(wait.timer);
      if (waiting === wait) waiting = null;
      wait.by = by;
      resolve(how);
    },
  };
  waiting = wait;
  return {
    get until() {
      return wait.until;
    },
    get by() {
      return wait.by;
    },
    ended,
    end: () => wait.end(),
  };
}

/**
 * Hold the running test's failure for its controllers, when `liveViewMayHold`; null when it does not hold. The hold
 * ends at its length, at **Let it go**, as no controller watches any more, as the setting turns off, or as the stream
 * closes for good, whichever comes first; `ended` resolves then.
 */
export function liveViewHold(): LiveHold | null {
  const own = link;
  if (!own || own.hold === null || !liveViewMayHold()) return null;
  return startWait('held', own.hold);
}

/**
 * Pause the running test at the call it stopped at, for the Pause a controller asked (`onLiveViewPause`); null when
 * none waits, or it was dropped, or the test may not wait now (the setting off, no controller watching it in full).
 * The pause ends at **Resume** and at **End the test** (`ended` resolves with `end`), and at a hold's ends.
 */
export function liveViewPause(): LiveWait | null {
  const own = link;
  if (!own?.pauseAsked) return null;
  if (!own.pause || own.hold === null || !liveViewMayHold()) {
    dropPause(own, controllerWatches(own) ? PAUSE_DROPPED.noTest : PAUSE_DROPPED.left);
    return null;
  }
  own.pauseAsked = false;
  return startWait('pause', own.hold);
}

/**
 * The project masks `locators` from now on: the images kept for a later viewer, the filmstrip's included, and a text
 * being taken were masked without them, so they go, and the view takes one again.
 */
function setMasks(own: Link, locators: string[] | null): void {
  if (JSON.stringify(locators) === JSON.stringify(own.masks)) return;
  own.masks = locators;
  if (own !== link) return;
  textGeneration++;
  filmstrip?.forget();
  thumbPosts.queue = [];
  view?.frames.refresh();
  // Inspect opens again, as the masks say.
  void stopInspect();
  applyLayers(own, new Set(own.asked?.layers ?? []));
}

/**
 * The viewers ask `asked` of the images from now on (null: what an older instance takes): the view takes them at
 * that size and pace.
 */
function setAsked(own: Link, asked: Link['asked']): void {
  if (JSON.stringify(asked) === JSON.stringify(own.asked)) return;
  const before = new Set(own.asked?.layers ?? []);
  own.asked = asked;
  if (own !== link) return;
  view?.frames.asked();
  for (const pinned of pinViews.values()) pinned.frames.asked();
  followCalls(own);
  applyLayers(own, before);
  applyPins(own);
}

/**
 * Run the layers the full views ask while the view runs, and stop the others; a layer asked anew (not in `before`)
 * posts the page's text at once, or the test's filmstrip so far.
 */
function applyLayers(own: Link, before: ReadonlySet<LaneLayer>): void {
  if (layerAsked(own, 'events') && !layerRuns.events) {
    layerRuns.events = subscribePageEvents((event, at) => {
      // An instance that answers slowly is not sent more than a few at once: the others go nowhere.
      if (!layerAsked(own, 'events') || eventPosts >= MAX_EVENT_POSTS) return;
      eventPosts++;
      void post(own, { type: 'page-event', ...own.id, event, at, test: running?.title ?? null }).finally(() => {
        eventPosts--;
      });
    });
  } else if (!layerAsked(own, 'events') && layerRuns.events) {
    layerRuns.events();
    layerRuns.events = null;
  }
  if (layerAsked(own, 'text')) {
    if (!layerRuns.texts) {
      const texts: LaneTexts = new LaneTexts((snapshot) => postText(own, texts, snapshot));
      layerRuns.texts = texts;
    }
    const texts = layerRuns.texts;
    layerRuns.text ??= followTraceText(
      () => view?.page ?? null,
      () => texts.ask(false),
    );
    if (!before.has('text')) texts.ask(true);
  } else if (layerRuns.text || layerRuns.texts) {
    layerRuns.text?.();
    layerRuns.texts?.close();
    layerRuns.text = null;
    layerRuns.texts = null;
  }
  if (layerAsked(own, 'filmstrip')) {
    layerRuns.thumbs ??= startThumbPosts(own);
    if (!before.has('filmstrip')) queueStrip(own);
  } else if (layerRuns.thumbs) {
    clearInterval(layerRuns.thumbs);
    layerRuns.thumbs = null;
    thumbPosts.queue = [];
  }
  if (inspectAsked(own) && !layerRuns.inspect && view) {
    const inspect = new LiveInspect(view.page, {
      id: own.id,
      test: () => running?.title ?? null,
      masks: () => own.masks,
      post: (body) => postBody(own, body, LIVE_FRAME_TYPE),
      budget,
      sent: inspectSent,
      trace: !!own.asked?.trace,
    });
    layerRuns.inspect = inspect;
    void inspect.open();
  } else if (!inspectAsked(own)) {
    void stopInspect();
  }
}

/** Inspect closes: its reads stop, and Piwi's own trace, if it ran one, stops unsaved. */
function stopInspect(): Promise<void> {
  const closing = layerRuns.inspect?.close() ?? Promise.resolve();
  layerRuns.inspect = null;
  return closing.catch(() => undefined);
}

/** Stop every layer: the view stopped; resolves once Inspect closed. */
function stopLayers(): Promise<void> {
  textGeneration++;
  const inspecting = stopInspect();
  layerRuns.events?.();
  layerRuns.text?.();
  layerRuns.texts?.close();
  if (layerRuns.thumbs) clearInterval(layerRuns.thumbs);
  layerRuns.events = null;
  layerRuns.text = null;
  layerRuns.texts = null;
  layerRuns.thumbs = null;
  thumbPosts.queue = [];
  return inspecting;
}

/** The instance asks for the page's text now, while a full view asks for it: an ARIA snapshot where the trace has none. */
function sendText(own: Link): void {
  if (layerAsked(own, 'text')) layerRuns.texts?.ask(true);
}

/**
 * Take the page's text and post it: the trace's latest, else, with `snapshot` (the instance asked, or the layer was
 * asked anew), an ARIA snapshot of the page now; nothing once the view, its test or its takes (`texts`) changed, nor a
 * text sent already as the trace is followed (`goes`).
 */
async function postText(own: Link, texts: LaneTexts, snapshot: boolean): Promise<void> {
  const generation = textGeneration;
  const test = running?.title ?? null;
  const text = await takeLaneText(view?.page ?? null, own.masks, snapshot);
  if (!text || generation !== textGeneration || layerRuns.texts !== texts) return;
  if (link !== own || !view || !active(own) || !layerAsked(own, 'text')) return;
  if (!texts.goes(text, snapshot)) return;
  await post(
    own,
    'refused' in text
      ? { type: 'text', ...own.id, refused: text.refused, test }
      : { type: 'text', ...own.id, text, test },
  );
}

/** The running test's view while someone watches it, for its filmstrip: its title, and the view's latest frame. */
function watchedLane(): WatchedLane | null {
  const own = link;
  const shown = view;
  if (!own || !shown || !running || !active(own) || own.viewers === 0) return null;
  return { test: running.title, latest: () => shown.frames.latest() };
}

/** Post the test's whole filmstrip so far, to a viewer that asked it later. */
function queueStrip(own: Link): void {
  if (!filmstrip || !running || !layerAsked(own, 'filmstrip')) return;
  const test = running.title;
  thumbPosts.queue = filmstrip.of(test).map((kept) => ({ ...kept, test }));
}

/** Post the filmstrip's waiting images, `LANE_THUMBS_PER_SECOND` at most, one in flight. */
function startThumbPosts(own: Link): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    if (thumbPosts.posting || !thumbPosts.queue.length || !own.asked || !layerAsked(own, 'filmstrip')) return;
    const next = thumbPosts.queue.shift()!;
    thumbPosts.posting = true;
    void postBody(
      own,
      encodeLiveMessage(liveThumbHeader(own.id, shownThumb(next.thumb), next.test), next.data),
      LIVE_FRAME_TYPE,
    )
      .catch(() => undefined)
      .finally(() => {
        thumbPosts.posting = false;
      });
  }, 1000 / LANE_THUMBS_PER_SECOND);
  timer.unref?.();
  return timer;
}

/** Start the view of the page the lane shows for the running test; say why there is none while it shows none. */
function startView(): void {
  const own = link;
  const page = running ? lanePageNow() : null;
  if (!own || !active(own) || view) return;
  if (!page || page.isClosed()) {
    void post(own, { type: 'frame', ...own.id, refused: NO_PAGE });
    return;
  }
  // The view goes on as the lane's page changes: its frames go while it holds this subscription.
  let frames: LaneSubscription | null = null;
  const live = (): boolean => !!frames && view?.frames === frames && link === own && active(own) && own.viewers > 0;
  // The lane's frames, masked with the project's masks and the page's secret fields.
  frames = subscribeLane(
    frameSink(
      own,
      (frame) => {
        if (live()) postFrame(own, frame);
      },
      (why) => {
        if (live()) void post(own, { type: 'frame', ...own.id, refused: why ?? TOO_HEAVY });
      },
    ),
  );
  // The page closing moves the view to the page the lane shows next, or stops it.
  const onClose = (): void => lanePageChanged();
  page.once('close', onClose);
  view = { page, frames, onClose, following: null };
  followCalls(own);
  applyLayers(own, new Set());
  applyPins(own);
}

/**
 * A sink of the view's frames at the size and the pace the viewers ask, masked with the project's masks and the page's
 * secret fields: what goes, through `send`, and why nothing does, through `refuse`.
 */
function frameSink(own: Link, send: LaneSink['send'], refuse: LaneSink['refuse']): LaneSink {
  return {
    get maxWidth() {
      return own.asked?.width ?? LIVE_FRAME_WIDTH;
    },
    get maxHeight() {
      return own.asked?.height ?? LIVE_FRAME_HEIGHT;
    },
    quality: LIVE_FRAME_QUALITY,
    get fps() {
      return own.asked?.fps ?? LIVE_FRAME_FPS;
    },
    // A frame is spaced by its own bytes, and by those Inspect posted before it, a second at most.
    spacing: (frame) => Math.max((frame.data.length * 1000) / LIVE_FRAME_BYTE_RATE, budget.wait()),
    maxFrameBytes: MAX_LIVE_FRAME,
    stillQuality: STILL_QUALITY,
    lightQuality: LIGHT_QUALITY,
    shotMs: SHOT_MS,
    masks: () => own.masks,
    busy: () => own.posting > 0,
    send,
    refuse,
  };
}

/** The pages of the lane the full views pin, each a view of its own beside the lane's, by its id. */
const pinViews = new Map<string, { page: Page; frames: LaneSubscription }>();
/** What stops hearing the lane's pages change, while the instance hears them. */
let unhearPages: (() => void) | null = null;
/** The pages the instance heard last, as JSON with their test. */
let pagesTold: string | null = null;
/** The soonest a list of the lane's pages follows the one before it, one in flight: the instance takes 20 a second. */
const PAGES_SPACING_MS = 200;
/** How long a list the instance did not answer, or had no room for, waits before it goes again. */
const PAGES_RETRY_MS = 1_000;
/** Whether a list of the pages is in flight, the timer of the next one, and when the next may go. */
let pagesPosting = false;
let pagesTimer: ReturnType<typeof setTimeout> | null = null;
let pagesNext = 0;
/** Counts each time the instance's list is forgotten, so a list answered after it is not taken as heard. */
let pagesEpoch = 0;

/** Whether the instance shows the lane's pages as tabs (`view`'s `pins`) and a full view is on, while the view runs. */
function pagesAsked(own: Link): boolean {
  return !!view && own === link && active(own) && own.viewers > 0 && shownInFull(own) && !!own.asked?.pins;
}

/**
 * Tell the instance the lane's pages, as they change, and show each page its full views pin as a view of its own,
 * while they ask; a page no longer open, or no longer pinned, has its view closed.
 */
function applyPins(own: Link): void {
  // The page the lane shows streams as the lane's alone: the instance shows it to the watches that picked it.
  const shown = lanePages(MAX_LANE_PAGES).find((page) => page.shown)?.id ?? null;
  const pins = pagesAsked(own) ? (own.asked?.pins ?? []).filter((id) => id !== shown) : null;
  for (const [id, pinned] of pinViews) {
    if (pins?.includes(id) && !pinned.page.isClosed()) continue;
    pinViews.delete(id);
    void pinned.frames.close().catch(() => undefined);
  }
  if (!pins) {
    unhearPages?.();
    unhearPages = null;
    forgetPagesTold();
    return;
  }
  unhearPages ??= onLanePages(() => {
    if (link) applyPins(link);
  });
  for (const id of pins) {
    const page = pinViews.has(id) ? null : lanePageById(id);
    if (page) pinViews.set(id, { page, frames: subscribeLane(pinSink(own, page, id)) });
  }
  tellPages(own);
}

/**
 * Tell the instance the lane's pages once they differ from those it heard, `PAGES_SPACING_MS` after the list before at
 * the soonest, one in flight: a list it did not take goes again, unless a newer one goes in its place.
 */
function tellPages(own: Link): void {
  if (pagesPosting || pagesTimer || !pagesAsked(own)) return;
  const wait = pagesNext - Date.now();
  if (wait > 0) {
    pagesTimer = setTimeout(() => {
      pagesTimer = null;
      if (link) tellPages(link);
    }, wait);
    pagesTimer.unref?.();
    return;
  }
  const pages = describeLanePages();
  const test = running?.title ?? null;
  const told = JSON.stringify([test, pages]);
  if (told === pagesTold) return;
  pagesPosting = true;
  pagesNext = Date.now() + PAGES_SPACING_MS;
  const epoch = pagesEpoch;
  void post(own, { type: 'pages', ...own.id, pages, test })
    .then((status) => {
      if (status === null || status === 429 || status >= 500) pagesNext = Date.now() + PAGES_RETRY_MS;
      else if (epoch === pagesEpoch) pagesTold = told;
    })
    .finally(() => {
      pagesPosting = false;
      if (link) tellPages(link);
    });
}

/** The instance is taken not to know the lane's pages: the next list goes whole. */
function forgetPagesTold(): void {
  pagesTold = null;
  pagesEpoch++;
  if (pagesTimer) clearTimeout(pagesTimer);
  pagesTimer = null;
}

/** A sink of a pinned page: its frames go named for it (`page`), while the instance still asks for it. */
function pinSink(own: Link, page: Page, id: string): LaneSink {
  const sink = frameSink(
    own,
    (frame) => {
      if (pagesAsked(own) && pinViews.get(id)?.page === page) postFrame(own, frame, id);
    },
    // Why a pinned page sends no image is the lane's word: its viewers wait for a frame.
    () => undefined,
  );
  sink.pin = page;
  return sink;
}

/**
 * The lane shows `page` now, in place of the view's: its frames follow it already, and the call log, the text and
 * Inspect follow it from now on, the text taken again at once; the filmstrip goes on.
 */
function moveView(own: Link, page: Page): void {
  const shown = view;
  if (!shown) return;
  shown.page.off('close', shown.onClose);
  void shown.following?.then((stop) => stop?.());
  shown.following = null;
  forgetLog(own);
  shown.page = page;
  page.once('close', shown.onClose);
  // A text taken of the page left goes nowhere, and Inspect opens again on the new one.
  textGeneration++;
  void stopInspect();
  followCalls(own);
  applyLayers(own, new Set((own.asked?.layers ?? []).filter((layer) => layer !== 'text')));
}

/**
 * Follow the call log of the view's page while a viewer shows the worker in full, and stop as none does. The call
 * stream Playwright keeps moves where its debugger stops: it is followed in a CI run that nothing pauses, and any other
 * run is followed through Playwright's in-process instrumentation, which moves nothing.
 */
function followCalls(own: Link): void {
  const shown = view;
  if (!shown || own !== link) return;
  const wanted = !!running && !own.logRefused && shownInFull(own);
  if (wanted && !shown.following) {
    const { page } = shown;
    const source = callSource(own);
    shown.following = followCallLog(
      page,
      running!.began,
      (log) => {
        // A follower of the page the view left posts nothing, though it started before the view moved.
        if (view === shown && shown.page === page && link === own && active(own) && own.viewers > 0) postLog(own, log);
      },
      { source, titleOf: layersTitleOf, secrets: knownSecrets },
    ).catch(() => null);
  } else if (!wanted && shown.following) {
    void shown.following.then((stop) => stop?.());
    shown.following = null;
    forgetLog(own);
  }
}

/**
 * Where a CI run's view follows the running test's calls from: Playwright's call stream in a run nothing pauses, the
 * in-process instrumentation in any other, which moves no stop of the debugger.
 */
function callSource(own: Link): 'stream' | 'listener' {
  return own.ci && !running?.mayPause && !liveViewMayPause() ? 'stream' : 'listener';
}

/** Where the view of the running test follows its calls from now; null with no key or no test running. */
export function liveViewCallSource(): 'stream' | 'listener' | null {
  return link && running ? callSource(link) : null;
}

/** The call log shown goes, and the one waiting to go. */
function forgetLog(own: Link): void {
  own.log = null;
  if (own.logTimer) clearTimeout(own.logTimer);
  own.logTimer = null;
}

/** Stop the view, `VIEW_END_MS` at most; one still opening is closed once it opened. */
async function stopView(): Promise<void> {
  const shown = view;
  view = null;
  if (link) applyPins(link);
  else closePins();
  const inspecting = stopLayers();
  if (!shown) return;
  shown.page.off('close', shown.onClose);
  void shown.following?.then((stop) => stop?.());
  if (link) forgetLog(link);
  const closed = shown.frames.close();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all([closed.catch(() => undefined), inspecting]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, VIEW_END_MS);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

/** Close the view of each pinned page, and stop hearing the lane's pages. */
function closePins(): void {
  for (const pinned of pinViews.values()) void pinned.frames.close().catch(() => undefined);
  pinViews.clear();
  unhearPages?.();
  unhearPages = null;
  forgetPagesTold();
}

/** Post a frame with the call the test is on, of a pinned page (`page`) or the lane's, one in flight at a time. */
function postFrame(own: Link, frame: PageFrame, page?: string): void {
  if (!active(own)) return;
  own.posting++;
  const call = running?.call() ?? null;
  const shown = { call: call && hideCallSecrets(call), test: running?.title ?? null };
  const at = Number.isFinite(frame.at) ? { at: Math.round(frame.at) } : {};
  budget.spend(frame.data.length);
  const posted = own.asked
    ? postBody(
        own,
        encodeLiveMessage(liveFrameHeader(own.id, { ...shown, ...at, ...(page ? { page } : {}) }), frame.data),
        LIVE_FRAME_TYPE,
      )
    : post(own, { type: 'frame', ...own.id, data: frame.data.toString('base64'), ...shown, ...at });
  const done = posted
    .catch(() => undefined)
    .finally(() => {
      own.posting--;
      if (!own.posting) own.framePost = null;
    });
  own.framePost = own.framePost ? Promise.all([own.framePost, done]) : done;
}

/**
 * Post the call log shown now, `LOG_SPACING_MS` after the one before it at the soonest, one in flight: a newer one
 * replaces the one waiting, and one the instance had no room for (429) goes again unless a newer one came.
 */
function postLog(own: Link, log: LiveCallLog): void {
  own.log = log;
  nextLog(own);
}

/** Post the call log shown now once the one in flight is done and the spacing allows; once for any number asked. */
function nextLog(own: Link): void {
  if (own.logPosting || own.logTimer) return;
  const wait = LOG_SPACING_MS - (Date.now() - own.logSentAt);
  if (wait > 0) {
    own.logTimer = setTimeout(() => {
      own.logTimer = null;
      nextLog(own);
    }, wait);
    own.logTimer.unref?.();
    return;
  }
  const log = own.log;
  if (!active(own) || !view || !log || own.logRefused || !shownInFull(own)) return;
  own.logPosting = true;
  own.logSentAt = Date.now();
  let again = false;
  void post(own, { type: 'call-log', ...own.id, log, test: running?.title ?? null })
    .then((status) => {
      if (status === 400) own.logRefused = true;
      again = status === 429;
    })
    .catch(() => undefined)
    .finally(() => {
      own.logPosting = false;
      // A newer call log came while this one went, or this one found no room.
      if (own.log && (own.log !== log || again)) nextLog(own);
    });
}

/** Post a message to the run's endpoint while the run is shared (`send`). */
function post(own: Link, message: WorkerToInstance): Promise<number | null> {
  return active(own) ? send(own, message) : Promise.resolve(null);
}

/** Post a body of the media type `type` to the run's endpoint while the run is shared. */
function postBody(own: Link, body: Uint8Array, type: string): Promise<number | null> {
  return active(own) ? sendBody(own, body, type) : Promise.resolve(null);
}

/** Post a message to the run's endpoint as JSON (`sendBody`). */
function send(own: Link, message: WorkerToInstance): Promise<number | null> {
  return sendBody(own, JSON.stringify(message), 'application/json');
}

/**
 * Post a body of the media type `type` to the run's endpoint, with a key the instance takes; resolves with the
 * answer's status, or null when none came. A refusal as the instance is read-only (409 naming `READ_ONLY`) gives the
 * connection up as a refused key does. Never throws.
 */
function sendBody(own: Link, body: string | Uint8Array, type: string): Promise<number | null> {
  if (own.ended || own.refused !== null) return Promise.resolve(null);
  return new Promise<number | null>((resolve) => {
    let settled = false;
    const settle = (status: number | null, readOnly = false): void => {
      if (settled) return;
      settled = true;
      if (readOnly && status !== null) refuse(own, status, true);
      else if (status !== null && GIVE_UP.has(status)) refuse(own, status);
      // The stream opens again, and hears from the instance whether it takes the key.
      else if (status !== null && NOT_NOW.has(status)) own.stream?.destroy();
      resolve(status);
    };
    const request = own.client.request(own.address.url, {
      method: 'POST',
      agent: own.agent,
      headers: {
        'Content-Type': type,
        'Content-Length': typeof body === 'string' ? Buffer.byteLength(body) : body.length,
        Authorization: `Bearer ${own.address.key}`,
        ...wireHeaders(),
      },
    });
    request.on('socket', (socket) => socket.unref());
    request.setTimeout(POST_TIMEOUT_MS, () => request.destroy());
    request.on('error', () => settle(null));
    request.on('close', () => settle(null));
    request.on('response', (response) => {
      const status = response.statusCode ?? null;
      let text = '';
      if (status === 409) {
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          if (text.length < MAX_REFUSAL_TEXT) text += chunk;
        });
      } else response.resume();
      response.on('end', () => settle(status, status === 409 && refusalCode(text) === READ_ONLY_CODE));
      response.on('error', () => settle(null));
    });
    request.end(body);
  });
}

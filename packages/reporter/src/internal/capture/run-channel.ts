import * as net from 'node:net';
import type { Browser, Page, WorkerInfo } from '@playwright/test';
import { RECORD_CHANNEL_ENV, lineReader, parseRecordChannel } from '@piwitests/core/ide-recorder';
import { LANE_THUMBS_PER_SECOND, MAX_FILMSTRIP, type LaneLayer } from '@piwitests/core/live-layers';
import { LIVE_CALL_LOGS_PER_SECOND, type LiveCallLog } from '@piwitests/core/live-view';
import { hideKnownValues, hideSecretsInText } from '@piwitests/core/mask';
import {
  MAX_RUN_EVENT_RATE,
  RUN_CHANNEL_ENV,
  RUN_FEATURES,
  POSITIONS_PER_SECOND,
  RUN_HOLDS,
  RUN_INTENT_NAMES,
  RUN_TAKES,
  TERMINAL_REF_PREFIX,
  encodeRunRecord,
  parseHubToRun,
  type ActAnswer,
  type BindAnswer,
  type HubToRun,
  type InputAnswer,
  type IntentAnswer,
  type LaneLayerData,
  type LocatorAnswer,
  type PausedImage,
  type PickAtAnswer,
  type Place,
  type RefLocatorAnswer,
  type RunActAction,
  type RunFrameRecord,
  type RunEvent,
  type RunHold,
  type RunActing,
  type LanePinPace,
  type RunIntent,
  type RunTake,
  type RunToHub,
  type SnapshotAnswer,
  type StopReason,
  type TraceAnswer,
  type UnknownMessage,
} from '@piwitests/core/run-channel';
import {
  DEFAULT_LANE_PACE,
  MAX_VIEW_EVENT_RATE,
  MAX_VIEW_FPS,
  MAX_VIEW_FRAME,
  MAX_VIEW_HEIGHT,
  MAX_VIEW_WIDTH,
  LatestPacer,
  RateWindow,
  STILL_QUALITY,
  VIEW_QUALITY,
  type LanePace,
  type ViewButton,
  type ViewInput,
  type ViewOverlay,
} from '@piwitests/core/run-view';
import { runChannelRef, startedByTestRunner } from '../config/hub.js';
import { PIWI_LOCAL_DEBUG_ENV } from '../config/env.js';
import { errorMessage } from '../support/errors.js';
import { playwrightVersionAtLeast } from '../support/playwright-version.js';
import { getReporterVersion } from '../support/reporter-version.js';
import { bindBrowser } from './agent-page.js';
import { locatorOn } from './chain-locator.js';
import { keptRequests, keptResponse } from './kept-responses.js';
import {
  laneAt,
  laneBarBand,
  lanePageById,
  lanePageNow,
  describeLanePages,
  laneStopped,
  laneWentOn,
  onLanePage,
  onLanePages,
  subscribeLane,
  type LaneSink,
  type LaneSubscription,
} from './lane-feed.js';
import {
  LaneFilmstrip,
  LaneTexts,
  type NoTraceFile,
  attemptTraceFile,
  followTraceText,
  layersTest,
  knownSecrets,
  layersTitleOf,
  shownThumb,
  shownTitle,
  subscribePageEvents,
  takeLaneText,
  type KeptThumb,
  type WatchedLane,
} from './lane-layers.js';
import { followCallLog } from './live-call-log.js';
import { jpegSize, maskedImage } from './live-mask.js';
import { liveViewState, onLiveViewChange, shareLiveView } from './live-view.js';
import { holdBarFrom, newBarHoldToken, pauseBarUp, viewportOf } from './page-view.js';
import { PICK_AT_SINCE } from './pick-at.js';
import { highlightAtStop, type PauseAnswer } from './pause-at.js';
import { internalCall } from './quiet-capture.js';
import { freshOverlays, playWithOverlays, pointerAfter, type OverlayState } from './view-overlays.js';

/**
 * The worker's run connection to the editor that started the run: the socket the run's environment names
 * (`PIWI_RUN_CHANNEL`, `@piwitests/core/run-channel`), opened once per worker before its first test and kept until
 * the worker ends. The worker says which test it runs and where it stops; the editor pauses it, answers its stops
 * (Step, Resume, Finish, Run to a line), changes the run's breakpoints, asks for an image of the stopped page, starts
 * the pause bar's Pick a locator or Record, the check panel's Check an element or a region's ARIA snapshot from
 * outside the page, asks for the responses the test kept (`kept-responses.ts`) and the one to mock, and counts a
 * locator on the stopped page, outlining its matches where the bar shows until the test goes on (`takes` in its
 * attach). Its attach also lists the stops it holds only once the editor says it shows them (`holds`: a failure), which
 * the editor answers with `attached`, naming the service when it is not the editor (`host`: the desktop app, which the
 * worker's lines name then, `runHost`); an editor that predates it says nothing, and no failure is held for it. For a
 * viewer outside the page, it shows the stopped page's live view (`view`: the page's screencast, its frames sent at
 * most `MAX_VIEW_FPS` a second, a headed stop's pause bar painted over in them, the latest one when the connection is
 * backed up, the latest sent kept in memory for a viewer that comes later until the view ends, never stored), plays
 * the viewer's input on it as trusted input (`input`: `page.mouse`, `page.keyboard`, at most `MAX_VIEW_EVENT_RATE`
 * events a second, no press on the pause bar the view paints over, what it holds down let go before the test goes on),
 * and sends the locator of the element under a point of an image of
 * the page where a pick goes (`pick-at`, `pick-at.ts`). The view ends with its stop, before the test goes on, and as
 * its page or the connection closes. For an agent (the editor's MCP server), it reads the stopped page's ARIA snapshot
 * in AI mode (`snapshot`), acts on one of its elements by its ref as trusted input (`act`) and ranks that element's
 * locators (`ref-locator`, `agent-page.ts`), one at a time, at the stop held alone; it tells what the running test does
 * (`events`, `run-events.ts`) while the editor asks, at most `MAX_RUN_EVENT_RATE` a second; and it binds its browser for
 * Playwright's own tools at a stop on request (`bind`), until the test ends. For the team instance, it shares the run's
 * live view as a person asks (`share`, `live-view.ts`), and says how that stands (`live`) after its attach and as it
 * changes; a run this connection shared stops being shared as the connection closes. While its lane view is on, it sends
 * the layers the editor asks of it (`layers`, `lane-layers.ts`, each as `lane-layer`): the call the test is in as
 * Playwright's in-process instrumentation logs it (`calls`, `LIVE_CALL_LOGS_PER_SECOND` at most), the page's events
 * (`events`), its text (`text`: as the trace writes it, and taken as asked, the request `text`, one take at a time,
 * `LANE_TEXTS_PER_SECOND` at most, `LaneTexts`), and the test's filmstrip (`filmstrip`, `LANE_THUMBS_PER_SECOND` at
 * most): the lane view's own masked frames, one a call, taken only while the lane view is on and kept in memory for the
 * test (`LaneFilmstrip`). A layer asked anew starts with what it holds so far; a viewer that comes later (`view-lane`
 * asked on again) has the call log, the filmstrip so far and the page's text sent again; none of them outlives the
 * lane view. A test never waits on it but
 * while stopped, and a connection that does not open, or closes, leaves the run as without it: a stop no pause bar can
 * answer then goes on at once.
 */

/** How long a worker waits for its run connection to open before its first test runs without it. */
const CONNECT_MS = 2000;

/** Why a request naming a stop that ended is refused. */
const WENT_ON = 'The test went on.';

/** How many bytes of frames may wait in the run connection: the next frame waits until fewer do, the latest one alone. */
const MAX_FRAME_BACKLOG = 1024 * 1024;
/** How often a view that cannot use the page's screencast takes an image of the page instead. */
const SHOT_MS = 500;
/** The JPEG quality of the image a view sends in place of a frame longer than `MAX_VIEW_FRAME`, `SHOT_MS` apart. */
const LIGHT_QUALITY = 30;
/** Why a view sends no frame: each image of the page is too long, the lighter one included. */
const TOO_HEAVY =
  `This page is too heavy for the live view: each image of it is over ${MAX_VIEW_FRAME / 1024} KB, a lighter one ` +
  'included. The image of the stop still shows it.';
/** How long ending a view, and the input it plays, may take before its stop ends without waiting for them. */
const VIEW_END_MS = 1000;
/** How long starting a view, and a pick on an image, may take before the editor hears that the page did not answer. */
const PAGE_ANSWER_MS = 10_000;
/** How long a count's outline may take to show before the count answers without it. */
const OUTLINE_MS = 2000;
/** Why a view or a pick on an image is refused when the page does not answer. */
const NO_ANSWER = 'The page did not answer in time.';
/** What an agent's action the page did not answer in time is answered with: it may still be played. */
const LATE_ACT = 'The page did not answer in time: the action may still take effect, and is told when it does.';
/** The most input messages a stop holds waiting to be played: one more is refused. */
const MAX_INPUT_WAITING = 4;
/** Why the input of a stop nobody watches is refused. */
const NEEDS_VIEW = 'The input needs the live view of this stop: watch it first.';
/** What the editor's views ask of the lane's frames, where they go aside. */
const VIEW_FRAMES: Omit<LaneSink, 'busy' | 'send' | 'refuse'> = {
  maxWidth: MAX_VIEW_WIDTH,
  maxHeight: MAX_VIEW_HEIGHT,
  quality: VIEW_QUALITY,
  // A page too heavy at a sharper quality a viewer asks goes at the usual one, before a lighter image of it.
  heavyQuality: VIEW_QUALITY,
  fps: MAX_VIEW_FPS,
  maxFrameBytes: MAX_VIEW_FRAME,
  stillQuality: STILL_QUALITY,
  lightQuality: LIGHT_QUALITY,
  shotMs: SHOT_MS,
};
/** Why a stop whose page is not known has no view. */
const NO_PAGE =
  "This stop has no page to show: its call does not name one among its context's pages. Use the pause bar in the test's window.";

/** What the editor asks that the capture fixtures apply to the running test's stops. */
export interface RunControl {
  /** Stop before the next call: of the running test, else of the next one; and say the call it waits in. */
  pause(): void;
  /** End the test `testId` while a Pause waits for its call: the call given up where it carries the end signal. */
  giveUp(testId: string): void;
  /** The run's breakpoints from now on. */
  breakpoints(places: Place[]): void;
  /** Stop at the first call on this place's line. */
  runTo(place: Place): void;
}

/**
 * The stop the editor can answer, while it holds: the page its image is of (none when not known), its answer, and what
 * starts an intent in the pause bar.
 */
interface HeldStop {
  stop: number;
  page: Page | null;
  bar: boolean;
  answer(choice: PauseAnswer): void;
  intent(what: RunIntent): IntentAnswer;
  pickAt?(x: number, y: number): Promise<PickAtAnswer>;
  agent?: StopAgent;
  browser: Browser | null;
}

/** What an agent does at a stop whose page is known, each call internal. */
export interface StopAgent {
  snapshot(depth: number | null, image: boolean): Promise<SnapshotAnswer>;
  refLocator(ref: string): Promise<RefLocatorAnswer>;
  act(act: { ref: string; action: RunActAction; value: string | null }): Promise<ActAnswer>;
}

/** A stop as the editor hears it. */
export interface StopToHold {
  reason: StopReason;
  title: string;
  place: Place;
  locator: string | null;
  /** Whether Piwi's pause bar shows the stop: a count outlines its matches there. */
  bar: boolean;
  /** A failure's error, as plain text: the editor shows it beside the stop. */
  error?: string;
  /** The page an image of the stop is taken of: none when the stop's page is not known. */
  page: Page | null;
  /**
   * Start the bar's Pick a locator or Record from outside the page, at a stop no bar shows only while its live
   * view is watched; refused without it.
   */
  intent?(what: RunIntent): IntentAnswer;
  /** The element under a point of the stopped page, its locator sent where a pick goes; refused without it. */
  pickAt?(x: number, y: number): Promise<PickAtAnswer>;
  /** What an agent reads and does on the stopped page; refused without it. */
  agent?: StopAgent;
  /** The browser of the stopped context, which `bind` shares with Playwright's own tools. */
  browser?: Browser | null;
}

let socket: net.Socket | null = null;
let control: RunControl | null = null;
/** The stops the editor said it shows, of those this worker holds only then (`attached`). */
let shown = new Set<RunHold>();
/** What the service the run connection reaches calls itself (`attached`), when it is not the editor. */
let host: string | null = null;
/** Whether the service reads images as run records (`bytes`): each frame then goes so. */
let bytesOn = false;
/** Whether the service shows a test that waits for a person (`person`): `waitForPerson` waits only then. */
let personShown = false;

/** A running test's wait for a person: the test, and how its answer settles. */
interface PersonWait {
  testId: string;
  settle(answer: PersonAnswer): void;
}

/** The running test's wait for a person; null while it waits for none. */
let personWait: PersonWait | null = null;
/** Who waits to hear whether the service shows a wait for a person, as it says so or the connection closes. */
const personHeard = new Set<() => void>();
let stops = 0;
let held: HeldStop | null = null;
/** The outline of a locator's matches in a stopped page, and the stop it belongs to. */
let outline: { stop: number; remove(): Promise<void> } | null = null;
/**
 * The counts of locators asked, one after another (the editor asks one per move of its caret): each takes the outline
 * of the one before down before it draws its own, and the end of a stop waits for the last to take its outline down.
 */
let counting: Promise<unknown> = Promise.resolve();

/** The live view of the stop held, while the editor's viewers watch it: whether it is the page's screencast. */
interface View {
  stop: number;
  screencast: boolean;
  /** Send the latest frame sent again, or why none goes, for a viewer that came since: a still page paints no other. */
  resend(): void;
  close(): Promise<void>;
}

let view: View | null = null;
/** The lane view, while the editor's viewers watch the worker's lane (`view-lane`), and its sink. */
let laneView: LaneSubscription | null = null;
let laneSink: LaneSink | null = null;
/** The pages of the lane the editor's viewers pin (`pins`), each shown while the lane view is on, by its id. */
let pinsAsked: readonly string[] = [];
const pinViews = new Map<string, { view: LaneSubscription; sink: LaneSink }>();
/**
 * The pace and the size the editor's viewers ask of the lane view and of each page pinned (`pace`), while the lane view
 * is on; null until the editor tells one, each view then going at a stop's own view's (`DEFAULT_LANE_PACE`).
 */
let paceAsked: { lane: LanePace; pins: readonly LanePinPace[] } | null = null;
/** What the editor was told of the lane's pages last (`lane-pages`), once it asked for them (`pins`). */
let pagesTold: string | null = null;
let unhearPages: (() => void) | null = null;
/** The layers the editor asks of the lane view (`layers`), which run while it is on. */
let layersAsked = new Set<LaneLayer>();
/** A call log of the lane, with the test it was made in. */
interface TestCallLog {
  log: LiveCallLog;
  test: string | null;
}
/** What runs for each layer of the lane view now. */
const layerRuns: {
  events: (() => void) | null;
  calls: { stop(): void; pacer: LatestPacer<TestCallLog>; latest: TestCallLog | null } | null;
  text: { stop(): void; texts: LaneTexts } | null;
  strip: { stop(): void; queue: Array<KeptThumb & { test: string }> } | null;
} = { events: null, calls: null, text: null, strip: null };
/** The lane's test and view now, counted: a text taken for another one goes nowhere. */
let laneGeneration = 0;
/** The lane's test filmstrip, taken from the lane view's own masked frames while it is on, once a lane view was. */
let filmstrip: LaneFilmstrip | null = null;
/** A view on its way, for the stop it is of. */
let viewStarting: { stop: number; started: Promise<IntentAnswer> } | null = null;
/** The editor's requests to start and stop a view, one after the other, in the order they came. */
let viewTurn: Promise<unknown> = Promise.resolve();
/** What ends with the view of the stop held: a pick or a recording driven through it. */
const viewEnds = new Set<() => void>();

/**
 * The input of the stop held: its pace, the message playing, how many wait, what it holds down, and what settles as
 * its stop ends.
 */
interface InputState {
  rate: RateWindow;
  playing: Promise<unknown>;
  waiting: number;
  buttons: Set<ViewButton>;
  keys: Set<string>;
  /** What the view draws for the page: the list of a `<select>` it opened, the cursor it was told last. */
  overlays: OverlayState;
  over: Promise<void>;
  end(): void;
}

function freshInput(): InputState {
  let end = (): void => undefined;
  const over = new Promise<void>((resolve) => (end = resolve));
  return {
    rate: new RateWindow(MAX_VIEW_EVENT_RATE),
    playing: Promise.resolve(),
    waiting: 0,
    buttons: new Set(),
    keys: new Set(),
    overlays: freshOverlays(),
    over,
    end,
  };
}

let input = freshInput();
/**
 * The running test a person assists (Assist), their input's state, and the page their input last played on, where what
 * it holds down is let go; null while nobody does.
 */
let assisted: { test: string; input: InputState; page: Page | null } | null = null;
/** The running attempt's test, once a person assisted it: its fixtures mark it (`closeAttemptAssist`). */
let assistedAttempt: string | null = null;
/** The running attempt's test once its fixtures decided whether it was assisted: no Assist begins after. */
let assistClosed: string | null = null;
/** A pick on an image runs: the next one waits for its answer. */
let pickingAt = false;

/** The run's ref and the worker's index, as its attach named them: a bound browser is named after them. */
let runName = '';
/** The editor asked for the running tests' events (`events`), and a test runs. */
let eventsOn = false;
let testRunning = false;
/** The running test's id, which a `position` names; null between tests. */
let runningTestId: string | null = null;
/** The editor asked where each call begins (`positions`), and when one was last told; the latest untold, and its timer. */
let positionsOn = false;
let positionToldAt = -Infinity;
let pendingPosition: { title: string; place: Place } | null = null;
let positionTimer: ReturnType<typeof setTimeout> | null = null;
/** The pace of the events, and how many it did not send since the last one sent. */
let eventRate = new RateWindow(MAX_RUN_EVENT_RATE);
let droppedEvents = 0;
/** The agent's requests at a stop, one after the other, in the order they came. */
let agentTurn: Promise<unknown> = Promise.resolve();
/** The browser shared with Playwright's own tools, until the test ends, and its endpoint. */
let bound: { browser: Browser; endpoint: string | null } | null = null;
/** The run was shared through this connection: it stops being shared as the connection closes. */
let sharedHere = false;
/** The run's live view as the editor last heard it, as text; and what stops hearing its changes. */
let liveSaid = '';
let unhearLive: (() => void) | null = null;
/** Why an agent's request at a stop whose page is not known is refused. */
const NO_AGENT_PAGE = "This stop has no page an agent can read: its call does not name one among its context's pages.";

/**
 * What a worker takes, of `RUN_TAKES`: Pick a locator only where the run names a pairing its locators go to
 * (`PIWI_EDITOR_SEND`, which a run started in a terminal carries when its hub names one), Record and Assert only
 * where it names a record channel (`PIWI_RECORD_CHANNEL`, an editor's), and Pick on the image only on a Playwright
 * (`playwright`, when known) whose snapshots give each element's box (1.60).
 */
export function workerTakes(env: NodeJS.ProcessEnv = process.env, playwright?: string): RunTake[] {
  const pairing = !!env[PIWI_LOCAL_DEBUG_ENV.editorSend];
  const recorder = parseRecordChannel(env[RECORD_CHANNEL_ENV]) !== null;
  const boxes = playwright === undefined || playwrightVersionAtLeast(playwright, PICK_AT_SINCE);
  return RUN_TAKES.filter((take) =>
    take === 'pick' ? pairing : take === 'record' || take === 'assert' ? recorder : take === 'pick-at' ? boxes : true,
  );
}

/**
 * Open the worker's run connection when the run names a channel and a ref (`PIWI_RUN_REF`, else `PIWI_ORIGIN_REF`),
 * with `handlers` for what the editor asks. Resolves with whether it opened, once it did, failed or took too long.
 * Never throws.
 */
export async function openRunChannel(
  worker: Pick<WorkerInfo, 'workerIndex' | 'parallelIndex' | 'config'>,
  handlers: RunControl,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const channel = parseRecordChannel(env[RUN_CHANNEL_ENV]);
  const ref = runChannelRef(env);
  if (socket || !channel || !ref) return false;
  const opening = net.connect(channel.path);
  opening.setEncoding('utf8');
  const opened = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), CONNECT_MS);
    opening.once('connect', () => {
      clearTimeout(timer);
      resolve(true);
    });
    opening.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  if (!opened || opening.destroyed) {
    opening.destroy();
    return false;
  }
  socket = opening;
  control = handlers;
  shown = new Set();
  runName = `piwi-${ref}-w${worker.workerIndex}`;
  eventsOn = false;
  positionsOn = false;
  positionToldAt = -Infinity;
  dropPendingPosition();
  layersAsked = new Set();
  host = null;
  bytesOn = false;
  personShown = false;
  pinsAsked = [];
  pagesTold = null;
  unhearPages?.();
  unhearPages = null;
  opening.unref();
  opening.on(
    'data',
    lineReader(
      (line) => onMessage(parseHubToRun(line)),
      () => opening.destroy(),
    ),
  );
  opening.on('error', () => opening.destroy());
  opening.on('close', () => {
    if (socket === opening) socket = null;
    unhearLive?.();
    unhearLive = null;
    // Nobody can stop the sharing any more: it stops.
    if (sharedHere) void shareLiveView(false);
    sharedHere = false;
    // Nobody hears the views any more.
    if (view) void stopView();
    if (laneView) void stopLaneView();
    void endAssist();
    personWait?.settle('closed');
    for (const heard of personHeard) heard();
    if (!held || held.bar) return;
    // A stop no bar can answer goes on: nobody else can.
    console.log(`[piwi] The connection to ${runHost()} closed: the test goes on.`);
    held.answer('resume');
  });
  tellHub({
    type: 'run-attach',
    token: channel.token,
    ref,
    cwd: process.cwd(),
    workerIndex: worker.workerIndex,
    parallelIndex: worker.parallelIndex,
    pid: process.pid,
    playwright: worker.config.version,
    reporter: getReporterVersion(),
    takes: workerTakes(env, worker.config.version),
    holds: [...RUN_HOLDS],
    features: [...RUN_FEATURES],
    // A run the reporter follows from outside the editor, which its own test runner started.
    ...(ref.startsWith(TERMINAL_REF_PREFIX) && startedByTestRunner(env) ? { runner: true as const } : {}),
  });
  liveSaid = '';
  tellLive();
  unhearLive?.();
  unhearLive = onLiveViewChange(tellLive);
  return true;
}

/** Tell the editor how the run stands on the instance's live view, when that changed since it last heard. */
function tellLive(): void {
  if (!runChannelOpen()) return;
  const state = liveViewState();
  const said = JSON.stringify(state);
  if (said === liveSaid) return;
  liveSaid = said;
  tellHub({ type: 'live', ...state });
}

/**
 * Whether the editor shows and answers a stop held for `what` (`attached`): a failure is held only for an editor that
 * said so, while the run connection is open.
 */
export function editorShows(what: RunHold): boolean {
  return runChannelOpen() && shown.has(what);
}

/**
 * What the worker's lines call the service its run connection reaches, as it named itself (`attached`): `the editor`
 * unless it said otherwise (`the desktop app`).
 */
export function runHost(): string {
  return host ?? 'the editor';
}

/** What the terminal's stop line says of why a test stands at a call, by the stop's reason. */
const STOP_LINE_WORDS: Record<Exclude<StopReason, 'failure'>, string> = {
  breakpoint: 'Stopped at a breakpoint',
  step: 'Stopped after a step',
  pause: 'Paused',
  'run-to': 'Stopped at the line it ran to',
  'page-pause': 'Stopped at page.pause()',
};

/**
 * The terminal's line for a stop no pause bar shows: why the test stopped, where, before which call (`title`, hidden
 * already), and where to answer it (`where`, the editor's name or `the desktop app`):
 * `[piwi] Stopped at a breakpoint at tests/cart.spec.ts:12 before Click: Resume, Step or Finish in Visual Studio Code.`
 */
export function stopLine(reason: StopReason, place: string, title: string, where: string): string {
  if (reason === 'failure') return `[piwi] The test failed at ${place}: Resume in ${where} lets it end as it failed.`;
  return `[piwi] ${STOP_LINE_WORDS[reason]} at ${place} before ${title}: Resume, Step or Finish in ${where}.`;
}

/** What a test runs without: the run's channel, and the editor's Send to editor pairing with its token. */
const HIDDEN_ENV = [RUN_CHANNEL_ENV, PIWI_LOCAL_DEBUG_ENV.editorSend] as const;

/** `PIWI_EDITOR_SEND` while a test runs without it: where the test's picks go. */
let hiddenEditorSend: string | undefined;

/**
 * Take the run's channel and the editor's pairing out of the worker's environment while a test runs, so a process the
 * test starts (Playwright run from a test) opens no connection on this run and is not handed the pairing's token;
 * returns what puts them back once the test ended. The test's picks still go to the pairing (`editorSendAddress`).
 * Playwright compares a worker's environment as it stops with the one it started with, and hands what changed to the
 * projects that depend on its own: between tests, both are there. `PIWI_RECORD_CHANNEL` stays, for **Record**.
 * The live view's key is out for the worker's whole life (`live-view.ts`).
 */
export function hideRunChannel(env: NodeJS.ProcessEnv = process.env): () => void {
  const hidden = HIDDEN_ENV.flatMap((name) => {
    const value = env[name];
    return value === undefined ? [] : [{ name, value }];
  });
  for (const { name } of hidden) delete env[name];
  hiddenEditorSend = hidden.find(({ name }) => name === PIWI_LOCAL_DEBUG_ENV.editorSend)?.value;
  return () => {
    for (const { name, value } of hidden) env[name] = value;
    hiddenEditorSend = undefined;
  };
}

/** The editor's Send to editor pairing a pick goes to: `PIWI_EDITOR_SEND`, also while a test runs without it. */
export function editorSendAddress(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[PIWI_LOCAL_DEBUG_ENV.editorSend] ?? hiddenEditorSend;
}

/** Close the worker's run connection, as the worker ends. */
export function closeRunChannel(): void {
  socket?.end();
  socket = null;
  control = null;
  filmstrip?.close();
  filmstrip = null;
}

/** Whether the worker's run connection is open. */
export function runChannelOpen(): boolean {
  return !!socket && !socket.destroyed;
}

/** Whether the service the run connection reaches shows a test that waits for a person (`person`), while it is open. */
export function personWaitShown(): boolean {
  return runChannelOpen() && personShown;
}

/**
 * Whether the service shows a test that waits for a person, given `ms` to say so after the run connection opened: it
 * says it right after the worker attaches, which a worker's first test can start before. False at once without a run
 * connection.
 */
export function personWaitShownSoon(ms: number): Promise<boolean> {
  if (personWaitShown() || !runChannelOpen()) return Promise.resolve(personWaitShown());
  return new Promise((resolve) => {
    const heard = (): void => {
      clearTimeout(timer);
      personHeard.delete(heard);
      resolve(personWaitShown());
    };
    const timer = setTimeout(heard, ms);
    personHeard.add(heard);
  });
}

/** How a wait for a person ended for the worker: the person said Done, or the run connection closed. */
export type PersonAnswer = 'done' | 'closed';

/**
 * Tell the service that the running test `testId` waits for a person to do `text`, its credentials hidden already:
 * `answer` settles as the person says Done or the run connection closes, and `end` tells the service the wait is over,
 * whoever ended it. One wait at a time: a second one while the first waits fails.
 */
export function waitOnPerson(testId: string, text: string): { answer: Promise<PersonAnswer>; end(): void } {
  if (personWait) throw new Error('waitForPerson waits for one thing at a time: await the wait before the next.');
  let settle!: (answer: PersonAnswer) => void;
  const answer = new Promise<PersonAnswer>((resolve) => (settle = resolve));
  const wait: PersonWait = {
    testId,
    settle: (said) => {
      if (personWait === wait) personWait = null;
      settle(said);
    },
  };
  personWait = wait;
  tellHub({ type: 'person', testId, text });
  return {
    answer,
    end() {
      if (personWait === wait) personWait = null;
      tellHub({ type: 'person', testId, text: null });
    },
  };
}

/** Send the editor a frame: as a run record once the service reads them (`bytes`), else as a line, in base64. */
function tellFrame(record: RunFrameRecord): void {
  if (!socket || socket.destroyed) return;
  if (bytesOn) socket.write(encodeRunRecord(record));
  else tellHub({ ...record, data: Buffer.from(record.data).toString('base64') });
}

/** Send the editor a message, when the run connection is open. A test's end lets go of the browser it shared. */
export function tellHub(message: RunToHub): void {
  if (message.type === 'test-begin') {
    testRunning = true;
    runningTestId = message.testId;
    assistedAttempt = null;
    assistClosed = null;
    dropPendingPosition();
    laneGeneration++;
    // The filmstrip of the test before goes nowhere any more.
    filmstrip?.forget();
  }
  if (message.type === 'test-end') {
    testRunning = false;
    runningTestId = null;
    void endAssist();
    dropPendingPosition();
    void unbind();
  }
  if (socket && !socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
}

/**
 * Tell the editor that an action that takes Escape as its own runs in the test's window at the stop `stop` (`what`: a
 * pick, a check, a region's pick), or that it ended (null), while the worker still holds that stop.
 */
export function tellActing(stop: number, what: RunActing | null): void {
  if (held?.stop === stop) tellHub({ type: 'acting', stop, what });
}

/** Whether the editor wants where each call of the running test begins: it asked, and a test runs. */
export function positionsWanted(): boolean {
  return positionsOn && testRunning && runningTestId !== null && runChannelOpen();
}

/**
 * Tell the editor where a call of the running test began, at most `POSITIONS_PER_SECOND` a second: a call begun within
 * the while after the last one told waits for its end, and only the latest of them is told. `title` is kept as
 * `keptTitle` keeps it, and shown as it is told (`shownTitle`).
 */
export function tellPosition(title: string, place: Place): void {
  if (!positionsWanted()) return;
  pendingPosition = { title, place };
  // A position already waits for its turn: this one takes its place.
  if (positionTimer) return;
  const wait = positionToldAt + 1000 / POSITIONS_PER_SECOND - performance.now();
  if (wait <= 0) return sendPendingPosition();
  positionTimer = setTimeout(sendPendingPosition, wait);
  positionTimer.unref?.();
}

function sendPendingPosition(): void {
  if (positionTimer) clearTimeout(positionTimer);
  positionTimer = null;
  const position = pendingPosition;
  pendingPosition = null;
  if (!position || !positionsWanted()) return;
  positionToldAt = performance.now();
  tellHub({ type: 'position', testId: runningTestId!, title: shownTitle(position.title), place: position.place });
}

function dropPendingPosition(): void {
  pendingPosition = null;
  if (positionTimer) clearTimeout(positionTimer);
  positionTimer = null;
}

/** Whether the editor wants the running test's events now: it asked for them, and a test runs. */
export function runEventsWanted(): boolean {
  return eventsOn && testRunning && runChannelOpen();
}

/** Tell the editor something the running test did, at most `MAX_RUN_EVENT_RATE` a second, saying how many it dropped. */
export function tellEvent(event: RunEvent): void {
  if (!runEventsWanted()) return;
  if (!eventRate.take(droppedEvents ? 2 : 1)) {
    droppedEvents++;
    return;
  }
  if (droppedEvents) tellHub({ type: 'event', event: { kind: 'dropped', count: droppedEvents } });
  droppedEvents = 0;
  tellHub({ type: 'event', event });
}

/** The browser shared with Playwright's own tools is no longer: the test ended. */
async function unbind(): Promise<void> {
  const shared = bound?.browser;
  bound = null;
  if (shared?.isConnected()) {
    await within(
      internalCall(shared, () => bindBrowser(shared, runName, process.cwd(), false)),
      VIEW_END_MS,
    );
  }
}

/**
 * Hold a stop for the editor: it hears where the test stopped, and its answer reaches `onAnswer`, once, until
 * `release`, which takes the outline of a locator down and tells it the stop ended, however it did. `stop` is the
 * worker's number for it, which the editor's requests name.
 */
export function holdStop(
  stop: StopToHold,
  onAnswer: (answer: PauseAnswer) => void,
): { stop: number; release(): Promise<void> } {
  const id = ++stops;
  let answered = false;
  const needsBar = (what: RunIntent): IntentAnswer => ({
    ok: false,
    message: `${RUN_INTENT_NAMES[what]} needs the pause bar in the test's window, and this stop shows none: run the test headed.`,
  });
  const holding: HeldStop = {
    stop: id,
    page: stop.page,
    bar: stop.bar,
    answer: (choice) => {
      if (answered) return;
      answered = true;
      onAnswer(choice);
    },
    intent: (what) =>
      answered
        ? { ok: false, message: WENT_ON }
        : // A stop no bar shows takes an intent only while its live view is watched, which drives it.
          !stop.bar && !watched(id)
          ? needsBar(what)
          : (stop.intent?.(what) ?? needsBar(what)),
    ...(stop.pickAt ? { pickAt: stop.pickAt } : {}),
    ...(stop.agent ? { agent: stop.agent } : {}),
    browser: stop.browser ?? null,
  };
  held = holding;
  const known = knownSecrets();
  tellHub({
    type: 'stopped',
    stop: id,
    reason: stop.reason,
    // The text the stopped call types, and each value the attempt knows, stay in the worker, as on every surface.
    title: shownTitle(stop.title),
    place: stop.place,
    locator: stop.locator === null ? null : hideKnownValues(stop.locator, known),
    bar: stop.bar,
    ...(stop.error ? { error: hideKnownValues(stop.error, known) } : {}),
  });
  // After the hub heard the stop: the lane's latest frame goes again at once, named for it.
  laneStopped(id, stop.page);
  if (!runChannelOpen() && !stop.bar) holding.answer('resume');
  return {
    stop: id,
    release: async () => {
      answered = true;
      if (held === holding) held = null;
      await counting;
      if (outline?.stop === id) await removeOutline();
      await endView(id, stop.page);
      laneWentOn(id);
      tellHub({ type: 'running', stop: id });
    },
  };
}

/**
 * A signal that aborts once nobody watches the stop `stop` any more (its view, or the lane view showing it), or the stop
 * ends; aborted already when it is not watched.
 */
export function viewEnded(stop: number): AbortSignal {
  const ended = new AbortController();
  if (!watched(stop)) ended.abort();
  else viewEnds.add(() => ended.abort());
  return ended.signal;
}

/**
 * Whether a viewer watches the stop `stop`: its own view, or the lane view while the worker stands at it in a test,
 * whose frames show it.
 */
function watched(stop: number): boolean {
  const lane = laneAt();
  return (
    held?.stop === stop && (view?.stop === stop || (laneView !== null && lane.stop === stop && lane.test !== null))
  );
}

/** What was driven through a view ends, unless a viewer still watches the stop held. */
function endDriven(): void {
  if (held && watched(held.stop)) return;
  for (const end of viewEnds) end();
  viewEnds.clear();
}

/** `run`, for `ms` at most: settles once it did or they passed, never throwing. */
async function within(run: Promise<unknown>, ms: number): Promise<void> {
  await answerWithin(run, ms, undefined);
}

/** What `run` resolves with, or `late` once `ms` passed (or it failed), `run` left to settle on its own. */
async function answerWithin<T, L>(run: Promise<T>, ms: number, late: L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run.catch(() => late),
      new Promise<L>((resolve) => (timer = setTimeout(() => resolve(late), ms))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The stop `stop` ends: its view stops, the input playing is waited for, and what it holds down (a mouse button, a
 * key) is let go, each `VIEW_END_MS` at most, before the test goes on.
 */
async function endView(stop: number, page: Page | null): Promise<void> {
  if (viewStarting?.stop === stop) await within(viewStarting.started, VIEW_END_MS);
  if (view?.stop === stop) await stopView();
  endDriven();
  const own = input;
  input = freshInput();
  own.end();
  await within(own.playing, VIEW_END_MS);
  if (page && !page.isClosed() && (own.buttons.size || own.keys.size)) {
    await within(
      internalCall(page, async () => {
        for (const button of own.buttons) await page.mouse.up({ button });
        for (const key of own.keys) await page.keyboard.up(key);
      }),
      VIEW_END_MS,
    );
  }
}

/** Stop the live view, and end what was driven through it. */
async function stopView(): Promise<void> {
  const shown = view;
  view = null;
  endDriven();
  if (shown) await within(shown.close(), VIEW_END_MS);
}

/**
 * Start the lane view the editor asked for: the page of the stop held, else of the running test, through its tests and
 * stops, each frame going as `lane-frame`; asked again while on, the latest frame goes again.
 */
function startLaneView(): IntentAnswer {
  // A connection that closed while the request waited its turn has nobody to show the lane to.
  if (!runChannelOpen()) return { ok: false, message: 'The connection closed.' };
  if (laneView) {
    // A viewer that came later: the latest frame, call log, filmstrip, text and pages go again.
    laneView.resend();
    for (const pinned of pinViews.values()) pinned.view.resend();
    applyLayers(layersAsked);
    tellPages(true);
    return { ok: true, message: 'The live view is on.' };
  }
  laneGeneration++;
  laneSink = paced(
    {
      ...VIEW_FRAMES,
      busy: framesBackedUp,
      send: (frame) => {
        // A frame of the lane names its test: a stop held outside one shows on its own view alone.
        if (frame.test === null) return;
        tellFrame({
          type: 'lane-frame',
          test: frame.test,
          stop: frame.stop,
          width: frame.width,
          height: frame.height,
          data: frame.data,
          page: frame.page,
        });
      },
      refuse: (why, at) => tellHub({ type: 'lane-frame', test: at.test, stop: at.stop, refused: why ?? TOO_HEAVY }),
    },
    paceOf(null),
  );
  laneView = subscribeLane(laneSink);
  // The test's filmstrip is taken while the lane view is on, whether a viewer asks for it now or later.
  laneFilmstrip();
  applyLayers(layersAsked);
  if (unhearPages) applyPins(pinsAsked);
  return { ok: true, message: 'The live view is on.' };
}

/**
 * Show the pages of the lane the editor's viewers pin from now on, each as a view of its own beside the lane's while
 * the lane view is on, and tell the editor the lane's pages, as they change from now on. A page no longer open is
 * passed over.
 */
function applyPins(pages: readonly string[]): void {
  pinsAsked = pages;
  unhearPages ??= onLanePages(() => tellPages(false));
  for (const [id, pinned] of pinViews) {
    if (laneView && pages.includes(id)) continue;
    pinViews.delete(id);
    void within(pinned.view.close(), VIEW_END_MS);
  }
  if (!laneView) return;
  for (const id of pages) {
    const page = pinViews.has(id) ? null : lanePageById(id);
    if (!page) continue;
    const sink = paced(pinSink(page), paceOf(id));
    pinViews.set(id, { view: subscribeLane(sink), sink });
  }
  tellPages(false);
}

/**
 * Have the lane view and each pinned page go at the pace and the size the editor's viewers ask from now on, a view
 * whose pace stays as it was going on as it was.
 */
function applyPace(lane: LanePace, pins: readonly LanePinPace[]): void {
  paceAsked = { lane, pins };
  if (laneView && laneSink) repace(laneView, laneSink, paceOf(null));
  for (const [id, pinned] of pinViews) repace(pinned.view, pinned.sink, paceOf(id));
}

/** Have a view go at a pace from now on, when it goes at another. */
function repace(view: LaneSubscription, sink: LaneSink, pace: LanePace): void {
  if (
    sink.fps === pace.fps &&
    sink.maxWidth === pace.width &&
    sink.maxHeight === pace.height &&
    sink.quality === (pace.quality ?? VIEW_QUALITY)
  ) {
    return;
  }
  paced(sink, pace);
  view.asked();
}

/** The pace the editor's viewers ask of the lane view (`page` null), or of a page pinned. */
function paceOf(page: string | null): LanePace {
  if (!paceAsked) return DEFAULT_LANE_PACE;
  if (page === null) return paceAsked.lane;
  return paceAsked.pins.find((pin) => pin.page === page) ?? DEFAULT_LANE_PACE;
}

/**
 * A view's sink at a pace: as many frames a second, none larger than its size, at the quality it names (`VIEW_QUALITY`
 * when it names none).
 */
function paced(sink: LaneSink, pace: LanePace): LaneSink {
  sink.fps = pace.fps;
  sink.maxWidth = pace.width;
  sink.maxHeight = pace.height;
  sink.quality = pace.quality ?? VIEW_QUALITY;
  return sink;
}

/** A sink of a page a viewer pinned: its frames go as `lane-frame` with `pinned`, to the viewers that pinned it. */
function pinSink(page: Page): LaneSink {
  return {
    ...VIEW_FRAMES,
    pin: page,
    busy: framesBackedUp,
    send: (frame) => {
      if (frame.test === null) return;
      tellFrame({
        type: 'lane-frame',
        test: frame.test,
        stop: frame.stop,
        width: frame.width,
        height: frame.height,
        data: frame.data,
        page: frame.page,
        pinned: true,
      });
    },
    // Why a pinned page sends no image is the lane's word: its viewers wait for a frame.
    refuse: () => undefined,
  };
}

/**
 * Tell the editor the lane's pages (`lane-pages`), once it asked for them, while the lane view is on: when they changed
 * since it heard them, or `again` for a viewer that came later.
 */
function tellPages(again: boolean): void {
  if (!unhearPages || !laneView || !runChannelOpen()) return;
  const pages = describeLanePages();
  const told = JSON.stringify([laneAt().test, pages]);
  if (!again && told === pagesTold) return;
  pagesTold = told;
  tellHub({ type: 'lane-pages', test: laneAt().test, pages });
}

/** Stop the lane view, and end what was driven through it unless the stop's own view still shows it. */
async function stopLaneView(): Promise<IntentAnswer> {
  const shown = laneView;
  laneView = null;
  laneSink = null;
  laneGeneration++;
  applyLayers(new Set());
  // The pins and the pace end with the lane view.
  pinsAsked = [];
  paceAsked = null;
  pagesTold = null;
  for (const pinned of pinViews.values()) void within(pinned.view.close(), VIEW_END_MS);
  pinViews.clear();
  endDriven();
  // Input plays only while the lane view is on.
  await endAssist();
  if (shown) await within(shown.close(), VIEW_END_MS);
  return { ok: true, message: 'The live view is off.' };
}

/** Send the editor a layer of the lane view, of the test `test` (the lane's now when left out). */
function tellLayer(data: LaneLayerData, test: string | null = laneAt().test): void {
  if (laneView && runChannelOpen()) tellHub({ type: 'lane-layer', test, ...data });
}

/**
 * Run the layers asked while the lane view is on, and stop the others: each layer `again` lists, asked anew or by a
 * viewer that came later, sends its call log and its filmstrip so far again, and takes the page's text.
 */
function applyLayers(again: ReadonlySet<LaneLayer>): void {
  const on = (layer: LaneLayer): boolean => !!laneView && runChannelOpen() && layersAsked.has(layer);
  if (on('events') && !layerRuns.events) {
    layerRuns.events = subscribePageEvents((event, at) => tellLayer({ layer: 'events', event, at }));
  } else if (!on('events') && layerRuns.events) {
    layerRuns.events();
    layerRuns.events = null;
  }
  if (!on('calls')) stopLaneCalls();
  else if (!layerRuns.calls) startLaneCalls();
  else if (again.has('calls')) {
    // A viewer that came later is sent the call log of the test running now alone.
    const { latest } = layerRuns.calls;
    if (latest && latest.test === laneAt().test) layerRuns.calls.pacer.offer(latest);
  }
  if (!on('text')) {
    layerRuns.text?.stop();
    layerRuns.text = null;
  } else {
    if (!layerRuns.text) {
      const texts: LaneTexts = new LaneTexts((snapshot) => sendLaneText(texts, snapshot));
      const unfollow = followTraceText(lanePageNow, () => texts.ask(false));
      layerRuns.text = {
        texts,
        stop: () => {
          unfollow();
          texts.close();
        },
      };
    }
    if (again.has('text')) layerRuns.text.texts.ask(true);
  }
  if (!on('filmstrip')) stopLaneStrip();
  else if (!layerRuns.strip) startLaneStrip();
  else if (again.has('filmstrip')) queueLaneStrip(layerRuns.strip);
}

/**
 * Send the page's text now: the trace's latest, else with `snapshot` an ARIA snapshot taken now; nothing once the lane
 * view, its test or its takes (`texts`) changed, nor a text sent already as the trace is followed (`goes`).
 */
async function sendLaneText(texts: LaneTexts, snapshot: boolean): Promise<void> {
  const generation = laneGeneration;
  const { test } = laneAt();
  const text = await takeLaneText(lanePageNow(), [], snapshot);
  if (!text || generation !== laneGeneration || layerRuns.text?.texts !== texts) return;
  if (!texts.goes(text, snapshot)) return;
  tellLayer('refused' in text ? { layer: 'text', refused: text.refused } : { layer: 'text', text }, test);
}

/**
 * Follow the call the lane's test is in, on the page the lane shows, from Playwright's in-process instrumentation,
 * which pauses nothing: each change goes as `lane-layer` (`calls`) of the test it was made in, while that test runs,
 * `LIVE_CALL_LOGS_PER_SECOND` at most, the latest alone waiting, and the page followed changes with the page the lane
 * shows, the log waiting dropped.
 */
function startLaneCalls(): void {
  const paced = (): LatestPacer<TestCallLog> =>
    new LatestPacer<TestCallLog>({
      intervalMs: 1000 / LIVE_CALL_LOGS_PER_SECOND,
      busy: framesBackedUp,
      send: ({ log, test }) => {
        if (test === laneAt().test) tellLayer({ layer: 'calls', log }, test);
      },
    });
  let page: Page | null = null;
  let following: Promise<(() => void) | null> | null = null;
  const run = { stop: () => undefined as void, pacer: paced(), latest: null as TestCallLog | null };
  const follow = (): void => {
    const now = lanePageNow();
    if (now === page) return;
    void following?.then((stop) => stop?.());
    page = now;
    run.latest = null;
    run.pacer.close();
    run.pacer = paced();
    following = now
      ? followCallLog(
          now,
          layersTest()?.began ?? Date.now(),
          (log) => {
            run.latest = { log, test: laneAt().test };
            run.pacer.offer(run.latest);
          },
          { source: 'listener', titleOf: layersTitleOf, secrets: knownSecrets },
        ).catch(() => null)
      : null;
  };
  const unhear = onLanePage(follow);
  run.stop = () => {
    unhear();
    void following?.then((stop) => stop?.());
    run.pacer.close();
  };
  layerRuns.calls = run;
  follow();
}

function stopLaneCalls(): void {
  layerRuns.calls?.stop();
  layerRuns.calls = null;
}

/**
 * The lane view while it is on, for its test's filmstrip: the test it shows, and its latest frame, masked as each one
 * it sends is.
 */
function watchedLane(): WatchedLane | null {
  const shown = laneView;
  const { test } = laneAt();
  if (!shown || !test || !runChannelOpen()) return null;
  return { test, latest: () => shown.latest() };
}

/** The lane's filmstrip, taken from now on while the lane view is on: one taken goes as `filmstrip` asks for it. */
function laneFilmstrip(): LaneFilmstrip {
  filmstrip ??= new LaneFilmstrip(watchedLane, (kept, test) => {
    const strip = layerRuns.strip;
    if (!strip) return;
    strip.queue.push({ ...kept, test });
    strip.queue.splice(0, Math.max(0, strip.queue.length - MAX_FILMSTRIP));
  });
  return filmstrip;
}

/** Send the lane's test filmstrip so far again: a viewer that came later asked for it. */
function queueLaneStrip(strip: NonNullable<(typeof layerRuns)['strip']>): void {
  const { test } = laneAt();
  strip.queue = test
    ? laneFilmstrip()
        .of(test)
        .map((kept) => ({ ...kept, test }))
    : [];
}

/**
 * Send the lane's test filmstrip, from the lane view's own masked frames: the images kept of the test so far, then
 * each as its call ended, `LANE_THUMBS_PER_SECOND` at most, none of a test once another one began.
 */
function startLaneStrip(): void {
  const strip = { stop: () => undefined as void, queue: [] as Array<KeptThumb & { test: string }> };
  layerRuns.strip = strip;
  queueLaneStrip(strip);
  const send = setInterval(() => {
    if (framesBackedUp()) return;
    const next = strip.queue.shift();
    const now = laneAt().test;
    if (next && (now === null || next.test === now)) {
      tellLayer({ layer: 'filmstrip', thumb: shownThumb(next.thumb), data: next.data.toString('base64') }, next.test);
    }
  }, 1000 / LANE_THUMBS_PER_SECOND);
  send.unref?.();
  strip.stop = () => clearInterval(send);
}

function stopLaneStrip(): void {
  layerRuns.strip?.stop();
  layerRuns.strip = null;
}

/** Whether the run connection is backed up: the latest frame alone waits. */
function framesBackedUp(): boolean {
  return !!socket && socket.writableLength > MAX_FRAME_BACKLOG;
}

/**
 * Start the live view of a stop the editor asked for, or say why there is none; for a view on already, asked again for
 * a viewer that came since, send its latest frame again.
 */
function startView(holding: HeldStop): Promise<IntentAnswer> {
  if (view?.stop === holding.stop) {
    view.resend();
    return Promise.resolve({ ok: true, message: 'The live view is on.' });
  }
  if (viewStarting?.stop === holding.stop) return viewStarting.started;
  const page = holding.page;
  if (!page || page.isClosed()) return Promise.resolve({ ok: false, message: NO_PAGE });
  const started = (async (): Promise<IntentAnswer> => {
    if (view) await stopView();
    const opening = openView(page, holding.stop);
    const opened = await answerWithin(opening, PAGE_ANSWER_MS, 'late' as const);
    if (opened === 'late') {
      // One that opens after all is closed at once: nobody waits for it.
      void opening.then((late) => late?.close());
      return { ok: false, message: NO_ANSWER };
    }
    if (!opened) return { ok: false, message: 'The page could not be shown: it closed, or does not answer.' };
    if (held !== holding || page.isClosed()) {
      await within(opened.close(), VIEW_END_MS);
      return { ok: false, message: WENT_ON };
    }
    view = opened;
    return {
      ok: true,
      message: opened.screencast
        ? 'The live view is on.'
        : "The live view is on, as images of the page twice a second: the page's screencast is in use.",
    };
  })().finally(() => {
    if (viewStarting?.started === started) viewStarting = null;
  });
  viewStarting = { stop: holding.stop, started };
  return started;
}

/**
 * Open the live view of the stop `stop`, on its page: the lane's frames (`lane-feed.ts`, which shows the stop's page
 * while the worker stands at it) at the size of its viewport scaled down to fit `MAX_VIEW_WIDTH` by `MAX_VIEW_HEIGHT`
 * and `VIEW_QUALITY`, `MAX_VIEW_FPS` a second at most, each going to the editor as `frame` with the viewport in CSS
 * pixels, and `frame` with `refused` once when each image is too long, until a frame goes again. The latest alone waits
 * while the connection is backed up; none goes once its stop began to end. The view stops as its page closes. Null when
 * the page cannot be read.
 */
async function openView(page: Page, stop: number): Promise<View | null> {
  // Once its stop began to end, no frame of it goes.
  const ours = (at: { stop: number | null }): boolean => held?.stop === stop && at.stop === stop;
  const subscription = subscribeLane({
    ...VIEW_FRAMES,
    busy: framesBackedUp,
    send: (frame) => {
      if (!ours(frame)) return;
      tellFrame({ type: 'frame', stop, width: frame.width, height: frame.height, data: frame.data });
    },
    refuse: (why, at) => {
      if (ours(at)) tellHub({ type: 'frame', stop, refused: why ?? TOO_HEAVY });
    },
  });
  const opened = await subscription.ready();
  if (!opened) {
    await subscription.close();
    return null;
  }
  const onClose = () => {
    if (view?.stop === stop) void stopView();
  };
  page.once('close', onClose);
  return {
    stop,
    screencast: opened.screencast,
    resend: subscription.resend,
    close: async () => {
      page.off('close', onClose);
      await subscription.close();
    },
  };
}

/** Stop the live view of a stop the editor no longer watches. */
async function stopViewOf(holding: HeldStop): Promise<IntentAnswer> {
  if (viewStarting?.stop === holding.stop) await within(viewStarting.started, VIEW_END_MS);
  if (view?.stop === holding.stop) await stopView();
  return { ok: true, message: 'The live view is off.' };
}

/**
 * Play a viewer's input at the stop held, in order, after the input sent before it: refused while the stop's view is
 * not watched, past `MAX_VIEW_EVENT_RATE` events a second and with `MAX_INPUT_WAITING` messages waiting. The events
 * of a stop that ends meanwhile are not played. No press reaches the pause bar the view paints over: a press or a click
 * on its band, read as each is played, is not played (`offPauseBar`), and a key's press only once the bar that shows
 * is held inert for the message (`keyMayPlay`), which lets go of it as it ends. A release, of a button or a key, always
 * plays: it may reach the bar, and activates nothing there. The answer says how many were not played.
 */
function playInput(holding: HeldStop, events: ViewInput[]): Promise<InputAnswer> {
  const page = holding.page;
  if (!page || !watched(holding.stop)) return Promise.resolve({ ok: false, message: NEEDS_VIEW });
  const own = input;
  if (own.waiting >= MAX_INPUT_WAITING) {
    return Promise.resolve({ ok: false, message: 'The page still plays the input sent before: send less at once.' });
  }
  if (!own.rate.take(events.length)) {
    return Promise.resolve({ ok: false, message: `Too much input: ${MAX_VIEW_EVENT_RATE} events a second at most.` });
  }
  own.waiting++;
  /** Whether the message goes on: its stop still holds and is watched. */
  const going = (): boolean => held === holding && input === own && watched(holding.stop) && !page.isClosed();
  const played = own.playing
    .then(async (): Promise<InputAnswer> => {
      const keys: BarHold = { token: newBarHoldToken(), drawn: null, held: false, sent: false };
      let skipped = 0;
      let overlay: ViewOverlay | null = null;
      try {
        for (const [i, event] of events.entries()) {
          const wentOn = { ok: false, message: i ? `The stop ended after ${i} of the events.` : WENT_ON };
          if (!going()) return wentOn;
          const playable =
            event.type === 'key'
              ? await keyMayPlay(page, event, keys, own.over, going)
              : await offPauseBar(page, event, own);
          if (!going()) return wentOn;
          if (!playable) {
            skipped++;
            continue;
          }
          try {
            const shown = await internalCall(page, () =>
              playWithOverlays(page, event, own.overlays, () => playEvent(page, event, own)),
            );
            if (shown) overlay = shown;
          } catch (error) {
            // A page's error may name the address it was at: its credentials stay in the worker.
            return {
              ok: false,
              message: hideSecretsInText(`Event ${i + 1} could not be played: ${errorMessage(error)}`),
            };
          }
        }
        overlay ??= going() ? await overlayAfter(page, events, own) : null;
        return { ok: true, message: playedAnswer(events.length, skipped), ...(overlay ? { overlay } : {}) };
      } finally {
        // The message lets go of its hold while its stop holds, and sends nothing once it ended.
        if (keys.sent && held === holding && !page.isClosed()) {
          const release = { token: keys.token, hold: false };
          await within(
            internalCall(page, () => page.evaluate(holdBarFrom, release)),
            VIEW_END_MS,
          );
        }
      }
    })
    .finally(() => own.waiting--);
  own.playing = played.catch(() => undefined);
  return played;
}

/** What a message of `count` events answers, `skipped` of them not played: the pause bar would take them. */
function playedAnswer(count: number, skipped: number): string {
  if (!skipped) return count === 1 ? 'Played 1 event.' : `Played ${count} events.`;
  return (
    `Played ${count - skipped} of ${count} ${count === 1 ? 'event' : 'events'}: ${skipped} not played, as the pause ` +
    `bar the view paints over would take ${skipped === 1 ? 'it' : 'them'}.`
  );
}

/**
 * A message of a viewer's input, by its token: the draw of the pause bar it met last, whether the page answered that
 * it holds that draw inert for the message, and whether a hold was sent, which the message lets go of as it ends.
 */
export interface BarHold {
  token: number;
  drawn: object | null;
  held: boolean;
  sent: boolean;
}

/**
 * Whether the key event `key` of the message `hold` may be played on `page` now: a key's release, which the bar does
 * not listen to, always; a press while no pause bar shows, or once the draw of it that shows is held inert for the
 * message. Each draw the message meets is held once, after it is drawn and while the message goes on (`going`), the
 * bar's draw and the page's answer `PAGE_ANSWER_MS` each at most; nothing is sent once `over` (its stop ended)
 * settled. A draw the page did not answer the hold for takes none of the message's presses.
 */
export async function keyMayPlay(
  page: Page,
  key: Pick<Extract<ViewInput, { type: 'key' }>, 'action'>,
  hold: BarHold,
  over: Promise<unknown>,
  going: () => boolean,
): Promise<boolean> {
  if (key.action === 'up') return true;
  const bar = pauseBarUp(page);
  if (!bar) return true;
  if (bar === hold.drawn) return hold.held;
  hold.drawn = bar;
  hold.held = false;
  const ended = over.then(() => false);
  const drawn = Promise.resolve(bar.drawn).then(() => true);
  if (!(await answerWithin(Promise.race([drawn, ended]), PAGE_ANSWER_MS, false)) || !going()) return false;
  hold.sent = true;
  const request = { token: hold.token, hold: true };
  const answered = internalCall(page, () => page.evaluate(holdBarFrom, request)).then(() => true);
  hold.held = await answerWithin(Promise.race([answered, ended]), PAGE_ANSWER_MS, false);
  return hold.held;
}

/**
 * Whether a viewer's `event` may be played: not a press or a click within the band of the pause bar the view paints
 * over, read as it is played (`laneBarBand`). A button's release always plays: the bar's buttons answer a click alone,
 * which needs its press on the same button.
 */
async function offPauseBar(page: Page, event: ViewInput, own: InputState): Promise<boolean> {
  if (event.type !== 'mouse' || (event.action !== 'down' && event.action !== 'click')) return true;
  const band = await Promise.race([laneBarBand(page), own.over.then(() => null)]);
  return band === null || event.y >= band;
}

/** The cursor and tooltip where the input left the pointer, read as an internal call; null when they did not change. */
function overlayAfter(page: Page, events: ViewInput[], own: InputState): Promise<ViewOverlay | null> {
  return internalCall(page, () => pointerAfter(page, events, own.overlays, own.buttons.size > 0)).catch(() => null);
}

/** Play one event on the page as trusted input, keeping what it holds down. */
async function playEvent(page: Page, event: ViewInput, own: InputState): Promise<void> {
  switch (event.type) {
    case 'mouse':
      if (event.action === 'move') return page.mouse.move(event.x, event.y);
      if (event.action === 'click') {
        return page.mouse.click(event.x, event.y, { button: event.button, clickCount: event.clickCount });
      }
      await page.mouse.move(event.x, event.y);
      // The click count a viewer's browser counted, so a second down and up there is a double click.
      const pressed = {
        button: event.button,
        ...(event.clickCount === undefined ? {} : { clickCount: event.clickCount }),
      };
      if (event.action === 'down') {
        own.buttons.add(event.button);
        return page.mouse.down(pressed);
      }
      own.buttons.delete(event.button);
      return page.mouse.up(pressed);
    case 'wheel':
      await page.mouse.move(event.x, event.y);
      return page.mouse.wheel(event.deltaX, event.deltaY);
    case 'key':
      if (event.action === 'press') return page.keyboard.press(event.key);
      if (event.action === 'down') {
        own.keys.add(event.key);
        return page.keyboard.down(event.key);
      }
      own.keys.delete(event.key);
      return page.keyboard.up(event.key);
    case 'text':
      return page.keyboard.insertText(event.text);
    case 'choose':
    case 'menu':
      // What the view drew answers these: `playWithOverlays` plays them.
      return;
  }
}

/**
 * Whether a person assisted the running attempt of the test `testId` (Assist), for its fixtures to mark it: from then
 * on nobody assists it, and an Assist asked after is refused.
 */
export function closeAttemptAssist(testId: string): boolean {
  assistClosed = testId;
  if (assisted?.test === testId) void endAssist();
  return assistedAttempt === testId;
}

/**
 * A person assists the running test `test` (`on`), their input reaching the page its lane shows while it runs
 * (`playAssist`), or no longer does. Refused for a test that no longer runs, at a stop (whose own input plays there) and
 * while the lane view is off: input plays only on a page a viewer watches.
 */
async function assist(test: string, on: boolean): Promise<IntentAnswer> {
  if (!on) {
    if (assisted?.test === test) await endAssist();
    return { ok: true, message: 'Nobody assists the test.' };
  }
  if (runningTestId !== test || assistClosed === test) return { ok: false, message: WENT_ON };
  if (held) return { ok: false, message: 'The test stands at a stop: its input plays there.' };
  if (!laneView) return { ok: false, message: 'The lane view is off: watch the lane first.' };
  if (assisted?.test !== test) {
    await endAssist();
    assisted = { test, input: freshInput(), page: null };
  }
  assistedAttempt = test;
  return { ok: true, message: 'The test is assisted.' };
}

/**
 * Nobody assists the running test any more: the input playing is waited for, and what it holds down is let go on the
 * page it played on.
 */
async function endAssist(): Promise<void> {
  const ending = assisted;
  if (!ending) return;
  assisted = null;
  const own = ending.input;
  own.end();
  await within(own.playing, VIEW_END_MS);
  const page = ending.page;
  if (page && !page.isClosed() && (own.buttons.size || own.keys.size)) {
    await within(
      internalCall(page, async () => {
        for (const button of own.buttons) await page.mouse.up({ button });
        for (const key of own.keys) await page.keyboard.up(key);
      }),
      VIEW_END_MS,
    );
  }
}

/**
 * Play the input of the person assisting the running test `test` on the page its lane shows, in order, after the input
 * sent before it: refused once the test ended or stands at a stop, while the lane view is off, past
 * `MAX_VIEW_EVENT_RATE` events a second and with `MAX_INPUT_WAITING` messages waiting.
 */
function playAssist(test: string, events: ViewInput[]): Promise<InputAnswer> {
  const helping = assisted;
  if (!helping || helping.test !== test || runningTestId !== test) {
    return Promise.resolve({ ok: false, message: helping ? WENT_ON : 'Assist the test first.' });
  }
  if (held) return Promise.resolve({ ok: false, message: 'The test stands at a stop: its input plays there.' });
  const page = lanePageNow();
  if (!page || !laneView) return Promise.resolve({ ok: false, message: 'The lane view is off: watch the lane first.' });
  const own = helping.input;
  if (own.waiting >= MAX_INPUT_WAITING) {
    return Promise.resolve({ ok: false, message: 'The page still plays the input sent before: send less at once.' });
  }
  if (!own.rate.take(events.length)) {
    return Promise.resolve({ ok: false, message: `Too much input: ${MAX_VIEW_EVENT_RATE} events a second at most.` });
  }
  own.waiting++;
  helping.page = page;
  /** Whether the message goes on: the test still runs, assisted, with no stop, on the page the lane shows. */
  const going = (): boolean =>
    assisted === helping &&
    runningTestId === test &&
    !held &&
    laneView !== null &&
    lanePageNow() === page &&
    !page.isClosed();
  const played = own.playing
    .then(async (): Promise<InputAnswer> => {
      let overlay: ViewOverlay | null = null;
      for (const [i, event] of events.entries()) {
        if (!going()) return { ok: false, message: i ? `The test went on after ${i} of the events.` : WENT_ON };
        try {
          const shown = await internalCall(page, () =>
            playWithOverlays(page, event, own.overlays, () => playEvent(page, event, own)),
          );
          if (shown) overlay = shown;
        } catch (error) {
          // A page's error may name the address it was at: its credentials stay in the worker.
          return {
            ok: false,
            message: hideSecretsInText(`Event ${i + 1} could not be played: ${errorMessage(error)}`),
          };
        }
      }
      overlay ??= going() ? await overlayAfter(page, events, own) : null;
      return { ok: true, message: playedAnswer(events.length, 0), ...(overlay ? { overlay } : {}) };
    })
    .finally(() => own.waiting--);
  own.playing = played.catch(() => undefined);
  return played;
}

/** The element under a point of the stopped page, one pick at a time. */
async function pickAtStop(holding: HeldStop, x: number, y: number): Promise<PickAtAnswer> {
  if (!holding.pickAt) return { ok: false, message: NO_PAGE, locator: null };
  if (pickingAt) return { ok: false, message: 'A pick on the image runs: wait for its answer.', locator: null };
  pickingAt = true;
  try {
    return await answerWithin(holding.pickAt(x, y), PAGE_ANSWER_MS, { ok: false, message: NO_ANSWER, locator: null });
  } finally {
    pickingAt = false;
  }
}

/** Take the outline of a locator's matches down, before the test goes on. */
async function removeOutline(): Promise<void> {
  const shown = outline;
  outline = null;
  await shown?.remove().catch(() => undefined);
}

/**
 * How many elements `source` matches on the stopped page, its matches outlined where the stop may outline them, in
 * place of the outline before; null takes the outline down. Every call to the page is internal.
 */
async function countLocator(holding: HeldStop, source: string | null): Promise<LocatorAnswer> {
  await removeOutline();
  if (source === null) return { ok: true, message: 'The outline is gone.', count: null };
  const page = holding.page;
  if (!page || page.isClosed()) return { ok: false, message: 'This stop has no page to count on.', count: null };
  const locator = locatorOn(page, source);
  if (!locator) return { ok: false, message: `${source} is not a locator Piwi can build.`, count: null };
  try {
    const count = await internalCall(page, () => locator.count());
    let outlined = false;
    if (holding.bar && count > 0 && held === holding) {
      const shown = highlightAtStop(page, locator, 'count', source);
      outline = { stop: holding.stop, remove: async () => void (await shown.hide()) };
      outlined = await answerWithin(shown.shown, OUTLINE_MS, false);
    }
    return {
      ok: true,
      message: count === 0 ? 'No element matches.' : count === 1 ? '1 element matches.' : `${count} elements match.`,
      count,
      outlined,
    };
  } catch (error) {
    return { ok: false, message: `The locator could not be counted: ${errorMessage(error)}`, count: null };
  }
}

function onMessage(message: HubToRun | UnknownMessage | null): void {
  if (!message) return;
  switch (message.type) {
    case 'attached':
      shown = new Set(message.holds);
      host = message.host ?? null;
      return;
    case 'bytes':
      bytesOn = true;
      return;
    case 'person':
      personShown = true;
      for (const heard of personHeard) heard();
      return;
    case 'person-done':
      if (personWait?.testId === message.testId) personWait.settle('done');
      return;
    case 'events':
      eventsOn = message.on;
      eventRate = new RateWindow(MAX_RUN_EVENT_RATE);
      droppedEvents = 0;
      return;
    case 'positions':
      positionsOn = message.on;
      if (!message.on) dropPendingPosition();
      return;
    case 'pins':
      applyPins(message.pages);
      return;
    case 'pace':
      applyPace(message.lane, message.pins);
      return;
    case 'layers': {
      // A layer asked again sends nothing more: a viewer that came later asks `view-lane` again.
      const before = layersAsked;
      layersAsked = new Set(message.layers);
      applyLayers(new Set([...layersAsked].filter((layer) => !before.has(layer))));
      return;
    }
    case 'share':
      sharedHere = message.on;
      // A worker without a key, or one the instance refused, stays as it was: its `live` says why.
      void shareLiveView(message.on, message.after ?? null).then(tellLive);
      return;
    case 'breakpoints':
      control?.breakpoints(message.places);
      return;
    case 'control':
      // A pause that reaches a stopped worker has nothing to do.
      if (message.action === 'pause') {
        if (!held) control?.pause();
      } else if (message.action === 'give-up') {
        if (!held) control?.giveUp(message.testId);
        else
          tellHub({
            type: 'notice',
            message: 'The test stopped before it could be ended: End the test answers its stop.',
          });
      } else if (held?.stop === message.stop) held.answer(message.action);
      return;
    case 'run-to':
      if (held?.stop !== message.stop) return;
      control?.runTo(message.place);
      held.answer('resume');
      return;
    case 'request': {
      const { request } = message;
      if (message.what === 'view-lane') {
        const on = message.on;
        const answered = viewTurn.then(() => (on ? startLaneView() : stopLaneView()));
        viewTurn = answered.catch(() => undefined);
        void answered.then((value) => tellHub({ type: 'answer', request, what: 'view-lane', value }));
        return;
      }
      if (message.what === 'assist') {
        void assist(message.test, message.on).then((value) =>
          tellHub({ type: 'answer', request, what: 'assist', value }),
        );
        return;
      }
      if (message.what === 'assist-input') {
        void playAssist(message.test, message.events).then((value) =>
          tellHub({ type: 'answer', request, what: 'assist-input', value }),
        );
        return;
      }
      if (message.what === 'trace') {
        void answerTrace().then((value) => tellHub({ type: 'answer', request, what: 'trace', value }));
        return;
      }
      if (message.what === 'text') {
        const texts = laneView ? layerRuns.text?.texts : undefined;
        const value = texts
          ? { ok: true, message: "The page's text is on its way." }
          : laneView
            ? { ok: false, message: "The page's text is not asked: show it first." }
            : { ok: false, message: 'The lane view is off: watch the lane first.' };
        tellHub({ type: 'answer', request, what: 'text', value });
        texts?.ask(true);
        return;
      }
      const at = message.what !== 'image' && held?.stop === message.stop ? held : null;
      switch (message.what) {
        case 'image':
          void imageOf(held?.page ?? null).then((value) => tellHub({ type: 'answer', request, what: 'image', value }));
          return;
        case 'requests': {
          const requests = at ? keptRequests() : [];
          const said = !at
            ? WENT_ON
            : requests.length
              ? `The test kept ${requests.length === 1 ? '1 response' : `${requests.length} responses`}.`
              : 'The test kept no response yet: Piwi keeps the text answers of its fetch and XHR requests.';
          tellHub({ type: 'answer', request, what: 'requests', value: { ok: !!at, message: said, requests } });
          return;
        }
        case 'mock': {
          void (at ? keptResponse(message.id) : Promise.resolve({ refusal: WENT_ON })).then((found) => {
            const value =
              'refusal' in found
                ? { ok: false, message: found.refusal, response: null }
                : { ok: true, message: `${found.method} ${found.url}`, response: found };
            tellHub({ type: 'answer', request, what: 'mock', value });
          });
          return;
        }
        case 'locator': {
          const counted: Promise<LocatorAnswer> = at
            ? counting.then(() =>
                held === at ? countLocator(at, message.locator) : { ok: false, message: WENT_ON, count: null },
              )
            : Promise.resolve({ ok: false, message: WENT_ON, count: null });
          counting = counted.catch(() => undefined);
          void counted.then((value) => tellHub({ type: 'answer', request, what: 'locator', value }));
          return;
        }
        case 'view': {
          const on = message.on;
          const answered = viewTurn.then((): Promise<IntentAnswer> =>
            !at ? Promise.resolve({ ok: false, message: WENT_ON }) : on ? startView(at) : stopViewOf(at),
          );
          viewTurn = answered.catch(() => undefined);
          void answered.then((value) => tellHub({ type: 'answer', request, what: 'view', value }));
          return;
        }
        case 'input': {
          const played = at ? playInput(at, message.events) : Promise.resolve({ ok: false, message: WENT_ON });
          void played.then((value) => tellHub({ type: 'answer', request, what: 'input', value }));
          return;
        }
        case 'pick-at': {
          const picked = at
            ? pickAtStop(at, message.x, message.y)
            : Promise.resolve({ ok: false, message: WENT_ON, locator: null });
          void picked.then((value) => tellHub({ type: 'answer', request, what: 'pick-at', value }));
          return;
        }
        case 'snapshot': {
          const { depth, image } = message;
          const none = { url: '', title: '', snapshot: null, cut: false, image: null };
          void agentAt(
            at,
            (agent) => agent.snapshot(depth, image),
            (refused) => ({ ...refused, ...none }),
          ).then((value) => tellHub({ type: 'answer', request, what: 'snapshot', value }));
          return;
        }
        case 'ref-locator': {
          const { ref } = message;
          void agentAt(
            at,
            (agent) => agent.refLocator(ref),
            (refused) => ({ ...refused, element: null, locators: [] }),
          ).then((value) => tellHub({ type: 'answer', request, what: 'ref-locator', value }));
          return;
        }
        case 'act': {
          const { ref, action, value: given } = message;
          const answer = (value: ActAnswer) => tellHub({ type: 'answer', request, what: 'act', value });
          // An action the page did not answer in time may still be played: once it is, the editor hears it again.
          void agentAt(
            at,
            (agent) => agent.act({ ref, action, value: given }),
            (refused) => ({ ...refused, element: null, locators: [] }),
            { answer: { ok: false, message: LATE_ACT, element: null, locators: [], late: true }, again: answer },
          ).then(answer);
          return;
        }
        case 'bind': {
          void bindAt(at, message.on).then((value) => tellHub({ type: 'answer', request, what: 'bind', value }));
          return;
        }
        case 'front': {
          void showBrowser(at).then((value) => tellHub({ type: 'answer', request, what: 'front', value }));
          return;
        }
        default: {
          const value = at ? at.intent(message.what) : { ok: false, message: WENT_ON };
          tellHub({ type: 'answer', request, what: message.what, value });
          return;
        }
      }
    }
    case 'unknown':
      tellHub({
        type: 'notice',
        message: `@piwitests/reporter ${getReporterVersion()} does not take the editor's ${message.what}: update it.`,
      });
  }
}

/**
 * Where the running attempt's own trace file grows, for the hub alone, which opens it in Playwright's trace viewer and
 * names it to no one; or why there is none.
 */
async function answerTrace(): Promise<TraceAnswer> {
  return traceAnswer(await attemptTraceFile().catch(() => ({ none: 'unknown' as const })));
}

/** Why a running attempt has no trace file to open, in the sentence the hub passes on. */
const NO_TRACE_FILE: Record<NoTraceFile, string> = {
  'no-test': 'No test runs on this worker now.',
  'not-traced': "This test's attempt is not traced: its project's trace option records none of it.",
  'not-yet': 'This test has written no trace yet: its trace starts with its first browser context.',
  unknown:
    "This test has no trace to open now: either its project's trace option records none of it, or its trace starts with its first browser context.",
};

/** The answer to `trace`, from the attempt's trace file or why there is none. */
export function traceAnswer(found: { file: string } | { none: NoTraceFile }): TraceAnswer {
  if ('file' in found) return { ok: true, message: "The attempt's trace grows there.", file: found.file };
  return { ok: false, message: NO_TRACE_FILE[found.none] };
}

/** Why Show the browser is refused at a stop no pause bar shows: a headless one, or one whose page is not known. */
const HEADLESS = "The test's window cannot be shown: it runs headless, or its stop names no page. Run it headed.";

/**
 * Show the browser: the stopped page's window comes to the front, as far as the system lets a window take it, at a
 * stop its pause bar shows; `PAGE_ANSWER_MS` at most.
 */
async function showBrowser(at: HeldStop | null): Promise<IntentAnswer> {
  if (!at) return { ok: false, message: WENT_ON };
  const page = at.page;
  if (!at.bar || !page) return { ok: false, message: HEADLESS };
  const raised = internalCall(page, () => page.bringToFront()).then(
    () => true,
    () => false,
  );
  const shown = await answerWithin(raised, PAGE_ANSWER_MS, null);
  if (shown === null) return { ok: false, message: NO_ANSWER };
  return shown
    ? { ok: true, message: "The test's window is in front." }
    : { ok: false, message: "The test's window could not be brought to the front." };
}

/**
 * Run an agent's request at the stop held, after the one before it, `PAGE_ANSWER_MS` at most: refused at a stop that
 * ended or whose page is not known (`refuse` shapes the answer). With `late`, a request the page did not answer in
 * time is answered `late.answer`, and, once it was played after all, `late.again` with what it did.
 */
function agentAt<T extends IntentAnswer>(
  at: HeldStop | null,
  run: (agent: StopAgent) => Promise<T>,
  refuse: (refused: IntentAnswer) => T,
  late?: { answer: T; again(value: T): void },
): Promise<T> {
  if (!at) return Promise.resolve(refuse({ ok: false, message: WENT_ON }));
  const agent = at.agent;
  if (!agent) return Promise.resolve(refuse({ ok: false, message: NO_AGENT_PAGE }));
  const answered = agentTurn.then(async () => {
    if (held !== at) return refuse({ ok: false, message: WENT_ON });
    const running = run(agent);
    const settled = running.then(
      (value) => ({ value }),
      () => ({ value: refuse({ ok: false, message: NO_ANSWER }) }),
    );
    const said = await answerWithin(settled, PAGE_ANSWER_MS, null);
    if (said) return said.value;
    if (!late) return refuse({ ok: false, message: NO_ANSWER });
    void running.then((value) => value.ok && held === at && late.again(value)).catch(() => undefined);
    return late.answer;
  });
  agentTurn = answered.catch(() => undefined);
  return answered;
}

/**
 * Share the stopped context's browser with Playwright's own tools, as `piwi-<ref>-w<worker>`, until the test ends; or
 * stop sharing it. Refused at a stop that ended.
 */
async function bindAt(at: HeldStop | null, on: boolean): Promise<BindAnswer> {
  if (!at) return { ok: false, message: WENT_ON, name: null, endpoint: null };
  const browser = at.browser;
  if (!on) {
    await unbind();
    return { ok: true, message: 'The browser is no longer shared with Playwright tools.', name: null, endpoint: null };
  }
  if (!browser) return { ok: false, message: NO_AGENT_PAGE, name: null, endpoint: null };
  if (bound?.browser === browser) {
    return {
      ok: true,
      message: `The browser is shared with Playwright tools as ${runName} until the test ends: any process of yours can drive it.`,
      name: runName,
      endpoint: bound.endpoint,
    };
  }
  if (bound) await unbind();
  const answer = await internalCall(browser, () => bindBrowser(browser, runName, process.cwd(), true));
  if (answer.ok) bound = { browser, endpoint: answer.endpoint };
  return answer;
}

/**
 * An image of a stopped page, without the pause bar, its secret fields painted over (`maskedImage`), at its viewport's
 * size in CSS pixels (which `pick-at` names a point in); null when there is no page, it cannot be taken, or it is not
 * of the viewport's shape.
 */
async function imageOf(page: Page | null): Promise<PausedImage | null> {
  if (!page || page.isClosed()) return null;
  try {
    const shot = await maskedImage(page, { quality: 60, withoutBar: true, timeout: 5000 });
    if (!shot) return null;
    const viewport = await viewportOf(page);
    const size = jpegSize(shot);
    if (viewport && (!size || !sameShape(size, viewport))) return null;
    return { mime: 'image/jpeg', data: shot.toString('base64'), ...viewport };
  } catch {
    return null;
  }
}

/** Whether an image has a viewport's shape: their widths over their heights within 2 %. */
export function sameShape(
  image: { width: number; height: number },
  viewport: { width: number; height: number },
): boolean {
  if (image.height <= 0 || viewport.height <= 0) return false;
  const shape = viewport.width / viewport.height;
  return Math.abs(image.width / image.height - shape) <= shape * 0.02;
}

import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { probeElementAttrs, type ProbeArg, type ProbedAttrs } from '@piwitests/picker-dom';
import { sanitizePageInteraction, type PageInteraction } from '@piwitests/core/page-interaction';
import type {
  Browser,
  BrowserContext,
  ConsoleMessage,
  Fixtures,
  FrameLocator,
  Locator,
  Page,
  PlaywrightTestArgs,
  PlaywrightTestOptions,
  PlaywrightWorkerArgs,
  PlaywrightWorkerOptions,
  Request,
  Response,
  TestInfo,
  TestType,
  WorkerInfo,
} from '@playwright/test';
import {
  generateAlternatives,
  extractAccessibleName,
  approximateAccessibleName,
  captureCallerLocation,
  dedupeSnapshotsByLocation,
  exactAccessibleName,
  resolveAriaRole,
  suggestLocatorsFromAria,
  FORM_FIELD_TAGS,
  LOCATOR_METHODS,
  CHAIN_METHODS,
  ACTION_METHODS,
  LOCATOR_CREATING_CHAINS,
  EXPECT_METHOD,
  EXPECT_CAPTURE_EXPRESSIONS,
  CAPTURED_ATTRIBUTES,
  TAG_TO_ROLE,
  INPUT_TYPE_TO_ROLE,
  renderFailing,
  framePath,
  type LocatorSnapshot,
  type FailedLocatorInfo,
} from './locator-healing.js';
import {
  ARIA_SNAPSHOT_CONTENT_TYPE,
  ATTACHMENT_NAMES,
  FAILURE_SCREENSHOT_ATTACHMENT,
  LOCATOR_SUGGESTION_ANNOTATION,
  USER_PICK_ANNOTATION,
} from './attachments.js';
import { keepsFailureScreenshots, readFailureScreenshot, type ScreenshotOption } from './failure-screenshot.js';
import {
  capPageInventory,
  collectPageInventoryInPage,
  inventoryPageKey,
  type RawPageInventory,
} from './page-inventory.js';
import { LocatorPageLog, noteLocatorCall, noteNavigation } from './locator-pages.js';

// The page log, re-exported from this entry.
export { LocatorPageLog, noteLocatorCall, noteNavigation } from './locator-pages.js';
import {
  isProbeMode,
  probeItemForTest,
  recordProbeOutcome,
  outcomeFromStatus,
  classifyProbeHandled,
  faultIsTheError,
  probeConsoleErrors,
} from '../probe/mode.js';
import { installProbeInterception, type ProbeInterception } from '../probe/interception.js';
import type { ProbePlanItem } from '../probe/plan.js';
import {
  flakeContextOptions,
  flakeResultLine,
  flakeRoleForTest,
  installFlakeConditions,
  isFlakeMode,
  labModeConflict,
  loadFlakePlan,
  markFlakeContext,
  pageBrowserName,
  recordFlakeResult,
  unappliedReports,
  type FlakeConditions,
} from '../flake/mode.js';
import type { FlakePlan } from '@piwitests/core/flake-plan';
import { joinErrorMessages, pageErrorStackPlace, pageErrorText } from '@piwitests/core/error-text';
import { finalizeCodeReach } from '@piwitests/core/code-reach';
import { SECRET_AUTOCOMPLETE, cutText, hideSecretsInText, maskUrlFragment } from '@piwitests/core/mask';
import { environmentalSkipReason, inspectionGateFromTestInfo, shouldInspectOnFailure } from './inspect-on-failure.js';
import {
  applyPickToSnapshots,
  deriveFailedLocator,
  pickLocator,
  runLocatorPicker,
  type PickedLocator,
  type UserPickResult,
} from './pick-on-failure.js';
import {
  askAgain,
  askedOnce,
  atBreakpoint,
  atStop,
  BarIntents,
  callSiteLine,
  callSitePlace,
  contextDebugger,
  currentPauseSet,
  goOn,
  highlightAtStop,
  inFlightCallSite,
  logPauseSkipOnce,
  markPausesWrapped,
  NO_BREAKPOINTS,
  pauseGateFromTestInfo,
  mayPause,
  pauseHere,
  pauseSkipReason,
  pauseState,
  pickPayload,
  placeLine,
  postPickToEditor,
  replacePauseSet,
  restoreTestTime,
  steerDebugger,
  stopCallSite,
  stopShown,
  takesEndSignal,
  testTimeSlot,
  viewHere,
  wantsStops,
  watchStops,
  withEndSignal,
  withInspector,
  withTestTimeoutHeld,
  type CodeIntent,
  type GoOn,
  type PauseAnswer,
  type PauseRecord,
  type PauseState,
  type StopReason,
} from './pause-at.js';
import { piwiTools, type PiwiTools } from './wait-for-person.js';
import { locatorOn } from './chain-locator.js';
import { pickAtPoint } from './pick-at.js';
import { actOnRef, readSnapshot, refLocators } from './agent-page.js';
import { forgetWaitingRequests, readServerLogs, tellApiCall, watchCalls, watchPageEvents } from './run-events.js';
import { keptTitle, layersTestBegan, layersTestEnded, layersTitleOf, shownTitle } from './lane-layers.js';
import { errorMessage } from '../support/errors.js';
import { regionSnapshotWithoutSecrets } from './region-snapshot.js';
import { keepResponse, startKeeping, stopKeeping } from './kept-responses.js';
import { PIWI_ORIGIN_ENV, PIWI_STOP_NOTES_ENV } from '../config/env.js';
import { noteStop } from '../support/stop-notes.js';
import { stripAnsi } from '@piwitests/core/error-parse';
import { canRecordFromHere, recordFromHere } from './record-handoff.js';
import {
  closeLiveView,
  liveViewHold,
  liveViewMayHold,
  liveViewMayPause,
  liveViewOpen,
  liveViewPause,
  liveViewStopped,
  liveViewTestBegan,
  liveViewTestEnded,
  liveViewTestFunctionEnded,
  onLiveViewPause,
  openLiveView,
  PAUSE_DROPPED,
  type LiveHold,
  type LiveWait,
} from './live-view.js';
import { followsCallStream, listenCalls, trackCalls } from './live-call-log.js';
import { laneCalled, laneSawPage, lanePage, laneTestBegan, laneTestEnded } from './lane-feed.js';
import { guardTracing } from './live-inspect.js';
import { hearResizes } from './page-images.js';
import { guardScreencast } from './page-view.js';
import type { LiveCall } from '@piwitests/core/live-view';
import { stepLabel } from '@piwitests/core/step-analysis';
import {
  closeAttemptAssist,
  closeRunChannel,
  editorSendAddress,
  editorShows,
  hideRunChannel,
  holdStop,
  openRunChannel,
  runChannelOpen,
  runHost,
  stopLine,
  tellActing,
  tellHub,
  viewEnded,
  type RunControl,
} from './run-channel.js';
import { followBrowserCost } from './browser-cost.js';
import {
  ASSISTED_ANNOTATION,
  ASSISTED_DESCRIPTION,
  ENDED_AT_STOP_REASON,
  MAX_REGION_SNAPSHOT,
  MAX_STOP_ERROR,
  MAX_WAITING_TITLE,
  RUN_INTENT_NAMES,
  type IntentAnswer,
  type PickAtAnswer,
  type RunIntent,
  type RunToHub,
} from '@piwitests/core/run-channel';
import {
  browserCoverageInWorker,
  browserFunctionCoverage,
  cssCoverageInWorker,
  newKnownFunctions,
  newBrowserLines,
  browserFunctionsInWorker,
  browserLinesInWorker,
  serverCoverageInWorker,
} from '../collect/coverage-settings.js';
import { projectFindsOnlyVisible } from '../collect/only-visible.js';
import type { LineRange } from '@piwitests/core/coverage';
import { isDueForAriaSample } from '../support/aria-sampling.js';
import { configDirFromConfig, relativeTestPath } from '../support/test-paths.js';
import { boxCaptureFrames, callMethod, internalCall } from './quiet-capture.js';
import { attachBrowserEnvironment, readBrowserEnvironment } from './browser-environment.js';
import {
  codeReachRoots,
  pageMapFetcher,
  resolveCodeReach,
  resolveCodeReachFunctions,
  startCodeReach,
  stopCodeReach,
  stopPageCoverage,
  type CodeReachRoots,
  type CodeReachRootsOption,
} from './code-reach.js';
import { resolveCssCoverage } from './css-coverage.js';
import {
  activeResourceLedger,
  noteResourceClosing,
  noteResourceUse,
  onTestCallPage,
  recordResourceCensus,
  startResourceLedger,
  stopResourceLedger,
} from './resource-ledger.js';
import { readPageInteraction } from './page-interaction.js';
import {
  apiCallEntry,
  observeApiRequestContext,
  observeApiRequests,
  type ApiCall,
  type ApiCallRecorder,
} from './api-requests.js';

// Re-exported: probeElementAttrs lives in @piwitests/picker-dom (shared with
// the dashboard's snapshot picker), and this package's tests import it from
// here, with the quiet-capture helpers and the page interaction read.
export { probeElementAttrs, internalCall, boxCaptureFrames, callMethod, readPageInteraction };
export { codeReachRoots, pageMapFetcher, resolveCodeReach, startCodeReach, stopCodeReach };
// The resource ledger, re-exported from this entry.
export { activeResourceLedger, noteResourceUse, recordResourceCensus, startResourceLedger, stopResourceLedger };
export type { ProbeArg, ProbedAttrs };

/** A Playwright fixture's `use` callback — hands the fixture value to the test. */
type UseFn<T> = (value: T) => Promise<void>;

// Playwright constrains `TestType`'s args to its internal `KeyValue`
// (`{ [key: string]: any }`) — mirror it so real `test` objects satisfy the
// bound (their args are index-signature-free interfaces) while a non-test
// argument is still rejected by the `TestType` parameter type.
type FixtureArgs = { [key: string]: any };

/** The subset of a Playwright `Dialog` the close-event reader touches. */
interface DialogLike {
  type?: () => string;
  message?: () => string;
  defaultValue?: () => string;
}

/** Shape returned by the in-page web-vitals probe (see `flushSink`). */
interface WebVitals {
  navigation: {
    url: string;
    ttfb: number;
    domInteractive: number;
    domContentLoaded: number;
    loadComplete: number;
    transferSize: number;
    encodedBodySize: number;
    decodedBodySize: number;
  } | null;
  paint: Record<string, number>;
  /**
   * Core Web Vitals from buffered PerformanceObserver entries. Chromium-only —
   * Firefox/WebKit don't expose these entry types, so each value is null there.
   * `inp` is null when the test produced no interactions (common in short tests).
   */
  vitals: {
    lcp: number | null;
    cls: number | null;
    inp: number | null;
  } | null;
}

/** Plain-object projection of a performance entry, shipped out of the page. */
export interface RawVitalEntry {
  startTime?: number;
  value?: number;
  hadRecentInput?: boolean;
  interactionId?: number;
  duration?: number;
}

/**
 * Aggregate buffered performance entries into LCP/CLS/INP. Pure and Node-side
 * so it is unit-testable; the in-page evaluate only ships raw entry projections.
 * A null entry list means the entry type is unsupported (non-Chromium) — the
 * metric is null rather than 0 so absence is distinguishable from "no shifts".
 */
export function computeCoreVitals(
  lcpEntries: RawVitalEntry[] | null,
  shiftEntries: RawVitalEntry[] | null,
  eventEntries: RawVitalEntry[] | null,
): { lcp: number | null; cls: number | null; inp: number | null } | null {
  // The last LCP candidate is the final LCP.
  const lastLcp = lcpEntries && lcpEntries.length > 0 ? lcpEntries[lcpEntries.length - 1] : null;
  const lcp = lastLcp && typeof lastLcp.startTime === 'number' ? Math.round(lastLcp.startTime) : null;

  // Simple sum over shifts without recent input. The spec's session-window
  // grouping matters for long sessions; a test's page lifetime is short enough
  // that the plain sum tracks it closely.
  let cls: number | null = null;
  if (shiftEntries) {
    const sum = shiftEntries.reduce(
      (acc, e) => acc + (e.hadRecentInput ? 0 : typeof e.value === 'number' ? e.value : 0),
      0,
    );
    cls = Math.round(sum * 10000) / 10000;
  }

  // Worst interaction latency: max duration per interactionId, then the p98
  // interaction when there are many (mirrors the INP definition, simplified).
  let inp: number | null = null;
  if (eventEntries && eventEntries.length > 0) {
    const byInteraction = new Map<number, number>();
    for (const e of eventEntries) {
      if (typeof e.interactionId !== 'number' || e.interactionId <= 0) continue;
      const duration = typeof e.duration === 'number' ? e.duration : 0;
      const prev = byInteraction.get(e.interactionId) ?? 0;
      if (duration > prev) byInteraction.set(e.interactionId, duration);
    }
    const durations = [...byInteraction.values()].sort((a, b) => a - b);
    if (durations.length > 0) {
      const index = durations.length > 50 ? Math.floor(durations.length * 0.98) : durations.length - 1;
      inp = Math.round(durations[Math.min(index, durations.length - 1)]!);
    }
  }

  if (lcp === null && cls === null && inp === null) return null;
  return { lcp, cls, inp };
}

/**
 * Per-test capture buffers. One sink is created per test and stashed in the
 * module-level `currentSink` while that test runs; page/locator instrumentation
 * reads `currentSink` live so events route to whichever test is executing.
 */
interface CaptureSink {
  networkRequests: Array<Record<string, unknown>>;
  // The responses of tracked requests that have neither finished nor failed
  // yet; the ones still open at teardown are recorded then.
  openResponses: Map<Request, Response>;
  consoleEntries: Array<Record<string, unknown>>;
  dialogs: Array<Record<string, unknown>>;
  pendingHandlers: Promise<void>[];
  capturedLocators: LocatorSnapshot[];
  capturePromises: Promise<void>[];
  failedLocators: FailedLocatorInfo[];
  // Call sites already probed this test, by action or by assertion. Only one
  // snapshot per location survives `dedupeSnapshotsByLocation` and the server
  // stores one row per location, so every probe after the first at a given
  // line is work whose result is thrown away — a loop or a page-object method
  // called repeatedly hits the same line many times over. A location is
  // removed again if its probe fails, so a later call still gets to try.
  probedLocations: Set<string>;
  // Most-recently-touched instrumented page — used at teardown for the failure
  // ARIA snapshot and web-vitals read when a test drives several pages.
  lastActivePage: Page | null;
  // The running test's info, so close wrappers can see its status mid-teardown.
  testInfo: TestInfo | null;
  // Page-dependent teardown reads, taken by the close wrappers while the page
  // was still open. The auto capture fixture tears down AFTER the built-in
  // page/context fixtures, so by the time flushSink runs the standard test
  // page is already closed and can no longer be read live.
  stashedWebVitals: WebVitals | null;
  stashedPageState: PageState | null;
  stashedAria: string | null;
  // The failure-time aria tree as JSON (Playwright ≥ 1.63), stringified. Feeds
  // the healing, clue and page-diff paths that read a tree; the YAML above feeds
  // the ARIA card.
  stashedAriaJson: string | null;
  // Playwright's `screenshot` option when it keeps this attempt's failure
  // screenshots, null when it keeps none; and the failure-page screenshot the
  // close wrappers took while the page was still open.
  failureScreenshot: ScreenshotOption | null;
  stashedScreenshot: Buffer | null;
  // One window per URL the test navigated to, each stamped with its settle time,
  // so the dashboard can attribute a request to the page that was current when it
  // started rather than to the end-of-test page. Controls/links are filled at
  // most once per page key per worker; revisits keep a content-less window.
  pageInventories: RawPageInventory[];
  // The probe plan item for this test (probe mode only), and the interception
  // handle once installed, so the outcome can be recorded at teardown.
  probeItem: ProbePlanItem | null;
  // While a server probe runs: the page errors nothing caught, and whether the
  // page showed no text as it closed, for the probe's resilience finding.
  probePageErrors: number;
  probeBlankPage: boolean;
  probeInterception: ProbeInterception | null;
  // Flake mode only: the arm's plan, this test's role in it, when the capture
  // started, and (for the target) the conditions installed on its first page.
  flake: {
    plan: FlakePlan;
    role: 'target' | 'companion';
    startedAt: number;
    browserName: string | null;
    conditions: Promise<FlakeConditions> | null;
  } | null;
  // The failure-time overlay was already offered once this test — several
  // close wrappers can fire for the same teardown.
  pickOffered: boolean;
  // A replacement locator the human confirmed in the failure-time picker.
  userPick: UserPickResult | null;
  // The editor's breakpoints (`PIWI_PAUSE_AT`, or the ones its run connection sent) for this attempt, with Step,
  // Finish and the stops the editor asks; null when it has none and no run connection is open, or the gate refuses,
  // until a `page.pause()` Piwi takes over.
  pause: PauseState | null;
  // A controller paused this CI attempt on the instance's live view (`onLiveViewPause`): its `pause` was made for it, and
  // a stop of reason `pause` waits for its controllers (`liveViewPause`).
  livePause: boolean;
  // The context whose debugger holds the call a controller ended this CI attempt at (`endFromPiwi`): its stop is not
  // let go, so the call never runs; null for none.
  endedFromPiwi: BrowserContext | null;
  // While the pause is on, the locator calls in flight by call site without its column: a stop on one of their lines
  // highlights the call's element, and a pick there is folded into its snapshot.
  locatorCalls: Map<string, LocatorCall>;
  // The stops shown, with the pause bar or in the editor, for the `piwi-pauses` attachment: each listed as it shows,
  // its duration set as it ends.
  stops: PauseRecord[];
  // How long the test waited for a person (`piwi.waitForPerson`), in ms: the run channel counts it as time stood stopped.
  personMs: number;
  // The stops shown now, by the handle that ends each when the test ends under it.
  shownStops: Map<AbortController, ShownStop>;
  // The attempt's failure was held already (`holdFailure`): it is held once.
  failureHeld: boolean;
  // When the hold of the attempt's failure began: what the test's pages do from then on (a request, a console entry,
  // a dialog, the page's state) is no part of the failure's evidence.
  frozenAt: number | null;
  // How many times the stops shown ended with the test (`endShownStops`): a stop waiting its turn meanwhile ends too.
  stopEnds: number;
  // Set as the capture fixture's teardown begins: a stop after it goes on unshown.
  ending: boolean;
  // The test function ended (the runner's `_onDidFinishTestFunctionCallbacks`): End the test at a stop after it ends
  // the stop as Resume does, the test's result kept.
  functionEnded: boolean;
  // End the test was answered at a stop (`endTest`): no stop shows in the attempt any more, and the attempt ends,
  // skipped, at its next locator call. Every locator call the proxy delegates while the pause is on carries `end`'s
  // signal (`withEndSignal`), which End aborts, so a call the debugger holds never runs. `skip` is the runner's own
  // error that skips the attempt, taken once (`skipOf`).
  ended: boolean;
  // While a Pause waits for the call the test runs, the timer that reads that call again (`watchWaiting`).
  waitingWatch: ReturnType<typeof setInterval> | null;
  end: AbortController;
  skip: unknown;
  // The calls a stop let go when the test ended under it, each settling once its call does (at once for a call
  // other than a locator's), the requests the test's pages started since, until each ends (`releasedRequestsEnded`),
  // since when none of them has started, ended or settled, and until when they are waited for, set as the first wait
  // for them begins (`awaitReleasedCalls`).
  released: Promise<void>[];
  releasedRequests: Set<Request>;
  onReleasedRequestsEnded: (() => void) | null;
  releasedQuietSince: number;
  releasedUntil: number | null;
  // The page each locator call ran on, keyed by call site and chain.
  locatorPages: LocatorPageLog;
  // JavaScript coverage of each page the test has, when code reach is on, and
  // the source files they resolved to once stopped.
  // With `coverage.browser: 'functions'`, every function the scripts declare in those files, run or not.
  // With `coverage.browser: 'lines'`, also the lines that ran in every file the scripts resolve to, and its
  // executable lines.
  // With `coverage.css: 'rules'`, the style sheet files the pages' matched rules resolved to, and every rule of them.
  codeReach: {
    sessions: Map<Page, CodeReachSession>;
    files: Map<string, LineRange[]>;
    known: Map<string, LineRange[]>;
    lines: Map<string, LineRange[]>;
    executable: Map<string, LineRange[]>;
    cssFiles: Map<string, LineRange[]>;
    cssKnown: Map<string, LineRange[]>;
  };
  // The server coverage request ids (`X-Piwi-Coverage`) the test's responses
  // carried, by origin, when server coverage is on.
  serverCoverage: Map<string, Set<string>>;
  // The test's `baseURL` option, which Playwright gives every request context
  // created during the test that names none of its own.
  baseURL: string | null;
  // The test's `headless` fixture, as `test.use`, `launchOptions.headless`
  // and `--headed` set it: the browser it launches is headed when false.
  headless: unknown;
}

function createSink(): CaptureSink {
  return {
    networkRequests: [],
    openResponses: new Map(),
    consoleEntries: [],
    dialogs: [],
    pendingHandlers: [],
    capturedLocators: [],
    capturePromises: [],
    failedLocators: [],
    probedLocations: new Set(),
    lastActivePage: null,
    testInfo: null,
    stashedWebVitals: null,
    stashedPageState: null,
    stashedAria: null,
    stashedAriaJson: null,
    failureScreenshot: null,
    stashedScreenshot: null,
    pageInventories: [],
    probeItem: null,
    probePageErrors: 0,
    probeBlankPage: false,
    probeInterception: null,
    flake: null,
    pickOffered: false,
    userPick: null,
    pause: null,
    livePause: false,
    endedFromPiwi: null,
    locatorCalls: new Map(),
    stops: [],
    personMs: 0,
    shownStops: new Map(),
    failureHeld: false,
    frozenAt: null,
    stopEnds: 0,
    ending: false,
    functionEnded: false,
    ended: false,
    waitingWatch: null,
    end: new AbortController(),
    skip: undefined,
    released: [],
    releasedRequests: new Set(),
    onReleasedRequestsEnded: null,
    releasedQuietSince: 0,
    releasedUntil: null,
    locatorPages: new LocatorPageLog(),
    codeReach: {
      sessions: new Map(),
      files: new Map(),
      known: new Map(),
      lines: new Map(),
      executable: new Map(),
      cssFiles: new Map(),
      cssKnown: new Map(),
    },
    serverCoverage: new Map(),
    baseURL: null,
    headless: undefined,
  };
}

/** The JavaScript coverage of one page during one test. */
interface CodeReachSession {
  started: Promise<boolean>;
  stopped: boolean;
  /** Settles once the page's coverage is stopped and resolved into the sink's files. */
  stopping?: Promise<void>;
}

/**
 * Pages already open as a test starts that it records JavaScript coverage on at
 * most, with those still recording: a worker may hold many pages a test never
 * drives. A page the test opens always records.
 */
const MAX_CODE_REACH_PAGES = 16;

/** How long the start of a test waits for coverage to run on the pages already open, in ms. */
const CODE_REACH_START_WAIT_MS = 2000;

/** Whether the pages record coverage: their scripts (code reach, browser coverage), their style sheets, or both. */
function pageCoverageInWorker(): boolean {
  return browserCoverageInWorker() || cssCoverageInWorker();
}

/**
 * Start JavaScript coverage on a page of the running test when code reach is on
 * (`PIWI_CAPTURE_CODE_REACH=true` or `PIWI_COVERAGE_BROWSER=files`): each page
 * the test opens, and each page already open as it starts. Resolves once
 * coverage is running, so a caller can await it before the test navigates.
 */
function maybeStartCodeReach(page: Page, alreadyOpen = false): Promise<boolean> {
  const sink = currentSink;
  if (!sink || !pageCoverageInWorker() || isPageClosed(page)) return Promise.resolve(false);
  const known = sink.codeReach.sessions.get(page);
  if (known) return known.started;
  if (alreadyOpen) {
    let recording = 0;
    for (const [other, session] of sink.codeReach.sessions) if (!session.stopped && !isPageClosed(other)) recording++;
    if (recording >= MAX_CODE_REACH_PAGES) return Promise.resolve(false);
  }
  const started = startCodeReach(page);
  sink.codeReach.sessions.set(page, { started, stopped: false });
  return started;
}

/**
 * Start coverage on the pages open as a test begins: a page a `beforeAll` or an
 * earlier test opened, which the test drives without creating. Waits a bounded
 * time, so a page that does not answer never holds the test.
 */
async function startCodeReachOnOpenPages(): Promise<void> {
  if (!pageCoverageInWorker() || OPEN_PAGES.size === 0) return;
  const started = Promise.all([...OPEN_PAGES].map((page) => maybeStartCodeReach(page, true)));
  await Promise.race([started, new Promise((resolve) => setTimeout(resolve, CODE_REACH_START_WAIT_MS).unref())]);
}

/**
 * The code reach roots from `PIWI_CODE_REACH_ROOTS`: a JSON array, a JSON object
 * of directories per origin (`*` for every other origin), or a path list.
 */
export function configuredCodeReachRoots(): CodeReachRootsOption | null {
  const raw = process.env.PIWI_CODE_REACH_ROOTS?.trim();
  if (!raw) return null;
  const dirs = (value: unknown): string[] =>
    (Array.isArray(value) ? value : [value]).filter((r): r is string => typeof r === 'string' && r !== '');
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return dirs(parsed);
    if (parsed && typeof parsed === 'object') {
      return Object.fromEntries(Object.entries(parsed).map(([origin, value]) => [origin, dirs(value)]));
    }
  } catch {
    // Not JSON: a path list.
  }
  return raw.split(path.delimiter).filter(Boolean);
}

/**
 * Stop the test's coverage and resolve it to source files, while each page can
 * still fetch source maps. With `closing`, only on that page, or on the pages of
 * that context; without it, also waits for the stops a closing page or context
 * started. Never throws.
 */
async function stopSinkCodeReach(
  sink: CaptureSink,
  closing?: { page?: Page; context?: BrowserContext },
): Promise<void> {
  const stopping: Array<[Page, CodeReachSession]> = [];
  const underway: Array<Promise<void>> = [];
  for (const [page, session] of sink.codeReach.sessions) {
    if (session.stopped) {
      if (!closing && session.stopping) underway.push(session.stopping);
      continue;
    }
    if (closing && closing.page !== page && (!closing.context || pageContext(page) !== closing.context)) continue;
    session.stopped = true;
    stopping.push([page, session]);
  }
  if (stopping.length > 0) {
    const info = sink.testInfo;
    const roots = codeReachRoots(configDirFromConfig(info?.config), configuredCodeReachRoots());
    for (const [page, session] of stopping) {
      session.stopping = stopPageCodeReach(sink, page, session, roots);
      underway.push(session.stopping);
    }
  }
  await Promise.all(underway);
}

/** Stop one page's coverage and add the files it resolves to the sink's. Never throws. */
async function stopPageCodeReach(
  sink: CaptureSink,
  page: Page,
  session: CodeReachSession,
  roots: CodeReachRoots,
): Promise<void> {
  try {
    if (!(await session.started) || isPageClosed(page)) return;
    const { scripts, sheets } = await stopPageCoverage(page);
    const fetchMap = pageMapFetcher(page);
    const append = (into: Map<string, LineRange[]>, from: Map<string, LineRange[]>) => {
      for (const [file, ranges] of from) into.set(file, [...(into.get(file) ?? []), ...ranges]);
    };
    if (sheets.length > 0) {
      const rules = await resolveCssCoverage(sheets, roots, fetchMap);
      append(sink.codeReach.cssFiles, rules.reached);
      append(sink.codeReach.cssKnown, rules.known);
    }
    if (!scripts) return;
    const { reached, known, lines, executable } = await resolveCodeReachFunctions(
      scripts,
      roots,
      fetchMap,
      page.url(),
      { known: browserFunctionsInWorker(), lines: browserLinesInWorker() },
    );
    append(sink.codeReach.files, reached);
    append(sink.codeReach.known, known);
    append(sink.codeReach.lines, lines);
    append(sink.codeReach.executable, executable);
  } catch {
    /* code reach is best-effort and must never affect the test */
  }
}

/**
 * The capture sink for the test currently running in this worker. Playwright
 * runs a worker's tests sequentially, so a single "current" sink is unambiguous.
 * It is null between tests and during `beforeAll`/`afterAll` — activity outside a
 * test (auth setup, teardown) is intentionally not captured.
 */
let currentSink: CaptureSink | null = null;

/** The browser functions this worker named in a `piwi-browser-functions` attachment, by file, as `start:end`. */
const KNOWN_FUNCTIONS_SENT = new Map<string, Set<string>>();
/** The executable lines and the lines that ran this worker named in a `piwi-browser-lines` attachment, by file. */
const EXECUTABLE_LINES_SENT = new Map<string, Set<string>>();
const RAN_LINES_SENT = new Map<string, Set<string>>();
/** The style sheet rules this worker named in a `piwi-css-rules` attachment, by file, as `start:end`. */
const KNOWN_CSS_RULES_SENT = new Map<string, Set<string>>();

/**
 * Element probes whose protocol call is still in flight. Closing a page,
 * context, or browser while a probe is mid-flight makes Playwright's
 * connection dispatcher throw a global "Object with guid handle@… was not
 * bound in the connection" error, which fails whichever test happens to be
 * running. The close wrappers drain this set (bounded) before closing.
 */
const PENDING_PROBES = new Set<Promise<unknown>>();

async function drainPendingProbes(capMs: number): Promise<void> {
  if (PENDING_PROBES.size === 0) return;
  let cap: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(PENDING_PROBES),
    new Promise((resolve) => {
      cap = setTimeout(resolve, capMs);
    }),
  ]);
  clearTimeout(cap);
}

/**
 * What the page and context close wrappers do before the close: drain the
 * in-flight probes, and take the page-dependent teardown reads while the page
 * can still serve them. The stops come down, a call a stop let go as the test
 * ended runs to its end (its effects are the test's), and the page reads run
 * during the drain; the picker and the end of code reach follow it.
 */
async function settleBeforeClose(closing: { page?: Page; context?: BrowserContext }): Promise<void> {
  const drained = drainPendingProbes(1000);
  const sink = currentSink;
  if (sink) {
    await endShownStops(sink, 'closed', closing);
    await awaitReleasedCalls(sink);
    await stashPageState(sink, closing);
  }
  await drained;
  if (sink) {
    await maybeOpenPicker(sink, closing);
    await stopSinkCodeReach(sink, closing);
  }
}

/**
 * What closing a context waits for, through its own close or its browser's: a stop of it waiting its turn goes on
 * unshown (`CLOSING_CONTEXTS`), its stops shown come down and the page reads run (`settleBeforeClose`), and a call
 * its debugger still holds goes on, which the close itself never lets go.
 */
async function settleContextClose(context: BrowserContext): Promise<void> {
  CLOSING_CONTEXTS.add(context);
  await settleBeforeClose({ context });
  if (!contextDebugger(context)?.pausedDetails()) return;
  // A call held where a controller ended the CI test goes on only once its pages are gone: it fails, and never runs.
  if (ENDED_CONTEXTS.has(context)) {
    await Promise.all(openPages(context).map((page) => internalCall(page, () => page.close()).catch(() => undefined)));
  }
  await steerDebugger(context, 'resume');
}

function isPageClosed(page: Page): boolean {
  try {
    return typeof page.isClosed === 'function' ? page.isClosed() : false;
  } catch {
    return false;
  }
}

function pageContext(page: Page): BrowserContext | null {
  try {
    return typeof page.context === 'function' ? page.context() : null;
  } catch {
    return null;
  }
}

/**
 * Whether Playwright hands this context to the worker's next test instead of closing it: its `context` fixture made
 * it for reuse (`reuseContext`, `PW_TEST_REUSE_CONTEXT`, with video off), which its client marks `_forReuse`
 * (feature-checked: false where the mark is missing).
 */
function isReusedContext(context: BrowserContext): boolean {
  return (context as BrowserContext & { _forReuse?: unknown })._forReuse === true;
}

/** The evaluate's raw result: navigation/paint plus raw core-vitals entries. */
interface WebVitalsProbeResult {
  navigation: WebVitals['navigation'];
  paint: Record<string, number>;
  lcpEntries: RawVitalEntry[] | null;
  shiftEntries: RawVitalEntry[] | null;
  eventEntries: RawVitalEntry[] | null;
}

/** Read navigation/paint timings and core-vitals entries — null when unavailable or the page is gone. */
async function readWebVitals(page: Page): Promise<WebVitals | null> {
  try {
    // Runs in the browser, so the perf-entry reads stay `any` (no DOM lib);
    // the callback return type pins the result. Aggregation happens Node-side
    // in computeCoreVitals so the in-page code stays a thin projection.
    const probe = await page.evaluate(async (): Promise<WebVitalsProbeResult | null> => {
      const navEntries = performance.getEntriesByType('navigation' as any);
      const paintEntries = performance.getEntriesByType('paint' as any);
      const nav = navEntries[0] as any;
      const navigation = nav
        ? {
            url: nav.name,
            ttfb: Math.round(nav.responseStart - nav.fetchStart),
            domInteractive: Math.round(nav.domInteractive - nav.fetchStart),
            domContentLoaded: Math.round(nav.domContentLoadedEventEnd - nav.fetchStart),
            loadComplete: Math.round(nav.loadEventEnd - nav.fetchStart),
            transferSize: nav.transferSize || 0,
            encodedBodySize: nav.encodedBodySize || 0,
            decodedBodySize: nav.decodedBodySize || 0,
          }
        : null;

      const paint: Record<string, number> = {};
      for (const entry of paintEntries) {
        const key = (entry as any).name.replace(/-([a-z])/g, (_: string, l: string) => l.toUpperCase());
        paint[key] = Math.round((entry as any).startTime);
      }

      // Buffered-observer read of an entry type. Returns null when the type is
      // unsupported (non-Chromium); [] when supported but nothing recorded.
      // Buffered entries are dispatched in a queued task, so wait one macrotask
      // before draining with takeRecords().
      const readBuffered = (type: string, extra?: Record<string, unknown>): Promise<any[] | null> =>
        new Promise((resolve) => {
          try {
            const PO = (globalThis as any).PerformanceObserver;
            if (!PO || !(PO.supportedEntryTypes || []).includes(type)) return resolve(null);
            const out: any[] = [];
            const po = new PO((list: any) => out.push(...list.getEntries()));
            po.observe({ type, buffered: true, ...extra });
            setTimeout(() => {
              try {
                out.push(...po.takeRecords());
                po.disconnect();
              } catch {
                // Entries gathered so far still count.
              }
              resolve(out);
            }, 0);
          } catch {
            resolve(null);
          }
        });

      const [lcpRaw, shiftRaw, eventRaw, firstInputRaw] = await Promise.all([
        readBuffered('largest-contentful-paint'),
        readBuffered('layout-shift'),
        // durationThreshold 40 mirrors the web-vitals library — captures every
        // interaction slow enough to matter without flooding the buffer.
        readBuffered('event', { durationThreshold: 40 }),
        readBuffered('first-input'),
      ]);

      const project = (entries: any[] | null): RawVitalEntry[] | null =>
        entries === null
          ? null
          : entries.map((e: any) => ({
              startTime: e.startTime,
              value: e.value,
              hadRecentInput: e.hadRecentInput,
              interactionId: e.interactionId,
              duration: e.duration,
            }));

      const interactionEntries =
        eventRaw === null && firstInputRaw === null ? null : [...(eventRaw ?? []), ...(firstInputRaw ?? [])];

      return {
        navigation,
        paint,
        lcpEntries: project(lcpRaw),
        shiftEntries: project(shiftRaw),
        eventEntries: project(interactionEntries),
      };
    });

    if (!probe) return null;
    const vitals = computeCoreVitals(probe.lcpEntries, probe.shiftEntries, probe.eventEntries);
    if (!probe.navigation && Object.keys(probe.paint).length === 0 && !vitals) return null;
    return { navigation: probe.navigation, paint: probe.paint, vitals };
  } catch {
    return null;
  }
}

/** Page state captured at test end. Storage values and cookie values are NEVER included. */
export interface PageState extends PageInteraction {
  url: string;
  hash: string | null;
  /** `history.state` as JSON, capped and token-masked. */
  historyState: string | null;
  /** Key names + value lengths only. */
  localStorage: Array<{ key: string; length: number }>;
  sessionStorage: Array<{ key: string; length: number }>;
  /** Cookie names + flags only (values are never read). */
  cookies: Array<{
    name: string;
    domain: string;
    path: string;
    httpOnly: boolean;
    secure: boolean;
    sameSite?: string;
    expires?: number;
  }>;
}

/** Raw in-page reads shipped out of the evaluate (see `readPageState`). */
export interface RawPageState {
  url: string;
  hash: string | null;
  historyState: string | null;
  localStorage: Array<{ key: string; length: number }>;
  sessionStorage: Array<{ key: string; length: number }>;
}

const PAGE_STATE_MAX_STORAGE_KEYS = 50;
const PAGE_STATE_MAX_COOKIES = 30;
const PAGE_STATE_HISTORY_CAP = 2048;
const TOKEN_MASK_RES = [/\beyJ[\w-]{10,}\.[\w-]{5,}\.[\w-]{5,}\b/g, /\b[0-9a-f]{32,}\b/gi];

/**
 * Assemble the wire page-state from the in-page reads, the context cookies and
 * what the page was doing (`readPageInteraction`). Pure and Node-side so the
 * sanitization (token masking, caps, value-free cookies, well-formed element
 * paths) is unit-testable. The URL goes without its fragment, which `hash`
 * carries with its credentials masked (`#access_token=[masked]`).
 */
export function buildPageState(
  raw: RawPageState,
  cookies: Array<Record<string, unknown>> | null,
  interaction?: unknown,
): PageState {
  let historyState = raw.historyState;
  if (historyState) {
    for (const re of TOKEN_MASK_RES) historyState = historyState.replace(re, '[masked]');
    if (historyState.length > PAGE_STATE_HISTORY_CAP) {
      historyState = historyState.slice(0, PAGE_STATE_HISTORY_CAP) + '…';
    }
  }
  const capStorage = (entries: Array<{ key: string; length: number }>) =>
    (Array.isArray(entries) ? entries : []).slice(0, PAGE_STATE_MAX_STORAGE_KEYS).map((e) => ({
      key: String(e.key).slice(0, 200),
      length: typeof e.length === 'number' ? e.length : 0,
    }));

  return {
    url: raw.url.split('#')[0]!,
    hash: raw.hash ? maskUrlFragment(raw.hash) : null,
    historyState: historyState || null,
    localStorage: capStorage(raw.localStorage),
    sessionStorage: capStorage(raw.sessionStorage),
    cookies: (cookies ?? []).slice(0, PAGE_STATE_MAX_COOKIES).map((c) => ({
      name: String(c.name ?? ''),
      domain: String(c.domain ?? ''),
      path: String(c.path ?? ''),
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      ...(c.sameSite !== undefined ? { sameSite: String(c.sameSite) } : {}),
      ...(typeof c.expires === 'number' ? { expires: c.expires } : {}),
    })),
    ...sanitizePageInteraction(interaction),
  };
}

/**
 * Read the page's state — null when unavailable or the page is gone. Its three
 * reads are independent and run together, so they cost one round trip.
 */
async function readPageState(page: Page): Promise<PageState | null> {
  try {
    const readRaw = page.evaluate((): RawPageState => {
      // Key names + value lengths only — values never leave the page.
      const listStorage = (s: any): Array<{ key: string; length: number }> => {
        const out: Array<{ key: string; length: number }> = [];
        try {
          for (let i = 0; i < s.length; i++) {
            const key = s.key(i);
            if (key != null) out.push({ key, length: (s.getItem(key) ?? '').length });
          }
        } catch {
          // Storage access can throw in sandboxed/opaque-origin pages.
        }
        return out;
      };
      const g = globalThis as any;
      let historyState: string | null = null;
      try {
        historyState = g.history?.state == null ? null : JSON.stringify(g.history.state);
      } catch {
        // Unserializable history state.
      }
      return {
        url: g.location.href,
        hash: g.location.hash || null,
        historyState,
        localStorage: listStorage((globalThis as any).localStorage),
        sessionStorage: listStorage((globalThis as any).sessionStorage),
      };
    });
    // Cookie flags are only reachable from the context API, never document.cookie.
    const readCookies = (async () => {
      try {
        return ((await pageContext(page)?.cookies()) as Array<Record<string, unknown>> | undefined) ?? null;
      } catch {
        return null;
      }
    })();
    // Focus, hover and selection, which no trace snapshot records.
    const readInteraction = page.evaluate(readPageInteraction).catch(() => null);

    const [raw, cookies, interaction] = await Promise.all([readRaw, readCookies, readInteraction]);
    if (!raw) return null;
    return buildPageState(raw, cookies, interaction);
  } catch {
    return null;
  }
}

/**
 * Page keys this worker has already inventoried this run, so a URL visited by
 * many tests is inventoried once. Module-scoped: a worker process serves one
 * run, and the set is a pure de-duplication cache.
 */
const inventoriedPageKeys = new Set<string>();

/**
 * The in-page safety bound: a pathological page cannot serialize more than this
 * many entries. The authoritative per-page cap ({@link capPageInventory}) is
 * applied on the Node side before the attachment is written.
 */
const PAGE_INVENTORY_IN_PAGE_CAP = 2000;

/** How long the in-page inventory read may run before it is abandoned. */
const PAGE_INVENTORY_EVAL_TIMEOUT_MS = 2000;

/**
 * The most page windows kept per test. Windows are recorded on every URL change,
 * so a navigation-heavy SPA test cannot grow the attachment without bound.
 */
const MAX_PAGE_INVENTORY_WINDOWS = 64;

/** Reject a promise after `ms` so a hung in-page read never wedges the capture. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('page inventory read timed out')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Read the interactive controls (role + accessible name) and links (name +
 * href) on the page. Values are never read — only names and hrefs (see
 * {@link collectPageInventoryInPage}). Runs a single in-page pass with a shared
 * entry budget and a timeout, so a table of hundreds of rows or a hung page
 * cannot blow up or stall the capture. Returns null when the page cannot be read.
 */
async function readPageInventory(page: Page): Promise<RawPageInventory | null> {
  try {
    const inventory = await withTimeout(
      page.evaluate(collectPageInventoryInPage, PAGE_INVENTORY_IN_PAGE_CAP),
      PAGE_INVENTORY_EVAL_TIMEOUT_MS,
    );
    // Stamp the settle time so a request can be attributed to the page current
    // when it started, rather than to whichever page the test ended on.
    return inventory ? { ...inventory, capturedAt: Date.now() } : null;
  } catch {
    return null;
  }
}

/**
 * Record the page current on a URL change as an attribution window. The window's
 * settle time is always kept, so a request can be attributed to the page current
 * when it started. The expensive controls/links read runs at most once per page
 * key per worker ({@link inventoriedPageKeys}); a revisited or already-inventoried
 * page records a content-less window, which still cuts the attribution boundary.
 */
async function recordPageWindow(sink: CaptureSink, page: Page): Promise<void> {
  if (sink.pageInventories.length >= MAX_PAGE_INVENTORY_WINDOWS) return;
  let url: string;
  try {
    url = page.url();
  } catch {
    return;
  }
  if (!url || url.startsWith('about:')) return;
  const key = inventoryPageKey(url);
  const capturedAt = Date.now();

  if (sink.pageInventories.length >= MAX_PAGE_INVENTORY_WINDOWS) return;
  if (key && !inventoriedPageKeys.has(key)) {
    inventoriedPageKeys.add(key);
    const content = await internalCall(page, () => readPageInventory(page));
    if (sink.pageInventories.length >= MAX_PAGE_INVENTORY_WINDOWS) return;
    sink.pageInventories.push({
      url: content?.url ?? url,
      controls: content?.controls ?? [],
      links: content?.links ?? [],
      capturedAt,
    });
    return;
  }
  sink.pageInventories.push({ url, controls: [], links: [], capturedAt });
}

/**
 * Take the page-dependent teardown reads (web vitals; page state; ARIA
 * snapshot and screenshot when the test failed) while the last active page is
 * still open.
 * Called by the close wrappers just before a close that would take that page
 * with it — flushSink runs too late for a live read on the standard test page.
 */
async function stashPageState(sink: CaptureSink, closing: { page?: Page; context?: BrowserContext }): Promise<void> {
  const page = sink.lastActivePage;
  // A held failure's page was read as its hold began.
  if (!page || isPageClosed(page) || sink.frozenAt !== null) return;
  const belongsToClosing =
    closing.page === page || (closing.context !== undefined && pageContext(page) === closing.context);
  if (!belongsToClosing) return;
  await internalCall(page, () => readPageBeforeClose(sink, page));
}

/**
 * Whether the page holds no accessible content once its document has loaded:
 * an empty ARIA snapshot of the body, as the server reads a blank page. An image
 * with a name or an iframe with content is not blank; a read that fails is not
 * either.
 */
async function readBlankPage(page: Page): Promise<boolean> {
  await page.waitForLoadState('domcontentloaded', { timeout: 1000 }).catch(() => {});
  const aria = await ariaSnapshotBestEffort(page.locator('body'), 1000);
  return aria != null && aria.trim() === '';
}

/**
 * The reads {@link stashPageState} takes from the page about to close. The web
 * vitals and the page state run together; in a server probe, the page state
 * follows the blank-page check, which waits for the document to load.
 */
async function readPageBeforeClose(sink: CaptureSink, page: Page): Promise<void> {
  const readBlank = sink.probeItem?.level === 'server' ? readBlankPage(page).catch(() => null) : null;
  const readState =
    process.env.PIWI_CAPTURE_PAGE_STATE !== 'false' ? Promise.resolve(readBlank).then(() => readPageState(page)) : null;
  const [vitals, blankPage, pageState] = await Promise.all([readWebVitals(page), readBlank, readState]);
  if (vitals) sink.stashedWebVitals = vitals;
  if (blankPage !== null) sink.probeBlankPage = blankPage;
  if (pageState) sink.stashedPageState = pageState;

  const status = sink.testInfo?.status;
  const sampleAria = async (): Promise<void> => {
    const root = page.locator(':root');
    const aria = await ariaSnapshotBestEffort(root, 1000);
    if (aria) sink.stashedAria = aria;
    const ariaJson = await ariaSnapshotJSONBestEffort(root, 1000);
    if (ariaJson) sink.stashedAriaJson = ariaJson;
  };
  if (status === 'failed' || status === 'timedOut' || status === 'interrupted') {
    await sampleAria();
    if (sink.failureScreenshot)
      sink.stashedScreenshot = (await readFailureScreenshot(page, sink.failureScreenshot)) ?? sink.stashedScreenshot;
  } else if (
    status === 'passed' &&
    process.env.PIWI_SAMPLE_ARIA_ON_PASS !== 'false' &&
    sink.testInfo &&
    isDueForAriaSample(sink.testInfo)
  ) {
    // Sample the green page while it is still open, for the tests the server
    // flagged as due a fresh snapshot this run.
    await sampleAria();
  }

  // Record the passing page as a final attribution window while it is still open,
  // in case the test closed it before teardown could read it.
  if (status === 'passed' && process.env.PIWI_CAPTURE_PAGE_INVENTORY === 'true') {
    await recordPageWindow(sink, page);
  }
}

/**
 * Open Piwi's own failure-time overlay on the still-open page before it closes.
 * This is the single entry point for both `PIWI_PICK_LOCATOR_ON_FAIL` (pick a
 * replacement for the broken locator) and `PIWI_INSPECT_ON_FAIL` (inspect the
 * failing page and pick a locator for any element) — both run our overlay, not
 * Playwright's native inspector, so the experience is fully ours and a
 * confirmed pick flows back into the dashboard.
 *
 * Runs after `stashPageState` so the captured failure evidence reflects the
 * page as the test left it, not as the human poked at it. Gated per
 * `inspect-on-failure.ts` (opt-in, headed, never CI, final attempt only).
 */
async function maybeOpenPicker(sink: CaptureSink, closing?: { page?: Page; context?: BrowserContext }): Promise<void> {
  if (sink.pickOffered) return;
  const page = sink.lastActivePage;
  const testInfo = sink.testInfo;
  if (!page || !testInfo || isPageClosed(page)) return;
  if (closing) {
    const belongsToClosing =
      closing.page === page || (closing.context !== undefined && pageContext(page) === closing.context);
    if (!belongsToClosing) return;
  }
  const pickGate = shouldInspectOnFailure(inspectionGateFromTestInfo(testInfo, process.env.PIWI_PICK_LOCATOR_ON_FAIL));
  const inspectGate = shouldInspectOnFailure(inspectionGateFromTestInfo(testInfo, process.env.PIWI_INSPECT_ON_FAIL));
  if (!pickGate && !inspectGate) return;
  // Gate passed — this is the one shot at the overlay for this test.
  sink.pickOffered = true;
  // A failed locator action was captured with its call site; otherwise (an
  // `expect(...)` assertion) derive the failing locator from the error text.
  // `inspectOnFailure` opens the overlay even with no failing locator (inspect
  // any element); the pick-only flag needs a locator to replace.
  const failed = sink.failedLocators[sink.failedLocators.length - 1] ?? deriveFailedLocator(testInfo);
  if (!failed && !inspectGate) {
    console.log('[piwi] locator picker: no failing locator could be identified in this failure — nothing to replace.');
    return;
  }
  const pick = await internalCall(page, () =>
    runLocatorPicker(page, testInfo, failed, { fn: probeElementAttrs, arg: CAPTURED_ATTRS_ARG }),
  );
  if (!pick) return;
  sink.userPick = pick;
  applyPickToSnapshots(sink.capturedLocators, pick);
}

// Idempotency guards: a page/context/browser can be reached through several
// paths (browser patch, context patch, the `page` fixture, popup events), and
// must be wrapped exactly once.
const INSTRUMENTED_PAGES = new WeakSet<Page>();
/** The instrumented pages still open in this worker, whichever test or hook opened them. */
const OPEN_PAGES = new Set<Page>();
const INSTRUMENTED_CONTEXTS = new WeakSet<BrowserContext>();
/** The instrumented contexts still open in this worker, whichever test or hook opened them. */
const OPEN_CONTEXTS = new Set<BrowserContext>();
const PATCHED_BROWSERS = new WeakSet<Browser>();
/**
 * The tests whose `page` fixture of these fixtures has run: a `test` that holds them twice (extended again, or
 * `base.extend(piwiFixtures)` on a `test` that `wrapConfig` gave them) runs the outer one as its page alone.
 */
const PAGE_FIXTURE_TESTS = new WeakSet<TestInfo>();
/** The prototypes of Playwright's records of `test` whose `_currentSuite` gives the capture fixtures (`givePiwiFixtures`). */
const GIVEN_PROTOTYPES = new WeakSet<object>();

// O(1) membership for the proxy `get` trap below, which runs on every property
// access of every wrapped locator. The source arrays from locator-healing are
// turned into Sets once here.
const CHAIN_METHOD_SET = new Set(CHAIN_METHODS);
const ACTION_METHOD_SET = new Set(ACTION_METHODS);
const LOCATOR_METHOD_SET = new Set(LOCATOR_METHODS);

/**
 * Actions that can take their element away as they run: a click or a key
 * press that submits and navigates at once, a click that removes what it
 * clicked. Their element is also read as the action starts, beside it, for
 * when it is gone once the action ran.
 */
const EARLY_READ_ACTIONS = new Set([
  'click',
  'dblclick',
  'tap',
  'press',
  'pressSequentially',
  'type',
  'check',
  'uncheck',
  'selectOption',
  'dispatchEvent',
]);

/** How long an element capture waits for each of its page reads. */
const CAPTURE_DEADLINE_MS = 500;

/**
 * How long an action of `EARLY_READ_ACTIONS` may run for the read beside it to
 * stand for its element. One that ran longer may have waited for its element
 * while the page replaced it.
 */
const EARLY_READ_TRUSTED_MS = 250;

/**
 * Everything the in-page probe needs, serialized into the browser on every
 * action. `tagRoles`/`inputRoles` are the shared role maps (single source of
 * truth in `locator-healing.ts`), and `roleSources` is the CSS selector for
 * every element the probe can resolve a role for — all derived from the map so
 * nothing is hand-maintained twice. Exported so every caller of the probe
 * passes the same assembled object.
 */
export const CAPTURED_ATTRS_ARG: ProbeArg = {
  keep: [...CAPTURED_ATTRIBUTES],
  tagRoles: TAG_TO_ROLE,
  inputRoles: INPUT_TYPE_TO_ROLE,
  // '[role]' plus every tag the maps can resolve (input/select are handled by
  // special-cased logic in the probe, so add them explicitly).
  roleSources: [...new Set(['[role]', 'input', 'select', ...Object.keys(TAG_TO_ROLE)])].join(','),
  // The reporter always wants ancestor-anchored alternatives (the picker's
  // anchors step and generateAnchoredAlternatives both need them).
  includeStructural: true,
};

/**
 * Where the seeded probe lives on the page (see `PROBE_INIT_SCRIPT`).
 * Deliberately unlikely to collide with anything a page defines — and if a page
 * does clobber it, `probeElement` falls back rather than trusting it.
 */
const PROBE_GLOBAL = '__piwiProbeElement';

/**
 * The probe, seeded into the page once per context rather than shipped with
 * every capture. Playwright re-serializes an `evaluate` callback's source and
 * arguments on each call, and `probeElementAttrs` plus `CAPTURED_ATTRS_ARG` is
 * by far the largest thing this path sends; installing it as an init script
 * turns each capture into a small stub call instead. `addInitScript` re-runs on
 * every navigation and in every frame, so it is present whenever a capture
 * needs it.
 *
 * `probeElementAttrs` is already required to be self-contained (Playwright
 * serializes it through `Function.prototype.toString()` today), so embedding
 * its source here relies on nothing new.
 */
const PROBE_INIT_SCRIPT = `(() => {
  const probe = ${probeElementAttrs.toString()};
  const arg = ${JSON.stringify(CAPTURED_ATTRS_ARG)};
  globalThis[${JSON.stringify(PROBE_GLOBAL)}] = (el) => probe(el, arg);
})();`;

/**
 * Documents with no seeded probe — a page whose context was instrumented after
 * it had already navigated, or one where the init script never landed. Cleared
 * on navigation, because the init script runs for the next document even when
 * it missed this one. Without the mark, every capture on such a page would
 * spend a full locator resolution discovering the same thing again.
 */
const PROBE_UNSEEDED_PAGES = new WeakSet<Page>();

/** How many times each instrumented page's main frame navigated, client-side routes included. */
const PAGE_NAVIGATIONS = new WeakMap<Page, number>();

/**
 * Ready the main world of a page's new document for the element probe, in the
 * background, while a test runs. Playwright sets up its scripts there on the
 * first read, which a key press that submits its form at once outruns; on a
 * readied world, a read beside such a press often ends before the page goes.
 */
function readyProbeWorld(page: Page): void {
  if (!currentSink) return;
  try {
    const ready = internalCall(page, () =>
      page
        .mainFrame()
        .locator(':root')
        .evaluate(() => 0, undefined, { timeout: CAPTURE_DEADLINE_MS }),
    ).then(
      () => undefined,
      () => undefined,
    );
    PENDING_PROBES.add(ready);
    void ready.then(() => PENDING_PROBES.delete(ready));
  } catch {
    /* a page event handler must never throw */
  }
}

/**
 * Read the element through the seeded probe, falling back to shipping the
 * probe's source when the page has none. The stub returns null rather than
 * throwing when the global is absent, so "not seeded" is distinguishable from
 * a genuine probe failure (a detached element, a closing page), which
 * propagates as it would have anyway. `timeout` bounds the wait for the element
 * on Playwright's side.
 */
function probeElement(page: Page | null, target: Locator, timeout?: number): Promise<ProbedAttrs> {
  const options = timeout != null ? { timeout } : undefined;
  const shipSource = () => target.evaluate(probeElementAttrs, CAPTURED_ATTRS_ARG, options);
  if (!page || PROBE_UNSEEDED_PAGES.has(page)) return internalCall(page, shipSource);

  return internalCall(page, () =>
    target
      .evaluate(
        (el, name) => {
          const seeded = (globalThis as Record<string, any>)[name];
          return typeof seeded === 'function' ? (seeded(el) as ProbedAttrs) : null;
        },
        PROBE_GLOBAL,
        options,
      )
      .then((attrs) => {
        if (attrs) return attrs;
        PROBE_UNSEEDED_PAGES.add(page);
        return shipSource();
      }),
  );
}

/**
 * ARIA snapshot that tolerates every Playwright version the reporter supports,
 * returning null instead of throwing so a capture can never fail the test. The
 * options validator runs client-side in the user's installed Playwright, so an
 * unsupported key surfaces as a rejected promise (not a synchronous throw):
 *   - ≥ 1.59: `mode: 'ai'` yields the ref-annotated AI snapshot (the ideal);
 *     `ref` is unknown and silently stripped.
 *   - 1.52: `mode: 'ai'` fails validation (only 'raw'/'regex' are accepted) and
 *     rejects; the `{ ref: true }` fallback then yields a ref-annotated snapshot.
 *   - 1.53–1.58: neither `ref` nor `mode` exists — unknown keys are stripped
 *     server-side, so the first call already returns a plain flat snapshot.
 *   - < 1.49: `locator.ariaSnapshot` does not exist — returns null up front.
 */
export async function ariaSnapshotBestEffort(target: Locator, timeout?: number): Promise<string | null> {
  // Playwright < 1.49 predates locator.ariaSnapshot entirely.
  if (typeof target.ariaSnapshot !== 'function') return null;
  try {
    return await target.ariaSnapshot({
      ...(timeout != null ? { timeout } : {}),
      mode: 'ai',
    } as Parameters<Locator['ariaSnapshot']>[0]);
  } catch {
    // 1.52 rejects `mode: 'ai'`; retry with the `ref` flag that release accepts.
    try {
      return await target.ariaSnapshot({
        ...(timeout != null ? { timeout } : {}),
        ref: true,
      } as Parameters<Locator['ariaSnapshot']>[0]);
    } catch {
      return null;
    }
  }
}

/**
 * The aria tree as JSON (Playwright ≥ 1.63's `ariaSnapshotJSON()`), stringified,
 * or null on any older Playwright or on failure. Feature-detected the same way
 * as `ariaSnapshotBestEffort`, so an older Playwright without the method simply
 * yields null and the capture proceeds with the YAML alone.
 */
export async function ariaSnapshotJSONBestEffort(target: Locator, timeout?: number): Promise<string | null> {
  const fn = (target as unknown as { ariaSnapshotJSON?: (opts?: unknown) => Promise<unknown> }).ariaSnapshotJSON;
  if (typeof fn !== 'function') return null;
  try {
    const tree = await fn.call(target, timeout != null ? { timeout } : {});
    return tree == null ? null : JSON.stringify(tree);
  } catch {
    return null;
  }
}

/**
 * Read the element of a locator into its snapshot: probe it and generate
 * ranked alternatives. Resolves to null, never rejects, when the element is
 * detached or the probe misses its deadline (evaluate can hang when the page
 * navigates). The probe's underlying protocol call is tracked in
 * PENDING_PROBES so the close wrappers can drain it — and in capturePromises
 * so flushSink outwaits it — even when the deadline abandons it. An evaluate
 * still in flight when its page closes crashes the connection dispatcher with
 * a global "not bound" error. The deadline bounds the probe on Playwright's
 * side too, so a probe whose element is not there ends by itself.
 */
async function readElementSnapshot(
  sink: CaptureSink,
  page: Page,
  target: Locator,
  callerLocation: string | null,
  used: LocatorSnapshot['used'],
): Promise<LocatorSnapshot | null> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const probe = probeElement(page, target, CAPTURE_DEADLINE_MS);
    const settledProbe = probe.then(
      () => undefined,
      () => undefined,
    );
    PENDING_PROBES.add(settledProbe);
    settledProbe.then(() => PENDING_PROBES.delete(settledProbe));
    sink.capturePromises.push(settledProbe);

    const attrs = await Promise.race([
      probe,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error('locator capture timeout')), CAPTURE_DEADLINE_MS);
      }),
    ]);

    // The browser-computed accessible name only feeds role-based and
    // form-field alternatives, so only pay for the extra ARIA
    // snapshot when the element actually has a role or is a field —
    // and, within that, only when the probed attributes have not
    // already settled the name. The snapshot is a second protocol
    // round trip on the same locator, which costs more than the whole
    // probe body; skipping it where it cannot change the answer is
    // the single cheapest saving on this path.
    const role = resolveAriaRole({ ...attrs, accessibleName: null });
    const isFormField = FORM_FIELD_TAGS.has(attrs.tagName);
    const exactName = exactAccessibleName(attrs, role);
    // Bound with a timeout: without it, ariaSnapshot waits up to the
    // test timeout when the page is mid-navigation, which hangs the
    // teardown that drains these capture promises.
    // ariaSnapshotBestEffort adapts the options to the installed
    // Playwright version and never throws (see its doc comment).
    const aria =
      exactName === null && (role || isFormField)
        ? await internalCall(page, () => ariaSnapshotBestEffort(target, CAPTURE_DEADLINE_MS))
        : null;

    const accessibleName =
      exactName ?? (extractAccessibleName(aria) || approximateAccessibleName({ ...attrs, accessibleName: null }));

    return {
      location: callerLocation,
      used,
      // hasLabel/selectorCounts inform alternative generation only —
      // keep the stored element to the wire shape. rolePosition and
      // ancestors ARE wire fields: the server's renamed-element match
      // uses them at heal time.
      element: {
        tagName: attrs.tagName,
        attributes: attrs.attributes,
        textContent: attrs.textContent,
        accessibleName,
        center: attrs.center,
        ...(attrs.rolePosition ? { rolePosition: attrs.rolePosition } : {}),
        ...(attrs.ancestors && attrs.ancestors.length > 0 ? { ancestors: attrs.ancestors } : {}),
      },
      alternatives: generateAlternatives({ ...attrs, accessibleName }),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(deadline);
  }
}

/**
 * Snapshots of the call sites this worker's earlier tests read, by call site, locator and page (origin and path): a
 * test that runs the same step on the same page, a sign-in in `beforeEach` or a page object's method, takes the
 * element an earlier test read there instead of reading it again. A call site whose element differs from test to
 * test on one page keeps the first test's until the next run. Bounded, the oldest entry going first.
 */
const WORKER_SNAPSHOTS = new Map<string, LocatorSnapshot>();
const WORKER_SNAPSHOTS_LIMIT = 2000;

/** The key of a call site in `WORKER_SNAPSHOTS`, or null when the call site or the page's address is unknown. */
export function workerSnapshotKey(
  callerLocation: string | null,
  used: LocatorSnapshot['used'],
  page: Page,
): string | null {
  if (!callerLocation || typeof page.url !== 'function') return null;
  try {
    const { origin, pathname } = new URL(page.url());
    return `${callerLocation}\0${used.raw}\0${origin}${pathname}`;
  } catch {
    return null;
  }
}

function keepWorkerSnapshot(key: string, snapshot: LocatorSnapshot): void {
  WORKER_SNAPSHOTS.delete(key);
  WORKER_SNAPSHOTS.set(key, snapshot);
  if (WORKER_SNAPSHOTS.size > WORKER_SNAPSHOTS_LIMIT) {
    const oldest = WORKER_SNAPSHOTS.keys().next().value;
    if (oldest !== undefined) WORKER_SNAPSHOTS.delete(oldest);
  }
}

/** Forgets the snapshots this worker kept. */
export function forgetWorkerSnapshots(): void {
  WORKER_SNAPSHOTS.clear();
}

/**
 * Fire-and-forget element capture for a locator that just proved it resolves —
 * a successful action or a passing presence assertion: replaces the
 * placeholder at `seq` with the element's snapshot. `early` is the read an
 * action of `EARLY_READ_ACTIONS` started beside itself: with `earlyFirst` it is
 * kept, and the element read now only when it found nothing; otherwise the
 * element is read now, and `early` kept only when that read finds nothing (the
 * action removed the element).
 */
function startElementCapture(
  sink: CaptureSink,
  page: Page,
  target: Locator,
  seq: number,
  callerLocation: string | null,
  used: LocatorSnapshot['used'],
  early: Promise<LocatorSnapshot | null> | null = null,
  earlyFirst = false,
  workerKey: string | null = null,
): void {
  const capture = (async () => {
    const readNow = () => readElementSnapshot(sink, page, target, callerLocation, used);
    const snapshot = earlyFirst ? ((await early) ?? (await readNow())) : ((await readNow()) ?? (await early));
    if (snapshot) {
      sink.capturedLocators[seq] = snapshot;
      if (workerKey) keepWorkerSnapshot(workerKey, snapshot);
    }
    // Element detached or timeout — keep the placeholder, and release the
    // call site so a later action or assertion on the same line can retry.
    else if (callerLocation) sink.probedLocations.delete(callerLocation);
  })();

  sink.capturePromises.push(capture);
}

// Chain methods that take args and define a new locator scope (not just narrow).
// Origin method/args update to the chain call, e.g. .locator('.item') → locator('.item').
// Positional/filter chains that narrow but don't change locator identity.
// Origin stays from the page-level call, e.g. .first(), .nth(2), .filter(...).
/** Record the page a locator call runs on, best-effort: a closed page or an odd URL is skipped. */
function recordLocatorPage(
  sink: CaptureSink,
  page: Page,
  locator: Locator,
  location: string | null,
  arrival: boolean,
): void {
  try {
    sink.locatorPages.record({ location, locator: String(locator), url: page.url(), arrival });
  } catch {
    /* the page record is a side channel; it must never affect the test */
  }
}

/** A locator call the proxy delegated while the pause is on: what a stop on its line shows, and a pick there folds into. */
interface LocatorCall {
  page: Page;
  target: Locator;
  /** The call site, `file:line:col` relative to the working directory. */
  location: string;
  /** The locating call the test made the locator with. */
  origin: { method: string; args: unknown[] };
  /** A locator was picked at a stop on it: its snapshot is the pick, not the call's own capture. */
  picked: boolean;
  /** The call carries the attempt's end signal (`withEndSignal`): End the test at a stop on it gives it up. */
  endable: boolean;
  /** When it began (`Date.now()`). */
  startedAt: number;
  /** Settles once the call did, whatever its outcome (`forgetLocatorCall`). */
  settled: Promise<void>;
  settle: () => void;
}

/** Know a locator call by its line while it runs, when the pause is on. */
function knowLocatorCall(
  sink: CaptureSink | null,
  page: Page,
  target: Locator,
  location: string | null,
  origin: { method: string; args: unknown[] },
): LocatorCall | null {
  if (!sink?.pause || !location) return null;
  let settle = (): void => {};
  const settled = new Promise<void>((resolve) => (settle = resolve));
  const call: LocatorCall = {
    page,
    target,
    location,
    origin,
    picked: false,
    endable: false,
    startedAt: Date.now(),
    settled,
    settle,
  };
  sink.locatorCalls.set(callSiteLine(location), call);
  return call;
}

/** Forget a locator call once it settled. */
function forgetLocatorCall(sink: CaptureSink | null, call: LocatorCall | null): void {
  if (!sink || !call) return;
  call.settle();
  const key = callSiteLine(call.location);
  if (sink.locatorCalls.get(key) === call) sink.locatorCalls.delete(key);
}

/** A locator as source: Playwright's own rendering of it, else its last locating call. */
function locatorSource(target: Locator, method: string, args: unknown[]): string {
  try {
    const text = String(target);
    if (text && !text.startsWith('[object')) return text;
  } catch {
    // Fall back to the locating call.
  }
  return renderFailing({ method, args });
}

/** Each context whose next call is a `page.pause()` Piwi took over, with that call's site and page. */
const PAGE_PAUSES = new WeakMap<BrowserContext, { location: string; page: Page }>();

/** Each context whose debugger holds the call a controller ended a CI test at (`endFromPiwi`), until it closes. */
const ENDED_CONTEXTS = new WeakSet<BrowserContext>();

/** Each context whose close began: a stop of it goes on unshown. */
const CLOSING_CONTEXTS = new WeakSet<BrowserContext>();

/**
 * Each page whose close began, with a promise that settles once it is over: a stop of it goes on unshown, and the call
 * a stop held there goes on once the page is gone, since a navigation let go just before its page closes can keep
 * that close from ending.
 */
const CLOSING_PAGES = new WeakMap<Page, Promise<void>>();

/** Each context running a `page.pause()` Piwi left to Playwright, with how many: its stops are Playwright's to end. */
const PLAYWRIGHT_PAUSES = new WeakMap<BrowserContext, number>();

/** Why a stop shown ends unanswered: the test function ended, or its page or context closed. */
type StopEnd = 'ended' | 'closed';

/**
 * A stop shown, with the pause bar or in the editor: its page (the bar's, or the one an image of the stop is taken
 * of; none for a stop shown in the editor alone, in a context without a page), whether that page is a guess
 * (`StopPage`), its context, its `piwi-pauses` record, a promise that settles once it is over, and the test time the
 * runner had counted as its hold began (`testTimeSlot`), null where it cannot be read.
 */
interface ShownStop {
  page: Page | null;
  guessed: boolean;
  context: BrowserContext;
  record: PauseRecord;
  done: Promise<unknown>;
  heldAt: number | null;
  /** The close of the page that ended the stop (`CLOSING_PAGES`), which its call goes on after; null for at once. */
  after: Promise<void> | null;
}

/**
 * The page a stop is of, as it comes: the one its call is known to be on (a locator call's page, the page a
 * `page.pause()` was called on, the context's only open page), or, for another call (a navigation, a key press) in a
 * context with several pages, a guess among the pages open then.
 */
type StopPage = { page: Page } | { among: Page[] };

function stopPageOf(context: BrowserContext, call: LocatorCall | undefined, paused: Page | undefined): StopPage {
  const named = [call?.page, paused].find((page) => !!page && pageContext(page) === context);
  if (named) return { page: named };
  const open = openPages(context);
  return open.length === 1 ? { page: open[0]! } : { among: open };
}

/** A context's pages still open. */
function openPages(context: BrowserContext): Page[] {
  return context.pages().filter((page) => !isPageClosed(page));
}

/** The pages a stop may be of: the one known, or those of its guess. */
function stopPages(of: StopPage): Page[] {
  return 'page' in of ? [of.page] : of.among;
}

/** Whether a stop can still show at its turn: neither its context nor a page it may be of began to close. */
function stopCanShow(context: BrowserContext, of: StopPage): boolean {
  if (CLOSING_CONTEXTS.has(context)) return false;
  return !stopPages(of).some((page) => isPageClosed(page) || CLOSING_PAGES.has(page));
}

/**
 * While the running attempt wants stops (a breakpoint, a Step, a Pause or a line to run to), have each of `contexts`
 * stop before its next call: every stop then decides whether it shows (`onDebuggerStop`), and goes on.
 */
async function armStops(contexts: Iterable<BrowserContext | null>): Promise<void> {
  const state = currentSink?.pause;
  if (!state || !wantsStops(state)) return;
  await Promise.all(
    [...contexts].map((context) =>
      context && watchStops(context, onDebuggerStop) ? steerDebugger(context, 'pause') : undefined,
    ),
  );
}

/** The stop showing in this worker, which the next one waits for: one stop shows at a time. */
let stopTurn: Promise<unknown> = Promise.resolve();

/**
 * A stop of a context's debugger: shown at a breakpoint's line, at the first call after Step or a Pause from the
 * editor, on the line the editor runs the test to and at a `page.pause()` Piwi took over; the call goes on at once
 * otherwise. A stop outside a test that pauses (one armed before the test ended) resumes at once, and a `page.pause()`
 * left to Playwright is left alone. One that would show once the capture fixture's teardown began goes on at once as
 * on Finish, and one of a context whose close began goes on at once. A stop that comes while another shows waits for
 * it, and is decided again at its turn: it goes on unshown when its test ended meanwhile (as on Finish), when its
 * context began to close or its page began to close (once that page is gone), or when it is a breakpoint's and that
 * breakpoint is gone or the other's answer was Finish. A stop that does not show leaves the Step, Pause or line run
 * to it found to the next one. Whatever happens while the stop is shown, the call goes on.
 */
function onDebuggerStop(context: BrowserContext): void {
  const details = contextDebugger(context)?.pausedDetails();
  if (!details || PLAYWRIGHT_PAUSES.has(context)) return;
  const sink = currentSink;
  const state = sink?.pause ?? null;
  void (async () => {
    let how: GoOn = 'resume';
    try {
      if (!sink || !state) return;
      const callSite = stopSite(sink, details.location);
      const call = callSite ? sink.locatorCalls.get(callSiteLine(callSite)) : undefined;
      const pagePause = PAGE_PAUSES.get(context);
      const asked = askedOnce(state);
      const decided = pagePause ? { show: 'page-pause' as const } : atStop(state, callSite);
      if ('go' in decided) {
        how = decided.go;
        return;
      }
      if (pagePause) stopShown(state);
      // An attempt ended at a stop goes no further: nothing stops in it any more.
      if (sink.ended) {
        how = goOn(state, 'end');
        return;
      }
      if (sink.ending || CLOSING_CONTEXTS.has(context)) {
        askAgain(state, asked);
        how = goOn(state, sink.ending ? endedWaiting(sink, call) : undefined);
        return;
      }
      const of = stopPageOf(context, call, pagePause?.page);
      const ends = sink.stopEnds;
      const shown = stopTurn.then(async (): Promise<PauseAnswer | undefined> => {
        if (sink.ended) return 'end';
        const ended = currentSink !== sink || sink.ending || sink.stopEnds !== ends;
        const gone = decided.show === 'breakpoint' && !atBreakpoint(state, callSite);
        if (!ended && !gone && stopCanShow(context, of)) {
          const location = callSite ?? pagePause!.location;
          const answer = await showStop(sink, context, details.title, location, decided.show, call, of);
          if (answer !== undefined) return answer;
        }
        askAgain(state, asked);
        if (ended) return endedWaiting(sink, call);
        const closing = stopPages(of).flatMap((page) => CLOSING_PAGES.get(page) ?? []);
        await settledWithin(closing, END_STOP_MS);
        return undefined;
      });
      stopTurn = shown.catch(() => undefined);
      how = goOn(state, await shown);
    } catch {
      if (state) how = goOn(state);
    } finally {
      // Ended from the instance's live view: the stopped call stays held until its context closes.
      if (sink?.endedFromPiwi !== context) await steerDebugger(context, how);
    }
  })();
}

/**
 * A stop that waited its turn while the test ended under the one before it, or came once the capture fixture's
 * teardown began: its call goes on as on Finish, kept in `released`.
 */
function endedWaiting(sink: CaptureSink, call: LocatorCall | undefined): PauseAnswer {
  releaseCall(sink, call?.settled ?? Promise.resolve());
  return 'finish';
}

/**
 * A stop's call site, the test's line. Playwright places a locator call the proxy makes at the test's line through the
 * boxed stack prefixes (`quiet-capture.ts`); where they did not take, it places the call in this package's own files,
 * and the locator calls in flight name the line, when they are all on one.
 */
function stopSite(sink: CaptureSink, location: { file: string; line?: number; column?: number }): string | null {
  if (path.dirname(path.resolve(location.file)) !== __dirname) return stopCallSite(location);
  return inFlightCallSite([...sink.locatorCalls.values()].map((call) => call.location));
}

/**
 * The page a stop shows the bar in: the one its call is known to be on, else, as a guess, the test's last active one
 * in its context, else the context's last open one; none in a context without a page.
 */
function stopBarPage(sink: CaptureSink, context: BrowserContext, of: StopPage): Page | null {
  if ('page' in of) return of.page;
  const last = sink.lastActivePage;
  if (last && !isPageClosed(last) && pageContext(last) === context) return last;
  const open = openPages(context);
  return open[open.length - 1] ?? null;
}

/**
 * What a stop at a failure shows beside the stop's own: the failing locator a pick replaces; and, for a CI test held
 * for its controllers on the instance's live view, its hold, which ends the stop.
 */
interface FailureStop {
  failed: FailedLocatorInfo | null;
  /** The error the stop names (`failureError`); null for an error with no text. */
  error: string | null;
  hold?: LiveHold | null;
}

/**
 * Show a stop: the pause bar in a headed page, through `pauseHere`, as an internal call so nothing it does is a step
 * of the test, and the editor while the worker's run connection is open (`holdStop`), with the test timeout held.
 * The two race: the first answer ends the stop, and the bar comes down when the editor's came first. Without a bar,
 * the stop waits for the editor, and goes on when its connection closes. At a locator call the proxy delegated, its
 * element is highlighted, and a locator picked meanwhile is folded into the call site's snapshot (which the call's own
 * capture then leaves as it is); a pick is printed and posted to the editor. The stop is kept for `piwi-pauses` from
 * the moment it shows, whoever answers it. Where its page is a guess (`StopPage`), the bar shows in the guess, and
 * the editor asks in vain for an image. The editor can start the bar's Pick a locator and Record, the check
 * panel's Check an element and a region's ARIA snapshot from outside the page (`intentAt`): their results go where the
 * bar's go, the check and the snapshot to the editor, which writes them, each ending with the stop. At a stop no bar
 * shows, they run in the page while its live view is watched, driven through the view's input (`viewHere`), and end
 * with that view too. The editor can also pick the element under a point of an image of the page (`pickAtPoint`),
 * whose locator goes where the bar's pick goes. A stop that must
 * end unanswered (`endShownStops`) ends at once, the bar, a pick and a recording taken down and the editor told, and
 * its call goes on: as on Resume when its context closed, at once, or a page that ends it closed, once that page is
 * gone; as on Finish when the test ended under it, at once, its call then kept in `released` (`releaseCall`). A stop
 * at a failure (`failure`) holds a page whose test failed: a pick there replaces the failing locator, and the stop
 * ends with the test's teardown, whatever the answer. Returns the answer; none when neither a bar nor the editor can
 * show the stop.
 */
async function showStop(
  sink: CaptureSink,
  context: BrowserContext,
  calledAs: string,
  location: string,
  reason: StopReason,
  call: LocatorCall | undefined,
  of: StopPage,
  failure: FailureStop | null = null,
): Promise<PauseAnswer | undefined> {
  // Every surface names the stopped call without the text it types, and without the values the attempt knows as it is
  // told (`shownTitle`): the terminal, the bar, the hub, the live view, `piwi-pauses`.
  const title = keptTitle(calledAs);
  const testInfo = sink.testInfo;
  const page = stopBarPage(sink, context, of);
  const guessed = !('page' in of);
  if (!testInfo) return undefined;
  // A CI test held or paused for its controllers waits for them alone: no bar shows, nobody stands at the CI machine.
  const livePause = !failure && reason === 'pause' && sink.livePause;
  const wait: LiveWait | null = failure?.hold ?? (livePause ? liveViewPause() : null);
  // A Pause dropped before its call came goes on at once.
  if (livePause && !wait) return 'resume';
  const bar = !wait && !!page && pauseGateFromTestInfo(testInfo, sink.headless).headless === false;
  const place = runChannelOpen() ? callSitePlace(location) : null;
  if (!bar && !place && !wait) return undefined;
  const failing = failure?.failed ?? null;
  /** A pick, folded into the snapshots, printed and posted to the editor: whether the editor took it. */
  const pickTaken = async (picked: PickedLocator): Promise<boolean> => {
    if (call) {
      call.picked = true;
      const { method, args } = call.origin;
      const rendered = locatorSource(call.target, method, args);
      applyPickToSnapshots(sink.capturedLocators, {
        failing: { method, args, rendered, location: call.location },
        ...picked,
      });
      sink.probedLocations.add(call.location);
    } else if (failing) {
      const pick: UserPickResult = {
        failing: { method: failing.method, args: failing.args, rendered: renderFailing(failing), location },
        ...picked,
      };
      sink.userPick = pick;
      applyPickToSnapshots(sink.capturedLocators, pick);
    }
    console.log(`[piwi] Locator picked at ${callSiteLine(location)}: ${picked.picked.locator}`);
    return postPickToEditor(editorSendAddress(), pickPayload(picked.picked.locator, location), fetch, runHost());
  };
  const onPick = async (picked: PickedLocator) => void (await pickTaken(picked));
  const probe = { fn: probeElementAttrs, arg: CAPTURED_ATTRS_ARG };
  const handoffReason = reason === 'page-pause' ? 'pause' : 'breakpoint';
  // A stop no bar shows starts them in its page while its live view is watched.
  const onRecord = page ? recorderAt(page, testInfo, location, handoffReason) : undefined;
  // Each action that runs in the test's window at the stop is said to the editor, whose views leave its Escape to it.
  let heldStop: number | null = null;
  const intents = page ? new BarIntents((what) => heldStop !== null && tellActing(heldStop, what)) : null;
  const record: PauseRecord = { title, location, reason, startedAt: Date.now(), duration: 0 };
  // How long the attempt stood stopped before this stop.
  const pausedBefore = sink.stops.reduce((sum, earlier) => sum + Math.max(0, earlier.duration), 0);
  sink.stops.push(record);
  // The run page's live view says the worker is paused, until the stop ends.
  const stoppedAt = callSitePlace(location);
  const goneOn = liveViewStopped({
    reason: failure?.hold ? 'held' : reason,
    call: { title, file: stoppedAt?.file ?? null, line: stoppedAt?.line ?? null },
    test: testInfo.title,
    ...(wait ? { until: wait.until } : {}),
  });
  // The reporter's process tells the instance, while someone has the run open (`stop-notes.ts`).
  const noted = { testId: testInfo.testId, retry: testInfo.retry };
  noteStop(process.env[PIWI_STOP_NOTES_ENV], {
    kind: 'stopped',
    ...noted,
    stop: {
      reason,
      title: shownTitle(title),
      file: stoppedAt ? stopFile(stoppedAt.file, configDirFromConfig(testInfo.config)) : null,
      line: stoppedAt?.line ?? null,
      bar,
      since: record.startedAt,
      pausedMs: Math.round(pausedBefore),
    },
  });
  // `end`: the stop ends unanswered, why as its reason (`StopEnd`). `over`: that, or the editor answered; the bar
  // comes down then.
  const end = new AbortController();
  const over = new AbortController();
  end.signal.addEventListener('abort', () => over.abort(), { once: true });
  let fromEditor: PauseAnswer | undefined;
  // The controllers' wait ends as End the test, or goes on.
  void wait?.ended.then((how) => {
    if (how === 'end') fromEditor = 'end';
    over.abort();
  });
  const pickAt =
    page && !guessed
      ? async (x: number, y: number): Promise<PickAtAnswer> => {
          try {
            const found = await internalCall(page, () => pickAtPoint(page, probe, x, y));
            if ('refusal' in found) return { ok: false, message: found.refusal, locator: null };
            if (over.signal.aborted) return { ok: false, message: 'The test went on.', locator: null };
            const locator = found.picked.picked.locator;
            const sent = await pickTaken(found.picked);
            return {
              ok: true,
              message: sent
                ? `${locator} went to the editor, in place of the locator on the stopped line.`
                : `${locator}: no editor took it, as this run names no Send to editor pairing that answers.`,
              locator,
              taken: sent,
            };
          } catch (error) {
            // A page's error may name the address it was at: its credentials stay in the worker.
            const message = hideSecretsInText(`The stopped page could not be read: ${errorMessage(error)}`);
            return { ok: false, message, locator: null };
          }
        }
      : undefined;
  // An agent reads the stopped page and acts on it by the refs of its snapshot, its locators ranked with the project's
  // test id attribute.
  const use = (testInfo.project?.use ?? {}) as { testIdAttribute?: unknown };
  const testIdAttribute = typeof use.testIdAttribute === 'string' ? use.testIdAttribute : null;
  const agentProbe = { fn: probeElementAttrs, arg: { ...CAPTURED_ATTRS_ARG, testIdAttribute } };
  const agent =
    page && !guessed
      ? {
          snapshot: (depth: number | null, image: boolean) =>
            internalCall(page, () => readSnapshot(page, depth, image)),
          refLocator: (ref: string) => internalCall(page, () => refLocators(page, agentProbe, ref, testIdAttribute)),
          act: (act: Parameters<typeof actOnRef>[2]) =>
            internalCall(page, () => actOnRef(page, agentProbe, act, testIdAttribute)),
        }
      : undefined;
  const held = place
    ? holdStop(
        {
          reason,
          title,
          place,
          locator: call
            ? locatorSource(call.target, call.origin.method, call.origin.args)
            : failing
              ? renderFailing(failing)
              : null,
          bar,
          page: guessed ? null : page,
          ...(failure?.error ? { error: failure.error } : {}),
          intent: intents
            ? (what) =>
                intentAt(intents, what, {
                  record: !!onRecord,
                  guessed,
                  // A failure's stop is held in the teardown it ends with.
                  holds: () => !over.signal.aborted && (!!failure || (!sink.ending && stopCanShow(context, of))),
                })
            : undefined,
          ...(pickAt ? { pickAt } : {}),
          ...(agent ? { agent } : {}),
          browser: context.browser(),
        },
        (answer) => {
          fromEditor = answer;
          over.abort();
        },
      )
    : null;
  heldStop = held?.stop ?? null;
  const onIntent =
    page && held
      ? (intent: CodeIntent, ended?: AbortSignal) =>
          intent === 'assert'
            ? checkAt(page, testInfo, location, handoffReason, held.stop, ended)
            : regionAt(page, location, held.stop, ended)
      : undefined;
  const shown = withTestTimeoutHeld(testInfo, async (): Promise<PauseAnswer> => {
    if (!bar || !page) {
      console.log(
        wait
          ? waitLine(failure ? 'failure' : 'pause', callSiteLine(location), wait.until)
          : stopLine(failure ? 'failure' : reason, callSiteLine(location), shownTitle(title), runHost()),
      );
      if (page && intents && held) {
        const stop = held.stop;
        await internalCall(page, () =>
          viewHere(page, probe, onPick, onRecord, over.signal, intents, onIntent, () => viewEnded(stop)),
        );
      } else {
        await abortion(over.signal);
      }
      return 'resume';
    }
    const stoppedOn = call?.page === page ? call : null;
    return internalCall(page, () =>
      pauseHere(
        page,
        {
          location,
          call: shownTitle(title),
          attempt: testInfo.retry > 0 ? testInfo.retry + 1 : null,
          target: stoppedOn
            ? {
                highlight: () =>
                  highlightAtStop(
                    page,
                    stoppedOn.target,
                    'call',
                    locatorSource(stoppedOn.target, stoppedOn.origin.method, stoppedOn.origin.args),
                  ),
              }
            : null,
          ...(failure ? { failure: true } : sink.functionEnded ? {} : { end: true }),
        },
        probe,
        onPick,
        onRecord,
        over.signal,
        intents ?? undefined,
        onIntent,
      ),
    );
  }).finally(async () => {
    wait?.end();
    // A stop ended unanswered took its duration as it ended; a call the test ended under is waited for a while.
    if (!end.signal.aborted) record.duration = Date.now() - record.startedAt;
    else if (end.signal.reason === 'ended') releaseCall(sink, call?.settled ?? Promise.resolve());
    sink.shownStops.delete(end);
    goneOn();
    noteStop(process.env[PIWI_STOP_NOTES_ENV], {
      kind: 'resumed',
      ...noted,
      pausedMs: Math.round(pausedBefore + Math.max(0, record.duration)),
    });
    await held?.release();
  });
  const heldAt = testTimeSlot(testInfo)?.elapsed ?? null;
  const stop: ShownStop = { page, guessed, context, record, done: shown.catch(() => undefined), heldAt, after: null };
  // A failure's stop ends with the teardown it holds: no later teardown step ends it.
  if (!failure) sink.shownStops.set(end, stop);
  const answer = await shown;
  if (!end.signal.aborted) {
    const chosen = fromEditor ?? answer;
    if (chosen === 'end' && livePause && wait) return endFromPiwi(sink, context, location, wait.by);
    return chosen === 'end' ? endTest(sink, call, shownTitle(title), location, reason) : chosen;
  }
  // The test ended under it: as on Finish, nothing stops after it.
  if (end.signal.reason === 'ended') return 'finish';
  // Its page or context closed: as on Resume, once the page that closed is gone.
  await settledWithin(stop.after ? [stop.after] : [], END_STOP_MS);
  return 'resume';
}

/**
 * What a CI run's log says of a test waiting for its controllers, held at its failure or paused: where, and until when
 * at most, in UTC.
 */
function waitLine(kind: 'failure' | 'pause', place: string, until: number): string {
  const time = new Date(until).toISOString().slice(11, 19);
  const what = kind === 'failure' ? `The test failed at ${place}: held` : `The test is paused at ${place}`;
  return `[piwi] ${what} for the people watching it on the run page, until ${time} UTC at the latest.`;
}

/**
 * End the test at a stop (End the test). While its function runs (a `beforeEach` hook and the fixtures set up before
 * it included), the attempt stops nowhere more, and the locator calls in flight that carry its end signal are given up
 * (`end` aborts before the debugger lets the stopped call go, so that call never runs): the test is skipped
 * (`skipOf`) as such a call rejects, before its next locator call, as a `page.pause()` it stopped at goes on, or as
 * its function ends (`skipAtFunctionEnd`). A stopped call the proxy did not delegate (a navigation, a key press, an
 * assertion on the page) runs first, which the editor hears; so does a delegated one on a Playwright that takes no
 * signal (`takesEndSignal`), the test skipped as it returns. Once the function ended (an `afterEach` hook, a fixture's
 * teardown, a held failure), the stop ends as Resume does, the test's result kept. Returns how the debugger goes on:
 * as on `end`, or as on `finish` once the function ended.
 */
function endTest(
  sink: CaptureSink,
  call: LocatorCall | undefined,
  title: string,
  location: string,
  reason: StopReason,
): PauseAnswer {
  const line = callSiteLine(location);
  if (reason === 'failure' || sink.functionEnded || !sink.testInfo) {
    const said =
      reason === 'failure'
        ? `The test failed at ${line}: End the test lets it end as it failed.`
        : `The test function already ended: End the test at ${line} lets it end as it is.`;
    console.log(`[piwi] ${said}`);
    if (reason !== 'failure') tellHub({ type: 'notice', message: said });
    return 'finish';
  }
  sink.ended = true;
  skipAtFunctionEnd(sink);
  sink.end.abort(new Error(ENDED_AT_STOP_REASON));
  if (reason === 'page-pause' || call?.endable) {
    const what = reason === 'page-pause' ? 'nothing after its page.pause() runs' : `${title} never runs`;
    console.log(`[piwi] Ended the test at ${line}: ${what}, and the test is skipped.`);
    return 'end';
  }
  // A call's title may name the address it goes to: its credentials stay in the worker.
  const said = hideSecretsInText(
    call && !takesEndSignal(sink.testInfo.config?.version)
      ? `${title} at ${line} runs before the test ends: a locator call is given up from Playwright 1.62 on. ` +
          'The test is skipped as the call returns.'
      : `${title} at ${line} runs before the test ends: Piwi holds no locator call there. ` +
          'The test is skipped at its next locator call, or as it ends.',
  );
  console.log(`[piwi] ${said}`);
  tellHub({ type: 'notice', message: said });
  return 'end';
}

/** The error a CI test ended from the instance's live view fails with: who ended it, when the instance named them. */
export function endedFromPiwiError(by: string | null): Error {
  return new Error(by ? `Ended from Piwi by ${by}` : 'Ended from Piwi');
}

/**
 * End a CI test at its pause (**End the test** from the instance's live view): the test fails at once with who ended it
 * (`endedFromPiwiError`), as a timeout ends a test: the runner's wait on what runs now (the test function or a
 * `beforeEach` hook, `_timeoutManager`, feature-checked) is given up with that error, and the stopped call stays held by
 * its context's debugger (`endedFromPiwi`) until the context closes, so it never runs, nor does anything after it. The
 * locator calls in flight that carry the end signal are given up too, and any later one fails with the same error. On a
 * runner of another shape, the test fails at its next locator call, or as its function ends, and the stopped call
 * runs first unless it is a locator call that carries the end signal (Playwright 1.62 and later).
 */
function endFromPiwi(sink: CaptureSink, context: BrowserContext, location: string, by: string | null): PauseAnswer {
  const testInfo = sink.testInfo!;
  const error = endedFromPiwiError(by);
  console.log(`[piwi] ${error.message} at ${callSiteLine(location)}: the test fails here.`);
  sink.ended = true;
  sink.skip = error;
  sink.end.abort(error);
  if (failNow(testInfo, error)) {
    sink.endedFromPiwi = context;
    ENDED_CONTEXTS.add(context);
    return 'end';
  }
  // The runner's wait cannot be given up: the test fails as it next reaches a locator call, or as its function ends.
  const callbacks = (testInfo as unknown as { _onDidFinishTestFunctionCallbacks?: unknown })
    ._onDidFinishTestFunctionCallbacks;
  if (callbacks instanceof Set) {
    callbacks.add(() => {
      if (testInfo.status === 'passed') throw error;
    });
  }
  return 'end';
}

/** The runner's part of a test that `failNow` reads, feature-checked. */
interface RunnerTestInfo {
  _failWithError?: (error: unknown) => void;
  _timeoutManager?: { _running?: { timeoutPromise?: { reject?: (error: unknown) => void } } };
}

/**
 * Fail the test now with `error`, as a timeout fails it: the runner records the error and gives up its wait on what
 * runs now. False on a runner of another shape, which changes nothing.
 */
function failNow(testInfo: TestInfo, error: Error): boolean {
  const runner = testInfo as unknown as RunnerTestInfo;
  const reject = runner._timeoutManager?._running?.timeoutPromise?.reject;
  if (typeof runner._failWithError !== 'function' || typeof reject !== 'function') return false;
  runner._failWithError(error);
  reject.call(runner._timeoutManager!._running!.timeoutPromise, error);
  return true;
}

/**
 * Whether the attempt ends at the call being made: End the test was answered while its function runs. Once the
 * function ended, its `afterEach` hooks and fixtures run as after a skip of the runner's own.
 */
function endsNow(sink: CaptureSink): boolean {
  return sink.ended && !sink.functionEnded;
}

/**
 * The error that skips an attempt ended at a stop: the runner's own (`testInfo.skip()`, which records the `skip`
 * annotation with `ENDED_AT_STOP_REASON`), taken once and thrown again by each locator call after.
 */
function skipOf(sink: CaptureSink): unknown {
  if (sink.skip === undefined) {
    try {
      sink.testInfo?.skip(true, ENDED_AT_STOP_REASON);
      sink.skip = new Error(`Test is skipped: ${ENDED_AT_STOP_REASON}`);
    } catch (error) {
      sink.skip = error;
    }
  }
  return sink.skip;
}

/**
 * Skip an attempt ended at a stop as its function ends when nothing skipped it before (it made no locator call after
 * the stop, or it caught the skip): last among the runner's callbacks for that moment
 * (`_onDidFinishTestFunctionCallbacks`, feature-checked), and only when the test passed, so a failure stands.
 */
function skipAtFunctionEnd(sink: CaptureSink): void {
  const callbacks = (sink.testInfo as unknown as { _onDidFinishTestFunctionCallbacks?: unknown } | null)
    ?._onDidFinishTestFunctionCallbacks;
  if (!(callbacks instanceof Set)) return;
  callbacks.add(() => {
    if (sink.testInfo?.status === 'passed') throw skipOf(sink);
  });
}

/** What a stop the bar shows says to an intent: whether it can record, whether its page is a guess, whether it holds. */
export interface IntentStop {
  record: boolean;
  guessed: boolean;
  /** Neither answered nor ending: its test goes on, and neither its page nor its context began to close. */
  holds(): boolean;
}

/**
 * Start an intent from outside the page, at a stop the bar shows: answered at once, the pick, the recording, the
 * check or the region's pick then running in the test's window as from the bar, and ending with the stop. Refused at
 * a stop that is over or ending, and at one whose page is a guess (`StopPage`), which the person outside the page
 * cannot see.
 */
export function intentAt(intents: BarIntents, what: RunIntent, stop: IntentStop): IntentAnswer {
  if (!stop.holds()) return { ok: false, message: 'The test went on.' };
  if (stop.guessed) {
    return {
      ok: false,
      message: `${RUN_INTENT_NAMES[what]} needs the page the test stopped in, which this call does not name among its context's pages: use the pause bar in the test's window.`,
    };
  }
  if ((what === 'record' || what === 'assert') && !stop.record) {
    return {
      ok: false,
      message: `${RUN_INTENT_NAMES[what]} needs the editor that started the run: this run names no record channel.`,
    };
  }
  if (!intents.offer(what)) {
    return {
      ok: false,
      message: `${RUN_INTENT_NAMES[what]} waits: a pick, a check or a recording runs in the test's window.`,
    };
  }
  const started: Record<RunIntent, string> = {
    pick: "Pick an element in the test's window: the locator goes to the editor.",
    record: "Recording in the test's window: the editor writes the steps above the stopped line.",
    assert: "Check an element in the test's window: the editor writes the check above the stopped line.",
    'assert-region':
      "Pick the region in the test's window: the editor writes its ARIA snapshot above the stopped line.",
  };
  return { ok: true, message: started[what] };
}

/**
 * **Assert** at a stop: the page handed to the editor's recorder in its `check` mode, which opens the check panel's
 * Check an element alone; the editor service writes the check above the stopped line. Resolves once the check ended.
 */
async function checkAt(
  page: Page,
  testInfo: TestInfo,
  location: string,
  reason: 'breakpoint' | 'pause',
  stop: number,
  ended?: AbortSignal,
): Promise<void> {
  const ref = process.env[PIWI_ORIGIN_ENV.ref] ?? '';
  console.log(`[piwi] Checking an element at ${callSiteLine(location)}: the editor writes the check.`);
  const why = await recordFromHere({
    page,
    testInfo,
    location,
    reason,
    mode: 'check',
    stop: { ref, worker: testInfo.workerIndex, stop },
    ended,
  });
  if (ended?.aborted) console.log('[piwi] The check ended with the stop.');
  else console.log(why ? `[piwi] Nothing was checked: ${why}` : '[piwi] The check ended: the test is paused again.');
}

/**
 * **Assert a region** at a stop: the region picked with the bar's picker, its ARIA snapshot read through the locator
 * the person confirmed (`locator.ariaSnapshot()`, inside the bar's internal call), sent to the editor, which writes
 * `toMatchAriaSnapshot` above the stopped line, without the value of a field that holds a secret nor a link's URL that
 * holds a credential (`regionSnapshotWithoutSecrets`). A region the locator does not find alone, or a snapshot too
 * long, is said to the editor instead, as what the region came to at the stop (`region` with `refused`).
 */
async function regionAt(page: Page, location: string, stop: number, ended?: AbortSignal): Promise<void> {
  const picked = await pickLocator(page, { fn: probeElementAttrs, arg: CAPTURED_ATTRS_ARG }, null, ended).catch(
    () => null,
  );
  if (!picked || ended?.aborted) return;
  const source = picked.picked.locator;
  const say = (message: string) => {
    console.log(`[piwi] ${message}`);
    tellHub({ type: 'region', stop, refused: message });
  };
  const region = locatorOn(page, source);
  if (!region) return say(`The region's locator, ${source}, is not one Piwi can read.`);
  const count = await region.count().catch(() => 0);
  if (count !== 1) return say(`${source} finds ${count} elements: pick a region it finds alone.`);
  const read = await region.ariaSnapshot({ timeout: 5000 }).catch(() => null);
  if (!read?.trim()) return say(`The ARIA snapshot of ${source} could not be read.`);
  const secrets = await regionSecrets(region).catch(() => null);
  if (secrets === null) return say(`The fields of ${source} that hold a secret could not be read.`);
  const snapshot = regionSnapshotWithoutSecrets(read, secrets);
  if (snapshot.length > MAX_REGION_SNAPSHOT) {
    return say(
      `The ARIA snapshot of ${source} is longer than ${MAX_REGION_SNAPSHOT} characters: pick a smaller region.`,
    );
  }
  console.log(`[piwi] Region picked at ${callSiteLine(location)}: ${source}, its ARIA snapshot sent to the editor.`);
  tellHub({ type: 'region', stop, locator: source, snapshot });
}

/**
 * The values of a region's fields that are never written down, the region's own included, in its open shadow roots
 * too (a locator pierces them): a password field's, and one's whose `autocomplete` asks for a password, a one-time
 * code or a card's number or security code (`SECRET_AUTOCOMPLETE`).
 */
function regionSecrets(region: Locator): Promise<string[]> {
  return region.locator(':scope:is(input, textarea), input, textarea').evaluateAll(
    (elements, secret: string[]) => {
      type Field = { localName: string; type?: unknown; value?: unknown; getAttribute(name: string): string | null };
      return (elements as unknown as Field[]).flatMap((field) => {
        const tokens = (field.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/);
        const password = field.localName === 'input' && String(field.type).toLowerCase() === 'password';
        return password || tokens.some((token) => secret.includes(token)) ? [String(field.value ?? '')] : [];
      });
    },
    [...SECRET_AUTOCOMPLETE],
  );
}

/**
 * A failure in an interactive run (the worker's run connection open to an editor that shows a held failure,
 * `editorShows`, and a test that can stop), or in a CI run whose project holds a failing test for its controllers
 * while one watches its worker in full (`liveViewMayHold`): once the test function and its hooks are done, the failing
 * page is held, as a stop at the failing line with the reason `failure`, which the instance's live view hears as
 * `held` with its end, and which its hold ends (`liveViewHold`). The evidence is read first, and nothing the pages do during the
 * hold is the failure's (`frozenAt`): no request, console entry or dialog is recorded from then on, and the code reach
 * of its context ends. The test timeout is held while the stop shows (`withTestTimeoutHeld`). The editor and the bar
 * answer it as any stop, with Pick (which replaces the failing locator), Record (the missing steps, above the failing
 * line) and the code actions; any answer lets the test end as it failed. The editor lets it go at once when the run was
 * not started to be watched. Once per attempt, never for an expected failure. The page held is the test's last active
 * one, else `fallback` (the page fixture's) when that one closed. The failing line is the first an error names in the
 * test's code other than the test's own declaration (`errorPlace`), else the failing locator's, else the call a test
 * timeout cut short (`stepInProgress`), else the test's declaration.
 */
async function holdFailure(sink: CaptureSink, fallback?: Page): Promise<void> {
  const testInfo = sink.testInfo;
  // A CI test a controller ended failed as they asked: there is no failure of its own to hold.
  if (sink.failureHeld || !testInfo || (sink.ended && sink.livePause)) return;
  const local = !!sink.pause && editorShows('failure');
  if (!local && !liveViewMayHold()) return;
  const { status, expectedStatus } = testInfo;
  if ((status !== 'failed' && status !== 'timedOut') || status === expectedStatus) return;
  const page = [sink.lastActivePage, fallback].find((open) => !!open && !isPageClosed(open));
  const context = page ? pageContext(page) : null;
  if (!page || !context) return;
  sink.failureHeld = true;
  const failed = sink.failedLocators[sink.failedLocators.length - 1] ?? deriveFailedLocator(testInfo);
  const errors = testInfo.errors.length ? testInfo.errors : testInfo.error ? [testInfo.error] : [];
  const declared = (place: CodePlace) => place.file === testInfo.file && place.line === testInfo.line;
  const placed = errors.flatMap((error) => {
    const place = errorPlace(error);
    return place && !declared(place) ? [{ error, place }] : [];
  })[0];
  const error = placed?.error ?? errors[0];
  const place = placed?.place ?? (failed?.location ? null : stepInProgress(testInfo));
  const location =
    (place ? stopCallSite(place) : null) ??
    failed?.location ??
    stopCallSite({ file: testInfo.file, line: testInfo.line, column: testInfo.column });
  if (!location) return;
  const said =
    stripAnsi(error?.message ?? '')
      .split('\n')
      .find((line) => line.trim()) ?? status;
  // The evidence is the last active page's: read now, or as it closed.
  if (page === sink.lastActivePage)
    await internalCall(page, () => readPageBeforeClose(sink, page)).catch(() => undefined);
  sink.frozenAt = Date.now();
  await stopSinkCodeReach(sink, { context });
  // An error names what the test used: a URL's credentials stay in the worker.
  const title = cutText(hideSecretsInText(`Failed: ${cutText(said.trim(), 300)}`), 1000);
  const errorText = failureError(error?.message ?? error?.value);
  const named = errorText === null ? null : cutText(hideSecretsInText(errorText), MAX_STOP_ERROR);
  // A CI test is held from here on, while its controllers still watch.
  const hold = local ? null : liveViewHold();
  if (!local && !hold) return;
  await showStop(sink, context, title, location, 'failure', undefined, { page }, { failed, error: named, hold });
}

/** The most lines of a failure's error its stop names. */
const FAILURE_ERROR_LINES = 4;

/**
 * A failure's error as its stop names it to the editor, as plain text: the failing error's message without its ANSI
 * codes and without the `Error: ` the runner writes before a plain error's message, its lines up to the first blank
 * one or its call log, four at most, cut to `MAX_STOP_ERROR` characters (`cutText`); null for an error with no text.
 */
export function failureError(message: string | undefined): string | null {
  const lines: string[] = [];
  for (const line of stripAnsi(message ?? '')
    .trimStart()
    .replace(/^Error: /, '')
    .split('\n')) {
    if (!line.trim() || /^\s*Call log:/.test(line)) break;
    lines.push(line.trimEnd());
    if (lines.length === FAILURE_ERROR_LINES) break;
  }
  const text = cutText(lines.join('\n'), MAX_STOP_ERROR);
  return text.trim() ? text : null;
}

/** A place in the test's code. */
type CodePlace = { file: string; line: number; column: number };

/**
 * Where an error happened in the test's code: the place the runner gives it, else the first frame of its stack in a
 * file of the project, not in a package, Node's own or this package's, as an absolute path. `windows` reads the frames
 * as Windows writes them. Null for an error with no such frame (a test timeout).
 */
export function errorPlace(error: unknown, windows: boolean = process.platform === 'win32'): CodePlace | null {
  const given = (error as { location?: Partial<CodePlace> } | undefined)?.location;
  if (typeof given?.file === 'string' && typeof given.line === 'number') {
    return { file: given.file, line: given.line, column: given.column ?? 0 };
  }
  const stack = (error as { stack?: unknown } | undefined)?.stack;
  for (const line of typeof stack === 'string' ? stack.split('\n') : []) {
    const frame = /^\s*at\s+(?:.*?\s+\()?(.+?):(\d+):(\d+)\)?$/.exec(line);
    const file = frame ? framePath(frame[1]!, windows) : null;
    if (!frame || !file || !(windows ? path.win32 : path.posix).isAbsolute(file)) continue;
    if (/[\\/]node_modules[\\/]/.test(file) || path.dirname(path.resolve(file)) === __dirname) continue;
    return { file, line: Number(frame[2]), column: Number(frame[3]) };
  }
  return null;
}

type RunnerStep = {
  category?: unknown;
  title?: unknown;
  subtitle?: unknown;
  endWallTime?: unknown;
  steps?: unknown;
  stack?: Array<{ file?: unknown; line?: unknown; column?: unknown }>;
  location?: { file?: unknown; line?: unknown; column?: unknown };
};

/**
 * The call still running in the test, its title with its target (`stepLabel`: `Click getByRole('button')`) and where
 * the runner placed it in the test's code: the innermost step not ended of a Playwright call, an assertion or a
 * `test.step` (the runner's steps, a Playwright internal, feature-checked). Null for none.
 */
function callInProgress(testInfo: TestInfo): { title: string | null; place: CodePlace } | null {
  let found: { title: string | null; place: CodePlace } | null = null;
  const visit = (steps: unknown): void => {
    if (!Array.isArray(steps)) return;
    for (const step of steps as RunnerStep[]) {
      if (step.endWallTime) continue;
      const at = step.stack?.[0] ?? step.location;
      const called = step.category === 'pw:api' || step.category === 'expect' || step.category === 'test.step';
      if (called && typeof at?.file === 'string' && typeof at.line === 'number') {
        found = {
          title: typeof step.title === 'string' ? stepLabel(step) : null,
          place: { file: at.file, line: at.line, column: typeof at.column === 'number' ? at.column : 0 },
        };
      }
      visit(step.steps);
    }
  };
  visit((testInfo as unknown as { _steps?: unknown })._steps);
  return found;
}

/** The title the runner gives the call whose step id is `id` (`stepLabel`), among the test's steps; null for none. */
function stepTitleOf(testInfo: TestInfo, id: string): string | null {
  const found = runnerStepOf(testInfo, id);
  return found && typeof found.step.title === 'string' ? stepLabel(found.step) : null;
}

/** Whether the runner's step `id` of the test is inside a fixture's setup or teardown: a call the test did not make. */
function fixtureStep(testInfo: TestInfo, id: string): boolean {
  return runnerStepOf(testInfo, id)?.fixture ?? false;
}

/** A runner's step as its map by id holds it: its info names the step it is in (`_parentStep._stepId`). */
type MappedStep = RunnerStep & { info?: { _parentStep?: { _stepId?: unknown } | null } };

/**
 * The runner's step `id` of the test (a Playwright internal, feature-checked), and whether a fixture's step holds it:
 * looked up by its id in the runner's map of the test's steps (`_stepMap`, from Playwright 1.59), its parents through
 * their ids; else found in the test's tree of steps.
 */
function runnerStepOf(testInfo: TestInfo, id: string): { step: RunnerStep; fixture: boolean } | null {
  const map = (testInfo as unknown as { _stepMap?: unknown })._stepMap;
  if (map instanceof Map) {
    const step = map.get(id) as MappedStep | undefined;
    if (!step) return null;
    let fixture = false;
    let at: MappedStep | undefined = step;
    for (let depth = 0; at && depth < 1000 && !fixture; depth++) {
      fixture = at.category === 'fixture';
      const parent: unknown = at.info?._parentStep?._stepId;
      at = typeof parent === 'string' ? (map.get(parent) as MappedStep | undefined) : undefined;
    }
    return { step, fixture };
  }
  let found: { step: RunnerStep; fixture: boolean } | null = null;
  const visit = (steps: unknown, fixture: boolean): void => {
    if (!Array.isArray(steps)) return;
    for (const step of steps as Array<RunnerStep & { stepId?: unknown }>) {
      if (found) return;
      const inFixture = fixture || step.category === 'fixture';
      if (step.stepId === id) {
        found = { step, fixture: inFixture };
        return;
      }
      visit(step.steps, inFixture);
    }
  };
  visit((testInfo as unknown as { _steps?: unknown })._steps, false);
  return found;
}

/**
 * Where the runner writes the attempt's trace as it grows: `<outputDir>/.playwright-artifacts-<workerIndex>/traces`,
 * its files named by the test's id, `-retry<k>` for a retry. Nothing is there when the runner does not trace it; null
 * for a test whose project names no output folder.
 */
function attemptTrace(testInfo: TestInfo): { dir: string; base: string } | null {
  const outputDir = (testInfo.project as Partial<TestInfo['project']> | undefined)?.outputDir;
  if (typeof outputDir !== 'string' || !outputDir || typeof testInfo.testId !== 'string') return null;
  const dir = path.join(outputDir, `.playwright-artifacts-${testInfo.workerIndex}`, 'traces');
  return { dir, base: testInfo.retry ? `${testInfo.testId}-retry${testInfo.retry}` : testInfo.testId };
}

/**
 * Whether the runner traces the attempt, as its tracing's options say once the attempt began (`_tracing.traceOptions()`,
 * Playwright internal: the options, with their `mode`, for a traced attempt, none for another); null on a runner of
 * another shape.
 */
export function runnerTraces(testInfo: TestInfo): boolean | null {
  const tracing = (testInfo as unknown as { _tracing?: { traceOptions?: unknown } })._tracing;
  if (typeof tracing?.traceOptions !== 'function') return null;
  let options: unknown;
  try {
    options = (tracing.traceOptions as () => unknown).call(tracing);
  } catch {
    return null;
  }
  if (options === undefined) return false;
  const mode = (options as { mode?: unknown } | null)?.mode;
  return typeof mode === 'string' ? mode !== 'off' : null;
}

/**
 * Whether the runner's trace of the attempt takes DOM snapshots, as its tracing's options say (Playwright internal,
 * feature-checked): `snapshots`, or its `dom` where it names each kind (1.64, `{ aria: true }` taking none); null where
 * it does not trace the attempt or its shape is not known.
 */
export function runnerTraceSnapshots(testInfo: TestInfo): boolean | null {
  const tracing = (testInfo as unknown as { _tracing?: { traceOptions?: unknown } })._tracing;
  if (typeof tracing?.traceOptions !== 'function') return null;
  try {
    const options = (tracing.traceOptions as () => unknown).call(tracing) as { snapshots?: unknown } | undefined;
    const snapshots = options?.snapshots;
    if (typeof snapshots === 'boolean') return snapshots;
    if (typeof snapshots === 'object' && snapshots !== null && !Array.isArray(snapshots)) {
      return (snapshots as { dom?: unknown }).dom === true;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * How a test ended as its row will say it: an expected failure (`test.fail()`) that failed passed, and one that passed
 * failed; any other status as Playwright tells it.
 */
function liveOutcomeStatus(testInfo: TestInfo): TestInfo['status'] {
  if (testInfo.expectedStatus !== 'failed') return testInfo.status;
  if (testInfo.status === 'failed') return 'passed';
  return testInfo.status === 'passed' ? 'failed' : testInfo.status;
}

/** The call still running in the test, where a test timeout cut it short (`callInProgress`). Null for none. */
function stepInProgress(testInfo: TestInfo): CodePlace | null {
  return callInProgress(testInfo)?.place ?? null;
}

/**
 * The call the test is on, as the run page's live view names it beside each frame, its file relative to the working
 * directory. Null for none.
 */
export function runningCall(testInfo: TestInfo): LiveCall | null {
  const call = callInProgress(testInfo);
  if (!call?.title) return null;
  const file = path.relative(process.cwd(), call.place.file).split(path.sep).join('/');
  return { title: call.title, file, line: call.place.line };
}

/** Settles once `signal` aborts. */
function abortion(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/** How long taking a bar down may take before the test goes on without waiting for it. */
const END_STOP_MS = 2000;

/** How long teardown waits for the calls a stop let go as the test ended under its bar, and their requests. */
const RELEASED_CALL_MS = 2000;

/** How long no request of the calls let go may start or end, once they settled, for teardown to go on. */
const RELEASED_QUIET_MS = 200;

/**
 * End the stops shown unanswered (`why`), each with the time it held: the bar, the picker and a recording come down,
 * the editor hears the stop ended, and each call goes on, at once or, for a page that closes, once it is gone
 * (`showStop`). With `closing`, only the stops it ends (`closesStop`). When the test function ended under a stop,
 * with a bar or in the editor alone, the runner's count of its time goes back to what it was as the first such stop's
 * hold began (`restoreTestTime`), so the test's duration leaves the stop out. Waits for the stops to end, for
 * `END_STOP_MS` at most. Never throws.
 */
async function endShownStops(
  sink: CaptureSink,
  why: StopEnd,
  closing?: { page?: Page; context?: BrowserContext },
): Promise<void> {
  const ending: Promise<unknown>[] = [];
  if (why === 'ended') sink.stopEnds++;
  let heldAt = Infinity;
  for (const [end, stop] of sink.shownStops) {
    if (closing && !closesStop(closing, stop)) continue;
    if (!end.signal.aborted) {
      stop.record.duration = Date.now() - stop.record.startedAt;
      if (closing?.page) stop.after = CLOSING_PAGES.get(closing.page) ?? null;
      end.abort(why);
      if (why === 'ended' && stop.heldAt !== null) heldAt = Math.min(heldAt, stop.heldAt);
    }
    ending.push(stop.done);
  }
  if (sink.testInfo && heldAt !== Infinity) restoreTestTime(sink.testInfo, heldAt);
  await settledWithin(ending, END_STOP_MS);
}

/**
 * Whether closing a page or a context ends a stop shown: one on that page or in that context, and, as a page closes,
 * one of its context whose page is a guess, which may be that page.
 */
function closesStop(closing: { page?: Page; context?: BrowserContext }, stop: ShownStop): boolean {
  if (closing.context && stop.context === closing.context) return true;
  if (!closing.page) return false;
  return stop.page === closing.page || (stop.guessed && pageContext(closing.page) === stop.context);
}

/**
 * Keep a call a stop let go as the test ended under it, or once the capture fixture's teardown began: a wait for these
 * calls that begins after (`awaitReleasedCalls`, before a page or context of the test closes, and at teardown) waits
 * for it and for the requests after it, `RELEASED_CALL_MS` at most. A wait already under way takes it as one more
 * start or end of a request, and goes on until `RELEASED_QUIET_MS` pass without any, within its time left, whether
 * the call settled or not; once teardown's wait is over, nothing waits for it.
 */
function releaseCall(sink: CaptureSink, settled: Promise<void>): void {
  sink.releasedQuietSince = Date.now();
  sink.releasedUntil = null;
  sink.released.push(settled.then(() => void (sink.releasedQuietSince = Date.now())));
}

/** Settles once the requests started since a stop let its call go have all ended. */
function releasedRequestsEnded(sink: CaptureSink): Promise<void> {
  if (sink.releasedRequests.size === 0) return Promise.resolve();
  return new Promise((resolve) => (sink.onReleasedRequestsEnded = resolve));
}

/**
 * Wait for the calls a stop let go as the test ended under it, then for the requests started since, until none has
 * started or ended for `RELEASED_QUIET_MS`: their effects are this test's, a navigation the test did not await
 * included. Before a page or context of the test closes, and at the capture fixture's teardown: `RELEASED_CALL_MS`
 * at most in all, from the first of them, since the last call let go. At once when no stop let a call go.
 */
async function awaitReleasedCalls(sink: CaptureSink): Promise<void> {
  if (sink.released.length === 0) return;
  const deadline = (sink.releasedUntil ??= Date.now() + RELEASED_CALL_MS);
  await settledWithin(sink.released, Math.max(0, deadline - Date.now()));
  for (let now = Date.now(); now < deadline; now = Date.now()) {
    if (sink.releasedRequests.size > 0) {
      await settledWithin([releasedRequestsEnded(sink)], deadline - now);
      continue;
    }
    const quiet = now - sink.releasedQuietSince;
    if (quiet >= RELEASED_QUIET_MS) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(RELEASED_QUIET_MS - quiet, deadline - now)));
  }
}

/** Wait for `pending` to settle, for `ms` at most. */
async function settledWithin(pending: readonly Promise<unknown>[], ms: number): Promise<void> {
  if (pending.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.allSettled(pending), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

/**
 * End the stops shown as the test function ends, the pause bar's and the ones the editor holds, before Playwright's
 * own failure screenshot and the `afterEach` hooks, through the test runner's callbacks for that moment
 * (`_onDidFinishTestFunctionCallbacks`, a Playwright internal, feature-checked), Piwi's put first. On a runner without
 * them, a stop ends when the test's page or context closes, or at the capture fixture's teardown.
 */
function endStopsWithTestFunction(testInfo: TestInfo, sink: CaptureSink): void {
  const callbacks = (testInfo as unknown as { _onDidFinishTestFunctionCallbacks?: unknown })
    ._onDidFinishTestFunctionCallbacks;
  if (!(callbacks instanceof Set)) return;
  const theirs = [...(callbacks as Set<unknown>)];
  callbacks.clear();
  callbacks.add(() => {
    sink.functionEnded = true;
    // A controller's Pause no call of the function took goes: the test's failure, if any, holds as any other.
    liveViewTestFunctionEnded();
    return endShownStops(sink, 'ended');
  });
  for (const callback of theirs) callbacks.add(callback);
}

/**
 * What **Record** runs at a pause, when the editor that started the run can record (`PIWI_RECORD_CHANNEL`): the
 * page handed to its recorder until the recording ends, or the stop does (`ended`), and why not when it did not start.
 * Undefined otherwise.
 */
function recorderAt(
  page: Page,
  testInfo: TestInfo,
  location: string,
  reason: 'breakpoint' | 'pause',
): ((ended?: AbortSignal) => Promise<void>) | undefined {
  if (!canRecordFromHere()) return undefined;
  return async (ended) => {
    console.log(`[piwi] Recording from ${callSiteLine(location)}: the editor writes the steps.`);
    const why = await recordFromHere({ page, testInfo, location, reason, ended });
    if (ended?.aborted) console.log('[piwi] The recording ended with the stop.');
    else
      console.log(
        why ? `[piwi] Nothing was recorded: ${why}` : '[piwi] The recording ended: the test is paused again.',
      );
  };
}

/** Playwright's `page.pause()`, with the test hook that keeps the test timeout to the runner's own handling. */
type PlaywrightPause = (options?: { __testHookKeepTestTimeout?: boolean }) => Promise<void>;

/**
 * `page.pause()` in a headed local run with breakpoints, in one the editor started (`PIWI_RECORD_CHANNEL`), or while
 * the worker's run connection is open: a stop of Playwright's debugger at its line, shown with Piwi's pause bar in
 * place of Playwright's Inspector, with **Record** when the editor can record, and in the editor. Step stops at
 * the next call, Finish at no breakpoint more. Anywhere else, Playwright's own pause, with its Inspector, which Piwi
 * leaves to the person to end.
 */
async function pauseInPlace(page: Page, playwrightPause: PlaywrightPause, location: string | null): Promise<void> {
  const sink = currentSink;
  const testInfo = sink?.testInfo;
  const context = pageContext(page);
  if (!sink || !testInfo || !location || !context || !contextDebugger(context)) {
    return leaveToPlaywright(context, playwrightPause);
  }
  if (!sink.pause && (!canRecordFromHere() || pauseSkipReason(pauseGateFromTestInfo(testInfo, sink.headless)))) {
    return leaveToPlaywright(context, playwrightPause);
  }
  sink.pause ??= pauseState(NO_BREAKPOINTS);
  watchStops(context, onDebuggerStop);
  // The pause call stops where Playwright's debugger is on; a pause asked first turns it on.
  await steerDebugger(context, 'pause');
  PAGE_PAUSES.set(context, { location, page });
  try {
    // The runner holds the test timeout while the debugger is stopped.
    await playwrightPause({ __testHookKeepTestTimeout: true });
  } finally {
    PAGE_PAUSES.delete(context);
  }
  // Ended at this stop, or at another one meanwhile: nothing after the pause runs.
  if (endsNow(sink)) throw skipOf(sink);
}

/**
 * Playwright's own `page.pause()`: a stop of the page's context Piwi does not answer while it runs, with Playwright's
 * Inspector free to open (`withInspector`).
 */
async function leaveToPlaywright(context: BrowserContext | null, playwrightPause: PlaywrightPause): Promise<void> {
  if (context) PLAYWRIGHT_PAUSES.set(context, (PLAYWRIGHT_PAUSES.get(context) ?? 0) + 1);
  try {
    await withInspector(() => playwrightPause());
  } finally {
    if (context) {
      const left = (PLAYWRIGHT_PAUSES.get(context) ?? 1) - 1;
      if (left > 0) PLAYWRIGHT_PAUSES.set(context, left);
      else PLAYWRIGHT_PAUSES.delete(context);
    }
  }
}

/** Where a wrapped `pause` keeps Playwright's own, shared by every copy of this package in the worker. */
const PLAYWRIGHT_PAUSE = Symbol.for('@piwitests/reporter:playwright-pause');

type PauseHolder = { pause?: PlaywrightPause & { [PLAYWRIGHT_PAUSE]?: PlaywrightPause } };

/**
 * Playwright's own `page.pause()` for `page`, once `Page.prototype.pause` is wrapped so a `page.pause()` on a page the
 * capture fixtures never instrument (one of a browser the test launched itself through the same Playwright) is left to
 * Playwright with its Inspector free to open. Null for a page without `pause`.
 */
function playwrightPauseOf(page: Page): PlaywrightPause | null {
  const current = (page as unknown as PauseHolder).pause;
  if (typeof current !== 'function') return null;
  const own = current[PLAYWRIGHT_PAUSE] ?? current;
  const proto = Object.getPrototypeOf(page) as PauseHolder | null;
  const theirs = proto?.pause;
  if (proto && typeof theirs === 'function') {
    if (!theirs[PLAYWRIGHT_PAUSE]) {
      const wrapped = function (this: Page, options?: { __testHookKeepTestTimeout?: boolean }): Promise<void> {
        return leaveToPlaywright(pageContext(this), () => theirs.call(this, options));
      } as PlaywrightPause & { [PLAYWRIGHT_PAUSE]?: PlaywrightPause };
      wrapped[PLAYWRIGHT_PAUSE] = theirs;
      proto.pause = wrapped;
    }
    markPausesWrapped();
  }
  return (options) => own.call(page, options);
}

function wrapLocator(page: Page, locator: Locator, originMethod: string, originArgs: unknown[]): Locator {
  return new Proxy(locator, {
    get(target, prop) {
      const original = Reflect.get(target, prop) as unknown;
      if (typeof original !== 'function') return original;

      if (CHAIN_METHOD_SET.has(prop as string)) {
        return (...args: unknown[]): Locator => {
          const next = callMethod(target, prop, args) as Locator;
          if (LOCATOR_CREATING_CHAINS.has(prop as string)) {
            return wrapLocator(page, next, String(prop), args);
          }
          return wrapLocator(page, next, originMethod, originArgs);
        };
      }

      if (prop === EXPECT_METHOD) {
        return async (...callArgs: unknown[]): Promise<unknown> => {
          const sink = currentSink;
          // An attempt ended at a stop goes no further.
          if (sink && endsNow(sink)) throw skipOf(sink);
          const expression = typeof callArgs[0] === 'string' ? callArgs[0] : '';
          const isNot = Boolean((callArgs[1] as { isNot?: boolean } | undefined)?.isNot);
          // Sync, before the await — the caller's frames are gone after it.
          const callerLocation = sink ? captureCallerLocation() : null;
          // Every assertion records the page it ran on, negations included.
          if (sink) recordLocatorPage(sink, page, target, callerLocation, noteLocatorCall(page, EXPECT_METHOD, true));
          const call = knowLocatorCall(sink, page, target, callerLocation, { method: originMethod, args: originArgs });
          // While the attempt can stop, the assertion carries its end signal: End the test gives it up.
          const ending =
            sink?.pause && !sink.ended && takesEndSignal(sink.testInfo?.config?.version)
              ? withEndSignal(EXPECT_METHOD, callArgs, sink.end.signal)
              : null;
          if (call && ending) call.endable = true;
          const expectArgs = ending ?? callArgs;
          try {
            // Only positive presence-proving assertions participate — negations,
            // absence/count/page-level assertions, and any unknown future
            // expression pass through untouched.
            if (!sink || isNot || !EXPECT_CAPTURE_EXPRESSIONS.has(expression)) {
              const result = await callMethod(target, prop, expectArgs);
              if (sink && endsNow(sink)) throw skipOf(sink);
              return result;
            }

            sink.lastActivePage = page;
            const used = {
              method: originMethod,
              args: originArgs,
              raw: `${originMethod}(${JSON.stringify(originArgs)})`,
            };

            // One probe per call site (see `probedLocations`). The placeholder
            // pushed on the first visit already marks the location as exercised
            // this run.
            const alreadyProbed = callerLocation !== null && sink.probedLocations.has(callerLocation);
            const workerKey = alreadyProbed ? null : workerSnapshotKey(callerLocation, used, page);
            const known = workerKey ? WORKER_SNAPSHOTS.get(workerKey) : undefined;
            let seq = -1;
            if (!alreadyProbed) {
              seq = sink.capturedLocators.length;
              sink.capturedLocators.push({ location: callerLocation, used, element: null, alternatives: [] });
            }

            const result = await callMethod(target, prop, expectArgs);
            // Given up by End the test, or ended meanwhile: the test is skipped, and the outcome is none.
            if (endsNow(sink)) throw skipOf(sink);

            // `_expect` reports the outcome instead of throwing (the matcher
            // layer above does the throw), so read it off the result. A missing
            // `matches` — a future result-shape change — degrades to no capture,
            // never to a broken assertion.
            const matches = (result as { matches?: boolean } | null | undefined)?.matches;
            if (matches === true && !alreadyProbed && !call?.picked) {
              if (callerLocation) sink.probedLocations.add(callerLocation);
              if (known) sink.capturedLocators[seq] = { ...known, location: callerLocation, used };
              else startElementCapture(sink, page, target, seq, callerLocation, used, null, false, workerKey);
            } else if (matches === false) {
              // A presence assertion that missed is a failed-locator signal —
              // feeds the failure-time picker and the fresh-locator suggestion,
              // same as a failed action.
              sink.failedLocators.push({ method: originMethod, args: originArgs, location: callerLocation });
            }

            return result;
          } catch (error) {
            if (sink && endsNow(sink)) throw skipOf(sink);
            throw error;
          } finally {
            forgetLocatorCall(sink, call);
          }
        };
      }

      if (!ACTION_METHOD_SET.has(prop as string)) return original;

      return async (...callArgs: unknown[]): Promise<unknown> => {
        // Bind to the sink active when the action starts so the async element
        // capture below writes back to the right test even across a boundary.
        const sink = currentSink;
        // Action outside a tracked test (e.g. during beforeAll) — run untouched.
        if (!sink) return callMethod(target, prop, callArgs);
        // An attempt ended at a stop goes no further.
        if (endsNow(sink)) throw skipOf(sink);

        sink.lastActivePage = page;
        // Capture the test call-site now (sync) so the snapshot's location
        // matches the error stack's first user frame — independent of
        // pw:api step ordering, worker interleaving, or concurrent actions.
        const callerLocation = captureCallerLocation();
        recordLocatorPage(sink, page, target, callerLocation, noteLocatorCall(page, String(prop)));
        // Built once, shared by the placeholder and the resolved snapshot below.
        const used = {
          method: originMethod,
          args: originArgs,
          raw: `${originMethod}(${JSON.stringify(originArgs)})`,
        };
        const call = knowLocatorCall(sink, page, target, callerLocation, used);
        // While the attempt can stop, the action carries its end signal: End the test gives it up.
        const ending =
          sink.pause && !sink.ended && takesEndSignal(sink.testInfo?.config?.version)
            ? withEndSignal(String(prop), callArgs, sink.end.signal)
            : null;
        if (call && ending) call.endable = true;

        // One probe per call site (see `probedLocations`). Push a placeholder
        // immediately on the first visit — DOM capture runs async below.
        const alreadyProbed = callerLocation !== null && sink.probedLocations.has(callerLocation);
        // An element an earlier test of this worker read at this step and page stands for this one's.
        const workerKey = alreadyProbed ? null : workerSnapshotKey(callerLocation, used, page);
        const known = workerKey ? WORKER_SNAPSHOTS.get(workerKey) : undefined;
        let seq = -1;
        if (!alreadyProbed) {
          seq = sink.capturedLocators.length;
          sink.capturedLocators.push({
            location: callerLocation,
            used,
            element: null,
            alternatives: [],
          });
        }
        // An action that can take its element away also reads it as it starts,
        // beside the action, for when it is gone once the action succeeded.
        const early =
          !alreadyProbed && !known && EARLY_READ_ACTIONS.has(prop as string)
            ? readElementSnapshot(sink, page, target, callerLocation, used)
            : null;

        // The location is already on record. If the action throws, note the
        // failed locator (so teardown can suggest a fresh one for the element's
        // current identity) and re-throw so the test still fails.
        let result: unknown;
        const startedAt = Date.now();
        const navigations = PAGE_NAVIGATIONS.get(page) ?? 0;
        try {
          result = await callMethod(target, prop, ending ?? callArgs);
        } catch (error) {
          // Given up by End the test, or failed once it ended: the test is skipped, no locator failed.
          if (endsNow(sink)) throw skipOf(sink);
          sink.failedLocators.push({ method: originMethod, args: originArgs, location: callerLocation });
          throw error;
        } finally {
          forgetLocatorCall(sink, call);
        }
        // Ended while the call ran: the rest of the test is skipped.
        if (endsNow(sink)) throw skipOf(sink);

        // Fire-and-forget: capture element data without blocking the test.
        if (!alreadyProbed && !call?.picked) {
          if (callerLocation) sink.probedLocations.add(callerLocation);
          // The read beside the action stands for its element when the page navigated
          // meanwhile, or when the action was quick.
          const earlyFirst =
            (PAGE_NAVIGATIONS.get(page) ?? 0) !== navigations || Date.now() - startedAt < EARLY_READ_TRUSTED_MS;
          if (known) sink.capturedLocators[seq] = { ...known, location: callerLocation, used };
          else startElementCapture(sink, page, target, seq, callerLocation, used, early, earlyFirst, workerKey);
        }

        return result;
      };
    },
  });
}

/**
 * Wrap a frame locator so the locators built through it capture like page-level
 * ones. Only the locator-building methods are intercepted; the resulting locator
 * is proxied by `wrapLocator` with the builder call as its origin, so a healing
 * snapshot records `getByRole(…)` rather than the frame path. Frame locators
 * carry no action methods of their own, so nothing else is wrapped.
 */
function wrapFrameLocator(page: Page, frameLocator: FrameLocator): FrameLocator {
  return new Proxy(frameLocator, {
    get(target, prop) {
      const original = Reflect.get(target, prop) as unknown;
      if (typeof original !== 'function') return original;
      if (!LOCATOR_METHOD_SET.has(prop as string)) return original;
      return (...args: unknown[]): Locator => {
        if (currentSink) currentSink.lastActivePage = page;
        return wrapLocator(page, callMethod(target, prop, args) as Locator, String(prop), args);
      };
    },
  });
}

/**
 * The error text each browser gives a request the page cancelled itself:
 * Chromium's `net::ERR_ABORTED`, Firefox's `NS_BINDING_ABORTED`, WebKit's
 * "cancelled". Chromium also gives `net::ERR_ABORTED` to an error response with
 * an empty body the page did not read, once that response arrived.
 */
const CANCELLED_REQUEST = /^net::ERR_ABORTED$|^NS_BINDING_ABORTED$|^NS_ERROR_ABORT$|cancell?ed/i;

/**
 * A console message's place as `url:line:column`, both 0-based: its `line` and
 * `column` (Playwright 1.60 and later), else the `lineNumber` and
 * `columnNumber` an older Playwright gives.
 */
function consoleLocation(location: {
  url: string;
  line?: number;
  column?: number;
  lineNumber?: number;
  columnNumber?: number;
}): string {
  return `${location.url}:${location.line ?? location.lineNumber}:${location.column ?? location.columnNumber}`;
}

/** What a context's `weberror` hands its listeners: `location()` from Playwright 1.60. */
interface WebErrorLike {
  error(): unknown;
  location?: () => { url: string; line?: number; column?: number } | null | undefined;
}

/**
 * Where each uncaught page error was thrown, as `url:line:column` (0-based), by its error: Playwright hands the
 * context's `weberror` the error first, then the page's `pageerror` the same one.
 */
const PAGE_ERROR_LOCATIONS = new WeakMap<object, string>();

/** Keep the place `WebError.location()` gives each uncaught error of a context's pages. */
function notePageErrorLocations(context: BrowserContext): void {
  if (typeof context.on !== 'function') return;
  (context.on as (event: string, handler: (webError: WebErrorLike) => void) => void)('weberror', (webError) => {
    try {
      const error = webError.error();
      const location = typeof webError.location === 'function' ? webError.location() : null;
      if (error && typeof error === 'object' && location?.url) {
        PAGE_ERROR_LOCATIONS.set(error, consoleLocation(location));
      }
    } catch {
      /* a context event handler must never throw */
    }
  });
}

/**
 * Where an uncaught page error was thrown, as `url:line:column` (0-based): the place its `weberror` gave, else the
 * first frame of its stack that names a URL.
 */
function pageErrorLocation(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  return PAGE_ERROR_LOCATIONS.get(error) ?? pageErrorStackPlace((error as { stack?: unknown }).stack);
}

/** An uncaught page error's text: `TypeError: cart is undefined`, or the value thrown that is no `Error`. */
function thrownText(error: unknown): string {
  if (error instanceof Error) return pageErrorText(error) || 'Error';
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/** Whether the page's context finds only visible elements (`locateOnlyVisible`), read from Playwright's client. */
function findsOnlyVisible(page: Page): boolean {
  try {
    return (
      (page.context() as unknown as { _options?: { locateOnlyVisible?: unknown } })._options?.locateOnlyVisible === true
    );
  } catch {
    return false;
  }
}

/**
 * Instrument a single page: wrap its locator-building methods for healing
 * capture and attach console/network listeners. Idempotent — safe to call on a
 * page already reached through another path (browser patch, `page` fixture).
 */
function instrumentPage(page: Page): void {
  if (!page || INSTRUMENTED_PAGES.has(page)) return;
  INSTRUMENTED_PAGES.add(page);
  if (typeof page.once === 'function') {
    OPEN_PAGES.add(page);
    page.once('close', () => OPEN_PAGES.delete(page));
  }
  void maybeStartCodeReach(page);
  observeOwnApiRequests(page);
  watchPageEvents(page);
  // A page the browser opens: the lane of a test without the `page` fixture may show it (`lane-feed.ts`).
  laneSawPage(page);

  // Probe mode: install the fault interception for this test's plan item on the
  // first page, before the test navigates. Fire-and-forget — page.route
  // registration resolves before the first request in practice.
  const probeSink = currentSink;
  if (probeSink?.probeItem && !probeSink.probeInterception) {
    void installProbeInterception(page, probeSink.probeItem, probeSink.baseURL)
      .then((interception) => {
        probeSink.probeInterception = interception;
      })
      .catch(() => {
        /* interception failed to install — the probe is recorded as not applied */
      });
  }

  // Flake mode: apply the arm's conditions to the target test's first page,
  // before it navigates. The paths that hand a new page to the test await the
  // install (`awaitFlakeConditions`).
  const flake = currentSink?.flake;
  if (flake?.role === 'target' && !flake.conditions) {
    flake.browserName = pageBrowserName(page) ?? flake.browserName;
    const plan = flake.plan;
    flake.conditions = installFlakeConditions(page, plan).catch((error: unknown) => {
      const note = `conditions failed to install: ${error instanceof Error ? error.message : String(error)}`;
      const reports = unappliedReports(plan).map((r) =>
        r.outcome === 'by-command' ? r : { ...r, outcome: 'skipped' as const, note },
      );
      return { reports: () => reports };
    });
  }

  // A page reached through the `page` fixture safety net may live in a context
  // the browser patch never saw — instrument it so its close is wrapped too.
  const ctx = pageContext(page);
  if (ctx) instrumentContext(ctx);

  // `page.pause()` in a headed run with breakpoints, or one the editor started, pauses with Piwi's bar, which can
  // record from there.
  const playwrightPause = playwrightPauseOf(page);
  if (playwrightPause) {
    // The call site is read here, the frame right above the test's own.
    page.pause = (): Promise<void> => pauseInPlace(page, playwrightPause, captureCallerLocation());
  }

  // A view of the page for the editor or the instance may hold its one screencast client: the test's own
  // `page.screencast.start` or `stop` ends that client first.
  if (runChannelOpen() || liveViewOpen()) guardScreencast(page);

  // Drain in-flight probes before a user-initiated close (the guard tolerates
  // page-like test fakes without a close method), and preserve the
  // page-dependent teardown reads while the page can still serve them.
  if (typeof page.close === 'function') {
    const originalClose = page.close.bind(page);
    page.close = async (...args: Parameters<Page['close']>): Promise<void> => {
      noteResourceClosing(page);
      let closed = (): void => {};
      CLOSING_PAGES.set(page, new Promise<void>((resolve) => (closed = resolve)));
      try {
        await settleBeforeClose({ page });
        return await originalClose(...args);
      } finally {
        closed();
      }
    };
  }

  // Opt-out: skipped when PIWI_CAPTURE_LOCATORS=false (set automatically when
  // the reporter's collectPerformanceMetrics / captureLocators is disabled),
  // so the per-action DOM read + ARIA snapshot cost is never paid when unused.
  const captureLocators = process.env.PIWI_CAPTURE_LOCATORS !== 'false';

  if (captureLocators) {
    // Locator factories are accessed by dynamic name, so a string-indexed view
    // of the page is the cleanest local escape hatch from the static surface.
    const factories = page as unknown as Record<string, (...args: unknown[]) => Locator>;
    for (const method of LOCATOR_METHODS) {
      const original = factories[method]!.bind(page);
      factories[method] = (...args: unknown[]): Locator => {
        // Touching a page's locator factory marks it the active page even for
        // assertion-only tests that never call an action method.
        if (currentSink) currentSink.lastActivePage = page;
        noteResourceUse(page);
        return wrapLocator(page, original(...args), method, args);
      };
    }

    // The no-selector `frameLocator()` searches the whole frame subtree and is a
    // single wrappable entry point. The selector form (`frameLocator('#f')`)
    // stays unwrapped: it predates the no-selector form and is left as Playwright
    // returns it.
    const originalFrameLocator = typeof page.frameLocator === 'function' ? page.frameLocator.bind(page) : null;
    if (originalFrameLocator) {
      (page as unknown as Record<string, (...args: unknown[]) => FrameLocator>).frameLocator = (
        ...args: unknown[]
      ): FrameLocator => {
        const frame = (originalFrameLocator as (...a: unknown[]) => FrameLocator)(...args);
        return args.length === 0 ? wrapFrameLocator(page, frame) : frame;
      };
    }

    // A document that had no seeded probe says nothing about the next one —
    // the init script runs for every navigation, so give each new document a
    // fresh chance at the fast path.
    if (typeof page.on === 'function') {
      page.on('domcontentloaded', () => readyProbeWorld(page));
      page.on('framenavigated', (frame) => {
        PROBE_UNSEEDED_PAGES.delete(page);
        // A new document or a client-side route: locator calls start over "on arrival".
        try {
          if (frame === page.mainFrame()) {
            PAGE_NAVIGATIONS.set(page, (PAGE_NAVIGATIONS.get(page) ?? 0) + 1);
            noteNavigation(page);
          }
        } catch {
          /* a page event handler must never throw */
        }
      });
    }
  }

  // Cut an attribution window on every URL change, so the graph can attribute a
  // request to the page current when it started. `framenavigated` fires on both
  // full loads and same-document (SPA) navigations, where the `load` event never
  // fires — so a client-routed page still gets its own window. Off by default:
  // the reporter opts in via PIWI_CAPTURE_PAGE_INVENTORY=true. Best-effort: a
  // failed read is skipped, and only passing runs keep the inventory (teardown).
  if (typeof page.on === 'function' && process.env.PIWI_CAPTURE_PAGE_INVENTORY === 'true') {
    page.on('framenavigated', (frame) => {
      const sink = currentSink;
      if (!sink || frame !== page.mainFrame()) return;
      void recordPageWindow(sink, page).catch(() => {
        /* an inventory read failure must never affect the test */
      });
    });
  }

  // An exception the page threw and nothing caught: a console entry of its own, `pageerror`, and once a server probe's
  // fault was applied, its sign the application did not handle the fault.
  page.on('pageerror', (error: unknown) => {
    const sink = currentSink;
    if (!sink) return;
    if (sink.probeItem?.level === 'server' && sink.probeInterception?.applied()) sink.probePageErrors++;
    if (sink.frozenAt !== null) return;
    try {
      sink.consoleEntries.push({
        type: 'pageerror',
        text: thrownText(error),
        timestamp: Date.now(),
        location: pageErrorLocation(error),
      });
    } catch {
      /* a page event handler must never throw */
    }
  });

  page.on('console', (msg: ConsoleMessage) => {
    const sink = currentSink;
    if (!sink || sink.frozenAt !== null) return;
    const type = msg.type();
    if (['warning', 'error', 'assert'].includes(type)) {
      const location = msg.location();
      sink.consoleEntries.push({
        type,
        text: msg.text(),
        timestamp: Date.now(),
        // A message of an inline script, `page.evaluate` or a `data:` page has an empty URL: no place to name.
        location: location?.url ? consoleLocation(location) : null,
      });
    }
  });

  // Dialogs are observed through the close event only. A `dialog` listener would
  // suppress Playwright's automatic dismissal and can hang a test that relied on
  // it; the close event (Playwright ≥ 1.63) never does, so a page on an older
  // Playwright — where the event never fires — simply records no dialogs. The
  // registration is guarded because an unknown event name can throw there.
  if (typeof page.on === 'function') {
    try {
      (page.on as (event: string, handler: (dialog: DialogLike) => void) => void)('dialogclosed', (dialog) => {
        const sink = currentSink;
        if (!sink || sink.frozenAt !== null) return;
        try {
          sink.dialogs.push({
            type: typeof dialog.type === 'function' ? dialog.type() : null,
            message: typeof dialog.message === 'function' ? dialog.message() : null,
            defaultValue: typeof dialog.defaultValue === 'function' ? dialog.defaultValue() || null : null,
            closedAt: Date.now(),
          });
        } catch {
          /* a dialog shape the reader does not expect — skip it */
        }
      });
    } catch {
      /* Playwright predates the dialogclosed event */
    }
  }

  // A request is recorded once it finishes or fails (`recordRequest`). The
  // response of a tracked one is kept from its arrival, so a request whose body
  // never finishes loading is still recorded, at teardown (`flushSink`).
  page.on('response', (response: Response) => {
    const sink = currentSink;
    if (!sink) return;
    try {
      const request = response.request();
      if (HELD_REQUESTS.has(request)) return;
      if (isTrackedRequest(request.url(), request.resourceType())) sink.openResponses.set(request, response);
    } catch {
      /* a page event handler must never throw */
    }
  });
  // A request started after a stop let its call go as the test ended under it: the waits for that call wait for it.
  // One started while the test's failure is held is no part of the failure.
  page.on('request', (request: Request) => {
    const sink = currentSink;
    if (sink && sink.frozenAt !== null) HELD_REQUESTS.add(request);
    if (!sink || sink.released.length === 0) return;
    sink.releasedRequests.add(request);
    sink.releasedQuietSince = Date.now();
  });
  const onRequestEnd = (request: Request, failed: boolean) => {
    const sink = currentSink;
    if (sink?.releasedRequests.delete(request)) {
      sink.releasedQuietSince = Date.now();
      if (sink.releasedRequests.size === 0) sink.onReleasedRequestsEnded?.();
    }
    if (!sink || RECORDED_OPEN.has(request) || HELD_REQUESTS.has(request)) return;
    sink.lastActivePage = page;
    const response = sink.openResponses.get(request) ?? null;
    sink.openResponses.delete(request);
    recordRequest(sink, request, failed ? 'failed' : 'finished', response);
    // An interactive run keeps the text bodies of its fetch and XHR answers, for Mock a request at a stop.
    if (!failed) void keepResponse(request, response);
  };
  page.on('requestfinished', (request: Request) => onRequestEnd(request, false));
  page.on('requestfailed', (request: Request) => onRequestEnd(request, true));
}

/**
 * How a request's record ends: it finished, it failed, or its response arrived
 * but its body never finished loading (the page cancelled it, or it was still
 * open as the test ended).
 */
type RequestEnd = 'finished' | 'failed' | 'unfinished';

/** Requests recorded while still open at a test's end: their late finish or failure is not recorded again. */
const RECORDED_OPEN = new WeakSet<Request>();

/** Requests a page started while its test's failure was held (`frozenAt`): none is recorded. */
const HELD_REQUESTS = new WeakSet<Request>();

/** An API call or a document: not a static asset (script, style, font, image, media), nor a `data:` or `blob:` URL. */
function isTrackedRequest(url: string, resourceType: string): boolean {
  if (url.startsWith('data:') || url.startsWith('blob:')) return false;
  return TRACKED_REQUEST_TYPES.includes(resourceType);
}

/**
 * Record a request in the background. A failed one (reset, refused) has
 * status 0 and carries Playwright's error text as `failure`. One the page
 * cancelled itself (a navigation, an AbortController, the page closing) did
 * not fail: it is dropped when no response had arrived, and recorded
 * unfinished otherwise. `response` is the one the `response` event delivered,
 * when the capture saw it.
 */
function recordRequest(sink: CaptureSink, request: Request, end: RequestEnd, response: Response | null): void {
  const p = (async () => {
    try {
      const url = request.url();
      const resourceType = request.resourceType();
      if (!isTrackedRequest(url, resourceType)) return;

      let failure = end === 'failed' ? (request.failure()?.errorText ?? 'failed') : null;
      if (failure && CANCELLED_REQUEST.test(failure)) {
        if (!response) return;
        failure = null;
        end = 'unfinished';
      }

      const timing = request.timing();
      if (end === 'failed') response = null;
      else if (end === 'finished') response ??= await request.response();
      const entry: Record<string, unknown> = {
        method: request.method(),
        url,
        status: response ? response.status() : 0,
        duration: requestDuration(timing, end),
        startTime: timing.startTime,
        resourceType,
      };
      if (failure) entry.failure = failure;

      if (response) {
        // No server answered: the test's own route handler fulfilled the request,
        // or a cache or a service worker served it. Playwright then names neither
        // a request start nor a server address.
        if (timing.requestStart < 0 && typeof response.serverAddr === 'function') {
          if ((await response.serverAddr().catch(() => undefined)) === null) entry.fulfilled = true;
        }
        readResponseHeaders(sink, entry, url, response.headers());
      }

      sink.networkRequests.push(entry);
    } catch {
      /* ignore */
    }
  })();
  sink.pendingHandlers.push(p);
}

/**
 * Read a response's headers into its network entry: its content type, and
 * what an instrumented backend said about the request (its logs, its spans,
 * the id of its server coverage). Shared by the page's requests and the
 * calls through an API request context.
 */
function readResponseHeaders(
  sink: CaptureSink,
  entry: Record<string, unknown>,
  url: string,
  headers: Record<string, string>,
): void {
  // Response content type (without charset/boundary params) — relevant
  // per-request metadata for distinguishing API/JSON vs document/HTML calls.
  const contentType = headers['content-type'];
  if (contentType) entry.contentType = contentType.split(';')[0]!.trim();

  const serverLogs = readServerLogs(headers['x-piwi-logs']);
  if (serverLogs !== undefined) entry.serverLogs = serverLogs;

  // The id the backend gave this request's server coverage, kept per
  // origin for the reporter to collect once the test ends.
  const coverageHeader = headers['x-piwi-coverage'];
  if (coverageHeader && serverCoverageInWorker()) recordServerCoverageIds(sink, url, coverageHeader);

  // Server-side spans emitted by a Piwi instrumentation plugin, in the
  // same gzip+base64 form as the logs header. Skipped when trace capture
  // is disabled; absent header (no instrumentation) is a no-op.
  const traceHeader = headers['x-piwi-trace'];
  if (traceHeader && process.env.PIWI_CAPTURE_SERVER_TRACES !== 'false') {
    try {
      entry.serverTraces = JSON.parse(gunzipSync(Buffer.from(traceHeader, 'base64')).toString('utf-8'));
    } catch {
      /* ignore malformed header */
    }
  }
}

/**
 * Record a call the running test made through an API request context
 * (`api-requests.ts`), as a network entry with what the backend said on its
 * response. Never throws.
 */
function recordApiCall(sink: CaptureSink, call: ApiCall): void {
  if (sink.frozenAt !== null) return;
  try {
    const entry = apiCallEntry(call, sink.baseURL);
    if (!entry) return;
    tellApiCall(call, String(entry.url));
    if (call.response) readResponseHeaders(sink, entry, String(entry.url), call.response.headers());
    sink.networkRequests.push(entry);
  } catch {
    /* the record is a side channel: it never affects the test */
  }
}

/** The running test's API call recorder; null between tests, which leaves a call untouched. */
function apiCallRecorder(): ApiCallRecorder | null {
  const sink = currentSink;
  return sink ? (call) => recordApiCall(sink, call) : null;
}

/**
 * Hand out a browser context's API request context (`context.request`, which
 * its pages share as `page.request`) behind the call proxy. A Playwright whose
 * property cannot be set keeps the context's own, its calls unrecorded.
 */
function observeOwnApiRequests(owner: BrowserContext | Page): void {
  try {
    const holder = owner as unknown as { request?: unknown };
    if (holder.request && typeof holder.request === 'object') {
      holder.request = observeApiRequestContext(holder.request, apiCallRecorder);
    }
  } catch {
    /* the context keeps its own */
  }
}

/**
 * Record the requests whose response arrived but which neither finished nor
 * failed before the test ended: a response whose body the page never read can
 * stay open in Chromium. A later event for one of them adds no record.
 */
function recordOpenRequests(sink: CaptureSink): void {
  for (const [request, response] of sink.openResponses) {
    RECORDED_OPEN.add(request);
    recordRequest(sink, request, 'unfinished', response);
  }
  sink.openResponses.clear();
}

/** Wait until the running test's flake conditions are on its page, so they apply before it navigates. */
async function awaitFlakeConditions(): Promise<void> {
  await currentSink?.flake?.conditions;
}

/**
 * Instrument a browser context so every page it opens — via `newPage()` or as a
 * popup/`window.open` — is captured. Idempotent.
 */
function instrumentContext(context: BrowserContext): void {
  if (!context || INSTRUMENTED_CONTEXTS.has(context)) return;
  INSTRUMENTED_CONTEXTS.add(context);
  if (typeof context.once === 'function') {
    OPEN_CONTEXTS.add(context);
    context.once('close', () => {
      OPEN_CONTEXTS.delete(context);
      CLOSING_CONTEXTS.add(context);
    });
  }
  observeOwnApiRequests(context);
  notePageErrorLocations(context);
  // In a run a person may pause and watch, the context's calls are followed from its start, for a view that comes later.
  if (runChannelOpen() || liveViewMayPause()) listenCalls(context, layersTitleOf);
  // Inspect may trace the context itself: the test's own `tracing.start` stops Piwi's trace first.
  if (liveViewOpen()) guardTracing(context);
  // A view may take images of the context's pages: a change of a page's viewport runs between two of them.
  if (runChannelOpen() || liveViewOpen()) hearResizes(context);

  // Seed the probe for every document this context loads, so a capture ships a
  // stub call instead of the probe's source. Best-effort: `probeElement` falls
  // back to shipping the source for any document this does not reach.
  if (process.env.PIWI_CAPTURE_LOCATORS !== 'false' && typeof context.addInitScript === 'function') {
    void internalCall(context, () => context.addInitScript({ content: PROBE_INIT_SCRIPT })).catch(() => {
      /* the fallback covers it */
    });
  }

  const originalNewPage = context.newPage.bind(context);
  context.newPage = async (...args: Parameters<BrowserContext['newPage']>): Promise<Page> => {
    const page = await originalNewPage(...args);
    instrumentPage(page);
    await awaitFlakeConditions();
    await maybeStartCodeReach(page);
    return page;
  };

  // The built-in context fixture closes here at test teardown — BEFORE the
  // auto capture fixture flushes. Drain in-flight probes (an evaluate crossing
  // the close crashes the connection with a global "not bound" error) and take
  // the page-dependent reads (web vitals, failure ARIA snapshot) while the
  // test's page is still open.
  if (typeof context.close === 'function') {
    const originalClose = context.close.bind(context);
    context.close = async (...args: Parameters<BrowserContext['close']>): Promise<void> => {
      noteResourceClosing(context);
      await settleContextClose(context);
      return originalClose(...args);
    };
  }

  // Popups and pages the context opens on its own (idempotent with the above).
  context.on('page', (page: Page) => instrumentPage(page));
}

/**
 * Whether these options turn scripts off, so the capture leaves the page
 * alone: the probe, the stops and code reach all run in the page, and a read
 * of theirs waits out the test's timeout where nothing evaluates.
 */
function runsNoScript(options: { javaScriptEnabled?: boolean } | undefined): boolean {
  return options?.javaScriptEnabled === false;
}

/**
 * Patch a browser so any page or context created directly from it is
 * instrumented. This is what makes capture work for suites that build their own
 * pages from the worker-scoped `browser` (e.g. `browser.newPage()` /
 * `browser.newContext().newPage()`) instead of using the `page` fixture.
 * Idempotent.
 */
function patchBrowser(browser: Browser): void {
  if (!browser || PATCHED_BROWSERS.has(browser)) return;
  PATCHED_BROWSERS.add(browser);

  const originalNewPage = browser.newPage.bind(browser);
  browser.newPage = async (...args: Parameters<Browser['newPage']>): Promise<Page> => {
    const page = await originalNewPage(...args);
    if (runsNoScript(args[0])) return page;
    instrumentPage(page);
    await armStops([pageContext(page)]);
    await awaitFlakeConditions();
    await maybeStartCodeReach(page);
    return page;
  };

  const originalNewContext = browser.newContext.bind(browser);
  browser.newContext = async (...args: Parameters<Browser['newContext']>): Promise<BrowserContext> => {
    // A flake-lab arm's time zone and locale, for every context its target test creates.
    const flake = currentSink?.flake;
    const emulation = flake?.role === 'target' ? flakeContextOptions(flake.plan) : null;
    const context = await originalNewContext(...(emulation ? ([{ ...args[0], ...emulation }] as const) : args));
    if (emulation) markFlakeContext(context);
    if (runsNoScript(args[0])) return context;
    instrumentContext(context);
    await armStops([context]);
    return context;
  };

  // Worker shutdown closes the browser; a probe still in flight would crash
  // the connection dispatcher. Each context it closes settles as one closed on
  // its own does.
  if (typeof browser.close === 'function') {
    const originalClose = browser.close.bind(browser);
    browser.close = async (...args: Parameters<Browser['close']>): Promise<void> => {
      noteResourceClosing(browser);
      await drainPendingProbes(1000);
      for (const context of typeof browser.contexts === 'function' ? browser.contexts() : []) {
        await settleContextClose(context);
      }
      return originalClose(...args);
    };
  }
}

/** The whole page's ARIA snapshot, read as an internal call. */
function readRootAria(page: Page): Promise<string | null> {
  return internalCall(page, () => ariaSnapshotBestEffort(page.locator(':root')));
}

/** The whole page's ARIA tree as JSON, read as an internal call. */
function readRootAriaJson(page: Page): Promise<string | null> {
  return internalCall(page, () => ariaSnapshotJSONBestEffort(page.locator(':root')));
}

/** Request types worth keeping: API calls and documents, not static assets. */
const TRACKED_REQUEST_TYPES = ['fetch', 'xhr', 'document', 'other'];

/** A server coverage request id: printable ASCII without spaces, 128 characters at most. */
const SERVER_COVERAGE_ID = /^[\x21-\x7e]{1,128}$/;

/**
 * Keep the request ids an `X-Piwi-Coverage` header value names (one, or
 * several separated by commas or whitespace) under the origin of the
 * request's URL, for http and https URLs only.
 */
function recordServerCoverageIds(sink: CaptureSink, url: string, value: string): void {
  let origin: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
    origin = parsed.origin;
  } catch {
    return;
  }
  for (const id of value.split(/[\s,]+/)) {
    if (!SERVER_COVERAGE_ID.test(id)) continue;
    let ids = sink.serverCoverage.get(origin);
    if (!ids) {
      ids = new Set();
      sink.serverCoverage.set(origin, ids);
    }
    ids.add(id);
  }
}

/**
 * A request's duration in ms: to the response end when there is one, else, for
 * a request that failed before answering, to the moment the failure was seen.
 * An unfinished one has no response end: it is timed to its response headers.
 */
function requestDuration(
  timing: { startTime: number; requestStart: number; responseStart: number; responseEnd: number },
  end: RequestEnd,
): number {
  if (end === 'unfinished') {
    return timing.responseStart >= 0 ? Math.max(0, Math.round(timing.responseStart - timing.requestStart)) : 0;
  }
  if (timing.responseEnd > 0) return Math.round(timing.responseEnd - timing.requestStart);
  if (end === 'failed' && timing.startTime > 0) return Math.max(0, Math.round(Date.now() - timing.startTime));
  return 0;
}

/**
 * The ARIA snapshot of the page's body Playwright took as the test's last
 * failed `expect` found no element (`errorContext` of its error, Playwright 1.60
 * and later), or null.
 */
function expectFailureAria(testInfo: Pick<TestInfo, 'errors'>): string | null {
  const errors = testInfo.errors ?? [];
  for (let i = errors.length - 1; i >= 0; i--) {
    const aria = (errors[i] as { errorContext?: unknown }).errorContext;
    if (typeof aria === 'string' && aria.trim()) return aria;
  }
  return null;
}

/**
 * Drain in-flight capture work and attach the collected `piwi-*` data to the
 * test, sourced from the sink so it works regardless of how the test's pages
 * were made.
 */
async function flushSink(sink: CaptureSink, testInfo: TestInfo): Promise<void> {
  // Record the requests still open, then wait for all in-flight request
  // handlers before snapshotting networkRequests: the last request (often the
  // one that failed the test) races with teardown and its serverLogs would
  // otherwise be lost.
  recordOpenRequests(sink);
  await Promise.allSettled(sink.pendingHandlers);

  // ── Attach locator snapshots ──────────────────────────────────────────
  // Cap the drain so a stuck capture (e.g. a navigation in flight) can never
  // hang teardown past the test timeout; per-action evaluate/ariaSnapshot are
  // already bounded, this is a backstop.
  let drainDeadline: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(sink.capturePromises),
    new Promise((resolve) => {
      drainDeadline = setTimeout(resolve, 2000);
    }),
  ]);
  clearTimeout(drainDeadline);

  const page = sink.lastActivePage;
  const pageReadable = page !== null && !isPageClosed(page);

  // A page the test left open (e.g. a raw browser.newPage) never passes
  // through the close wrappers — hold its failure and offer the picker here
  // instead, before the snapshots are attached (a confirmed pick is folded
  // into them).
  if (pageReadable) {
    await holdFailure(sink);
    await maybeOpenPicker(sink);
  }
  // A page read live, unless its failure was held: its evidence is what it was as the hold began.
  const live = pageReadable && sink.frozenAt === null;

  await attachBrowserEnvironment(testInfo);

  // The stops the pause bar showed, each title with the values the attempt knows now hidden.
  if (sink.stops.length > 0) {
    await testInfo.attach(ATTACHMENT_NAMES.pauses, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(sink.stops.map((stop) => ({ ...stop, title: shownTitle(stop.title) })))),
    });
  }

  // Whether the page's context finds only visible elements (Playwright 1.66+): the reporter reads the test's calls
  // without the `visible()` Playwright adds to their locators. Written whenever it does, and whenever it differs from
  // the project's `use`.
  const onlyVisible = page ? findsOnlyVisible(page) : null;
  if (onlyVisible !== null && (onlyVisible || onlyVisible !== projectFindsOnlyVisible(testInfo.project?.use))) {
    await testInfo.attach(ATTACHMENT_NAMES.contextOptions, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ locateOnlyVisible: onlyVisible })),
    });
  }

  if (sink.capturedLocators.length > 0) {
    await testInfo.attach(ATTACHMENT_NAMES.locators, {
      contentType: 'application/json',
      // Repeated call sites (loops) keep only their latest capture — the
      // server stores one row per location anyway, so shipping every
      // iteration is pure payload bloat.
      body: Buffer.from(JSON.stringify(dedupeSnapshotsByLocation(sink.capturedLocators))),
    });
  }

  // The source files the test executed, whatever the outcome.
  await stopSinkCodeReach(sink);
  if (sink.codeReach.files.size > 0) {
    await testInfo.attach(ATTACHMENT_NAMES.codeReach, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(finalizeCodeReach(sink.codeReach.files.keys()))),
    });
    // With `coverage.browser: 'functions'`, the line ranges of the functions that ran in each file; with `'lines'`,
    // the lines that ran in each too.
    const functions = browserFunctionsInWorker()
      ? browserFunctionCoverage(sink.codeReach.files, browserLinesInWorker() ? sink.codeReach.lines : undefined)
      : null;
    if (functions) {
      await testInfo.attach(ATTACHMENT_NAMES.browserCoverage, {
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify(functions)),
      });
    }
  }
  // Every function the browser files declare, run or not, the first time this worker finds it: the run's function
  // ratio counts them.
  const known = browserFunctionsInWorker() ? newKnownFunctions(sink.codeReach.known, KNOWN_FUNCTIONS_SENT) : [];
  for (const part of known) {
    await testInfo.attach(ATTACHMENT_NAMES.browserFunctions, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(part)),
    });
  }
  // With `coverage.browser: 'lines'`, the executable lines of the browser files and the lines that ran in them, every
  // file the scripts resolve to, whether a function of it ran or not, the first time this worker finds them: the
  // run's line ratio counts them.
  const fileLines = browserLinesInWorker()
    ? newBrowserLines(sink.codeReach.executable, sink.codeReach.lines, EXECUTABLE_LINES_SENT, RAN_LINES_SENT)
    : [];
  for (const part of fileLines) {
    await testInfo.attach(ATTACHMENT_NAMES.browserLines, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(part)),
    });
  }
  // With `coverage.css: 'rules'`, the style sheet files whose rules matched, each rule as a function's line range,
  // and every rule of those sheets the first time this worker finds it.
  if (cssCoverageInWorker()) {
    const rules = sink.codeReach.cssFiles.size > 0 ? browserFunctionCoverage(sink.codeReach.cssFiles) : null;
    if (rules) {
      await testInfo.attach(ATTACHMENT_NAMES.cssCoverage, {
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify(rules)),
      });
    }
    for (const part of newKnownFunctions(sink.codeReach.cssKnown, KNOWN_CSS_RULES_SENT)) {
      await testInfo.attach(ATTACHMENT_NAMES.cssRules, {
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify(part)),
      });
    }
  }

  // The server coverage request ids, per origin, for the reporter to collect.
  if (sink.serverCoverage.size > 0) {
    const requests: Record<string, string[]> = {};
    for (const [origin, ids] of sink.serverCoverage) requests[origin] = [...ids];
    await testInfo.attach(ATTACHMENT_NAMES.serverCoverageRequests, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(requests)),
    });
  }

  // The page each locator call ran on, whatever the outcome: a failed run's
  // calls were still made on those pages.
  if (sink.locatorPages.size > 0) {
    await testInfo.attach(ATTACHMENT_NAMES.locatorPages, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(sink.locatorPages.list())),
    });
  }

  if (testInfo.status !== 'passed' && testInfo.status !== 'skipped') {
    try {
      // Prefer a live read; fall back to the snapshot the close wrappers
      // stashed — the standard test page is already closed when this auto
      // fixture tears down — and, with neither, to the one Playwright took as
      // a failed `expect` found nothing. The JSON tree goes only with a read
      // of the fixtures' own.
      const own = (live ? await readRootAria(page) : null) ?? sink.stashedAria;
      const snapshot = own ?? expectFailureAria(testInfo);
      if (snapshot) {
        await testInfo.attach(ATTACHMENT_NAMES.ariaSnapshot, {
          contentType: ARIA_SNAPSHOT_CONTENT_TYPE,
          body: snapshot,
        });

        const snapshotJson = own ? ((live ? await readRootAriaJson(page) : null) ?? sink.stashedAriaJson) : null;
        if (snapshotJson) {
          await testInfo.attach(ATTACHMENT_NAMES.ariaSnapshotJson, {
            contentType: 'application/json',
            body: snapshotJson,
          });
        }

        // Suggest a fresh locator for the failed action from the current page.
        // When the element was renamed/moved, the pre-captured alternatives
        // describe the old element, so this points at where it went now — as a
        // Playwright annotation (shown in the report + trace) and an attachment
        // (shown in the trace viewer). It does NOT change the locator.
        const failed = sink.failedLocators[sink.failedLocators.length - 1];
        const suggestion = failed ? suggestLocatorsFromAria(failed, snapshot) : null;
        if (suggestion) {
          testInfo.annotations.push({
            type: LOCATOR_SUGGESTION_ANNOTATION,
            description: `${suggestion.failing} matched nothing on the failing page — the element may have been renamed or moved. Suggested: ${suggestion.suggestions.join('  |  ')}`,
          });
          await testInfo.attach(ATTACHMENT_NAMES.locatorSuggestion, {
            contentType: 'application/json',
            body: Buffer.from(JSON.stringify(suggestion)),
          });
        }
      }
    } catch {
      /* ignore */
    }
  }

  // The page the test failed on, as a screenshot. Playwright's own failure
  // screenshots cover every page still open and every context the test closed,
  // none of them marked as the page the test failed on; this one is.
  if (testInfo.status !== 'passed' && testInfo.status !== 'skipped' && sink.failureScreenshot) {
    const option = sink.failureScreenshot;
    const shot =
      (live ? await internalCall(page, () => readFailureScreenshot(page, option)) : null) ?? sink.stashedScreenshot;
    if (shot) {
      try {
        await testInfo.attach(FAILURE_SCREENSHOT_ATTACHMENT, { contentType: 'image/png', body: shot });
      } catch {
        /* ignore */
      }
    }
  }

  // Sample the ARIA snapshot at the end of a passing test, but only for the
  // tests the server flagged as due a fresh green sample this run. The same
  // attachment carries it as a failure snapshot, so ingest and the diff read it
  // the same way. Rate-limited server-side; a null sample set never samples.
  if (
    testInfo.status === 'passed' &&
    process.env.PIWI_SAMPLE_ARIA_ON_PASS !== 'false' &&
    isDueForAriaSample(testInfo)
  ) {
    try {
      const snapshot = (live ? await readRootAria(page) : null) ?? sink.stashedAria;
      if (snapshot) {
        await testInfo.attach(ATTACHMENT_NAMES.ariaSnapshot, {
          contentType: ARIA_SNAPSHOT_CONTENT_TYPE,
          body: snapshot,
        });
        const snapshotJson = (live ? await readRootAriaJson(page) : null) ?? sink.stashedAriaJson;
        if (snapshotJson) {
          await testInfo.attach(ATTACHMENT_NAMES.ariaSnapshotJson, {
            contentType: 'application/json',
            body: snapshotJson,
          });
        }
      }
    } catch {
      /* ignore */
    }
  }

  // A confirmed picker choice — attach it and surface it in the report. The
  // snapshot write-back already happened at pick time (applyPickToSnapshots).
  if (sink.userPick) {
    const pick = sink.userPick;
    testInfo.annotations.push({
      type: USER_PICK_ANNOTATION,
      description: pick.failing
        ? `Replacement locator picked on the failing page for ${pick.failing.rendered}` +
          `${pick.failing.location ? ` at ${pick.failing.location}` : ''}: ${pick.picked.locator}`
        : `Locator picked while inspecting the failing page: ${pick.picked.locator}`,
    });
    try {
      await testInfo.attach(ATTACHMENT_NAMES.userPick, {
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify(pick)),
      });
    } catch {
      /* ignore */
    }
  } else if (!sink.pickOffered) {
    // The overlay never ran on this failure. If a failure-time tool was
    // *enabled* but the gate refused for an environmental reason (headless /
    // CI), say so — a silent no-op after opting in is baffling. The picker's
    // gate wins the message when both flags are enabled.
    const reason =
      environmentalSkipReason(inspectionGateFromTestInfo(testInfo, process.env.PIWI_PICK_LOCATOR_ON_FAIL)) ??
      environmentalSkipReason(inspectionGateFromTestInfo(testInfo));
    if (reason) console.log(`[piwi] failure-time locator tools enabled but skipped: ${reason}`);
  }

  if (sink.consoleEntries.length > 0) {
    await testInfo.attach(ATTACHMENT_NAMES.console, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(sink.consoleEntries)),
    });
  }

  if (sink.dialogs.length > 0) {
    await testInfo.attach(ATTACHMENT_NAMES.dialogs, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(sink.dialogs)),
    });
  }

  if (sink.networkRequests.length > 0) {
    await testInfo.attach(ATTACHMENT_NAMES.network, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(sink.networkRequests)),
    });
  }

  // Live read when the page still exists (e.g. a browser.newPage the test left
  // open); otherwise the vitals the close wrappers stashed before the page went.
  const webVitals = (live ? await internalCall(page, () => readWebVitals(page)) : null) ?? sink.stashedWebVitals;
  if (webVitals) {
    await testInfo.attach(ATTACHMENT_NAMES.webVitals, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(webVitals)),
    });
  }

  // Page state at test end (pass AND fail — the pass side is the diff baseline).
  if (process.env.PIWI_CAPTURE_PAGE_STATE !== 'false') {
    const pageState = (live ? await internalCall(page, () => readPageState(page)) : null) ?? sink.stashedPageState;
    if (pageState) {
      await testInfo.attach(ATTACHMENT_NAMES.pageState, {
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify(pageState)),
      });
    }
  }

  // Page inventory (controls and links) on passing runs only. Every window the
  // test recorded is attached in settle order, each with its settle time, so the
  // dashboard can attribute a request to the page current when it started — a
  // revisited page keeps its own window rather than being deduped away. The
  // still-open end page is recorded once more so a no-navigation test (and the
  // final page state) is captured; its controls/links are read at most once per
  // page key per worker.
  if (testInfo.status === 'passed' && process.env.PIWI_CAPTURE_PAGE_INVENTORY === 'true') {
    if (live) await recordPageWindow(sink, page);
    const windows = sink.pageInventories.slice(0, MAX_PAGE_INVENTORY_WINDOWS).map((inv) => capPageInventory(inv));
    if (windows.length > 0) {
      await testInfo.attach(ATTACHMENT_NAMES.pageInventory, {
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify(windows)),
      });
    }
  }
}

/**
 * The fixtures `piwiFixtures` / `extendPiwiFixtures` contribute. `piwiCapture`
 * is an auto, test-scoped teardown hook that attaches the collected `piwi-*`
 * data. Its name is **reserved** — a user fixture of the same name replaces the
 * capture teardown and silently disables all capture. `piwi` holds Piwi's own
 * calls for the test ({@link PiwiTools}: `piwi.waitForPerson`), set up only
 * for a test that asks for it. Exported so `piwiFixtures` and the extended
 * `test` carry them in their types (and a collision surfaces to the type
 * checker).
 */
export interface PiwiFixtures {
  piwiCapture: void;
  piwi: PiwiTools;
}

/** A pause the editor asked between tests: the next test stops at its first call. */
let pauseNextTest = false;

/** What the editor asks on the run connection, applied to the running test's stops. */
const runControl: RunControl = {
  pause() {
    const sink = currentSink;
    if (!sink) {
      pauseNextTest = true;
      return;
    }
    if (!sink.pause) {
      const why = sink.testInfo
        ? pauseSkipReason({ ...pauseGateFromTestInfo(sink.testInfo, sink.headless), channel: true })
        : null;
      tellHub({ type: 'notice', message: `This test does not stop${why ? `: ${why}` : ''}.` });
      return;
    }
    sink.pause.pause = true;
    void armStops(OPEN_CONTEXTS);
    watchWaiting(sink);
  },
  giveUp(testId) {
    const sink = currentSink;
    const waiting = sink?.testInfo ? callInProgress(sink.testInfo) : null;
    if (!sink?.testInfo || sink.testInfo.testId !== testId || sink.functionEnded || sink.ended) {
      // As the editor shows it: no test waits for the Pause any more.
      if (sink?.pause) sink.pause.pause = false;
      pauseNextTest = false;
      tellHub({
        type: 'notice',
        message: 'The test left the call it waited in before it could be ended: it goes on, and the Pause is dropped.',
      });
      return;
    }
    const line = waiting ? `${runFile(waiting.place.file)}:${waiting.place.line}` : null;
    const endable =
      !!line && [...sink.locatorCalls.values()].some((c) => c.endable && callSiteLine(c.location) === line);
    sink.ended = true;
    // Ended in place of the stop the Pause waited for: the next test does not stop for it.
    if (sink.pause) sink.pause.pause = false;
    skipAtFunctionEnd(sink);
    sink.end.abort(new Error(ENDED_AT_STOP_REASON));
    const title = waiting?.title ? shownTitle(waiting.title) : 'its call';
    const said = endable
      ? `Ended the test while it waited in ${title}: the call is given up, and the test is skipped.`
      : `Ended the test while it waited in ${title}: the test is skipped as the call returns.`;
    console.log(`[piwi] ${said}`);
    tellHub({ type: 'notice', message: said });
  },
  breakpoints(places) {
    const set = replacePauseSet(places);
    const state = currentSink?.pause;
    if (!state) return;
    state.set = set;
    void armStops(OPEN_CONTEXTS);
  },
  runTo(place) {
    const state = currentSink?.pause;
    if (!state) return;
    state.runTo = placeLine(place);
    void armStops(OPEN_CONTEXTS);
  },
};

/**
 * Why a CI test whose page was followed through Playwright's call stream takes no Pause: its debugger would stop a call
 * after the call waited for its element (`followsCallStream`).
 */
const FOLLOWED_BEFORE_PAUSE =
  "This test's page was followed before the project let its controllers pause, so a pause would stop past its call's wait: the worker's next test can pause.";

/**
 * A controller's Pause of a CI test on the instance's live view: the running test stops at its next call, through the
 * pause a local run's Pause takes (`PauseState`'s `pause`, the contexts armed), and the stop waits for its controllers
 * (`showStop`). Dropped before a call took it, the test goes on unstopped. A test whose function ended, or that ends,
 * takes none.
 */
onLiveViewPause({
  pause() {
    const sink = currentSink;
    if (!sink?.testInfo || sink.ended || sink.ending) return PAUSE_DROPPED.noTest;
    if (sink.functionEnded) return PAUSE_DROPPED.functionEnded;
    if ([...OPEN_CONTEXTS].some((context) => followsCallStream(context))) return FOLLOWED_BEFORE_PAUSE;
    sink.pause ??= pauseState(NO_BREAKPOINTS);
    sink.livePause = true;
    sink.pause.pause = true;
    void armStops(OPEN_CONTEXTS);
    return null;
  },
  drop() {
    const sink = currentSink;
    if (sink?.livePause && sink.pause) sink.pause.pause = false;
  },
});

/** How often the call a Pause waits for is read again, while it waits. */
const WAITING_WATCH_MS = 250;

/**
 * Asked to pause, tell the hub the call the test waits in before it can stop (`waiting`), and again each time that
 * call changes, while the Pause waits and the test's function runs: its title, its place, how long it has run (a
 * locator call's, which the fixtures know; null for another), and whether End the test gives it up (a locator call on
 * its line that carries the end signal). A null title once it waits in none.
 */
function watchWaiting(sink: CaptureSink): void {
  if (sink.waitingWatch) return;
  let said = '';
  const look = (): void => {
    const waits = currentSink === sink && !!sink.pause?.pause && !sink.functionEnded && !sink.ended;
    const call = waits && sink.testInfo ? callInProgress(sink.testInfo) : null;
    const file = call?.title ? runFile(call.place.file) : '';
    const key = call?.title ? `${call.title}\n${file}:${call.place.line}` : '';
    if (key !== said) {
      said = key;
      if (!call?.title) tellHub({ type: 'waiting', title: null, place: null, ms: null, endable: false });
      else {
        const line = `${file}:${call.place.line}`;
        const locatorCall = [...sink.locatorCalls.values()].find((c) => callSiteLine(c.location) === line);
        tellHub({
          type: 'waiting',
          title: shownTitle(call.title, { max: MAX_WAITING_TITLE }),
          place: { file, line: call.place.line, ...(call.place.column > 0 ? { column: call.place.column } : {}) },
          ms: locatorCall ? Math.max(0, Date.now() - locatorCall.startedAt) : null,
          endable: !!locatorCall?.endable,
        });
      }
    }
    if (!waits && sink.waitingWatch) {
      clearInterval(sink.waitingWatch);
      sink.waitingWatch = null;
    }
  };
  sink.waitingWatch = setInterval(look, WAITING_WATCH_MS);
  sink.waitingWatch.unref?.();
  look();
}

/** A file of the run as the run channel names it: relative to the working directory, with forward slashes. */
/** A stop's file as the instance names test files: relative to the config's folder, none on another drive. */
function stopFile(file: string, base: string): string | null {
  const relative = relativeTestPath(file, base);
  return relative && !path.isAbsolute(relative) ? relative : null;
}

function runFile(file: string): string {
  return path.relative(process.cwd(), file).split(path.sep).join('/') || file;
}

/** The run channel's word that a test begins, with why it never stops (null when it can). */
function testBegin(testInfo: TestInfo, cannotPause: string | null): RunToHub {
  const title = testInfo.titlePath.slice(1);
  return {
    type: 'test-begin',
    testId: testInfo.testId,
    title: title.length ? title : [testInfo.title],
    file: runFile(testInfo.file),
    line: Math.max(1, testInfo.line),
    project: testInfo.project.name,
    retry: testInfo.retry,
    cannotPause,
  };
}

/** The run channel's word that a test ended, with how long it stood stopped and the status it was expected to end with. */
function testEnd(sink: CaptureSink, testInfo: TestInfo): RunToHub {
  return {
    type: 'test-end',
    testId: testInfo.testId,
    status: testInfo.status ?? 'passed',
    pausedMs: sink.stops.reduce((sum, stop) => sum + stop.duration, 0) + sink.personMs,
    expectedStatus: testInfo.expectedStatus,
  };
}

/**
 * The worker fixture `piwiFixtures` / `extendPiwiFixtures` contribute:
 * `piwiResources`, an auto, worker-scoped fixture that keeps the worker's
 * resource ledger (the browsers, contexts, pages and API request contexts its
 * tests open) from before the first hook to the worker's shutdown, records
 * the calls tests make through the API request contexts `playwright.request`
 * creates, the `request` fixture's among them, and holds the worker's run
 * connection to the editor that started the run. Its name is **reserved** like
 * `piwiCapture`'s: a fixture of your own with that name replaces it and turns
 * the ledger, those calls' capture and the run connection off.
 */
export interface PiwiWorkerFixtures {
  piwiResources: void;
}

/**
 * Playwright fixtures that collect network requests, console entries,
 * web vitals, ARIA snapshots, and locator interaction data during a test.
 *
 * Capture is wired at the `browser` level, so it works whether a test uses the
 * standard `page` fixture or builds its own pages from `browser` /
 * `browser.newContext()`. The calls a test makes through an API request
 * context (the `request` fixture, `playwright.request.newContext()`,
 * `page.request`) are recorded with its network requests. Collected data is
 * attached as `piwi-*` test-info attachments which the Piwi reporter
 * parses on `onTestEnd`.
 */
export const piwiFixtures: Fixtures<
  PiwiFixtures,
  PiwiWorkerFixtures,
  PlaywrightTestArgs & PlaywrightTestOptions,
  PlaywrightWorkerArgs & PlaywrightWorkerOptions
> = {
  // Auto, worker-scoped: the worker's resource ledger, and the API request
  // contexts its tests create, handed out behind the call proxy. Set up before
  // any hook (worker fixtures come first), so a `beforeAll` context is in the
  // ledger and records the calls the tests make through it, and torn down after
  // the browser closed, so its census sees what only the worker's shutdown
  // closed. Depends on `playwright` alone, which launches nothing. The worker's
  // connection to the instance's live view (`PIWI_LIVE_VIEW`) and its run
  // connection to the editor (`PIWI_RUN_CHANNEL`), which says how the first
  // stands and shares it, open here, before the first test, and close as the
  // worker ends.
  piwiResources: [
    async ({ playwright }: PlaywrightWorkerArgs, use: UseFn<void>, workerInfo: WorkerInfo) => {
      // A browser launched in the first `beforeAll` goes through the ledger's
      // wrapper: box it before any hook runs so the step names the spec's line.
      boxCaptureFrames();
      startResourceLedger(playwright, workerInfo.workerIndex);
      observeApiRequests(playwright, apiCallRecorder);
      openLiveView(workerInfo);
      // The selector of the locator call running, for the live view's call log.
      if (liveViewOpen()) trackCalls(playwright);
      const channel = await openRunChannel(workerInfo, runControl);
      if (channel) {
        watchCalls(playwright);
        trackCalls(playwright);
      }
      // The page each call of a test lands on, which the lane shows for a test without the `page` fixture.
      const unhearCallPages =
        liveViewOpen() || channel ? onTestCallPage((page) => laneCalled(page as Page)) : () => undefined;
      try {
        await use();
      } finally {
        unhearCallPages();
        closeLiveView();
        closeRunChannel();
        stopResourceLedger();
      }
    },
    { scope: 'worker', auto: true },
  ],

  // Worker-scoped: patch the shared browser so every page/context created from
  // it — including by user fixtures that take `browser` directly — is captured.
  // A Chromium the worker connects to on this machine has its CPU told to the run's hub (`followBrowserCost`).
  browser: [
    async (
      { browser, browserName, connectOptions }: PlaywrightWorkerArgs & PlaywrightWorkerOptions,
      use: UseFn<Browser>,
    ) => {
      patchBrowser(browser);
      const stopCost = followBrowserCost(browser, browserName, connectOptions);
      try {
        await use(browser);
      } finally {
        stopCost();
      }
    },
    { scope: 'worker' },
  ],

  // Safety net for the standard `page` fixture, in case its page is created
  // through an internal path the browser patch doesn't see. Idempotent, so it
  // never double-wraps a page the browser patch already instrumented.
  page: async (
    { page, timezoneId, locale, colorScheme }: PlaywrightTestArgs & PlaywrightTestOptions,
    use: UseFn<Page>,
    testInfo: TestInfo,
  ) => {
    if (testInfo) {
      if (PAGE_FIXTURE_TESTS.has(testInfo)) {
        await use(page);
        return;
      }
      PAGE_FIXTURE_TESTS.add(testInfo);
    }
    instrumentPage(page);
    // The page is still blank: what the browser reports of itself, once per worker and project, from a test that
    // runs with the project's own options.
    if (currentSink?.flake?.role !== 'target') {
      await readBrowserEnvironment(page, testInfo, { timezoneId, locale, colorScheme });
    }
    await armStops([pageContext(page)]);
    await awaitFlakeConditions();
    await maybeStartCodeReach(page);
    // The page the lane shows, and so the run page's live view, while someone watches this worker.
    lanePage(page);
    await use(page);
    // The test function and its hooks are done, every fixture built on the page torn down: a failure holds its page
    // now, before the page's context closes.
    const sink = currentSink;
    if (!sink) return;
    await holdFailure(sink, page);
    // A context Playwright hands to the next test ends its code reach here, before the `context` fixture keeps it and
    // this page: still recording, the page would stop that test's reset to `about:blank` at its `beforeunload`
    // breakpoint, with no session left to resume it. A context that closes ends it as it closes, after every fixture
    // on it.
    const context = pageContext(page);
    if (context && isReusedContext(context)) await stopSinkCodeReach(sink, { page, context });
  },

  // Test-scoped, for a test that asks for it: Piwi's own calls (`waitForPerson`), whose wait counts as time the test
  // stood stopped and gives up as Piwi ends the test or as the test ends.
  // oxlint-disable-next-line no-empty-pattern
  piwi: async ({}, use: UseFn<PiwiTools>, testInfo: TestInfo) => {
    const { tools, end } = piwiTools(testInfo, () => {
      const sink = currentSink?.testInfo === testInfo ? currentSink : null;
      return {
        waited: (ms) => {
          if (sink) sink.personMs += ms;
        },
        signal: sink?.end.signal ?? null,
      };
    });
    try {
      await use(tools);
    } finally {
      await end();
    }
  },

  // Auto, test-scoped: open a capture sink for the running test and flush it
  // (attach the collected data) at teardown. Runs for every test without being
  // requested, so suites that never destructure `page` are still captured.
  piwiCapture: [
    async (
      { screenshot, baseURL, headless }: PlaywrightWorkerOptions & PlaywrightTestOptions,
      use: UseFn<void>,
      testInfo: TestInfo,
    ) => {
      boxCaptureFrames();
      const conflict = labModeConflict();
      if (conflict) throw new Error(conflict);
      const sink = createSink();
      sink.testInfo = testInfo;
      sink.baseURL = baseURL ?? null;
      sink.headless = headless;
      if (keepsFailureScreenshots(screenshot, testInfo.retry)) sink.failureScreenshot = screenshot;
      const pauseSet = currentPauseSet();
      const channel = runChannelOpen();
      const cannotPause = pauseSkipReason({ ...pauseGateFromTestInfo(testInfo, headless), channel });
      if (pauseSet.size || channel) {
        if (!cannotPause) sink.pause = pauseState(pauseSet, pauseNextTest);
        else if (pauseSet.size) logPauseSkipOnce(cannotPause);
      }
      pauseNextTest = false;
      // A CI run's live view may pause the test from its instance (`onLiveViewPause`).
      if (sink.pause || canRecordFromHere() || liveViewOpen()) endStopsWithTestFunction(testInfo, sink);
      if (channel) tellHub(testBegin(testInfo, cannotPause));
      // While the run connection is open, the test's fetch and XHR answers are kept for Mock a request.
      if (channel && sink.pause) startKeeping();
      if (isFlakeMode()) {
        const plan = loadFlakePlan();
        const role = flakeRoleForTest(plan, {
          file: testInfo.file,
          base: configDirFromConfig(testInfo.config),
          title: testInfo.title,
          titlePath: testInfo.titlePath,
          project: testInfo.project.name,
        });
        if (role) {
          const use = testInfo.project.use as { browserName?: string; defaultBrowserType?: string } | undefined;
          const browserName = use?.browserName ?? use?.defaultBrowserType ?? null;
          sink.flake = { plan, role, startedAt: Date.now(), browserName, conditions: null };
        }
      }
      if (isProbeMode())
        sink.probeItem = probeItemForTest({
          title: testInfo.title,
          file: testInfo.file,
          titlePath: testInfo.titlePath,
          base: configDirFromConfig(testInfo.config),
        });
      activeResourceLedger()?.testStarted(testInfo);
      currentSink = sink;
      laneTestBegan(testInfo.testId);
      layersTestBegan({
        id: testInfo.testId,
        began: Date.now(),
        titleOf: (id) => stepTitleOf(testInfo, id),
        fixtureCall: (id) => fixtureStep(testInfo, id),
        trace: attemptTrace(testInfo),
        traced: () => runnerTraces(testInfo),
        snapshots: () => runnerTraceSnapshots(testInfo),
      });
      liveViewTestBegan(testInfo.title, () => runningCall(testInfo), mayPause(pauseGateFromTestInfo(testInfo)));
      const showRunChannel = hideRunChannel();
      try {
        // The contexts a hook or an earlier test opened stop at this test's breakpoints too.
        await armStops(OPEN_CONTEXTS);
        await startCodeReachOnOpenPages();
        await use();
      } finally {
        // A stop still shown ends, and the calls it let go settle, a while at most, while their effects are this
        // test's.
        sink.ending = true;
        await endShownStops(sink, 'ended');
        await awaitReleasedCalls(sink);
        // A CI test that failed on a page of its own (`browser.newPage()`, a `beforeAll` page) is held here, while its
        // live view still shows it: the `page` fixture's teardown holds the others.
        if (liveViewMayHold() && sink.lastActivePage && !isPageClosed(sink.lastActivePage)) await holdFailure(sink);
        await liveViewTestEnded(liveOutcomeStatus(testInfo));
        showRunChannel();
        currentSink = null;
        // A pause the editor asked that no call of this test took stops the next test's first call; a controller's
        // Pause of a CI test is that test's alone.
        if (sink.pause?.pause && !sink.livePause) pauseNextTest = true;
        // Record the probe outcome before flushing the rest of the capture: a
        // failure noticed the fault, a pass did not, and an applied fault whose
        // test was skipped or interrupted, or a fault that never applied, says
        // neither (`outcomeFromStatus`).
        if (sink.probeItem) {
          const applied = sink.probeInterception?.applied() ?? false;
          const level = sink.probeItem.level ?? 'client';
          // `handled` classifies an applied server fault for the resilience
          // findings, from the page errors after it applied, the console errors
          // and dialogs this test collected, the blank page and the backend error
          // the probe response's trace carried. Client faults never reach the
          // server and a fault not applied did nothing, so both record `n/a`.
          const handled =
            level === 'server' && applied
              ? classifyProbeHandled({
                  consoleErrors: probeConsoleErrors(sink.consoleEntries),
                  dialogs: sink.dialogs.length,
                  backendError: sink.probeInterception?.serverError() ?? false,
                  faultIsTheError: faultIsTheError(sink.probeItem.fault),
                  pageErrors: sink.probePageErrors,
                  blankPage: sink.probeBlankPage,
                })
              : 'n/a';
          recordProbeOutcome({
            testCaseId: sink.probeItem.testCaseId,
            routeKey: sink.probeItem.routeKey,
            fault: sink.probeItem.fault,
            applied,
            outcome: outcomeFromStatus(testInfo.status, applied),
            level,
            dependency: sink.probeItem.dependency ?? null,
            handled,
          });
        }
        if (sink.flake) await recordFlakeAttempt(sink.flake, testInfo);
        if (closeAttemptAssist(testInfo.testId)) {
          testInfo.annotations.push({ type: ASSISTED_ANNOTATION, description: ASSISTED_DESCRIPTION });
        }
        try {
          await flushSink(sink, testInfo);
        } finally {
          stopKeeping();
          // The lane shows the test until it ended for the editor, a failure it held while flushing included.
          await laneTestEnded();
          layersTestEnded();
          forgetWaitingRequests();
          if (runChannelOpen()) tellHub(testEnd(sink, testInfo));
        }
        // Last: the test-scoped fixtures have torn down, so what is still open
        // now outlived the test. Throws under `PIWI_LEAK_CHECK=fail`.
        await recordResourceCensus(testInfo);
      }
    },
    { auto: true },
  ],
};

/**
 * Append the flake results line for a finished attempt. Its span runs from the
 * capture fixture's setup to its teardown, which wraps the test body and its
 * test-scoped fixtures.
 */
async function recordFlakeAttempt(flake: NonNullable<CaptureSink['flake']>, testInfo: TestInfo): Promise<void> {
  const installed = flake.conditions ? await flake.conditions : null;
  recordFlakeResult(
    flakeResultLine(flake.plan, {
      role: flake.role,
      file: testInfo.file,
      base: configDirFromConfig(testInfo.config),
      title: testInfo.title,
      project: testInfo.project.name || null,
      browserName: flake.browserName,
      status: testInfo.status ?? 'passed',
      errorText: joinErrorMessages(testInfo.errors),
      startedAt: flake.startedAt,
      duration: Date.now() - flake.startedAt,
      workerIndex: testInfo.workerIndex,
      parallelIndex: testInfo.parallelIndex,
      repeatEachIndex: testInfo.repeatEachIndex,
      retry: testInfo.retry,
      conditions: installed ? installed.reports() : unappliedReports(flake.plan),
    }),
  );
}

/** Playwright's own record of a `test` (internal): the fixtures each test it declares, and each `extend` of it, takes. */
interface TestTypeRecord {
  fixtures: unknown[];
  test: unknown;
}

/** The record Playwright keeps of `test` under its own symbol (internal), feature-checked; null where none reads so. */
export function testTypeRecord(test: unknown): TestTypeRecord | null {
  if (typeof test !== 'function') return null;
  for (const symbol of Object.getOwnPropertySymbols(test)) {
    const value = (test as unknown as Record<symbol, unknown>)[symbol];
    if (!value || typeof value !== 'object') continue;
    const record = value as Partial<TestTypeRecord>;
    if (Array.isArray(record.fixtures) && record.test === test) return record as TestTypeRecord;
  }
  return null;
}

/**
 * The capture fixtures as the one entry `givePiwiFixtures` adds to a record's fixtures: the same entry in every record,
 * its fixtures a copy of `piwiFixtures`, so `mergeTests`, which leaves out an entry whose fixtures object the merged
 * test holds already, never takes it for a `test.extend(piwiFixtures)` of the user's.
 */
const GIVEN_FIXTURES = { fixtures: { ...piwiFixtures }, location: { file: __filename, line: 1, column: 1 } };

/**
 * Put the given entry last in `record`'s fixtures where they hold every entry of `test`'s own (`baseEntries`), and
 * take it out of them elsewhere: the record's other entries stay as the main process holds them.
 */
function holdGivenFixtures(record: TestTypeRecord, baseEntries: readonly unknown[]): void {
  const fixtures = record.fixtures;
  for (let at = fixtures.indexOf(GIVEN_FIXTURES); at !== -1; at = fixtures.indexOf(GIVEN_FIXTURES)) {
    fixtures.splice(at, 1);
  }
  if (baseEntries.every((entry) => fixtures.includes(entry))) fixtures.push(GIVEN_FIXTURES);
}

/**
 * Give the tests made from `test` the capture fixtures, through Playwright's records of them (`testTypeRecord`): the
 * prototype's `_currentSuite`, which each `test()`, hook, `describe` and `use` calls as it declares, puts one entry last
 * in the fixtures of the record declaring (`holdGivenFixtures`), whichever way its spec imports `test` and whenever
 * the record was made, a file the config imports included. A record made from `test` declares with the fixtures the
 * main process lists it with, and then this entry, so records that share a worker in Playwright's plan hold the same
 * worker fixtures in the worker too; a record that does not hold all of `test`'s own fixtures (`_baseTest`) is left as
 * it is. Returns whether they are given; false, changing nothing, where the record or `_currentSuite` does not read as
 * Playwright's.
 */
export function givePiwiFixtures(test: unknown): boolean {
  const record = testTypeRecord(test);
  const proto = record ? (Object.getPrototypeOf(record) as Record<string, unknown> | null) : null;
  const currentSuite = proto?._currentSuite;
  if (!record || !proto || typeof currentSuite !== 'function') return false;
  if (!GIVEN_PROTOTYPES.has(proto)) {
    const baseEntries = record.fixtures.filter((entry) => entry !== GIVEN_FIXTURES);
    proto._currentSuite = function (this: TestTypeRecord, ...args: unknown[]) {
      if (Array.isArray(this?.fixtures)) holdGivenFixtures(this, baseEntries);
      return currentSuite.apply(this, args);
    };
    GIVEN_PROTOTYPES.add(proto);
  }
  return true;
}

/**
 * Extend a Playwright `test` object with the Piwi capture fixtures. The
 * returned `test` carries the existing fixtures plus {@link PiwiFixtures}.
 *
 * Use this instead of importing `@playwright/test` directly from this package
 * to avoid the "Requiring @playwright/test second time" error caused by
 * duplicate module resolution.
 *
 * @example
 * ```ts
 * import { test as base } from '@playwright/test';
 * import { extendPiwiFixtures } from '@piwitests/reporter';
 *
 * export const test = extendPiwiFixtures(base);
 * ```
 */
export function extendPiwiFixtures<TestArgs extends FixtureArgs, WorkerArgs extends FixtureArgs>(
  test: TestType<TestArgs, WorkerArgs>,
): TestType<TestArgs & PiwiFixtures, WorkerArgs & PiwiWorkerFixtures> {
  return (
    test as unknown as {
      extend: (f: typeof piwiFixtures) => TestType<TestArgs & PiwiFixtures, WorkerArgs & PiwiWorkerFixtures>;
    }
  ).extend(piwiFixtures);
}

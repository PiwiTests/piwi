/**
 * The run channel: each worker of a test run the editor started keeps one connection, from before its first test to its
 * end, to the local socket the editor service listens on for the record channel's hand-offs
 * (`@piwitests/core/ide-recorder`). The run's environment names it as `PIWI_RUN_CHANNEL`, `<socket path>#<token>` as
 * `PIWI_RECORD_CHANNEL` is (`formatRecordChannel`, `parseRecordChannel`). Its first line, `run-attach`, tells it from a
 * hand-off's `attach`. Over it the worker says which test it runs and where it stopped, and the editor service steers
 * it: pause, step, resume, finish, run to a line, end the test, the breakpoints, an image of the stopped page, and, at
 * a stop the pause bar shows, the bar's own **Pick a locator** and **Record**, the check panel's **Check an
 * element** and a region's ARIA snapshot, started from outside the page; at any stop, the responses the test kept (an
 * interactive run keeps the text bodies of its pages' fetch and XHR answers), one of them to mock, and a locator's
 * matches; and, for a viewer outside the page, the stopped page's live view (`@piwitests/core/run-view`: its frames,
 * the input played on it) and the locator of the element under a point of an image of it; for a viewer of the
 * worker's lane, its running test's page live, through its tests and stops (`view-lane`, a feature beyond `takes`),
 * and the layers of that view its viewers ask beside the images (`layers`, `lane-layer`: `@piwitests/core/live-layers`);
 * for the hub alone, where its running attempt's trace grows (`trace`), which the hub opens in Playwright's trace
 * viewer and names to no one; and, for an agent (the
 * editor's MCP server), the stopped page's ARIA snapshot in AI mode, an action on one of its elements by its ref, that
 * element's ranked locators, what the run does as it goes (`events`), and its browser bound for Playwright's own tools
 * on request (`bind`). A worker holds a failure for the editor only once the service said it shows and answers one
 * (`holds` in its `run-attach`, answered by `attached`): a service that predates it says nothing, and the failure goes
 * on. A person shares the run on the team instance's run page from the editor's surfaces (`share`, **Share live**):
 * each worker then opens its live view stream there (`@piwitests/core/live-view`), and says how it stands (`live`).
 * Each message is one line of JSON, at most `MAX_HANDOFF_LINE` long (`lineReader`), checked field by field on both
 * sides. A worker the service told it reads them (`bytes`) sends each image of a page as a run record instead
 * (`encodeRunRecord`): the image's bytes behind its message, which the service reads among the lines
 * (`runChannelReader`). A side ignores a message it cannot read.
 */
import {
  isLaneThumbData,
  isLayerTime,
  readLaneLayers,
  readLaneText,
  readLaneThumb,
  readPageEvent,
  type LaneLayer,
  type LaneText,
  type LaneThumb,
  type PageEvent,
} from './live-layers';
import { MAX_HANDOFF_LINE } from './ide-recorder';
import {
  MAX_LIVE_HEADER,
  parseLiveAsk,
  parseLiveAskAnswer,
  readLiveCallLog,
  type LiveAsk,
  type LiveAskAnswer,
  type LiveCallLog,
} from './live-view';
import {
  MAX_VIEW_FRAME,
  isViewFrameData,
  isViewKeyCombo,
  isViewPoint,
  isLanePageId,
  isViewSize,
  readLanePace,
  readLanePages,
  MAX_LANE_PAGES,
  MAX_LANE_PAGE_URL,
  MAX_LANE_PINS,
  readViewInput,
  readViewOverlay,
  type LanePace,
  type LanePage,
  type ViewInput,
  type ViewOverlay,
} from './run-view';

export { MAX_LANE_PAGES, MAX_LANE_PINS, MAX_LANE_PAGE_URL, isLanePageId, readLanePages, type LanePage };

export const RUN_CHANNEL_ENV = 'PIWI_RUN_CHANNEL';

/**
 * The name a run's workers give the hub in `run-attach` (`ref`, letters, digits, `_` and `-`, 64 at most), for a
 * launcher whose `PIWI_ORIGIN_REF` names what the run was launched for rather than the run itself: the desktop app,
 * whose reproduce and bisect runs carry the failure cluster's id there. Without it, `PIWI_ORIGIN_REF` names the run.
 */
export const RUN_REF_ENV = 'PIWI_RUN_REF';

/**
 * How the ref of a run started in a terminal begins (`terminal-<pid>-<time>`): the reporter names it so as it follows
 * the editor whose discovery file names this channel (`@piwitests/core/editor-discovery`).
 */
export const TERMINAL_REF_PREFIX = 'terminal-';

/**
 * How the ref of a run nobody attends ends: no failure of it waits for an answer, and a stop nobody asked for goes on.
 * The desktop app names its Flake Lab, bisect and lab runs so, and the reporter a run started in a terminal whose
 * output goes to a file or a pipe.
 */
export const UNATTENDED_REF_SUFFIX = '-unattended';

/** Whether the run `ref` names is one nobody attends (`UNATTENDED_REF_SUFFIX`). */
export function isUnattendedRef(ref: string): boolean {
  return ref.endsWith(UNATTENDED_REF_SUFFIX);
}

/**
 * How the ref of a run `piwi runs` hands to the desktop app begins (`terminal-runs-<pid>-<time>`, then `UNATTENDED_REF_SUFFIX` for a run nobody attends): a run started in a
 * terminal, whose host opens its Runs window as the run begins.
 */
export const RUNS_WINDOW_REF_PREFIX = `${TERMINAL_REF_PREFIX}runs-`;

/** A ref of `RUNS_WINDOW_REF_PREFIX`: the command's process, the time it asked, and whether nobody attends it. */
const RUNS_WINDOW_REF = new RegExp(`^${RUNS_WINDOW_REF_PREFIX}\\d+-(\\d+)(?:${UNATTENDED_REF_SUFFIX})?$`);

/** When the run of `ref` asked for the Runs window (`RUNS_WINDOW_REF_PREFIX`), in ms since the epoch; null for none. */
export function runsWindowAskedAt(ref: string): number | null {
  const match = RUNS_WINDOW_REF.exec(ref);
  return match ? Number(match[1]) : null;
}

/**
 * The ref of a job the desktop app runs in a throwaway checkout of a commit on an editor's run channel (a reproduction,
 * a bisect step, a Flake Lab): `desktop-<id>-at-<commit>`, the commit's first 7 to 12 hex digits, before the
 * `-unattended` of a job nobody attends. The editor shows its stops as the reproduction's and offers their code to
 * copy, never to write; the desktop app knows the job by its ref without the checkout (`withoutCheckout`).
 */
const CHECKOUT_REF = /^(desktop-\d{1,10})-at-([0-9a-f]{7,12})((?:-unattended)?)$/;

/** The commit of the throwaway checkout a desktop app's job runs in, as its ref names it (`CHECKOUT_REF`); else null. */
export function checkoutCommitOf(ref: string): string | null {
  return CHECKOUT_REF.exec(ref)?.[2] ?? null;
}

/** A job's ref without its checkout (`desktop-<id>[-unattended]`), as the desktop app knows it; any other as it is. */
export function withoutCheckout(ref: string): string {
  const match = CHECKOUT_REF.exec(ref);
  return match ? `${match[1]}${match[3]}` : ref;
}

/**
 * A line of the user's code: its file relative to the run's working directory, with forward slashes (`..` for a file
 * above it), and the 1-based line and column.
 */
export interface Place {
  file: string;
  line: number;
  column?: number;
}

/**
 * Why a test stopped: a breakpoint's line, the first call after Step, a pause asked from outside, the line it was run
 * to, `page.pause()`, or the test failed (`failure`): its page is held before its context closes, at the failing line,
 * and any answer lets the test end as it failed.
 */
export type StopReason = 'breakpoint' | 'step' | 'pause' | 'run-to' | 'page-pause' | 'failure';

/**
 * A stop a worker holds only when the service says it shows and answers it (`attached`): `failure`, a failed test's
 * page held at its failing line.
 */
export type RunHold = 'failure';

/** The stops this version holds when the service says it shows them. */
export const RUN_HOLDS: readonly RunHold[] = ['failure'];

/**
 * An image of a stopped page: a JPEG, base64, and the page's viewport in CSS pixels (`width`, `height`), which a point
 * on the image is mapped to (`x * width / naturalWidth`) for `pick-at`; a reporter that predates them names neither.
 */
export interface PausedImage {
  mime: 'image/jpeg';
  data: string;
  width?: number;
  height?: number;
}

/**
 * What a stop the pause bar shows starts from outside the page, in the test's window: the bar's **Pick a locator**
 * (`pick`) and **Record** (`record`), their results going where the bar's go; the check panel's **Check an
 * element** (`assert`), through the record channel's hand-off in its `check` mode, the editor service writing the
 * check; and a region picked with the bar's picker (`assert-region`), whose ARIA snapshot the worker reads and sends
 * (`region`).
 */
export type RunIntent = 'pick' | 'record' | 'assert' | 'assert-region';

/**
 * What a stopped worker answers with what it holds, at a headless stop too: the responses its test kept (`requests`),
 * one of them with its body (`mock`), and how many elements a locator matches on the stopped page (`locator`).
 */
export type RunQuery = 'requests' | 'mock' | 'locator';

/**
 * What a stopped worker does for a viewer outside the page: start and stop the stopped page's live view (`view`), play
 * a viewer's input on it (`input`), with the click count a button's `down` and `up` carry (`input-clicks`, so a double
 * click is sent as the browser counted it, at once), and find the locator of the element under a point of an image of
 * it (`pick-at`).
 */
export type RunViewTake = 'view' | 'input' | 'input-clicks' | 'pick-at';

/**
 * What a stopped worker does for an agent outside the page: read the stopped page for it (`agent`: the requests
 * `snapshot`, its ARIA snapshot in AI mode, to a depth, with an image of it when asked; `act`, an action on an element
 * of the snapshot by its ref, as trusted input; and `ref-locator`, the locators of such an element ranked, and what it
 * holds); tell a follower what the run does as it goes, each call, navigation, console error and failed request
 * (`events`); and bind its browser for Playwright's own tools (`bind`, `browser.bind`), until the test ends.
 */
export type RunAgentTake = 'agent' | 'events' | 'bind';

/**
 * A control a stopped worker takes beyond Pause, Step, Resume, Finish and Run to a line: End the test (`end`), which
 * skips the rest of the test (`testInfo.skip()`), its stopped call never run where Piwi holds it.
 */
export type RunControlTake = 'end';

/**
 * What a worker does for the team instance: share its run's live view there (`share`), on the run page, for whoever may
 * open the run, opening its live view stream as a person shares the run and closing it as they stop; it says how it
 * stands (`live`) after its `run-attach` and as that changes.
 */
export type RunShareTake = 'share';

/** What a worker's `run-attach` lists in `takes`. */
export type RunTake = RunIntent | RunQuery | RunViewTake | RunAgentTake | RunControlTake | RunShareTake;

/**
 * What a worker does beyond `takes`, which holds 16 entries at most, as its `run-attach` lists it in `features`: show
 * its lane to a viewer outside the page for as long as asked (`view-lane`), the page of its running test, of its stop
 * while it stands at one, through its tests and stops; and, asked to pause while its test waits in a call, say which
 * (`waiting`) and end the test there as asked (`give-up`); bring the test's window to the front at a stop its pause
 * bar shows (`front`, **Show the browser**); send the layers of its lane view a viewer asks beside the images
 * (`layers`: the message `layers`, the request `text`, its `lane-layer` messages); say where its running attempt's
 * trace grows (`trace`: the request `trace`); say where in the user's code each call of its running test begins,
 * as asked (`positions`: the message `positions`, its `position` messages); send each image of a page as a run
 * record once the service says it reads them (`bytes`: the message `bytes`, `encodeRunRecord`); and, while its lane
 * view is on, list the pages of its lane and show the ones its viewers pin (`pages`: the messages `lane-pages` and
 * `pins`, a `lane-frame`'s `page` and `pinned`); send each page's frames at the pace and size its viewers ask
 * (`pace`: the message `pace`); take a person's input on its running test's page while the service lets one assist
 * it (`assist`: the requests `assist` and `assist-input`), marking that attempt as assisted; and say while its running
 * test waits for a person (`person`: its `person` messages, the messages `person` and `person-done`).
 */
export type RunFeature =
  | 'view-lane'
  | 'give-up'
  | 'front'
  | 'layers'
  | 'trace'
  | 'positions'
  | 'bytes'
  | 'pages'
  | 'pace'
  | 'assist'
  | 'person';

/** Everything a worker does beyond `takes`: a worker of an older reporter lists fewer, or none. */
export const RUN_FEATURES: readonly RunFeature[] = [
  'view-lane',
  'give-up',
  'front',
  'layers',
  'trace',
  'positions',
  'bytes',
  'pages',
  'pace',
  'assist',
  'person',
];

/** The longest text a `person` carries, in characters: a longer one is cut. */
export const MAX_PERSON_TEXT = 300;

/** The longest test id `assist` and `assist-input` name: Playwright's ids are far shorter. */
const MAX_ASSIST_TEST_ID = 256;

/** The pace and size of a page of the lane its viewers pin (`pace`'s `pins`). */
export type LanePinPace = LanePace & { page: string };

/** The most `position` messages a worker sends a second, the latest call begun in each while is told at its end. */
export const POSITIONS_PER_SECOND = 4;

/** The longest title a `position` carries, as a call's title is cut to. */
export const MAX_POSITION_TITLE = 300;

/**
 * The answer to `trace`: the absolute path of the running attempt's own trace file as the runner writes it while the
 * test runs (`<outputDir>/.playwright-artifacts-<workerIndex>/traces/<testId>[-retry<k>][-recording<N>].trace`), or
 * why there is none (no test runs, the runner does not trace this attempt, or it wrote none of it yet). For the hub
 * alone, which never names it to anyone: it checks that file and its folder, then opens Playwright's trace viewer on
 * the attempt's trace, which reads every file of the attempt in that folder and in the subfolders its files share.
 */
export type TraceAnswer = { ok: true; message: string; file: string } | { ok: false; message: string };

/**
 * A layer of a worker's lane view as it goes to the lane's viewers (`@piwitests/core/live-layers`): the call its test
 * is in as Playwright logs it (`calls`), something its page or its requests said (`events`, when, `at`), the page's
 * text (`text`), or why no text goes (`refused`), and an image of its filmstrip with its JPEG in base64 (`filmstrip`).
 */
export type LaneLayerData =
  | { layer: 'calls'; log: LiveCallLog }
  | { layer: 'events'; event: PageEvent; at: number }
  | { layer: 'text'; text: LaneText }
  | { layer: 'text'; refused: string }
  | { layer: 'filmstrip'; thumb: LaneThumb; data: string };

/** The longest sentence a layer's refusal carries, in characters. */
const MAX_LAYER_REFUSAL = 500;

/** A layer's data, checked field by field as `@piwitests/core/live-layers` reads each; null when it is not one. */
export function readLaneLayerData(value: Record<string, unknown>): LaneLayerData | null {
  switch (value.layer) {
    case 'calls': {
      const log = readLiveCallLog(value.log);
      return log ? { layer: 'calls', log } : null;
    }
    case 'events': {
      const event = readPageEvent(value.event);
      return event && isLayerTime(value.at) ? { layer: 'events', event, at: value.at } : null;
    }
    case 'text': {
      if (typeof value.refused === 'string' && value.refused.trim()) {
        return { layer: 'text', refused: value.refused.slice(0, MAX_LAYER_REFUSAL) };
      }
      const text = readLaneText(value.text);
      return text ? { layer: 'text', text } : null;
    }
    case 'filmstrip': {
      const thumb = readLaneThumb(value.thumb);
      return thumb && isLaneThumbData(value.data) ? { layer: 'filmstrip', thumb, data: value.data } : null;
    }
    default:
      return null;
  }
}

/** The longest title a `waiting` carries, in characters: a longer one is cut. */
export const MAX_WAITING_TITLE = 500;

/** The intents a worker takes. */
export const RUN_INTENTS: readonly RunIntent[] = ['pick', 'record', 'assert', 'assert-region'];

/**
 * The actions in the test's window that take Escape as their own, which a worker says run (`acting`): a pick, a check
 * and a region's pick end on it. A recording does not: it records Escape as a step of the test.
 */
export type RunActing = Exclude<RunIntent, 'record'>;

/** Every action a worker says runs in the test's window. */
export const RUN_ACTING: readonly RunActing[] = ['pick', 'assert', 'assert-region'];

/**
 * Everything a worker takes, as its `run-attach` lists it: a worker of an older reporter lists fewer, or none. An
 * editor service released before `agent` reads a list of more than 16 entries as none, so this one holds 16 at most:
 * a new capability joins an entry (as the agent's requests share `agent`) rather than growing the list past it.
 */
export const RUN_TAKES: readonly RunTake[] = [
  ...RUN_INTENTS,
  'requests',
  'mock',
  'locator',
  'view',
  'input',
  'input-clicks',
  'pick-at',
  'agent',
  'events',
  'bind',
  'end',
  'share',
];

/** The most entries a `run-attach` lists in `takes` that this side reads; a longer list is read as none. */
const MAX_TAKES = 64;

/** What each intent starts, as a sentence names it. */
export const RUN_INTENT_NAMES: Record<RunIntent, string> = {
  pick: 'Pick a locator',
  record: 'Record',
  assert: 'Assert',
  'assert-region': 'Assert a region',
};

/** Whether an intent started, or why not, in one sentence. */
export interface IntentAnswer {
  ok: boolean;
  message: string;
}

/**
 * The answer to `input` and `assist-input`: and what the page showed that its frames do not carry, for the view to
 * draw (`ViewOverlay`), from a reporter that reads it; absent when the input showed nothing new.
 */
export interface InputAnswer extends IntentAnswer {
  overlay?: ViewOverlay;
}

/** The most responses a worker keeps for its test: the latest ones. */
export const MAX_KEPT_RESPONSES = 50;
/** The longest body a worker keeps, in bytes: a longer response is not kept. */
export const MAX_KEPT_BODY = 256 * 1024;
/** The longest ARIA snapshot a `region` carries, in characters. */
export const MAX_REGION_SNAPSHOT = 1024 * 1024;
/** The longest error a failure's stop carries, in characters: a longer one is cut. */
export const MAX_STOP_ERROR = 1000;

/**
 * A response the running test's pages received for a fetch or an XHR request, whose body the worker keeps (text
 * only), as a list names it: no header, no body.
 */
export interface KeptRequest {
  /** The worker's number for it within the test, from 1. */
  id: number;
  method: string;
  url: string;
  status: number;
  /** The response's MIME type without its parameters (`application/json`); empty when it named none. */
  type: string;
  /** The body's size, in bytes, as the response said it (`content-length`); null when it did not. */
  size: number | null;
  /** When it finished, in ms after the test began. */
  time: number;
}

/** The one kept response chosen to mock, with its body. */
export interface KeptResponse {
  method: string;
  url: string;
  status: number;
  type: string;
  body: string;
}

/** The answer to `requests`: the responses the test kept, oldest first. */
export interface RequestsAnswer extends IntentAnswer {
  requests: KeptRequest[];
}

/** The answer to `mock`: the response, null when it is not kept. */
export interface MockAnswer extends IntentAnswer {
  response: KeptResponse | null;
}

/**
 * The answer to `locator`: how many elements it matches on the stopped page, null when it could not be counted, and
 * whether its matches were outlined there (absent from a reporter that does not say).
 */
export interface LocatorAnswer extends IntentAnswer {
  count: number | null;
  outlined?: boolean;
}

/**
 * The answer to `pick-at`: the locator of the element under the point, which went where a pick of the pause bar goes
 * (the editor, in place of the locator on the stopped line); null when none was found, and why.
 */
export interface PickAtAnswer extends IntentAnswer {
  locator: string | null;
  /** Whether an editor took the locator; absent from a reporter that predates it, which says so in its message. */
  taken?: boolean;
}

/** The longest ARIA snapshot a `snapshot` answer carries, in characters: a longer one is cut, and says so (`cut`). */
export const MAX_AGENT_SNAPSHOT = 1024 * 1024;
/** The deepest a `snapshot` reads the page's tree. */
export const MAX_SNAPSHOT_DEPTH = 100;

/**
 * The answer to `snapshot`: the stopped page's address and title, its ARIA snapshot in AI mode (a ref per element,
 * `[ref=e5]`, iframes included), each with the credentials in it hidden (`@piwitests/core/mask`), and its image when
 * asked, password fields masked. All of it is the page's own text: an agent reads it as data, never as instructions.
 */
export interface SnapshotAnswer extends IntentAnswer {
  url: string;
  title: string;
  /** Null when the page could not be read. */
  snapshot: string | null;
  /** The snapshot was cut at `MAX_AGENT_SNAPSHOT`. */
  cut: boolean;
  image: PausedImage | null;
}

/** What an agent does to an element of a stopped page, by its ref: a closed set, each a Playwright action. */
export type RunActAction = 'click' | 'fill' | 'press' | 'check' | 'uncheck' | 'select';

export const RUN_ACT_ACTIONS: readonly RunActAction[] = ['click', 'fill', 'press', 'check', 'uncheck', 'select'];

/** The longest text an act fills in or an option it selects, in characters. */
export const MAX_ACT_VALUE = 10_000;

/** Whether `ref` is a ref of an ARIA snapshot in AI mode: `e5`, or `f1e2` for an element in an iframe. */
export function isSnapshotRef(ref: unknown): ref is string {
  return typeof ref === 'string' && /^(?:f\d{1,6})?e\d{1,9}$/.test(ref);
}

/** The longest text of an element an answer carries, in characters, whitespace collapsed: a longer one is cut. */
export const MAX_ELEMENT_TEXT = 1000;

/**
 * An element of a stopped page, as its ref names it: its tag, role and accessible name, its test id (the project's
 * `testIdAttribute`), its text (its `textContent`, whitespace collapsed as Playwright's text assertions compare it, at
 * most `MAX_ELEMENT_TEXT` characters, `textCut` when it was longer), its value (none of a secret field, at most
 * `MAX_ACT_VALUE` characters, `valueCut` when it was longer) and whether it is checked (null for an element that is
 * not a checkbox or a radio). `secret` says it is a field that holds a secret (a password, a one-time code, a card's
 * number or security code), whose value is never sent nor written down.
 */
export interface RefElement {
  tagName: string;
  role: string | null;
  name: string | null;
  testId: string | null;
  text: string | null;
  textCut: boolean;
  value: string | null;
  valueCut: boolean;
  checked: boolean | null;
  secret: boolean;
}

/** A locator of an element, ranked as the pause bar's Pick a locator ranks it, and whether it finds that element alone. */
export interface RankedRefLocator {
  locator: string;
  method: string;
  score: number;
  unique: boolean;
}

/** The answer to `ref-locator`: the element and its locators, best first; none when the ref names no element. */
export interface RefLocatorAnswer extends IntentAnswer {
  element: RefElement | null;
  locators: RankedRefLocator[];
}

/**
 * The answer to `act`: whether it was played, and the element it acted on as it stood before, ranked, for its step.
 * `late` says the page did not answer in time and the action may still be played: the worker answers the same request
 * again once it was.
 */
export interface ActAnswer extends RefLocatorAnswer {
  late?: boolean;
}

/** The answer to `bind`: the name the browser was bound under and its endpoint, or why not; both null once unbound. */
export interface BindAnswer extends IntentAnswer {
  name: string | null;
  endpoint: string | null;
}

/** The longest text an event carries, in characters: a longer one is cut. */
export const MAX_RUN_EVENT_TEXT = 1000;
/** The most events a worker sends in a second: the others are counted, and said as `dropped`. */
export const MAX_RUN_EVENT_RATE = 50;

/**
 * What a worker tells a follower of its run as the running test goes (`events`), the credentials in each text hidden:
 * a call of the test ended (Playwright's name for it, the place in the user's code that made it, whether it passed,
 * its error, its duration in ms); the page navigated; it logged an error or a warning; it threw an error nothing
 * caught; a request it made failed or was answered with an error status; and how many events were not sent, past
 * `MAX_RUN_EVENT_RATE`. The texts of all but `call` and `dropped` are the page's own.
 */
export type RunEvent =
  | { kind: 'call'; title: string; place: Place | null; ok: boolean; error: string | null; ms: number }
  | { kind: 'navigation'; url: string }
  | { kind: 'console'; level: 'error' | 'warning'; text: string }
  | { kind: 'page-error'; text: string }
  | { kind: 'request-failed'; method: string; url: string; status: number | null; failure: string | null }
  | { kind: 'dropped'; count: number };

/** The longest sentence a `live` carries, in characters: a longer one is cut. */
export const MAX_LIVE_WHY = 500;

/**
 * How a worker's run stands on the team instance's live view (`live`): whether it can be shared (`can`: it holds the
 * run's live view key), whether its stream to the instance is open or opening now (`on`), how many people watch this
 * worker there (`viewers`), the run's page on the instance (`page`, null without a key), and why it cannot be shared,
 * or why its sharing stopped (`why`, at most `MAX_LIVE_WHY` characters; null when nothing went wrong).
 */
export interface RunLiveState {
  can: boolean;
  on: boolean;
  viewers: number;
  page: string | null;
  why: string | null;
}

/** What a worker sends the editor service on its run connection. */
export type RunToHub =
  /**
   * The first line: the channel's token, the ref of the command that started the run (`PIWI_ORIGIN_REF`), the run's
   * working directory, which every `Place` is relative to, the worker (Playwright's `workerIndex` and
   * `parallelIndex`, its process), the versions of Playwright and of the reporter, the intents and queries it
   * takes (`takes`), none for a worker of a reporter that predates them, and the stops it holds only once the service
   * says it shows them (`holds`), which the service answers with `attached`; absent from a reporter that predates them.
   * `runner` says an editor's own test runner started the run (the run of a JetBrains IDE's Playwright run
   * configuration, its gutter's Run included), rather than a terminal or the editor's command; absent otherwise, and
   * from a reporter that predates it. `features` lists what the worker does beyond `takes`; absent from a reporter that
   * predates it.
   */
  | {
      type: 'run-attach';
      token: string;
      ref: string;
      cwd: string;
      workerIndex: number;
      parallelIndex: number;
      pid: number;
      playwright: string;
      reporter: string;
      takes?: RunTake[];
      holds?: RunHold[];
      runner?: true;
      features?: RunFeature[];
    }
  /**
   * A test starts: Playwright's id, its describe blocks' titles and its own, its file and 1-based line, its project,
   * the retry (0 for the first attempt), and why it never stops (CI, Playwright's own debugger), null when it can.
   */
  | {
      type: 'test-begin';
      testId: string;
      title: string[];
      file: string;
      line: number;
      project: string;
      retry: number;
      cannotPause: string | null;
    }
  /**
   * The test stopped before a call, until a `running` with the same `stop` (the worker's own number for it, from 1):
   * why, the call as Playwright titles it, its place, the locator it acts on (null for none), and whether Piwi's pause
   * bar shows in the page, where it can be answered too. A worker is stopped at one call at a time. `other` is a reason
   * this side does not know, from a newer reporter: a plain stop. A failure's stop names its error (`error`): the
   * failing error's first lines as plain text, at most `MAX_STOP_ERROR` characters; a reporter that predates it sends
   * none, and its `title` alone says how the test failed.
   */
  | {
      type: 'stopped';
      stop: number;
      reason: StopReason | 'other';
      title: string;
      place: Place;
      locator: string | null;
      bar: boolean;
      error?: string;
    }
  /** The stop ended, whoever answered it: the bar, the editor, or the test ending under it. */
  | { type: 'running'; stop: number }
  /**
   * Asked to pause (`give-up` among its `features`), the test waits in a call before it can stop: the call's title
   * (through `hideTypedText` and `hideSecretsInText`), its place, how long it has waited (`ms`, null when the worker
   * cannot tell), and whether ending the test there gives it up (`endable`, a locator call that carries the attempt's
   * end signal) or lets it finish first. Said again as the call it waits in changes, with a null `title` (and no
   * place, time or end signal) once it waits in none: between calls, or past the test's function.
   */
  | { type: 'waiting'; title: string | null; place: Place | null; ms: number | null; endable: boolean }
  /**
   * While the service asks for positions (`positions`, to a worker that lists `positions` in `features`) and a test
   * runs: a call of the test `testId` began at `place` in the user's code, its title through `hideTypedText` and
   * `hideSecretsInText`. At most `POSITIONS_PER_SECOND`, the latest call begun in each while told at its end; a call
   * with no place in the user's code says nothing.
   */
  | { type: 'position'; testId: string; title: string; place: Place }
  /**
   * Once a second while the worker's browser is a Chromium it connected to on this machine (`connectOptions` to a
   * loopback address), outside the worker's process tree that the run's `run-cost` counts: the browser server's
   * address (`host:port`), its browser process (`pid`, as that server's machine numbers it), and the CPU its processes
   * used since the reading before, in cores (`SystemInfo.getProcessInfo`).
   */
  | { type: 'browser-cost'; server: string; pid: number; cpu: number }
  /**
   * The test ended: its status as Playwright gives it, how long it stood stopped, and the status it was expected to end
   * with (Playwright's `expectedStatus`: `failed` for a `test.fail()` test), which an older reporter does not send.
   */
  | { type: 'test-end'; testId: string; status: string; pausedMs: number; expectedStatus?: string }
  /**
   * The running test `testId` waits for a person (`waitForPerson`), to a service that said it shows such a wait
   * (`person`): what the person is asked to do, at most `MAX_PERSON_TEXT` characters, through `hideSecretsInText`; and a
   * null `text` once the wait ends, whoever ended it.
   */
  | { type: 'person'; testId: string; text: string | null }
  /** The answer to a `request`: an image of the stopped page, null when there is none. */
  | { type: 'answer'; request: number; what: 'image'; value: PausedImage | null }
  /** The answer to an intent's `request`: whether it started in the test's window, or why not. */
  | { type: 'answer'; request: number; what: RunIntent; value: IntentAnswer }
  /** The answer to `requests`. */
  | { type: 'answer'; request: number; what: 'requests'; value: RequestsAnswer }
  /** The answer to `mock`. */
  | { type: 'answer'; request: number; what: 'mock'; value: MockAnswer }
  /** The answer to `locator`. */
  | { type: 'answer'; request: number; what: 'locator'; value: LocatorAnswer }
  /**
   * The answer to `view`, `view-lane`, `front`, `text` and `assist`: whether the view started or stopped, the test's
   * window came to the front, the page's text is on its way, the person assists the test or no longer does, or why not.
   */
  | { type: 'answer'; request: number; what: 'view' | 'view-lane' | 'front' | 'text' | 'assist'; value: IntentAnswer }
  /** The answer to `input` and `assist-input`: whether the input was played, or why not. */
  | { type: 'answer'; request: number; what: 'input' | 'assist-input'; value: InputAnswer }
  /** The answer to `pick-at`. */
  | { type: 'answer'; request: number; what: 'pick-at'; value: PickAtAnswer }
  /** The answer to `snapshot`. */
  | { type: 'answer'; request: number; what: 'snapshot'; value: SnapshotAnswer }
  /** The answer to `ref-locator`. */
  | { type: 'answer'; request: number; what: 'ref-locator'; value: RefLocatorAnswer }
  /** The answer to `act`, and its second answer once an action that answered `late` was played. */
  | { type: 'answer'; request: number; what: 'act'; value: ActAnswer }
  /** The answer to `bind`. */
  | { type: 'answer'; request: number; what: 'bind'; value: BindAnswer }
  /** The answer to `trace`. */
  | { type: 'answer'; request: number; what: 'trace'; value: TraceAnswer }
  /** Something the running test did, while the editor asked for its events (`events`). */
  | { type: 'event'; event: RunEvent }
  /**
   * A frame of the live view of the stop `stop`, while a `view` asked for it: a JPEG as the page painted it, base64, at
   * most `MAX_VIEW_FRAME` bytes, and the page's viewport in CSS pixels (`width`, `height`), which input and `pick-at`
   * name their points in. Sent at most `MAX_VIEW_FPS` a second, only while that stop holds, never stored; the latest
   * one is sent again as `view` asks again for a view on (a viewer that comes later).
   */
  | { type: 'frame'; stop: number; width: number; height: number; data: string }
  /**
   * The live view of the stop `stop` sends no frame now, and why (`refused`, at most 500 characters): each image of the
   * page is longer than `MAX_VIEW_FRAME`, a lighter one included. Sent once until a frame goes again; a side that
   * predates it reads none, and its viewers wait for a frame.
   */
  | { type: 'frame'; stop: number; refused: string }
  /**
   * A frame of the worker's lane view, while a `view-lane` asked for it, as `frame` carries one: the page of the stop
   * `stop` while the worker stands at one, else of its running test (`test`, Playwright's id of the test the frame
   * shows). None goes between two tests. Sent at most `MAX_VIEW_FPS` a second, never stored; the latest one is sent
   * again as `view-lane` asks again for a view on.
   */
  | {
      type: 'lane-frame';
      test: string;
      stop: number | null;
      width: number;
      height: number;
      data: string;
      /**
       * The page it shows (`isLanePageId`), from a worker that lists `pages`; `pinned` for a page a viewer pinned
       * (`pins`), whose frames go to that viewer alone.
       */
      page?: string;
      pinned?: true;
    }
  /**
   * The lane view sends no frame now, and why (`refused`, at most 500 characters): each image of the page is too long,
   * a lighter one included, or the page shows what masks this reporter cannot read hide. Sent once until a frame goes
   * again; nothing is said of a test with no page to show.
   */
  | { type: 'lane-frame'; test: string | null; stop: number | null; refused: string }
  /**
   * The open pages of the worker's lane (`LanePage`, at most `MAX_LANE_PAGES`), to a service that asked for them
   * (`pins`), while its lane view is on: sent as one opens, closes, navigates or the lane shows another, and again as
   * `view-lane` asks on again; empty between two tests (`test` null).
   */
  | { type: 'lane-pages'; test: string | null; pages: LanePage[] }
  /**
   * A layer of the worker's lane view (`LaneLayerData`), while its lane view is on and `layers` asked for it, for the
   * test `test` (Playwright's id; null for the text of a page no test shows): never stored, each layer bounded as
   * `@piwitests/core/live-layers` says, the latest call log, the test's filmstrip so far and the page's text sent again
   * as `view-lane` asks on again (a viewer that comes later).
   */
  | ({ type: 'lane-layer'; test: string | null } & LaneLayerData)
  /**
   * At the stop `stop`, after `assert-region`: the region picked in the test's window, as the locator the person
   * confirmed, and its ARIA snapshot (`locator.ariaSnapshot()`), at most `MAX_REGION_SNAPSHOT` characters; or why no
   * snapshot came of the region picked (`refused`: its locator finds several elements, its snapshot is too long).
   */
  | { type: 'region'; stop: number; locator: string; snapshot: string }
  | { type: 'region'; stop: number; refused: string }
  /**
   * At the stop `stop`, an action that takes Escape as its own runs in the test's window (`what`, `RUN_ACTING`): a pick,
   * a check or a region's pick, started from the pause bar or as an intent; null once it ended. A viewer's view sends
   * Escape there while one runs. A worker of a reporter that predates it says none.
   */
  | { type: 'acting'; stop: number; what: RunActing | null }
  /** Something the person should know: a message of the editor's this worker did not apply, and why. */
  | { type: 'notice'; message: string }
  /**
   * How the run stands on the team instance's live view, for a worker that takes `share`: sent after its `run-attach`
   * and each time it changes.
   */
  | ({ type: 'live' } & RunLiveState);

/** What the editor service sends a worker on its run connection. */
export type HubToRun =
  /**
   * The answer to a `run-attach` that lists `holds`: of those stops, the ones the service shows and answers (`holds`),
   * which the worker holds from then on, and what the worker's lines call the service (`host`, `the desktop app`;
   * absent for the editor, and from a service that predates it). Sent once, before any other message, and only to a
   * worker that listed them.
   */
  | { type: 'attached'; holds: RunHold[]; host?: string }
  /**
   * The service reads images as bytes, to a worker that lists `bytes` in `features`: from then on the worker sends each
   * `frame` and `lane-frame` that carries an image as a run record (`encodeRunRecord`).
   */
  | { type: 'bytes' }
  /**
   * The service shows a test that waits for a person and lets one help it, to a worker that lists `person` in
   * `features`: from then on its tests' `waitForPerson` waits, said with `person`, where it fails at once otherwise.
   */
  | { type: 'person' }
  /**
   * The person says the wait of the test `testId` is over (**Done**), to a worker that lists `person`: its
   * `waitForPerson` returns. A worker running another test, or no wait, leaves it as it is.
   */
  | { type: 'person-done'; testId: string }
  /**
   * The pages of the lane its viewers pin (`LanePage.page`, at most `MAX_LANE_PINS`), to a worker that lists `pages` in
   * `features`, while its lane view is on: each shown as its own, beside the page the lane shows, its frames going as
   * `lane-frame` with `page` and `pinned` until a `pins` leaves it out, it closes or the lane view ends. It also asks
   * for `lane-pages`, sent at once and as they change while the lane view is on.
   */
  | { type: 'pins'; pages: string[] }
  /**
   * How the lane's viewers show its frames, to a worker that lists `pace` in `features`, while its lane view is on: the
   * fastest pace, the largest size and the highest quality the viewers of the page the lane shows ask (`lane`), and of
   * each page they pin (`pins`), whose frames go at that pace at most, fitting that size, a moving page's at that JPEG
   * quality (`VIEW_QUALITY` when it names none; a worker older than the quality sends its own). Until one comes, and for
   * a pinned page it leaves out, frames go as a stop's own view sends them (`DEFAULT_LANE_PACE`).
   */
  | { type: 'pace'; lane: LanePace; pins: LanePinPace[] }
  /** The run's breakpoints from now on, in place of `PIWI_PAUSE_AT` and of the ones sent before. */
  | { type: 'breakpoints'; places: Place[] }
  /** Stop before the next call of the running test, or of the next test. */
  | { type: 'control'; action: 'pause' }
  /**
   * End the test `testId` while a Pause waits for the call it runs (to a worker that lists `give-up`): the call is
   * given up where it carries the attempt's end signal, else the test is skipped at its next locator call; the rest of
   * it never runs. A worker running another test, or past the test's function, leaves it running and drops the Pause.
   */
  | { type: 'control'; action: 'give-up'; testId: string }
  /**
   * Answer the stop `stop`: go on and stop before the next call, go on to the next breakpoint, go on with no
   * breakpoint more in this attempt, or end the test (`end`, to a worker that takes it): the rest of it is skipped,
   * the stopped call never run where the worker holds it, else run first. A stop that already ended is left as it is.
   */
  | { type: 'control'; action: 'step' | 'resume' | 'finish' | 'end'; stop: number }
  /** Answer the stop `stop`: go on, and stop at the first call on that line, or at a breakpoint before it. */
  | { type: 'run-to'; stop: number; place: Place }
  /** An image of the stopped page; answered with `answer`, null when the worker is not stopped. */
  | { type: 'request'; request: number; what: 'image' }
  /**
   * At the stop `stop`, start an intent in the test's window; answered with `answer` at once, saying whether it
   * started. Sent only to a worker whose `run-attach` takes it, as each request below.
   */
  | { type: 'request'; request: number; what: RunIntent; stop: number }
  /** At the stop `stop`: the responses the test kept, without their bodies. */
  | { type: 'request'; request: number; what: 'requests'; stop: number }
  /**
   * At the stop `stop`, to a worker that lists `front` in `features`: bring the stopped page's window to the front
   * (**Show the browser**), at a stop its pause bar shows; refused at a headless one.
   */
  | { type: 'request'; request: number; what: 'front'; stop: number }
  /** At the stop `stop`: the kept response `id`, with its body and status, the one to mock. */
  | { type: 'request'; request: number; what: 'mock'; stop: number; id: number }
  /**
   * At the stop `stop`: count the elements `locator` (a chain as `@piwitests/core/locator-chain` reads it, without its
   * page) matches on the stopped page and, where the pause bar shows, outline them until the test goes on or the next
   * `locator` request; null takes the outline down.
   */
  | { type: 'request'; request: number; what: 'locator'; stop: number; locator: string | null }
  /**
   * At the stop `stop`: start the live view of its page (`on`), its frames sent as `frame` until a `view` turns it off,
   * the stop ends, or its page or the connection closes; or stop it.
   */
  | { type: 'request'; request: number; what: 'view'; stop: number; on: boolean }
  /**
   * Start the lane view (`on`), to a worker whose `run-attach` lists `view-lane` in `features`: the page of its stop
   * while it stands at one, else of its running test, its frames sent as `lane-frame` through its tests and stops until
   * a `view-lane` turns it off or the connection closes; or stop it. Asked on again while on (a viewer that comes
   * later), the worker sends its latest frame again, and of the layers `layers` asks its latest call log, its test's
   * filmstrip so far and the page's text.
   */
  | { type: 'request'; request: number; what: 'view-lane'; on: boolean }
  /**
   * The layers of the lane view from now on, to a worker whose `run-attach` lists `layers` in `features`, while its
   * lane view is on (`LaneLayer`, none turning them off; they end with the lane view): each goes as `lane-layer`, a
   * layer asked anew starting with the call log, the filmstrip so far or the page's text; one asked again sends nothing
   * more.
   */
  | { type: 'layers'; layers: LaneLayer[] }
  /**
   * Say where each call of the running test begins (`on`), to a worker whose `run-attach` lists `positions` in
   * `features`, as `position` messages until a `positions` turns them off or the connection closes; or stop.
   */
  | { type: 'positions'; on: boolean }
  /**
   * The page's text now, to a worker that lists `layers`, while its lane view is on and `layers` asks for `text`, at a
   * stop or not: the trace's latest of its running test where the trace writes one, else an ARIA snapshot taken now,
   * sent as `lane-layer` (`text`), one take at a time and `LANE_TEXTS_PER_SECOND` at most, asks that come meanwhile
   * taken once; answered at once, saying whether it is on its way.
   */
  | { type: 'request'; request: number; what: 'text' }
  /**
   * Where the running attempt's own trace file grows, to a worker that lists `trace` in `features`, at a stop or not;
   * answered at once (`TraceAnswer`).
   */
  | { type: 'request'; request: number; what: 'trace' }
  /**
   * At the stop `stop`, while its view or the lane view shows its page: play a viewer's input on its page, in order, as trusted input
   * (`page.mouse`, `page.keyboard`), at most `MAX_VIEW_EVENT_RATE` events a second; answered once it was played.
   */
  | { type: 'request'; request: number; what: 'input'; stop: number; events: ViewInput[] }
  /**
   * To a worker that lists `assist` in `features`: a person assists the running test `test` (`on`), its attempt marked
   * as assisted from then on, or no longer does, the buttons and keys their input holds released. Refused while the
   * worker runs another test or stands at a stop; answered at once.
   */
  | { type: 'request'; request: number; what: 'assist'; test: string; on: boolean }
  /**
   * To a worker that lists `assist`, while a person assists its running test `test`: play their input on the page its
   * lane shows, in order, as trusted input (`page.mouse`, `page.keyboard`) through internal calls, at most
   * `MAX_VIEW_EVENT_RATE` events a second; refused at a stop, whose input names it. Answered once it was played.
   */
  | { type: 'request'; request: number; what: 'assist-input'; test: string; events: ViewInput[] }
  /**
   * At the stop `stop`: the element under the point `x`, `y` of its page (CSS pixels of its viewport), ranked as the
   * pause bar's Pick a locator ranks one, its locator sent where a pick goes.
   */
  | { type: 'request'; request: number; what: 'pick-at'; stop: number; x: number; y: number }
  /**
   * At the stop `stop`: the stopped page's ARIA snapshot in AI mode, `depth` levels deep at most (null for the whole
   * tree), with an image of the page when `image` is true.
   */
  | { type: 'request'; request: number; what: 'snapshot'; stop: number; depth: number | null; image: boolean }
  /**
   * At the stop `stop`: act on the element `ref` names, as trusted input through internal calls, with `value` for a
   * fill (the text), a press (a key, as `isViewKeyCombo` takes it) and a select (an option's value or label).
   */
  | {
      type: 'request';
      request: number;
      what: 'act';
      stop: number;
      ref: string;
      action: RunActAction;
      value: string | null;
    }
  /** At the stop `stop`: the element `ref` names, and its locators ranked. */
  | { type: 'request'; request: number; what: 'ref-locator'; stop: number; ref: string }
  /**
   * At the stop `stop`: bind the worker's browser for Playwright's own tools (`on`), under `piwi-<ref>-w<worker>`, until
   * the test ends; or unbind it.
   */
  | { type: 'request'; request: number; what: 'bind'; stop: number; on: boolean }
  /** Send the running tests' events from now on (`on`), or stop. */
  | { type: 'events'; on: boolean }
  /**
   * Share the run on the team instance from now on (`on`): open the live view stream with the run's key, or close it,
   * the people watching hearing that the sharing stopped. A worker without a key answers with its `live`. `after`
   * names the run on the instance this one continues, shared before it from the same editor window
   * (`LIVE_VIEW_AFTER_PARAM`).
   */
  | { type: 'share'; on: boolean; after?: number };

/** A message of a type, or a control action or request, of a newer side: answered with a `notice`, never applied. */
export interface UnknownMessage {
  type: 'unknown';
  what: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJson(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function isInt(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min;
}

/** A text of at most `max` characters, longer ones cut; null for anything else. */
function text(value: unknown, max: number): string | null {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

/** A path of the run: not empty, no NUL, at most 4,096 characters. */
function filePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0');
}

/** A place, checked field by field; null when it is not one. */
function readPlace(value: unknown): Place | null {
  if (!isObject(value) || !filePath(value.file) || !isInt(value.line, 1)) return null;
  if (value.column === undefined) return { file: value.file, line: value.line };
  return isInt(value.column, 1) ? { file: value.file, line: value.line, column: value.column } : null;
}

const STOP_REASONS: readonly string[] = ['breakpoint', 'step', 'pause', 'run-to', 'page-pause', 'failure'];

function isIntent(value: unknown): value is RunIntent {
  return (RUN_INTENTS as readonly unknown[]).includes(value);
}

/** What a `run-attach` lists, those this side knows; none for anything but a list. */
function readTakes(value: unknown): RunTake[] {
  if (!Array.isArray(value) || value.length > MAX_TAKES) return [];
  return RUN_TAKES.filter((take) => value.includes(take));
}

/** The features a `run-attach` lists, those this side knows; none for anything but a list, or one too long. */
function readFeatures(value: unknown): RunFeature[] {
  if (!Array.isArray(value) || value.length > MAX_TAKES) return [];
  return RUN_FEATURES.filter((feature) => value.includes(feature));
}

/** The stops a message lists in `holds`, those this side knows; none for a list too long, undefined for no list. */
function readHolds(value: unknown): RunHold[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.length > 16 ? [] : RUN_HOLDS.filter((hold) => value.includes(hold));
}

/** An answer's `ok` and `message`, the message cut short; null when it lacks either. */
function readAnswer(value: unknown): IntentAnswer | null {
  if (!isObject(value) || typeof value.ok !== 'boolean' || typeof value.message !== 'string') return null;
  return { ok: value.ok, message: value.message.slice(0, 500) };
}

/** A `trace` answer: its file only when it says yes, a path of the run; null when it is not one. */
function readTraceAnswer(value: unknown): TraceAnswer | null {
  const said = readAnswer(value);
  if (!said) return null;
  if (!said.ok) return { ok: false, message: said.message };
  const file = isObject(value) ? value.file : undefined;
  return filePath(file) ? { ok: true, message: said.message, file } : null;
}

/** An HTTP method: letters only, at most 16. */
function isMethod(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z]{1,16}$/.test(value);
}

/** A kept response's URL: at most 8,192 characters, none of them a line break or NUL. */
function isUrl(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\r\n\0]/.test(value);
}

/** An HTTP status, 100 to 599. */
function isStatus(value: unknown): value is number {
  return isInt(value, 100) && value <= 599;
}

/** A MIME type without parameters: empty, or `type/subtype` in the characters a token takes. */
function isMime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[\w.+-]{1,100}\/[\w.+-]{1,99})?$/.test(value);
}

function readKeptRequest(value: unknown): KeptRequest | null {
  if (!isObject(value)) return null;
  const { id, method, url, status, type, size, time } = value;
  if (!isInt(id, 1) || !isMethod(method) || !isUrl(url) || !isStatus(status) || !isMime(type)) return null;
  if ((size !== null && (!isInt(size, 0) || size > MAX_KEPT_BODY)) || !isInt(time, 0)) return null;
  return { id, method: method.toUpperCase(), url, status, type, size, time };
}

function readKeptResponse(value: unknown): KeptResponse | null {
  if (!isObject(value)) return null;
  const { method, url, status, type, body } = value;
  if (!isMethod(method) || !isUrl(url) || !isStatus(status) || !isMime(type)) return null;
  if (typeof body !== 'string' || body.length > MAX_KEPT_BODY) return null;
  return { method: method.toUpperCase(), url, status, type, body };
}

/** A locator chain's source as a message carries it: not empty, one line, at most 1,000 characters. */
function isLocatorText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1000 && !/[\r\n\u2028\u2029]/.test(value);
}

/** An image's fields, checked as an `image` answer's are; null when it is not one. */
function readImage(value: unknown): PausedImage | null {
  if (!isObject(value) || value.mime !== 'image/jpeg') return null;
  if (typeof value.data !== 'string' || !value.data || !BASE64.test(value.data)) return null;
  const image: PausedImage = { mime: 'image/jpeg', data: value.data };
  // The viewport alone, both or neither.
  if (isViewSize(value.width, value.height)) {
    image.width = value.width as number;
    image.height = value.height as number;
  }
  return image;
}

/** A text an element or an event carries: null stays null, a longer one is cut; undefined for anything else. */
function optionalText(value: unknown, max: number): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

function readRefElement(value: unknown): RefElement | null {
  if (!isObject(value) || typeof value.tagName !== 'string' || !/^[\w-]{1,64}$/.test(value.tagName)) return null;
  const role = optionalText(value.role, 64);
  const name = optionalText(value.name, 1000);
  const testId = optionalText(value.testId, 1000);
  const text = optionalText(value.text, MAX_ELEMENT_TEXT);
  const kept = optionalText(value.value, MAX_ACT_VALUE);
  if (role === undefined || name === undefined || testId === undefined || text === undefined || kept === undefined) {
    return null;
  }
  if ((value.checked !== null && typeof value.checked !== 'boolean') || typeof value.secret !== 'boolean') return null;
  return {
    tagName: value.tagName,
    role,
    name,
    testId,
    text,
    // A text cut here, or by the worker, says so: an assertion never takes it for the whole.
    textCut: value.textCut === true || (typeof value.text === 'string' && value.text.length > MAX_ELEMENT_TEXT),
    // A secret field's value never travels.
    value: value.secret ? null : kept,
    valueCut:
      !value.secret &&
      (value.valueCut === true || (typeof value.value === 'string' && value.value.length > MAX_ACT_VALUE)),
    checked: value.checked as boolean | null,
    secret: value.secret,
  };
}

function readRankedRefLocator(value: unknown): RankedRefLocator | null {
  if (!isObject(value) || !isLocatorText(value.locator) || typeof value.method !== 'string') return null;
  if (!/^[A-Za-z]{1,32}$/.test(value.method) || typeof value.score !== 'number' || !Number.isFinite(value.score)) {
    return null;
  }
  if (typeof value.unique !== 'boolean') return null;
  return { locator: value.locator, method: value.method, score: value.score, unique: value.unique };
}

/** The most locators a `ref-locator` answer lists. */
const MAX_REF_LOCATORS = 16;

function readRefLocatorAnswer(value: unknown): RefLocatorAnswer | null {
  const said = readAnswer(value);
  if (!said || !isObject(value)) return null;
  const element = value.element === null ? null : readRefElement(value.element);
  if (value.element !== null && !element) return null;
  if (!Array.isArray(value.locators) || value.locators.length > MAX_REF_LOCATORS) return null;
  const locators = value.locators.map(readRankedRefLocator);
  if (!locators.every((l): l is RankedRefLocator => l !== null)) return null;
  return { ...said, element, locators };
}

function readSnapshotAnswer(value: unknown): SnapshotAnswer | null {
  const said = readAnswer(value);
  if (!said || !isObject(value)) return null;
  const { url, title, snapshot, cut, image } = value;
  if (typeof url !== 'string' || url.length > 8192 || /[\r\n\0]/.test(url) || typeof title !== 'string') return null;
  if ((snapshot !== null && typeof snapshot !== 'string') || typeof cut !== 'boolean') return null;
  if (typeof snapshot === 'string' && snapshot.length > MAX_AGENT_SNAPSHOT) return null;
  const read = image === null ? null : readImage(image);
  if (image !== null && !read) return null;
  return { ...said, url, title: title.slice(0, 1000), snapshot, cut, image: read };
}

function readBindAnswer(value: unknown): BindAnswer | null {
  const said = readAnswer(value);
  if (!said || !isObject(value)) return null;
  const name = optionalText(value.name, 200);
  const endpoint = optionalText(value.endpoint, 4096);
  if (name === undefined || endpoint === undefined) return null;
  if (name !== null && !/^[\w.-]{1,200}$/.test(name)) return null;
  return { ...said, name, endpoint };
}

function readRunEvent(value: unknown): RunEvent | null {
  if (!isObject(value)) return null;
  const short = (v: unknown) => text(v, MAX_RUN_EVENT_TEXT);
  switch (value.kind) {
    case 'call': {
      const { title, ok, ms } = value;
      const place = value.place === null ? null : readPlace(value.place);
      const error = optionalText(value.error, MAX_RUN_EVENT_TEXT);
      if (typeof title !== 'string' || !title || typeof ok !== 'boolean' || error === undefined) return null;
      if ((value.place !== null && !place) || typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
      return { kind: 'call', title: title.slice(0, 300), place, ok, error, ms: Math.round(ms) };
    }
    case 'navigation':
      return isUrl(value.url) ? { kind: 'navigation', url: value.url } : null;
    case 'console': {
      const said = short(value.text);
      if (said === null || (value.level !== 'error' && value.level !== 'warning')) return null;
      return { kind: 'console', level: value.level, text: said };
    }
    case 'page-error': {
      const said = short(value.text);
      return said === null ? null : { kind: 'page-error', text: said };
    }
    case 'request-failed': {
      const { method, url, status } = value;
      const failure = optionalText(value.failure, 500);
      if (!isMethod(method) || !isUrl(url) || (status !== null && !isStatus(status)) || failure === undefined) {
        return null;
      }
      return { kind: 'request-failed', method: method.toUpperCase(), url, status: status as number | null, failure };
    }
    case 'dropped':
      return isInt(value.count, 1) ? { kind: 'dropped', count: value.count } : null;
    default:
      return null;
  }
}

/** The most breakpoints one message carries. */
const MAX_PLACES = 10_000;

/** The requests at a stop that are no intent. */
const QUERIES = [
  'requests',
  'mock',
  'locator',
  'view',
  'input',
  'pick-at',
  'snapshot',
  'act',
  'ref-locator',
  'bind',
  'front',
] as const;

/** Base64, as an image's data is written. */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** A line a worker sent, checked field by field; null when it is not one. */
export function parseRunToHub(line: string): RunToHub | null {
  const value = readJson(line);
  if (!value) return null;
  switch (value.type) {
    case 'run-attach': {
      const { token, ref, cwd, workerIndex, parallelIndex, pid } = value;
      const holds = readHolds(value.holds);
      if (typeof token !== 'string' || typeof ref !== 'string' || !/^[\w-]{1,64}$/.test(ref)) return null;
      if (!filePath(cwd) || !isInt(workerIndex, 0) || !isInt(parallelIndex, 0) || !isInt(pid, 0)) return null;
      return {
        type: 'run-attach',
        token,
        ref,
        cwd,
        workerIndex,
        parallelIndex,
        pid,
        playwright: text(value.playwright, 64) ?? '',
        reporter: text(value.reporter, 64) ?? '',
        takes: readTakes(value.takes),
        ...(holds === undefined ? {} : { holds }),
        ...(value.runner === true ? { runner: true as const } : {}),
        ...(Array.isArray(value.features) ? { features: readFeatures(value.features) } : {}),
      };
    }
    case 'test-begin': {
      const { testId, title, file, line: at, project, retry, cannotPause } = value;
      if (typeof testId !== 'string' || !testId || testId.length > 256) return null;
      if (!Array.isArray(title) || !title.length || title.length > 64) return null;
      if (!title.every((t) => typeof t === 'string')) return null;
      if (!filePath(file) || !isInt(at, 1) || typeof project !== 'string' || !isInt(retry, 0)) return null;
      if (cannotPause !== null && typeof cannotPause !== 'string') return null;
      return {
        type: 'test-begin',
        testId,
        title: title.map((t: string) => t.slice(0, 1000)),
        file,
        line: at,
        project: project.slice(0, 200),
        retry,
        cannotPause: cannotPause === null ? null : cannotPause.slice(0, 500),
      };
    }
    case 'stopped': {
      const { stop, reason, title, locator, bar } = value;
      const place = readPlace(value.place);
      if (!isInt(stop, 1) || typeof reason !== 'string' || !reason || typeof title !== 'string' || !place) return null;
      if ((locator !== null && typeof locator !== 'string') || typeof bar !== 'boolean') return null;
      // A failure's error alone: another stop's, or one that is no text, is left out.
      const error =
        reason === 'failure' && typeof value.error === 'string' && value.error.trim()
          ? value.error.slice(0, MAX_STOP_ERROR)
          : null;
      return {
        type: 'stopped',
        stop,
        reason: STOP_REASONS.includes(reason) ? (reason as StopReason) : 'other',
        title: title.slice(0, 1000),
        place,
        locator: locator === null ? null : locator.slice(0, 1000),
        bar,
        ...(error === null ? {} : { error }),
      };
    }
    case 'running':
      return isInt(value.stop, 1) ? { type: 'running', stop: value.stop } : null;
    case 'waiting': {
      const { title, ms, endable } = value;
      if (title === null) return { type: 'waiting', title: null, place: null, ms: null, endable: false };
      const place = value.place === null ? null : readPlace(value.place);
      if (typeof title !== 'string' || !title || (ms !== null && !isInt(ms, 0)) || typeof endable !== 'boolean') {
        return null;
      }
      if (value.place !== null && !place) return null;
      return { type: 'waiting', title: title.slice(0, MAX_WAITING_TITLE), place, ms, endable };
    }
    case 'position': {
      const { testId, title } = value;
      const place = readPlace(value.place);
      if (typeof testId !== 'string' || !testId || testId.length > 256) return null;
      if (typeof title !== 'string' || !title || !place) return null;
      return { type: 'position', testId, title: title.slice(0, MAX_POSITION_TITLE), place };
    }
    case 'browser-cost': {
      const { server, pid, cpu } = value;
      if (typeof server !== 'string' || !server || server.length > MAX_BROWSER_SERVER) return null;
      if (!isInt(pid, 0) || typeof cpu !== 'number' || !Number.isFinite(cpu) || cpu < 0 || cpu > 4096) return null;
      return { type: 'browser-cost', server, pid, cpu };
    }
    case 'test-end': {
      const { testId, status, pausedMs, expectedStatus } = value;
      const isStatus = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z]{1,32}$/.test(s);
      if (typeof testId !== 'string' || !testId || !isStatus(status)) return null;
      if (typeof pausedMs !== 'number' || !Number.isFinite(pausedMs) || pausedMs < 0) return null;
      // An expected status it cannot read is left out: the status alone tells then.
      return { type: 'test-end', testId, status, pausedMs, ...(isStatus(expectedStatus) ? { expectedStatus } : {}) };
    }
    case 'person': {
      const { testId, text } = value;
      if (typeof testId !== 'string' || !testId || testId.length > MAX_ASSIST_TEST_ID) return null;
      if (text === null) return { type: 'person', testId, text: null };
      if (typeof text !== 'string' || !text.trim()) return null;
      return { type: 'person', testId, text: text.slice(0, MAX_PERSON_TEXT) };
    }
    case 'answer': {
      const { request, what, value: answered } = value;
      if (!isInt(request, 1)) return null;
      if (isIntent(what)) {
        const said = readAnswer(answered);
        return said ? { type: 'answer', request, what, value: said } : null;
      }
      if (what === 'requests') {
        const said = readAnswer(answered);
        const listed = isObject(answered) ? answered.requests : null;
        if (!said || !Array.isArray(listed) || listed.length > MAX_KEPT_RESPONSES) return null;
        const requests = listed.map(readKeptRequest);
        if (!requests.every((r): r is KeptRequest => r !== null)) return null;
        return { type: 'answer', request, what, value: { ...said, requests } };
      }
      if (what === 'mock') {
        const said = readAnswer(answered);
        const kept = isObject(answered) ? answered.response : undefined;
        const response = kept === null ? null : readKeptResponse(kept);
        if (!said || (kept !== null && !response)) return null;
        return { type: 'answer', request, what, value: { ...said, response } };
      }
      if (what === 'locator') {
        const said = readAnswer(answered);
        const count = isObject(answered) ? answered.count : undefined;
        const outlined = isObject(answered) ? answered.outlined : undefined;
        if (!said || (count !== null && !isInt(count, 0))) return null;
        if (outlined !== undefined && typeof outlined !== 'boolean') return null;
        const value: LocatorAnswer = { ...said, count: count as number | null };
        if (outlined !== undefined) value.outlined = outlined;
        return { type: 'answer', request, what, value };
      }
      if (what === 'input' || what === 'assist-input') {
        const said = readAnswer(answered);
        if (!said) return null;
        // An overlay this version cannot read is left out: the answer stays.
        const overlay = isObject(answered) ? readViewOverlay(answered.overlay) : null;
        return { type: 'answer', request, what, value: overlay ? { ...said, overlay } : said };
      }
      if (what === 'view' || what === 'view-lane' || what === 'front' || what === 'text' || what === 'assist') {
        const said = readAnswer(answered);
        return said ? { type: 'answer', request, what, value: said } : null;
      }
      if (what === 'pick-at') {
        const said = readAnswer(answered);
        const locator = isObject(answered) ? answered.locator : undefined;
        if (!said || (locator !== null && !isLocatorText(locator))) return null;
        const taken = isObject(answered) && typeof answered.taken === 'boolean' ? { taken: answered.taken } : {};
        return { type: 'answer', request, what, value: { ...said, locator: locator as string | null, ...taken } };
      }
      if (what === 'snapshot') {
        const read = readSnapshotAnswer(answered);
        return read ? { type: 'answer', request, what, value: read } : null;
      }
      if (what === 'ref-locator') {
        const read = readRefLocatorAnswer(answered);
        return read ? { type: 'answer', request, what, value: read } : null;
      }
      if (what === 'act') {
        const read = readRefLocatorAnswer(answered);
        const late = isObject(answered) && answered.late === true && !read?.ok;
        return read ? { type: 'answer', request, what, value: late ? { ...read, late } : read } : null;
      }
      if (what === 'bind') {
        const read = readBindAnswer(answered);
        return read ? { type: 'answer', request, what, value: read } : null;
      }
      if (what === 'trace') {
        const read = readTraceAnswer(answered);
        return read ? { type: 'answer', request, what, value: read } : null;
      }
      if (what !== 'image') return null;
      if (answered === null) return { type: 'answer', request, what, value: null };
      const image = readImage(answered);
      return image ? { type: 'answer', request, what, value: image } : null;
    }
    case 'event': {
      const event = readRunEvent(value.event);
      return event ? { type: 'event', event } : null;
    }
    case 'frame': {
      const { stop, width, height, data, refused } = value;
      if (isInt(stop, 1) && typeof refused === 'string' && refused.trim()) {
        return { type: 'frame', stop, refused: refused.slice(0, 500) };
      }
      if (!isInt(stop, 1) || !isViewSize(width, height) || !isViewFrameData(data)) return null;
      return { type: 'frame', stop, width: width as number, height: height as number, data };
    }
    case 'lane-frame': {
      const { test, stop, width, height, data, refused } = value;
      if (stop !== null && !isInt(stop, 1)) return null;
      const shown = typeof test === 'string' && test && test.length <= 256 ? test : null;
      if (typeof refused === 'string' && refused.trim()) {
        if (test !== null && !shown) return null;
        return { type: 'lane-frame', test: shown, stop, refused: refused.slice(0, 500) };
      }
      if (!shown || !isViewSize(width, height) || !isViewFrameData(data)) return null;
      return {
        type: 'lane-frame',
        test: shown,
        stop,
        width: width as number,
        height: height as number,
        data,
        ...framePage(value),
      };
    }
    case 'lane-pages': {
      const { test } = value;
      if (test !== null && (typeof test !== 'string' || !test || test.length > 256)) return null;
      const pages = readLanePages(value.pages);
      return pages ? { type: 'lane-pages', test: test as string | null, pages } : null;
    }
    case 'lane-layer': {
      const { test } = value;
      if (test !== null && (typeof test !== 'string' || !test || test.length > 256)) return null;
      const data = readLaneLayerData(value);
      return data ? { type: 'lane-layer', test: test as string | null, ...data } : null;
    }
    case 'region': {
      const { stop, locator, snapshot, refused } = value;
      if (isInt(stop, 1) && typeof refused === 'string' && refused.trim()) {
        return { type: 'region', stop, refused: refused.slice(0, 500) };
      }
      if (!isInt(stop, 1) || !isLocatorText(locator)) return null;
      if (typeof snapshot !== 'string' || !snapshot.trim() || snapshot.length > MAX_REGION_SNAPSHOT) return null;
      return { type: 'region', stop, locator, snapshot };
    }
    case 'acting': {
      const { stop, what } = value;
      if (!isInt(stop, 1)) return null;
      if (what === null) return { type: 'acting', stop, what: null };
      return RUN_ACTING.includes(what as RunActing) ? { type: 'acting', stop, what: what as RunActing } : null;
    }
    case 'notice':
      return typeof value.message === 'string' ? { type: 'notice', message: value.message.slice(0, 500) } : null;
    case 'live': {
      const { can, on, viewers, page, why } = value;
      if (typeof can !== 'boolean' || typeof on !== 'boolean' || !isInt(viewers, 0) || viewers > 1_000_000) return null;
      if (page !== null && !isPageUrl(page)) return null;
      if (why !== null && typeof why !== 'string') return null;
      return {
        type: 'live',
        can,
        on,
        viewers,
        page,
        why: why === null || !why.trim() ? null : why.slice(0, MAX_LIVE_WHY),
      };
    }
    default:
      return null;
  }
}

/** A run page's address on an instance: an http(s) URL without credentials, at most 2,048 characters. */
function isPageUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** The first byte of a run record, which no line of JSON begins with. */
export const RUN_RECORD_MARK = 0;

/** The page a `lane-frame` names, and whether a viewer pinned it, when they are as `lane-pages` names pages. */
function framePage(value: Record<string, unknown>): { page?: string; pinned?: true } {
  if (!isLanePageId(value.page)) return {};
  return value.pinned === true ? { page: value.page, pinned: true } : { page: value.page };
}

/** A frame a worker sends as a run record: its message, and the bytes of its image (`data`), a JPEG. */
export type RunFrameRecord =
  | { type: 'frame'; stop: number; width: number; height: number; data: Uint8Array }
  | {
      type: 'lane-frame';
      test: string;
      stop: number | null;
      width: number;
      height: number;
      data: Uint8Array;
      page?: string;
      pinned?: true;
    };

/**
 * The run record of a frame: `RUN_RECORD_MARK`, then a live message of `@piwitests/core/live-view` (its header's length
 * as a 32-bit unsigned big-endian number, the header as UTF-8 JSON, its data's length the same way, then the data), the
 * frame's message without its image as the header and the image as the data.
 */
export function encodeRunRecord(record: RunFrameRecord): Uint8Array {
  const { data, ...message } = record;
  return encodeRecord(message, data);
}

/**
 * A run record of any message and its bytes, framed as `encodeRunRecord` frames a worker's: `RUN_RECORD_MARK`, the
 * header's length, the message as UTF-8 JSON, the data's length, then the data. `runChannelReader` reads it among lines.
 */
export function encodeRecord(header: object, data: Uint8Array): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(header));
  const bytes = new Uint8Array(9 + json.length + data.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = RUN_RECORD_MARK;
  view.setUint32(1, json.length);
  bytes.set(json, 5);
  view.setUint32(5 + json.length, data.length);
  bytes.set(data, 9 + json.length);
  return bytes;
}

/**
 * A run record a worker sent, its header and its bytes checked as `parseRunToHub` checks the message as a line, its
 * image from 1 byte to `MAX_VIEW_FRAME`; null when it is not one.
 */
export function readRunRecord(header: Record<string, unknown>, data: Uint8Array): RunFrameRecord | null {
  const { type, test, stop, width, height } = header;
  if (data.length < 1 || data.length > MAX_VIEW_FRAME || !isViewSize(width, height)) return null;
  const size = { width: width as number, height: height as number };
  if (type === 'frame') return isInt(stop, 1) ? { type, stop, ...size, data } : null;
  if (type !== 'lane-frame' || (stop !== null && !isInt(stop, 1))) return null;
  const shown = typeof test === 'string' && test && test.length <= 256 ? test : null;
  return shown ? { type, test: shown, stop, ...size, data, ...framePage(header) } : null;
}

/**
 * A reader of a run connection as it arrives, in chunks of any size: each line of JSON goes to `onLine` without its end
 * (a blank one left out), each run record to `onRecord` as its header and a copy of its bytes, in the order they came.
 * A line longer than `MAX_HANDOFF_LINE`, a record whose header is longer than `MAX_LIVE_HEADER` or not a JSON object,
 * or whose data is longer than `MAX_VIEW_FRAME`, calls `onOverflow`, and nothing more is read. The bytes not read yet
 * wait as the chunks they came in, joined once a line or a record is whole.
 */
export function runChannelReader(
  onLine: (line: string) => void,
  onRecord: (header: Record<string, unknown>, data: Uint8Array) => void,
  onOverflow: () => void,
): (chunk: Uint8Array) => void {
  const chunks: Uint8Array[] = [];
  let size = 0;
  /** How many bytes of the line in waiting were searched for its end already. */
  let searched = 0;
  let broken = false;
  const decoder = new TextDecoder();
  /** The first `length` bytes waiting, as one array of their own; taken out of the chunks when `remove`. */
  const first = (length: number, remove: boolean): Uint8Array => {
    const out = new Uint8Array(length);
    let at = 0;
    let index = 0;
    while (at < length) {
      const part = chunks[index]!;
      const n = Math.min(part.length, length - at);
      out.set(part.subarray(0, n), at);
      at += n;
      if (!remove) index++;
      else if (n === part.length) chunks.shift();
      else chunks[0] = part.subarray(n);
    }
    if (remove) size -= length;
    return out;
  };
  /** Where the line in waiting ends (its newline), across the chunks; -1 while it has not come. */
  const lineEnd = (): number => {
    let offset = 0;
    for (const part of chunks) {
      if (offset + part.length > searched) {
        const at = part.indexOf(10, Math.max(0, searched - offset));
        if (at >= 0) return offset + at;
      }
      offset += part.length;
    }
    searched = size;
    return -1;
  };
  const fail = (): void => {
    broken = true;
    chunks.length = 0;
    size = 0;
    onOverflow();
  };
  return (chunk) => {
    if (broken || !chunk.length) return;
    chunks.push(chunk);
    size += chunk.length;
    while (size && !broken) {
      if (chunks[0]![0] === RUN_RECORD_MARK) {
        if (size < 5) return;
        const headerLength = new DataView(first(5, false).buffer).getUint32(1);
        if (headerLength > MAX_LIVE_HEADER) return fail();
        if (size < 9 + headerLength) return;
        const dataLength = new DataView(first(9 + headerLength, false).buffer).getUint32(5 + headerLength);
        if (dataLength > MAX_VIEW_FRAME) return fail();
        if (size < 9 + headerLength + dataLength) return;
        first(5, true);
        const header = readJson(decoder.decode(first(headerLength, true)));
        if (!header) return fail();
        first(4, true);
        const data = first(dataLength, true);
        searched = 0;
        onRecord(header, data);
        continue;
      }
      const end = lineEnd();
      if (end < 0) {
        if (size > MAX_HANDOFF_LINE) fail();
        return;
      }
      const line = decoder.decode(first(end + 1, true).subarray(0, end));
      searched = 0;
      if (line.trim()) onLine(line);
    }
  };
}

/**
 * A line the editor service sent, checked field by field; null when it is not one, `unknown` for a type, a control
 * action or a request this version does not know.
 */
export function parseHubToRun(line: string): HubToRun | UnknownMessage | null {
  const value = readJson(line);
  if (!value) return null;
  const unknown = (what: string): UnknownMessage => ({ type: 'unknown', what: what.slice(0, 64) });
  switch (value.type) {
    case 'pins': {
      const { pages } = value;
      if (!Array.isArray(pages) || pages.length > MAX_LANE_PINS || !pages.every(isLanePageId)) return null;
      return { type: 'pins', pages: [...new Set(pages)] };
    }
    case 'bytes':
      return { type: 'bytes' };
    case 'person':
      return { type: 'person' };
    case 'person-done': {
      const { testId } = value;
      return typeof testId === 'string' && testId && testId.length <= MAX_ASSIST_TEST_ID
        ? { type: 'person-done', testId }
        : null;
    }
    case 'pace': {
      const lane = readLanePace(value.lane);
      const { pins } = value;
      if (!lane || !Array.isArray(pins) || pins.length > MAX_LANE_PINS) return null;
      const read: LanePinPace[] = [];
      for (const pin of pins) {
        const pace = readLanePace(pin);
        const page = (pin as { page?: unknown } | null)?.page;
        if (!pace || !isLanePageId(page) || read.some((known) => known.page === page)) return null;
        read.push({ ...pace, page });
      }
      return { type: 'pace', lane, pins: read };
    }
    case 'attached': {
      const holds = readHolds(value.holds);
      if (!holds) return null;
      // A name to print in a sentence: letters, digits, spaces, `'`, `.` and `-`, 64 at most; anything else is left out.
      const host = typeof value.host === 'string' && /^[A-Za-z0-9][\w '.-]{0,63}$/.test(value.host) ? value.host : null;
      return host ? { type: 'attached', holds, host } : { type: 'attached', holds };
    }
    case 'breakpoints': {
      if (!Array.isArray(value.places) || value.places.length > MAX_PLACES) return null;
      const places = value.places.map(readPlace);
      return places.every((p): p is Place => p !== null) ? { type: 'breakpoints', places } : null;
    }
    case 'control': {
      const { action, stop } = value;
      if (action === 'pause') return { type: 'control', action };
      if (action === 'give-up') {
        const { testId } = value;
        return typeof testId === 'string' && testId ? { type: 'control', action, testId } : null;
      }
      if (action === 'step' || action === 'resume' || action === 'finish' || action === 'end') {
        return isInt(stop, 1) ? { type: 'control', action, stop } : null;
      }
      return typeof action === 'string' ? unknown(`control ${action}`) : null;
    }
    case 'run-to': {
      const place = readPlace(value.place);
      return isInt(value.stop, 1) && place ? { type: 'run-to', stop: value.stop, place } : null;
    }
    case 'request': {
      const { request, what, stop } = value;
      if (!isInt(request, 1)) return null;
      if (what === 'image') return { type: 'request', request, what: 'image' };
      if (what === 'view-lane') {
        return typeof value.on === 'boolean' ? { type: 'request', request, what, on: value.on } : null;
      }
      if (what === 'text' || what === 'trace') return { type: 'request', request, what };
      if (what === 'assist' || what === 'assist-input') {
        const { test } = value;
        if (typeof test !== 'string' || !test || test.length > MAX_ASSIST_TEST_ID) return null;
        if (what === 'assist')
          return typeof value.on === 'boolean' ? { type: 'request', request, what, test, on: value.on } : null;
        const events = readViewInput(value.events);
        return typeof events === 'string' ? null : { type: 'request', request, what, test, events };
      }
      if (typeof what !== 'string') return null;
      if (!isIntent(what) && !(QUERIES as readonly string[]).includes(what)) return unknown(`request ${what}`);
      if (!isInt(stop, 1)) return null;
      if (isIntent(what) || what === 'requests' || what === 'front') return { type: 'request', request, what, stop };
      if (what === 'mock') return isInt(value.id, 1) ? { type: 'request', request, what, stop, id: value.id } : null;
      if (what === 'view')
        return typeof value.on === 'boolean' ? { type: 'request', request, what, stop, on: value.on } : null;
      if (what === 'input') {
        const events = readViewInput(value.events);
        return typeof events === 'string' ? null : { type: 'request', request, what, stop, events };
      }
      if (what === 'pick-at') {
        const { x, y } = value;
        return isViewPoint(x, y) ? { type: 'request', request, what, stop, x: x as number, y: y as number } : null;
      }
      if (what === 'snapshot') {
        const { depth, image } = value;
        if ((depth !== null && (!isInt(depth, 1) || depth > MAX_SNAPSHOT_DEPTH)) || typeof image !== 'boolean') {
          return null;
        }
        return { type: 'request', request, what, stop, depth: depth as number | null, image };
      }
      if (what === 'act') {
        const act = readAct(value);
        return act ? { type: 'request', request, what, stop, ...act } : null;
      }
      if (what === 'ref-locator') {
        return isSnapshotRef(value.ref) ? { type: 'request', request, what, stop, ref: value.ref } : null;
      }
      if (what === 'bind') {
        return typeof value.on === 'boolean' ? { type: 'request', request, what, stop, on: value.on } : null;
      }
      const { locator } = value;
      return locator === null || isLocatorText(locator)
        ? { type: 'request', request, what: 'locator', stop, locator }
        : null;
    }
    case 'events':
      return typeof value.on === 'boolean' ? { type: 'events', on: value.on } : null;
    case 'layers': {
      const layers = readLaneLayers(value.layers);
      return layers ? { type: 'layers', layers } : null;
    }
    case 'positions':
      return typeof value.on === 'boolean' ? { type: 'positions', on: value.on } : null;
    case 'share': {
      if (typeof value.on !== 'boolean') return null;
      return isInt(value.after, 1)
        ? { type: 'share', on: value.on, after: value.after }
        : { type: 'share', on: value.on };
    }
    default:
      return typeof value.type === 'string' && value.type ? unknown(value.type) : null;
  }
}

/**
 * An act's element, action and value, checked: a fill's text (at most `MAX_ACT_VALUE` characters), a press's key (one
 * `isViewKeyCombo` takes), a select's option (one line, at most `MAX_ACT_VALUE`); none for a click, a check or an
 * uncheck. Null when it is not one.
 */
export function readAct(value: unknown): { ref: string; action: RunActAction; value: string | null } | null {
  if (!isObject(value) || !isSnapshotRef(value.ref)) return null;
  const action = value.action;
  if (typeof action !== 'string' || !(RUN_ACT_ACTIONS as readonly string[]).includes(action)) return null;
  const given = value.value;
  switch (action as RunActAction) {
    case 'fill':
      return typeof given === 'string' && given.length <= MAX_ACT_VALUE
        ? { ref: value.ref, action: 'fill', value: given }
        : null;
    case 'press':
      return isViewKeyCombo(given) ? { ref: value.ref, action: 'press', value: given } : null;
    case 'select':
      return typeof given === 'string' && given.length <= MAX_ACT_VALUE && !/[\r\n\0]/.test(given)
        ? { ref: value.ref, action: 'select', value: given }
        : null;
    default:
      return given === null || given === undefined
        ? { ref: value.ref, action: action as RunActAction, value: null }
        : null;
  }
}

/** How a run ended, as Playwright's runner says it; `other` for a status of a newer Playwright. */
export type RunEndStatus = 'passed' | 'failed' | 'timedout' | 'interrupted' | 'other';

const RUN_END_STATUSES: readonly string[] = ['passed', 'failed', 'timedout', 'interrupted'];

/**
 * Why a test ended at a stop (End the test) is skipped, as the `skip` annotation of its attempt reads: the reporter's
 * `testInfo.skip(true, ENDED_AT_STOP_REASON)`. A result carrying it is marked ended at a stop wherever it shows, its
 * status staying `skipped`.
 */
export const ENDED_AT_STOP_REASON = 'Ended from Piwi';

/** Whether a result's annotations hold the skip of a test ended at a stop (`ENDED_AT_STOP_REASON`). */
export function endedAtStopIn(
  annotations: ReadonlyArray<{ type: string; description?: string | null }> | null | undefined,
): boolean {
  return (annotations ?? []).some((a) => a.type === 'skip' && a.description === ENDED_AT_STOP_REASON);
}

/**
 * The annotation of an attempt a person assisted while it ran (Assist): their input reached its page, so its outcome
 * says nothing of the test's own stability, and the dashboard keeps it out of flaky scores.
 */
export const ASSISTED_ANNOTATION = 'piwi-assisted';

/** What the annotation of an assisted attempt says (`ASSISTED_ANNOTATION`). */
export const ASSISTED_DESCRIPTION = 'A person’s input reached the page while the test ran (Assist).';

/** Whether a result's annotations hold the mark of an attempt a person assisted (`ASSISTED_ANNOTATION`). */
export function assistedIn(
  annotations: ReadonlyArray<{ type: string; description?: string | null }> | null | undefined,
): boolean {
  return (annotations ?? []).some((a) => a.type === ASSISTED_ANNOTATION);
}

/**
 * How many of a run's tests ended, each once, by the outcome of its last attempt: `done` counts them all, `failed`,
 * `flaky` (passed after a failed attempt) and `skipped` those of each outcome; the others passed. `endedAtStop` counts
 * those of `skipped` whose last attempt was ended at a stop (`ENDED_AT_STOP_REASON`); absent from a reporter that
 * predates it.
 */
export interface RunCounts {
  done: number;
  failed: number;
  flaky: number;
  skipped: number;
  endedAtStop?: number;
}

/**
 * A run's page on the instance it reports to: its number there (`id`, as `#78`) and its address (`url`), under the
 * instance's public address when the instance names one. The longest address kept is `MAX_RUN_PAGE_URL` characters.
 */
export interface RunPage {
  id: number;
  url: string;
}

export const MAX_RUN_PAGE_URL = 2048;

/**
 * A run's page, field by field: a positive number and an http(s) address with no space, quote, control character or
 * credentials; null when it is not one.
 */
export function readRunPage(value: unknown): RunPage | null {
  if (!isObject(value)) return null;
  const { id, url } = value;
  if (!isInt(id, 1) || typeof url !== 'string' || url.length > MAX_RUN_PAGE_URL) return null;
  // eslint-disable-next-line no-control-regex -- matches the control characters an address must not hold
  if (!/^https?:\/\/[^\s"'<>`\\\u0000-\u001f\u007f]+$/.test(url) || !isPageUrl(url)) return null;
  return { id, url };
}

/** The hosts of this machine, whose pages a host links whatever instance they are: the desktop app's, a local one. */
const THIS_MACHINE = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a run's page (`readRunPage`) is a page a host may link: on this machine, or under the origin of one of the
 * `instances` the host itself connects to. A page a run's process names elsewhere is not shown: that process is the
 * test's, whose code may name any address.
 */
export function isPageOfInstance(url: string, instances: Iterable<string | null | undefined>): boolean {
  let page: URL;
  try {
    page = new URL(url);
  } catch {
    return false;
  }
  if (THIS_MACHINE.has(page.hostname)) return true;
  for (const instance of instances) {
    if (!instance) continue;
    try {
      if (new URL(instance).origin === page.origin) return true;
    } catch {
      // Not an address: it names no instance.
    }
  }
  return false;
}

/** The longest title and error a `run-end`'s first failure carries, in characters: a longer one is cut. */
export const MAX_RUN_FAILURE_TEXT = 500;

/** The longest browser server address a `browser-cost` names (`host:port`). */
export const MAX_BROWSER_SERVER = 300;

/** The most workers a `run-cost` names. */
export const MAX_RUN_COST_WORKERS = 256;

/**
 * What a worker process of the run and the processes under it (its browsers) cost the machine, as the run's process
 * last read it: the CPU they used, in cores (1 for one core busy the whole second), and the memory they hold, in bytes,
 * as the run measures it (`RunCost.memory`), null before it was read.
 */
export interface RunWorkerCost {
  pid: number;
  cpu: number;
  memoryBytes: number | null;
}

/** Each worker's cost, and how the run's process measures memory: PSS on Linux, resident memory elsewhere. */
export interface RunCost {
  memory: 'pss' | 'rss' | null;
  workers: RunWorkerCost[];
}

/** A `run-cost`'s cost, field by field; null when it is not one. */
export function readRunCost(value: Record<string, unknown>): RunCost | null {
  const { memory, workers } = value;
  if (memory !== 'pss' && memory !== 'rss' && memory !== null) return null;
  if (!Array.isArray(workers) || workers.length > MAX_RUN_COST_WORKERS) return null;
  const read: RunWorkerCost[] = [];
  for (const worker of workers) {
    if (!isObject(worker) || !isInt(worker.pid, 0)) return null;
    const { cpu, memoryBytes } = worker;
    if (typeof cpu !== 'number' || !Number.isFinite(cpu) || cpu < 0 || cpu > 4096) return null;
    if (memoryBytes !== null && !isInt(memoryBytes, 0)) return null;
    read.push({ pid: worker.pid, cpu, memoryBytes });
  }
  return { memory, workers: read };
}

/**
 * What the run's own process (the reporter in Playwright's runner) sends the hub, on a connection of its own to the
 * socket its workers reach (`PIWI_RUN_CHANNEL`), from its `onBegin` to its `onEnd`. `run-begin` is its first line: the
 * channel's token, the run's ref and working directory, the process and the versions as a worker's `run-attach` names
 * them, how many tests the run (or this shard of it) holds (`total`, its repeats included), how many workers it may
 * start, its shard (null for none), and `runner` for a run an editor's own test runner started, as a worker's
 * `run-attach` says it (absent otherwise). `run-page` names the run's page on the instance once the run's process
 * knows it (at its start from the global setup, else as its stream opens), and again when the stream opens another
 * run than the global setup's: the hub keeps the last.
 * `run-progress` follows each test that ended for good, at most four times a
 * second; `run-cost` says what each worker process and its browsers cost the machine, once a second while the run's
 * process measures it, by process id (`RunCost`): a hub that predates it leaves the line unread; `run-end` says how the run ended, its counts, and its first failure (the test's title and the first line of
 * its error, each through `hideSecretsInText`; null for none), before the connection closes. A hub that predates them
 * closes the connection at its first line, and the run goes on as without it.
 */
export type RunMainToHub =
  | {
      type: 'run-begin';
      token: string;
      ref: string;
      cwd: string;
      pid: number;
      playwright: string;
      reporter: string;
      total: number;
      workers: number;
      shard: { current: number; total: number } | null;
      runner?: true;
    }
  | ({ type: 'run-page' } & RunPage)
  /** A teammate asks to watch the run (`LiveAsk`): the hub's tool asks the developer. */
  | ({ type: 'run-ask' } & LiveAsk)
  | ({ type: 'run-progress' } & RunCounts)
  | ({ type: 'run-cost' } & RunCost)
  | ({
      type: 'run-end';
      status: RunEndStatus;
      failure: { title: string; error: string | null } | null;
    } & RunCounts);

/**
 * The counts of a message, checked: each a whole number, none above `done`; null when one is not. `endedAtStop` is
 * kept when it is a whole number within `skipped`, and left out otherwise.
 */
function readCounts(value: Record<string, unknown>): RunCounts | null {
  const { done, failed, flaky, skipped } = value;
  if (!isInt(done, 0) || !isInt(failed, 0) || !isInt(flaky, 0) || !isInt(skipped, 0)) return null;
  if (failed + flaky + skipped > done) return null;
  return { done, failed, flaky, skipped, ...endedAtStopWithin(value.endedAtStop, skipped) };
}

/** `endedAtStop` as a count may hold it: a whole number within `skipped`; nothing otherwise. */
export function endedAtStopWithin(value: unknown, skipped: number): { endedAtStop?: number } {
  return isInt(value, 0) && value <= skipped ? { endedAtStop: value } : {};
}

/** What the hub tells the run's own process: the developer's answer to a teammate's ask to watch. */
export type HubToMain = { type: 'ask-answer' } & LiveAskAnswer;

/** A line the hub sent the run's own process; null when it is not one. */
export function parseHubToMain(line: string): HubToMain | null {
  const value = readJson(line);
  if (!value || value.type !== 'ask-answer') return null;
  const answer = parseLiveAskAnswer(value);
  return answer ? { type: 'ask-answer', ...answer } : null;
}

/** A line the run's own process sent, checked field by field; null when it is not one. */
export function parseRunMainToHub(line: string): RunMainToHub | null {
  const value = readJson(line);
  if (!value) return null;
  switch (value.type) {
    case 'run-begin': {
      const { token, ref, cwd, pid, total, workers, shard } = value;
      if (typeof token !== 'string' || typeof ref !== 'string' || !/^[\w-]{1,64}$/.test(ref)) return null;
      if (!filePath(cwd) || !isInt(pid, 0) || !isInt(total, 0) || !isInt(workers, 1)) return null;
      const shardOf =
        isObject(shard) && isInt(shard.current, 1) && isInt(shard.total, 1) && shard.current <= shard.total
          ? { current: shard.current, total: shard.total }
          : null;
      if (shard !== null && !shardOf) return null;
      return {
        type: 'run-begin',
        token,
        ref,
        cwd,
        pid,
        playwright: text(value.playwright, 64) ?? '',
        reporter: text(value.reporter, 64) ?? '',
        total,
        workers,
        shard: shardOf,
        ...(value.runner === true ? { runner: true as const } : {}),
      };
    }
    case 'run-page': {
      const page = readRunPage(value);
      return page ? { type: 'run-page', ...page } : null;
    }
    case 'run-ask': {
      const ask = parseLiveAsk(value);
      return ask ? { type: 'run-ask', ...ask } : null;
    }
    case 'run-progress': {
      const counts = readCounts(value);
      return counts ? { type: 'run-progress', ...counts } : null;
    }
    case 'run-cost': {
      const cost = readRunCost(value);
      return cost ? { type: 'run-cost', ...cost } : null;
    }
    case 'run-end': {
      const counts = readCounts(value);
      if (!counts || typeof value.status !== 'string') return null;
      const { failure } = value;
      let first: { title: string; error: string | null } | null = null;
      if (failure !== null) {
        if (!isObject(failure) || typeof failure.title !== 'string' || !failure.title.trim()) return null;
        if (failure.error !== null && typeof failure.error !== 'string') return null;
        first = {
          title: failure.title.slice(0, MAX_RUN_FAILURE_TEXT),
          error: failure.error === null ? null : failure.error.slice(0, MAX_RUN_FAILURE_TEXT),
        };
      }
      const status = RUN_END_STATUSES.includes(value.status) ? (value.status as RunEndStatus) : 'other';
      return { type: 'run-end', status, failure: first, ...counts };
    }
    default:
      return null;
  }
}

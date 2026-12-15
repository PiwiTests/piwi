/**
 * What the run page reads of a live run's live view: whether the run holds a key (`live-view`), and each connected
 * worker's state, which the run's event stream carries (`live-worker`). The page's watch of the run
 * (`/api/test-runs/:id/live-view/watch`) and the worker's side of the protocol are `@piwitests/core/live-view`'s.
 */
import type { LiveControlCommand, LiveStop, LiveViewEnd, LiveWorkerId } from '@piwitests/core/live-view';

export {
  liveWorkerKey,
  type LiveCall,
  type LiveCallLog,
  type LiveStop,
  type LiveTestOutcome,
  type LiveViewEnd,
  type LiveViewerMessage,
} from '@piwitests/core/live-view';

/**
 * A worker of a live run as the run page knows it: its lane (`slot`, from a reporter that says it), whether it is
 * connected, and its test's stop while it holds. A CI worker that can hold a failing test for its controllers says so
 * (`holds`), with the names of the controllers its held stop is held for (`heldFor`, none when the instance knows no
 * names); one that can pause its test for them too says so (`pauses`), with the name of who paused it (`pausedBy`,
 * absent when the instance knows none).
 */
export interface LiveWorkerState {
  shard: number | null;
  worker: number;
  slot?: number;
  connected: boolean;
  paused: LiveStop | null;
  holds?: boolean;
  heldFor?: string[];
  pauses?: boolean;
  pausedBy?: string;
  /** A Pause the worker was sent and has not stopped for yet, with who asked it when known. */
  pauseAsked?: { by?: string };
  /** Why the worker dropped the last Pause it was asked, until the next Pause or stop. */
  pauseDropped?: string;
  /**
   * Counts each change of its pause state as the instance saw it (a Pause asked, taken, dropped, a stop, Resume or End
   * the test): a state that comes back, a Pause dropped again for the same reason, is another.
   */
  pauseSeq?: number;
}

/**
 * Whether a live run holds a live view key on the instance, as its event stream says it (`live-view`): its project's
 * live view applies to it. A CI run's workers stream with it at once; those of a run outside CI only once its
 * developer shares it, so until then the run page says how (**Not shared live**), and offers **Ask to watch** to a
 * viewer who may ask (`canAsk`), with their latest ask (`ask`).
 */
export interface LiveViewRunState {
  keyed: boolean;
  /** Whether the project's live view is on now: off, the run page says so whatever the run holds. */
  enabled: boolean;
  /**
   * Whether this viewer may ask the run's developer to share it: a signed-in person, in a project that takes asks to
   * watch, of a running run outside CI that holds a key. The run's stream sets it for each viewer.
   */
  canAsk?: boolean;
  /** This viewer's latest ask to watch the run, null for none. The run's stream sets it for each viewer. */
  ask?: LiveAskView | null;
}

/**
 * A person's latest ask to watch a run that is not shared live (**Ask to watch**), as their run page shows it: in
 * `ask` of the run stream's `live-view` event, and in its `live-ask` event as it changes, which only the person who
 * asked hears.
 */
export interface LiveAskView {
  id: string;
  /** Who asked, as the developer reads it. */
  by: string;
  /** The developer's answer: none yet, `not-now`, or `shared` once a worker of the run streams. */
  answer: 'not-now' | 'shared' | null;
  /** How long before this person may ask again, in milliseconds, when the view was sent: 0 when they may now. */
  waitMs: number;
}

/**
 * Whether a run is one CI runs, whose workers stream as soon as the run holds a key: the reporter recorded the CI
 * that runs it (`metadata.ci`). Any other run streams only once its developer shares it.
 */
export function isCiRun(metadata: unknown): boolean {
  const ci = metadata && typeof metadata === 'object' ? (metadata as { ci?: unknown }).ci : null;
  return !!ci;
}

/**
 * How the run page names a worker: by its lane, counted from 1 (`worker 2`), which a worker Playwright starts again
 * after a failure keeps, else by its index from a reporter that does not say its lane; and its shard in a sharded run.
 */
export function liveWorkerName(id: LiveWorkerId): string {
  const name = id.slot === undefined ? `worker ${id.worker}` : `worker ${id.slot + 1}`;
  return id.shard === null ? name : `${name} of shard ${id.shard}`;
}

/** The most tiles a watch hides by name: as many workers as a run's live view holds. */
export const MAX_HIDDEN_TILES = 64;

const WORKER_KEY = /^(\d{1,5})?:\d{1,6}$/;

/**
 * The tiles a watch hides (`hidden` of a change): a list of `liveWorkerKey` values, `MAX_HIDDEN_TILES` at most, each
 * once; null for anything else.
 */
export function readHiddenTiles(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_HIDDEN_TILES) return null;
  if (!value.every((key) => typeof key === 'string' && WORKER_KEY.test(key))) return null;
  return [...new Set(value as string[])];
}

/** A worker's lane in a run: its shard (null when the run is not sharded) and its slot, Playwright's `parallelIndex`. */
export interface LiveLane {
  shard: number | null;
  slot: number;
}

/**
 * The `?watch=` value of the run page's address that opens the live view of a lane: the worker's number as the page
 * names it (`2` for worker 2), after its shard in a sharded run (`3.2` for worker 2 of shard 3).
 */
export function liveWatchAddress(lane: LiveLane): string {
  return lane.shard === null ? String(lane.slot + 1) : `${lane.shard}.${lane.slot + 1}`;
}

/** The lane a `?watch=` value names, or null when it names none. */
export function parseLiveWatchAddress(value: unknown): LiveLane | null {
  if (typeof value !== 'string') return null;
  const match = /^(?:(\d{1,4})\.)?(\d{1,5})$/.exec(value.trim());
  if (!match) return null;
  const shard = match[1] === undefined ? null : Number(match[1]);
  const number = Number(match[2]);
  if (number < 1 || number > 10_000 || (shard !== null && shard < 1)) return null;
  return { shard, slot: number - 1 };
}

/** The sentence a view says as it ends. */
export const LIVE_VIEW_END_TEXT: Record<LiveViewEnd, string> = {
  'test-ended': 'The test ended.',
  'worker-left': 'The worker left the run.',
  'run-ended': 'The run ended.',
  off: "The project's live view was turned off.",
  replaced: 'You opened another view of this run in its place.',
  unshared: 'The developer stopped sharing this run from their machine.',
};

/** What a view says while its watch is quiet: its streams bring nothing, not even the instance's heartbeat. */
export const LIVE_WATCH_QUIET_TEXT =
  'Nothing has come from the instance for 35 seconds, not even its heartbeat: a proxy in front of it is probably holding the stream back. Its buffering needs to be off (proxy_buffering off in nginx).';

/** What **Let it go** answers, on the instance and in the demo: the project's setting off, nothing held, and done. */
export const LET_GO_SETTING_OFF =
  "The project's setting is off: a Project admin turns on Hold a failing CI test in Project → Settings → Live view.";
export const LET_GO_NOT_HELD = 'This worker holds no failing test now.';
export const LET_GO_DONE = 'The test goes on: it tears down as it would have, its result unchanged.';

/**
 * What **Pause**, **Resume** and **End the test** of a CI test answer, on the instance and in the demo: the project's
 * setting off, a worker that cannot pause, a test at a stop or not paused, and each done.
 */
export const PAUSE_SETTING_OFF =
  "The project's setting is off: a Project admin turns on Let controllers pause a CI test in Project → Settings → Live view.";
export const CONTROL_CANNOT_PAUSE = "This worker's reporter cannot pause its test: update @piwitests/reporter.";
export const CONTROL_STOPPED = "This worker's test stands at a stop already.";

/** What a second Pause answers while the worker has not stopped for the first: who asked it, when known. */
export function pauseAskedAlready(by: string | null): string {
  return by ? `A Pause is already asked by ${by}.` : 'A Pause is already asked.';
}
export const CONTROL_NOT_PAUSED = "This worker's test is not paused now.";
export const CONTROL_DONE: Record<LiveControlCommand, string> = {
  pause: 'The test pauses before its next call.',
  resume: 'The test goes on.',
  end: 'The test fails here, ended from Piwi: its retries run as after any failure.',
};

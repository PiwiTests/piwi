/**
 * A run's timeline: its attempts as the hub tells them (`attempt`, `@piwitests/core/run-hub`), kept by their number,
 * and laid out as one row per lane, each attempt a bar placed by when it began and ended, with the axis' ticks.
 */
import type { HubAttempt } from '@piwitests/core/run-hub';

/** A run's attempts: when the run began (the hub's `started`), and its attempts in their order, by number. */
export interface RunAttempts {
  started: number;
  attempts: readonly HubAttempt[];
}

/** The least span a timeline shows, in ms: a run's first seconds do not fill the axis. */
export const MIN_TIMELINE_SPAN_MS = 10_000;

/** The steps between two ticks, in seconds: the first that leaves 8 ticks at most. */
const TICK_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600];

/**
 * The attempts of a run with `attempt` taken: in place of the one of its number, else in its order. An attempt of
 * another start (`started`) is of a rerun under the same ref, whose attempts replace those kept; `max` at most, the
 * latest ones.
 */
export function takeAttempt(
  kept: RunAttempts | undefined,
  started: number,
  attempt: HubAttempt,
  max = 2000,
): RunAttempts {
  const attempts = kept && kept.started === started ? [...kept.attempts] : [];
  let at = attempts.length;
  while (at > 0 && attempts[at - 1]!.n > attempt.n) at--;
  if (at > 0 && attempts[at - 1]!.n === attempt.n) attempts[at - 1] = attempt;
  else attempts.splice(at, 0, attempt);
  return { started, attempts: attempts.slice(-max) };
}

/** An attempt on the timeline: where its bar begins and how wide it is, each a fraction of the axis. */
export interface TimelineBar {
  attempt: HubAttempt;
  left: number;
  width: number;
}

/** A lane's row of the timeline: its attempts, in their order. */
export interface TimelineRow {
  lane: number;
  bars: TimelineBar[];
}

/** A tick of the axis: the seconds since the run began it marks, and where, a fraction of the axis. */
export interface TimelineTick {
  seconds: number;
  left: number;
}

/** A run's timeline as it stands at `now`: how long its axis is (ms), its rows by lane, and its ticks. */
export interface Timeline {
  span: number;
  rows: TimelineRow[];
  ticks: TimelineTick[];
}

/**
 * The timeline of a run's attempts at `now` (ms since the epoch): the axis from the run's start to `now`, or to the
 * last attempt's end once none runs (`MIN_TIMELINE_SPAN_MS` at least); an attempt that runs reaches `now`.
 */
export function timelineOf(kept: RunAttempts, now: number): Timeline {
  const { started, attempts } = kept;
  const running = attempts.some((attempt) => attempt.ended === null);
  const last = Math.max(started, ...attempts.map((attempt) => attempt.ended ?? attempt.began));
  const end = running ? Math.max(now, last) : last;
  const span = Math.max(end - started, MIN_TIMELINE_SPAN_MS);
  const lanes = [...new Set(attempts.map((attempt) => attempt.lane))].sort((a, b) => a - b);
  const rows = lanes.map((lane) => ({
    lane,
    bars: attempts
      .filter((attempt) => attempt.lane === lane)
      .map((attempt) => {
        const began = Math.max(attempt.began, started);
        return {
          attempt,
          left: (began - started) / span,
          width: Math.max(0, (attempt.ended ?? end) - began) / span,
        };
      }),
  }));
  const step = TICK_STEPS.find((s) => span / 1000 / s <= 8) ?? TICK_STEPS[TICK_STEPS.length - 1]!;
  const ticks: TimelineTick[] = [];
  for (let seconds = 0; seconds * 1000 <= span; seconds += step) ticks.push({ seconds, left: (seconds * 1000) / span });
  return { span, rows, ticks };
}

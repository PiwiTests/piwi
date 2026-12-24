/**
 * What a run did beside each of its tests, read from its `setupSteps`: the config's global setup, the tests as a
 * whole, the global teardown and the reporters listed before Piwi's, each a step of the category `phase`, with the
 * steps `piwiStep` names in them (category `step`). A run of an older reporter, or one that did nothing but its tests,
 * has none. The shards of a run each have their own phases.
 */
import { RUN_PHASES, type RunPhaseName } from '@piwitests/core/wire';

export type { RunPhaseName };

/** How long each phase of a run took, in milliseconds; null for a phase the run does not name. */
export type RunPhaseDurations = Record<RunPhaseName, number | null>;

/** The part of a step outside any test its phase is read from. */
interface PhaseStep {
  category?: unknown;
  phase?: unknown;
  duration?: unknown;
}

/** The short name of each phase, as the run page and the trend chart show it. */
export const RUN_PHASE_LABELS: Record<RunPhaseName, string> = {
  setup: 'Setup',
  tests: 'Tests',
  teardown: 'Teardown',
  reporters: 'Reporters',
};

/** Whether a step outside any test is a phase of the run or a step named in one, rather than a hook of a worker. */
export function isRunPhaseStep(step: PhaseStep): boolean {
  return (step.category === 'phase' || step.category === 'step') && RUN_PHASES.includes(step.phase as RunPhaseName);
}

/**
 * How long each phase of a run took. The shards of a sharded run go through theirs side by side, so each phase counts
 * as long as the shard that spent the most on it: what the run waited for it.
 */
export function runPhaseDurations(setupSteps: unknown): RunPhaseDurations {
  const durations: RunPhaseDurations = { setup: null, tests: null, teardown: null, reporters: null };
  if (!Array.isArray(setupSteps)) return durations;
  for (const step of setupSteps as Array<PhaseStep | null>) {
    if (!step || step.category !== 'phase' || !isRunPhaseStep(step)) continue;
    const { duration } = step;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) continue;
    const phase = step.phase as RunPhaseName;
    durations[phase] = Math.max(durations[phase] ?? 0, duration);
  }
  return durations;
}

/** The phases and named steps of one Run row, each step with the lane it takes under the phases, from 0. */
export interface RunRowSteps<T> {
  phases: T[];
  steps: Array<{ step: T; lane: number }>;
  /** Lanes the steps take: as many as ever run at the same time. */
  stepLanes: number;
}

/** How far from what the run did before it a phase can start; one further away came in another unit of time. */
const PHASE_REACH_MS = 24 * 60 * 60 * 1000;

/**
 * How far outside the run's phases a named step can be: one measured elsewhere may come with another clock's time, off
 * by a time zone.
 */
const STEP_REACH_MS = 30 * 60 * 1000;

/**
 * The run's phases and the steps named in them, by shard (null for a run that is not sharded), with the earliest start
 * among them (Infinity when there are none): the Run rows of the workers timeline and of the Perfetto export.
 * `firstTestAt` is the first test's start in epoch ms, Infinity for a run stopped before its tests. The steps take at
 * most `maxLanes` lanes; past them, one shares the lane that frees up first. The hooks of the workers among
 * `setupSteps` are left out.
 */
export function layOutRunRows<
  T extends { category: string; phase?: string; startedAt: number; duration: number; shardIndex?: number | null },
>(
  setupSteps: readonly T[],
  firstTestAt: number,
  maxLanes = Infinity,
): { byShard: Map<number | null, RunRowSteps<T>>; start: number } {
  const timed = setupSteps
    .filter((step) => isRunPhaseStep(step) && Number.isFinite(step.startedAt))
    .sort((a, b) => a.startedAt - b.startedAt || (b.duration || 0) - (a.duration || 0));
  const phases = timed.filter((step) => step.category === 'phase');
  const endOf = (step: T) => step.startedAt + (step.duration || 0);

  let first = Number.isFinite(firstTestAt) ? firstTestAt : ((phases[0] ?? timed[0])?.startedAt ?? Infinity);
  let last = first;
  const near = (step: T, reach: number) => endOf(step) >= first - reach && step.startedAt <= last + reach;
  const byShard = new Map<number | null, RunRowSteps<T>>();
  let start = Infinity;
  const rowOf = (step: T): RunRowSteps<T> => {
    start = Math.min(start, step.startedAt);
    const shard = step.shardIndex ?? null;
    let row = byShard.get(shard);
    if (!row) {
      row = { phases: [], steps: [], stepLanes: 0 };
      byShard.set(shard, row);
    }
    return row;
  };

  for (const phase of phases) {
    if (!near(phase, PHASE_REACH_MS)) continue;
    first = Math.min(first, phase.startedAt);
    last = Math.max(last, endOf(phase));
    rowOf(phase).phases.push(phase);
  }

  /** Where each lane of a shard's steps ends. */
  const laneEnds = new Map<RunRowSteps<T>, number[]>();
  for (const step of timed) {
    if (step.category === 'phase' || !near(step, STEP_REACH_MS)) continue;
    const row = rowOf(step);
    const ends = laneEnds.get(row) ?? [];
    laneEnds.set(row, ends);
    let lane = ends.findIndex((end) => end <= step.startedAt);
    if (lane < 0) lane = ends.length < maxLanes ? ends.length : ends.indexOf(Math.min(...ends));
    ends[lane] = Math.max(ends[lane] ?? 0, endOf(step));
    row.steps.push({ step, lane });
    row.stepLanes = ends.length;
  }
  return { byShard, start };
}

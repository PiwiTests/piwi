/**
 * Per-project targets: a goal on a metric of the catalog ("test pass rate at
 * least 98 %"), stored as the `targets` JSON column of `projects`. A target is
 * met or missed over a period; the stat tiles, the portfolio, the insights,
 * the metric widget and the quality report read the verdicts from here.
 */
import { z } from 'zod';
import { getMetric, type MetricId } from './metrics';

export interface ProjectTargets {
  /** Test pass rate at least this percentage. */
  testPassRate?: number;
  /** At most this many flaky tests in the period. */
  maxFlakyTests?: number;
  /** At most this many wasted CI minutes per week (scaled to the period's length). */
  maxWastedMinutesPerWeek?: number;
  /** The oldest open failure cluster at most this many days old. */
  maxOpenClusterAgeDays?: number;
  /** The median time to fix at most this many days. */
  maxMedianTimeToFixDays?: number;
}

export type TargetKey = keyof ProjectTargets;

export interface TargetDef {
  key: TargetKey;
  metric: MetricId;
  /** `min`: the value must reach the target; `max`: it must stay at or under it. */
  direction: 'min' | 'max';
  /** Sentence case, as the target form shows it. */
  label: string;
  /** The target's unit suffix in the form. */
  suffix: string;
  /** Whether the target is a weekly amount, scaled to the length of the period it is read over. */
  perWeek?: boolean;
  max: number;
}

export const TARGET_DEFS: readonly TargetDef[] = [
  {
    key: 'testPassRate',
    metric: 'test-pass-rate',
    direction: 'min',
    label: 'Test pass rate at least',
    suffix: '%',
    max: 100,
  },
  {
    key: 'maxFlakyTests',
    metric: 'flaky-tests',
    direction: 'max',
    label: 'Flaky tests at most',
    suffix: 'tests',
    max: 100_000,
  },
  {
    key: 'maxWastedMinutesPerWeek',
    metric: 'wasted-ci-minutes',
    direction: 'max',
    label: 'Wasted CI minutes per week at most',
    suffix: 'min',
    perWeek: true,
    max: 1_000_000,
  },
  {
    key: 'maxOpenClusterAgeDays',
    metric: 'oldest-open-failure-cause',
    direction: 'max',
    label: 'Oldest open failure cluster at most',
    suffix: 'days',
    max: 3650,
  },
  {
    key: 'maxMedianTimeToFixDays',
    metric: 'median-time-to-fix',
    direction: 'max',
    label: 'Median time to fix at most',
    suffix: 'days',
    max: 3650,
  },
];

const targetValue = (max: number) => z.number().finite().min(0).max(max).nullable().optional();

export const projectTargetsSchema = z.object(
  Object.fromEntries(TARGET_DEFS.map((d) => [d.key, targetValue(d.max)])) as Record<
    TargetKey,
    ReturnType<typeof targetValue>
  >,
);

/**
 * Targets from outside (a form, an API call), checked: unknown keys dropped,
 * empty values removed. Null when no target is left. Throws a zod error on a
 * value out of range.
 */
export function normalizeProjectTargets(raw: unknown): ProjectTargets | null {
  if (raw == null) return null;
  const parsed = projectTargetsSchema.parse(raw);
  const out: ProjectTargets = {};
  for (const def of TARGET_DEFS) {
    const value = parsed[def.key];
    if (typeof value === 'number') out[def.key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Targets as stored, tolerating a missing or malformed column. */
export function readProjectTargets(raw: unknown): ProjectTargets {
  if (!raw || typeof raw !== 'object') return {};
  const out: ProjectTargets = {};
  for (const def of TARGET_DEFS) {
    const value = (raw as Record<string, unknown>)[def.key];
    if (typeof value === 'number' && Number.isFinite(value)) out[def.key] = value;
  }
  return out;
}

/** The target definition of a metric, when the metric carries one. */
export function targetDefForMetric(metric: MetricId): TargetDef | undefined {
  return TARGET_DEFS.find((d) => d.metric === metric);
}

/** A target read over a period: a weekly amount scaled to the period's length. */
export function targetForPeriod(def: TargetDef, value: number, periodDays: number): number {
  if (!def.perWeek) return value;
  return Math.round(((value * Math.max(periodDays, 1)) / 7) * 10) / 10;
}

/** Whether a value meets a target; null when there is no value to judge. */
export function targetMet(def: TargetDef, target: number, actual: number | null): boolean | null {
  if (actual === null) return null;
  return def.direction === 'min' ? actual >= target : actual <= target;
}

/** One project's target over a period, met or missed. */
export interface ProjectTargetVerdict {
  projectId: number;
  projectName: string;
  key: TargetKey;
  metric: MetricId;
  direction: 'min' | 'max';
  /** The target as the project stores it (per week for a weekly target). */
  stored: number;
  /** The target over the period (a weekly target scaled to the period). */
  target: number;
  actual: number | null;
  /** Null when the period has nothing to judge the target on. */
  met: boolean | null;
}

/** A target's value in its metric's unit: `96.2%`, `3 days`, `40 min`, `12`. */
export function targetValueText(metric: MetricId, value: number): string {
  const def = getMetric(metric);
  if (def.unit === 'percent') return `${value}%`;
  if (def.unit === 'days') return `${value} days`;
  if (def.unit === 'minutes') return `${value} min`;
  return String(value);
}

/** `at least 98%`, `at most 5`: a target as a sentence reads it. */
export function targetGoalText(verdict: Pick<ProjectTargetVerdict, 'metric' | 'direction' | 'target'>): string {
  return `${verdict.direction === 'min' ? 'at least' : 'at most'} ${targetValueText(verdict.metric, verdict.target)}`;
}

/** The period a target is watched over for `target.crossed`: the last 7 days, the default scope of each project. */
export const TARGET_WATCH_PERIOD = 'last-7d';

/** A target's last verdict over {@link TARGET_WATCH_PERIOD}: the target as stored, and whether the value met it. */
export interface TargetState {
  stored: number;
  met: boolean;
}

/** Each target's last verdict, stored as the `target_states` JSON column of `projects`. */
export type TargetStates = Partial<Record<TargetKey, TargetState>>;

/**
 * The verdicts that crossed their target since the stored states, and the states to store. A crossing is a verdict
 * that differs from the last one on the same target: a new or changed target, and a verdict with nothing to judge,
 * cross nothing. A target the project no longer sets leaves the states.
 */
export function targetCrossings(
  stored: unknown,
  verdicts: ProjectTargetVerdict[],
): { crossings: ProjectTargetVerdict[]; states: TargetStates } {
  const previous = (stored && typeof stored === 'object' ? stored : {}) as Record<string, Partial<TargetState>>;
  const states: TargetStates = {};
  const crossings: ProjectTargetVerdict[] = [];
  for (const verdict of verdicts) {
    const last = previous[verdict.key];
    const known =
      last && last.stored === verdict.stored && typeof last.met === 'boolean' ? (last as TargetState) : null;
    if (verdict.met === null) {
      if (known) states[verdict.key] = known;
      continue;
    }
    states[verdict.key] = { stored: verdict.stored, met: verdict.met };
    if (known && known.met !== verdict.met) crossings.push(verdict);
  }
  return { crossings, states };
}

/**
 * A run's duration as `test_runs.duration` stores it: a 32-bit integer of milliseconds on PostgreSQL, about 24.8 days
 * at most. A duration a client sends that is not a finite number is refused with a 400 (`runDurationSchema`,
 * `runDurationProblem`); any other duration, sent or measured, is stored in whole milliseconds held within 0 and
 * `MAX_RUN_DURATION_MS` (`storableRunDuration`, `finishedRunDuration`). It imports only zod and `wire-case-problem.ts`,
 * which imports only zod, so the demo's service worker can import it.
 */
import { z } from 'zod';
import { problem } from './wire-case-problem';

/** The longest duration `test_runs.duration` holds: a 32-bit integer of milliseconds on PostgreSQL. */
export const MAX_RUN_DURATION_MS = 2_147_483_647;

/** A run's duration as a client sends it: a finite number of milliseconds, or none. */
export const runDurationSchema = z.number({ error: 'must be a finite number of milliseconds' }).nullish();

/** What is wrong with the `duration` a client sent, as `duration (<rule>)`; null when it is a number or none. */
export function runDurationProblem(duration: unknown): string | null {
  return problem(runDurationSchema, duration, ['duration']);
}

/** A duration in milliseconds as `test_runs.duration` stores it: rounded, and held within 0 and `MAX_RUN_DURATION_MS`. */
export function storableRunDuration(duration: number): number {
  return Math.min(Math.max(0, Math.round(duration)), MAX_RUN_DURATION_MS);
}

/**
 * The duration a finishing run stores: the one its client sent (checked by `runDurationProblem`), else the time from
 * its start to `now`, as `storableRunDuration` holds it; null for a start that names no time.
 */
export function finishedRunDuration(
  sent: number | null | undefined,
  startTime: Date | string | number,
  now: number = Date.now(),
): number | null {
  if (typeof sent === 'number') return storableRunDuration(sent);
  const elapsed = now - new Date(startTime).getTime();
  return Number.isFinite(elapsed) ? storableRunDuration(elapsed) : null;
}

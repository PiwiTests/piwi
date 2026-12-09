/**
 * A run's duration as `test_runs.duration` stores it: a 32-bit integer of milliseconds on PostgreSQL, about 24.8 days
 * at most. A client's duration outside that range is refused with a 400 (`runDurationSchema`, `runDurationProblem`);
 * one the server measures is held within it (`finishedRunDuration`). It imports nothing but zod, so the demo's service
 * worker can import it.
 */
import { z } from 'zod';
import { problem } from './wire-case-problem';

/** The longest duration `test_runs.duration` holds: a 32-bit integer of milliseconds on PostgreSQL. */
export const MAX_RUN_DURATION_MS = 2_147_483_647;

const RUN_DURATION_RULE = `must be a number of milliseconds from 0 to ${MAX_RUN_DURATION_MS}`;

/** A run's duration as a client sends it: milliseconds from 0 to `MAX_RUN_DURATION_MS`, or none. */
export const runDurationSchema = z
  .number({ error: RUN_DURATION_RULE })
  .min(0, RUN_DURATION_RULE)
  .max(MAX_RUN_DURATION_MS, RUN_DURATION_RULE)
  .nullish();

/** What is wrong with the `duration` a client sent, as `duration (<rule>)`; null when it is one or none. */
export function runDurationProblem(duration: unknown): string | null {
  return problem(runDurationSchema, duration, ['duration']);
}

/**
 * The duration a finishing run stores: the one its client sent (checked by `runDurationProblem`), rounded, else the
 * time from its start to `now`, held within 0 and `MAX_RUN_DURATION_MS`; null for a start that names no time.
 */
export function finishedRunDuration(
  sent: number | null | undefined,
  startTime: Date | string | number,
  now: number = Date.now(),
): number | null {
  if (typeof sent === 'number') return Math.round(sent);
  const elapsed = now - new Date(startTime).getTime();
  return Number.isFinite(elapsed) ? Math.min(Math.max(0, Math.round(elapsed)), MAX_RUN_DURATION_MS) : null;
}

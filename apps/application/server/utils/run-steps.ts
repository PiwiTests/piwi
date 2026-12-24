/**
 * The steps outside any test as `test_runs` stores them: whole in `setup_steps`, with the time of the run's global
 * setup and teardown in columns of their own, which the trends read. It imports what the demo's service worker can.
 */
import { runPhaseDurations } from '#shared/run-phases';
import { storableRunDuration } from './run-duration';

const stored = (duration: number | null): number | null => (duration === null ? null : storableRunDuration(duration));

/** The columns a run's steps outside any test go to; none of them for a run that sent no step. */
export function runStepColumns(setupSteps: unknown[] | null | undefined): {
  setupSteps?: unknown[];
  setupDuration?: number | null;
  teardownDuration?: number | null;
} {
  if (!setupSteps) return {};
  const { setup, teardown } = runPhaseDurations(setupSteps);
  return { setupSteps, setupDuration: stored(setup), teardownDuration: stored(teardown) };
}

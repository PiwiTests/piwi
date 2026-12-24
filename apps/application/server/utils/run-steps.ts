/**
 * The steps outside any test as `test_runs` stores them: whole in `setup_steps`, with the time of the run's global
 * setup and teardown in columns of their own, which the trends read. It imports what the demo's service worker can.
 */
import { runPhaseDurations } from '#shared/run-phases';
import { storableRunDuration } from './run-duration';
import { storableText } from './storable-values';

const stored = (duration: number | null): number | null => (duration === null ? null : storableRunDuration(duration));

/** The columns a run's steps outside any test go to, read from untrusted input; none of them for no list of steps. */
export function runStepColumns(sent: unknown): {
  setupSteps?: unknown[];
  setupDuration?: number | null;
  teardownDuration?: number | null;
} {
  if (!Array.isArray(sent)) return {};
  const setupSteps = storableText(sent.filter((step) => step !== null && typeof step === 'object'));
  const { setup, teardown } = runPhaseDurations(setupSteps);
  return { setupSteps, setupDuration: stored(setup), teardownDuration: stored(teardown) };
}

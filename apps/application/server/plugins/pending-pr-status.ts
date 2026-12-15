import { runEventBus } from '../utils/run-events';
import { pendingStatuses } from '../utils/scm/pending-status';

/**
 * A CI run's pending commit status and check run follow it while it runs (`pending-status.ts`): the first as it
 * starts, then its tally.
 */
export default defineNitroPlugin((nitroApp) => {
  const stopStarted = runEventBus.subscribeGlobal((event) => {
    if (event.type === 'run-started') pendingStatuses.start(event.runId, event.projectId);
  });
  const stopProgress = runEventBus.subscribeRunProgress((progress) => pendingStatuses.progress(progress));
  nitroApp.hooks.hook('close', () => {
    stopStarted();
    stopProgress();
  });
});

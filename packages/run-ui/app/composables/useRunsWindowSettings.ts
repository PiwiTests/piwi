/**
 * The Runs window's settings as the person left them (`RunsWindowSettings` of `@piwitests/run-model/grid`), kept in the
 * local storage of the app's origin and read again as another window of the app changes them: the defaults until the
 * page is mounted, so a server render and the first render in the browser agree.
 */
import type { RunsWindowSettings } from '@piwitests/run-model/grid';
import { RUNS_WINDOW_SETTINGS_KEY, readStoredRunsWindowSettings } from '../utils/runs-window';

export function useRunsWindowSettings() {
  return useLocalStorage<RunsWindowSettings>(RUNS_WINDOW_SETTINGS_KEY, readStoredRunsWindowSettings(null), {
    initOnMounted: true,
    serializer: { read: readStoredRunsWindowSettings, write: (value) => JSON.stringify(value) },
  });
}

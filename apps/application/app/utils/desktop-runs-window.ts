/**
 * Desktop shell only: the Runs window (`pages/desktop/runs.vue`), one window the shell opens on the sidecar's origin
 * (`desktop_open_runs_window`) and brings forward once it is open, and whether it opens as each run of the Local runs
 * tray begins, as its Settings say (`openOnRun`, kept in the local storage of the app's origin).
 */
import { RUNS_WINDOW_SETTINGS_KEY, readStoredRunsWindowSettings } from '@piwitests/run-ui/runs-window';
import { errorMessage } from '@piwitests/run-ui/text';

/** The label the shell gives the Runs window. */
export const RUNS_WINDOW_LABEL = 'runs';

/** Whether the Runs window opens as each run of the tray begins: its Settings' `openOnRun`, on until turned off. */
export function desktopRunsWindowOpensOnRun(): boolean {
  const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(RUNS_WINDOW_SETTINGS_KEY);
  return readStoredRunsWindowSettings(raw).openOnRun;
}

/** Opens the Runs window, or brings it forward; answers why the shell could not, null once it did. */
export async function openDesktopRunsWindow(): Promise<string | null> {
  const core = tauriCore();
  if (!core) return 'The desktop bridge is unavailable.';
  try {
    await core.invoke('desktop_open_runs_window');
    return null;
  } catch (error) {
    return errorMessage(error);
  }
}

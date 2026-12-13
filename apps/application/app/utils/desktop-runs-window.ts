/**
 * Desktop shell only: the windows of the runs the shell starts, which hold no IPC grant and ask the dashboard window
 * for what only its grant does, over `RUN_OUTPUT_CHANNEL`: a run's output window (`output-<name>_<n>`), a page window
 * (`page-<run>-<lane>[-<page>]`, `pages/desktop/run-page.vue`) and the Runs window (`runs`, `pages/desktop/runs.vue`).
 * The Runs window is one window the shell opens on the sidecar's origin (`desktop_open_runs_window`) and brings forward
 * once it is open, and it opens as each run of the Local runs tray begins while its Settings say so (`openOnRun`, kept
 * in the local storage of the app's origin). A page window shows one page of a running test at its real size
 * (`desktop_open_page_window`), opened from any of the app's windows: the dashboard window asks the shell itself, the
 * others ask the dashboard window.
 */
import {
  RUNS_WINDOW_SETTINGS_KEY,
  readStoredRunsWindowSettings,
  type DesktopPageWindowAsk,
} from '@piwitests/run-ui/runs-window';
import { errorMessage } from '@piwitests/run-ui/text';
import { RUN_OUTPUT_CHANNEL, type RunOutputMessage } from '~/utils/run-output-channel';

/** The label the shell gives the Runs window. */
export const RUNS_WINDOW_LABEL = 'runs';

/** The prefix of the label the shell gives a page window. */
const PAGE_WINDOW_PREFIX = 'page-';

/**
 * Whether the window labeled `label` is one of a run's own windows (its output window, a page window, the Runs window),
 * which show no Local runs of their own and hold no IPC grant; false for the dashboard window and outside the shell.
 */
export function isDesktopRunWindow(label: string | null): boolean {
  if (!label) return false;
  return label.startsWith('output-') || label.startsWith(PAGE_WINDOW_PREFIX) || label === RUNS_WINDOW_LABEL;
}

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

/**
 * Whether `value` is a page window's ask as a window posts one: a run's name, a lane, one of its pages or none, and a
 * size in CSS pixels.
 */
export function isPageWindowAsk(value: unknown): value is DesktopPageWindowAsk {
  if (!value || typeof value !== 'object') return false;
  const { ref, lane, page, width, height } = value as Record<string, unknown>;
  const count = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  return (
    typeof ref === 'string' &&
    count(lane) &&
    (page === null || typeof page === 'string') &&
    count(width) &&
    count(height)
  );
}

/**
 * Opens a page of a running test in a window of its own at the size asked, or brings it forward at that size: the
 * dashboard window asks the shell, any other window asks the dashboard window, which asks the shell. Answers why the
 * shell could not, null once it did or once the dashboard window was asked.
 */
export async function openDesktopPageWindow(ask: DesktopPageWindowAsk): Promise<string | null> {
  const core = tauriCore();
  if (!core) return 'The desktop bridge is unavailable.';
  if (isDesktopRunWindow(tauriWindowLabel())) {
    const channel = new BroadcastChannel(RUN_OUTPUT_CHANNEL);
    channel.postMessage({ type: 'open-page-window', ask: { ...ask } } satisfies RunOutputMessage);
    channel.close();
    return null;
  }
  try {
    await core.invoke('desktop_open_page_window', {
      runRef: ask.ref,
      lane: ask.lane,
      page: ask.page,
      width: Math.round(ask.width),
      height: Math.round(ask.height),
    });
    return null;
  } catch (error) {
    return errorMessage(error);
  }
}

/**
 * The worker's side of the Runs window: the one `RunHubs` of the worker, wired to the paired editor, the paired
 * desktop app, the secret area and the browser's WebSocket; the CI runs in progress the connected instance lists,
 * read while a window is open, their runs' streams while one shows (`ciRuns`), and the CI lane they watch
 * (`ciWatch`), with **Let it go** on its held failure; the window's port (`RUNS_PORT`, taken from `runs.html` alone), which gets the state at each change, what
 * each code written at a stop came to, the frames of the live views and lanes it watches and the layers of those lanes
 * it asked for, and passes the window's commands on, its views and lanes stopped as it closes; the popup's Runs tile;
 * and the global shortcut.
 */
import { parseLiveAnswer } from '@piwitests/core/run-hub';
import {
  EDITOR_PAIRING_KEY,
  editorOriginPattern,
  getEditorPairing,
  parseEditorPairing,
} from '../shared/editor-pairing.js';
import { DESKTOP_PAIRED_AT_KEY, getDesktopSettings } from '../shared/desktop-settings.js';
import {
  changeLiveWatch,
  fetchActiveRuns,
  fetchDesktopHubs,
  fetchRunMetadata,
  controlCiTest,
  letGoCiTest,
  openLiveWatch,
  openRunStream,
} from '../shared/piwi-client.js';
import { getConnectionSettings } from '../shared/connection-settings.js';
import { withConnectionHealth } from '../shared/connection-health.js';
import { normalizeBaseUrl } from '../shared/instance-links.js';
import { secretArea } from '../shared/secret-store.js';
import { hostPattern } from '../shared/web-origin.js';
import {
  RUNS_BOUNDS_KEY,
  RUNS_PAGE,
  RUNS_PORT,
  attentionOf,
  liveRuns,
  parseRunsRequest,
  readRunsBounds,
  type RunsAnswer,
  type RunsEvent,
} from '../shared/runs.js';
import { CiRunsWatch } from './ci-runs.js';
import { CiLaneWatch, type CiViewer } from './ci-watch.js';
import { browserSocket } from './hub-connection.js';
import { RunHubs, type RunsViewer } from './run-hubs.js';

/** The Runs window's size: beside the test's window, the width of a phone. */
const RUNS_WINDOW = { width: 440, height: 720 };

export const runHubs = new RunHubs({
  pairing: async () => {
    const stored = await getEditorPairing();
    // Checked as a pasted pairing is: a loopback address and a token.
    return stored ? parseEditorPairing(`${stored.url}#${stored.token}`) : null;
  },
  granted: (pairing) => chrome.permissions.contains({ origins: [editorOriginPattern(pairing)] }),
  fetch: (url, init) => fetch(url, init),
  open: browserSocket,
  readHubs: async () => parseLiveAnswer({ hubs: await secretArea().get('hubs') }) ?? [],
  writeHubs: async (hubs) => {
    if (hubs.length > 0) await secretArea().set('hubs', hubs);
    else await secretArea().remove('hubs');
  },
  desktopHubs: async () => {
    const desktop = await getDesktopSettings();
    if (!desktop) return { discovery: 'unpaired', hubs: [] };
    if (!(await chrome.permissions.contains({ origins: [hostPattern(desktop.url)] }))) {
      return { discovery: 'no-access', hubs: [] };
    }
    const answer = await fetchDesktopHubs(desktop);
    return 'hubs' in answer ? { discovery: 'found', hubs: answer.hubs } : { discovery: answer.failure, hubs: [] };
  },
  readHeard: async () => {
    const keys: unknown = await secretArea().get('heard');
    return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : [];
  },
  writeHeard: (keys) => secretArea().set('heard', keys),
  looking: () => lookedAt(),
});

/** The CI runs in progress of the mapped projects, read from the connected instance while a Runs window is open. */
export const ciRuns: CiRunsWatch = new CiRunsWatch({
  settings: getConnectionSettings,
  activeRuns: (settings) => withConnectionHealth(settings.instanceUrl, () => fetchActiveRuns(settings)),
  metadata: (settings, runId) => withConnectionHealth(settings.instanceUrl, () => fetchRunMetadata(settings, runId)),
  runUrl: (settings, runId) => `${normalizeBaseUrl(settings.instanceUrl)}/test-runs/${runId}`,
  stream: (settings, runId, signal) =>
    withConnectionHealth(settings.instanceUrl, () => openRunStream(settings, runId, signal)),
  left: (runId) => ciWatch.runLeft(runId),
  watched: () => ciWatch.watching()?.runId ?? null,
});

/** The one CI lane the Runs windows watch, read-only, from the connected instance. */
export const ciWatch: CiLaneWatch = new CiLaneWatch({
  settings: getConnectionSettings,
  target: (runId, shard, lane) => ciRuns.lane(runId, shard, lane),
  open: (settings, runId, query, signal) =>
    withConnectionHealth(settings.instanceUrl, () => openLiveWatch(settings, runId, query, signal)),
  change: (settings, runId, body) =>
    withConnectionHealth(settings.instanceUrl, () => changeLiveWatch(settings, runId, body)),
  letGo: (settings, runId, body) =>
    withConnectionHealth(settings.instanceUrl, () => letGoCiTest(settings, runId, body)),
  control: (settings, runId, body) =>
    withConnectionHealth(settings.instanceUrl, () => controlCiTest(settings, runId, body)),
});

/** The browser windows of the Runs windows connected now, by their port. */
const runsWindows = new Map<chrome.runtime.Port, number | null>();

/** The browser window that has the focus, as the browser last said; none while another program has it. */
let focusedWindow: number = chrome.windows.WINDOW_ID_NONE;
/** Whether the browser said which window has the focus since the worker started: its word beats the first guess. */
let focusHeard = false;

/** Whether a Runs window has the focus now. */
function lookedAt(): boolean {
  return focusedWindow !== chrome.windows.WINDOW_ID_NONE && [...runsWindows.values()].includes(focusedWindow);
}

/** A Runs window that takes the focus, or opens with it, sees the runs that failed while none had it. */
function followFocus(): void {
  void chrome.windows
    .getLastFocused()
    .then((window) => {
      if (window.focused && window.id !== undefined && !focusHeard) focusedWindow = window.id;
    })
    .catch(() => {
      // No window open yet: the next focus change says.
    });
  chrome.windows.onFocusChanged.addListener((windowId) => {
    focusHeard = true;
    focusedWindow = windowId;
    if (lookedAt()) runHubs.seen();
  });
}

/** Whether a port comes from the extension's own Runs page: never a content script, nor another extension. */
export function fromRunsPage(sender: chrome.runtime.MessageSender | undefined): boolean {
  if (!sender || sender.id !== chrome.runtime.id || !sender.url) return false;
  return sender.url.split(/[?#]/)[0] === chrome.runtime.getURL(RUNS_PAGE);
}

function serveRunsPort(port: chrome.runtime.Port): void {
  runsWindows.set(port, null);
  const post = (event: RunsEvent) => {
    try {
      port.postMessage(event);
    } catch {
      // The window closed meanwhile.
    }
  };
  // The window as a viewer of the live views and lanes it watches: their frames, and the word that one ended.
  const viewer: RunsViewer = {
    frame: (frame) => post({ type: 'frame', ...frame }),
    ended: (view) => post({ type: 'view-ended', ...view }),
    laneFrame: (frame) => post({ type: 'lane-frame', ...frame }),
    laneEnded: (lane) => post({ type: 'lane-ended', ...lane }),
    laneLayer: (layer) => post({ type: 'lane-layer', ...layer }),
  };
  // The window as a viewer of the CI lane it watches.
  const ciViewer: CiViewer = {
    frame: (frame) => post({ type: 'ci-frame', ...frame }),
    ended: (lane, why) => post({ type: 'ci-ended', ...lane, why }),
    controller: (lane, on) => post({ type: 'ci-controller', ...lane, controller: on }),
  };
  const postState = () => post({ type: 'state', state: { ...runHubs.state(viewer), ci: ciRuns.state() } });
  const unlisten = runHubs.listen(postState, (code) => post({ type: 'code', ...code }));
  const unlistenCi = ciRuns.listen(postState);
  postState();
  if (!runHubs.connected()) void runHubs.find();
  port.onMessage.addListener((raw: unknown) => {
    const request = parseRunsRequest(raw);
    if (!request) return;
    if (request.type === 'window') {
      runsWindows.set(port, request.windowId);
      if (lookedAt()) runHubs.seen();
    } else if (request.type === 'find') void runHubs.find().then(() => post({ type: 'found' }));
    else if (request.type === 'shown') ciRuns.shown(postState, request.shown);
    else if (request.type === 'open-runs-page') {
      void openRunsPage(request.hub, request.ref).then((answer) => post({ type: 'answer', id: request.id, ...answer }));
    } else if (request.type === 'unshare-window') {
      void runHubs.unshareWindow(request.hub).then((answer) => post({ type: 'answer', id: request.id, ...answer }));
    } else if (request.type === 'ci-watch') {
      const { id, on, ...lane } = request;
      void ciWatch.watch(ciViewer, lane, on).then((answer) => post({ type: 'answer', id, ...answer }));
    } else if (request.type === 'ci-let-go') {
      const { id, ...lane } = request;
      const held = ciRuns.held(lane.runId, lane.shard, lane.lane);
      void ciWatch.letGo(lane, held).then((answer) => post({ type: 'answer', id, ...answer }));
    } else if (request.type === 'ci-control') {
      const { id, command, ...lane } = request;
      const worker = ciRuns.laneWorker(lane.runId, lane.shard, lane.lane);
      void ciWatch.control(lane, worker, command).then((answer) => post({ type: 'answer', id, ...answer }));
    } else if (request.type === 'command') {
      const { id, ...command } = request;
      void runHubs.command(command, viewer).then((answer) => post({ type: 'answer', id, ...answer }));
    }
  });
  port.onDisconnect.addListener(() => {
    unlisten();
    unlistenCi();
    runHubs.unwatchAll(viewer);
    ciWatch.leave(ciViewer);
    runsWindows.delete(port);
  });
}

/** The browser window a Runs page shows in, from the ports, else from the browser's list of the extension's pages. */
async function openRunsWindowId(url: string): Promise<number | null> {
  for (const windowId of runsWindows.values()) if (windowId !== null) return windowId;
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.TAB],
      documentUrls: [url],
    });
    return contexts.find((context) => context.windowId >= 0)?.windowId ?? null;
  } catch {
    // Firefox before `getContexts`: the ports alone.
    return null;
  }
}

/** The size of a window of the Runs window's page a hub serves: room for its tiles and its timeline. */
const RUNS_PAGE_WINDOW = { width: 1280, height: 800 } as const;

/**
 * **Every worker**: the Runs window's page the run's hub serves, on the run, in a browser window of its own. The worker
 * builds its address with a pass the hub gives (`runsPage`), never the token; a hub that serves no page or gives no
 * pass is answered as one gone.
 */
async function openRunsPage(hub: string, ref: string): Promise<RunsAnswer> {
  const url = await runHubs.runsPage(hub, ref);
  if (!url) return { ok: false, message: '', failure: 'offline' };
  try {
    await chrome.windows.create({ url, type: 'popup', ...RUNS_PAGE_WINDOW, focused: true });
    return { ok: true, message: '' };
  } catch {
    return { ok: false, message: '', failure: 'offline' };
  }
}

/** Where the person left the last Runs window, when it was kept; null to let the browser place it. */
async function keptBounds(): Promise<ReturnType<typeof readRunsBounds>> {
  try {
    return readRunsBounds((await chrome.storage.local.get(RUNS_BOUNDS_KEY))[RUNS_BOUNDS_KEY]);
  } catch {
    return null;
  }
}

/**
 * The popup's Runs tile: the Runs window comes to the front, opened in a small window of its own when none is, where
 * the person left the last one.
 */
export async function openRunsWindow(): Promise<{ ok: boolean }> {
  const url = chrome.runtime.getURL(RUNS_PAGE);
  const windowId = await openRunsWindowId(url);
  if (windowId !== null) {
    try {
      await chrome.windows.update(windowId, { focused: true });
      return { ok: true };
    } catch {
      // Closed meanwhile: a new one.
    }
  }
  const bounds = await keptBounds();
  for (const place of bounds ? [bounds, RUNS_WINDOW] : [RUNS_WINDOW]) {
    try {
      await chrome.windows.create({ url, type: 'popup', ...place, focused: true });
      return { ok: true };
    } catch {
      // A place the browser refuses (a screen gone): where the browser places it.
    }
  }
  return { ok: false };
}

/**
 * What the popup's Runs tile shows: whether a hub answers, how many runs are live, and how many of their tests wait
 * for the person or failed (`attentionOf`).
 */
export async function runsSummary(): Promise<{
  connected: boolean;
  paired: boolean;
  runs: number;
  waiting: number;
  failed: number;
}> {
  await runHubs.ready();
  const state = runHubs.state();
  const attention = attentionOf(state);
  return {
    connected: runHubs.connected(),
    paired: state.discovery !== 'unpaired' || state.desktop !== 'unpaired',
    runs: liveRuns({ runs: runHubs.answeringRuns() }).length,
    waiting: attention?.waiting ?? 0,
    failed: attention?.failed ?? 0,
  };
}

/**
 * What the toolbar's badge says of the runs: how many tests wait for the person (the pause bar's violet), else how
 * many failed (red), those of a run that failed while no Runs window had the focus included until one takes it, else
 * nothing.
 */
export function runsBadge(): { text: string; color: string } | null {
  const attention = attentionOf(runHubs.state());
  const count = (n: number) => (n > 99 ? '99+' : String(n));
  if (attention?.state === 'waiting') return { text: count(attention.waiting), color: RUNS_WAITING_COLOR };
  if (attention?.state === 'failing') return { text: count(attention.failed), color: RUNS_FAILED_COLOR };
  return null;
}

const RUNS_WAITING_COLOR = '#7c3aed';
const RUNS_FAILED_COLOR = '#b91c1c';

/** Starts finding the hubs, and follows the pairings and their grants. */
export function startRunHubs(): void {
  followFocus();
  void runHubs.find();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (EDITOR_PAIRING_KEY in changes || DESKTOP_PAIRED_AT_KEY in changes)) void runHubs.find();
  });
  chrome.permissions.onRemoved.addListener(() => void runHubs.find());
  chrome.permissions.onAdded.addListener(() => {
    if (!runHubs.connected()) void runHubs.find();
  });
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== RUNS_PORT) return;
    if (!fromRunsPage(port.sender)) {
      port.disconnect();
      return;
    }
    serveRunsPort(port);
  });
}

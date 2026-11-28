import {
  getRecordingState,
  stopRecording,
  setRecordIntent,
  getRecordIntent,
  clearRecordIntent,
  takeRecordStartError,
} from '../shared/recording-storage.js';
import { CONNECTION_KEY, getConnectionSettings, isConnected, mappedProjects } from '../shared/connection-settings.js';
import {
  CONNECTION_HEALTH_KEY,
  getConnectionHealth,
  healthSentence,
  wireGapSentence,
} from '../shared/connection-health.js';
import { getWireGap, WIRE_GAPS_KEY } from '../shared/wire-gap.js';
import { getActiveProjectOverride, setActiveProjectOverride, resolveActiveProject } from '../shared/active-project.js';
import { workerState } from '../shared/worker-status.js';
import { initI18n, localizeDocument, t, tn, tNodes, formatNumber } from '../shared/i18n.js';
import { injectionFailureText } from '../shared/injection-failure.js';
import { getReplayState, getReplayTab } from '../shared/replay-storage.js';
import { originPattern, webOrigin } from '../shared/web-origin.js';
import { ICON_CSS, decorateIcons, icon, iconText, type IconName } from '../shared/icons.js';

await initI18n();
localizeDocument();
const iconStyle = document.createElement('style');
iconStyle.textContent = ICON_CSS;
document.head.appendChild(iconStyle);
decorateIcons();
// The "running" mark after a tile's label is drawn by CSS.
document.documentElement.style.setProperty('--piwi-running', JSON.stringify(` ·  ${t('popup_running')}`));

const statusEl = document.getElementById('status')!;
const recordBtn = document.getElementById('record') as HTMLButtonElement;
const recordLabel = document.getElementById('record-label')!;
const recordHint = document.getElementById('record-hint')!;
const configButton = document.getElementById('config-button') as HTMLButtonElement;
const activeProjectRow = document.getElementById('active-project-row')!;
const activeProjectSelect = document.getElementById('active-project') as HTMLSelectElement;
const addSiteRow = document.getElementById('add-site-row') as HTMLElement;
const addSiteButton = document.getElementById('add-site') as HTMLButtonElement;
const coverageButton = document.getElementById('coverage-overlay') as HTMLButtonElement;
const coverageHint = document.getElementById('coverage-hint')!;
const screenshotBtn = document.getElementById('screenshot') as HTMLButtonElement;
const replayBtn = document.getElementById('replay') as HTMLButtonElement;
const healthLine = document.getElementById('connection-health') as HTMLElement;
const wireLine = document.getElementById('wire-gap') as HTMLElement;
const runsButton = document.getElementById('runs') as HTMLButtonElement;
const runsHint = document.getElementById('runs-hint')!;
/** The status line, filled only when a tool cannot run here: why, after a warning icon. */
function showStatus(text: string): void {
  iconText(statusEl, 'alert', text);
}

/** Set once the connection settings are read: "Tested elements" needs a Piwi instance. */
let connected = false;

async function activeTab(): Promise<chrome.tabs.Tab | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ?? null;
}

async function inject(file: string): Promise<void> {
  const tab = await activeTab();
  if (tab?.id == null) {
    showStatus(t('popup_noTab'));
    return;
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [file] });
    window.close();
  } catch (error) {
    showStatus(injectionFailureText(error, tab.url));
  }
}

document.getElementById('pick')!.addEventListener('click', () => void inject('pick.js'));
document.getElementById('multi-pick')!.addEventListener('click', () => void inject('multi-pick.js'));
document.getElementById('lint-overlay')!.addEventListener('click', () => void inject('lint-overlay.js'));
document.getElementById('assertion-panel')!.addEventListener('click', () => void inject('assertion-panel.js'));
document.getElementById('agent-context-panel')!.addEventListener('click', () => void inject('agent-context-panel.js'));
document.getElementById('test-function-panel')!.addEventListener('click', () => void inject('test-function-panel.js'));
coverageButton.addEventListener('click', () => {
  // Without a connection there is no locator index to show: go straight to where it is set up.
  if (connected) void inject('coverage-overlay.js');
  else chrome.runtime.openOptionsPage();
});

configButton.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

/**
 * The popup's single-key shortcuts: digits for the tools, in the order the
 * tiles are rendered, and a letter for each flow — the `kbd` badge on each
 * tile and its `aria-keyshortcuts` must stay in step with this. Scoped to the
 * popup rather than declared as `chrome.commands`, which caps an extension at
 * four user-visible shortcuts and would burn global browser-wide bindings on
 * actions that only make sense with this popup open.
 */
const KEY_TO_ACTION_ID: Record<string, string> = {
  '1': 'record',
  '2': 'pick',
  '3': 'multi-pick',
  '4': 'assertion-panel',
  '5': 'lint-overlay',
  '6': 'test-function-panel',
  '7': 'agent-context-panel',
  t: 'coverage-overlay',
  r: 'replay',
  s: 'screenshot',
  u: 'runs',
};

/**
 * Marks the tile whose tool is currently running in the active tab.
 *
 * Read live from the page rather than tracked here or in the worker: the tool
 * lives in the content script's world and ends on its own (Escape, closing a
 * panel, a navigation), so any copy kept elsewhere would go stale the moment
 * it mattered. Injecting the probe needs no extra permission — opening the
 * popup is itself the `activeTab` grant, the same one the tool buttons use.
 */
async function highlightActiveTool(): Promise<void> {
  const tab = await activeTab();
  if (tab?.id == null) return;
  let active: string | null = null;
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => (globalThis as { __piwiActiveTool?: { id: string } }).__piwiActiveTool?.id ?? null,
    });
    active = (result?.result as string | null) ?? null;
  } catch {
    // Restricted page, or nothing injected yet — nothing is running either way.
    return;
  }
  for (const button of document.querySelectorAll<HTMLElement>('button.tile')) {
    const running = button.id === active;
    button.classList.toggle('running', running);
    // Conveys the same thing the ring does, for anyone not seeing the ring.
    if (running) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
}

/**
 * Reports the *actual* binding for the pick shortcut rather than the one the
 * manifest suggests. A browser only assigns `suggested_key` when it is free —
 * another extension (or, on Firefox, the built-in Network Monitor) already
 * holding Ctrl+Shift+E means ours is silently left unbound, and a hardcoded
 * hint would make that look like the extension was broken.
 */
async function renderPickShortcutHint(): Promise<void> {
  const el = document.getElementById('pick-shortcut');
  if (!el) return;
  let shortcut = '';
  try {
    const commands = await chrome.commands.getAll();
    shortcut = commands.find((c) => c.name === 'pick-element')?.shortcut ?? '';
  } catch {
    // `chrome.commands` unavailable — leave the fallback link below.
  }

  el.replaceChildren();
  if (shortcut) {
    const key = document.createElement('kbd');
    key.textContent = shortcut;
    el.append(...tNodes('popup_pickShortcut', { shortcut: key }));
    return;
  }
  const link = document.createElement('a');
  link.href = '#';
  link.textContent = t('popup_noPickShortcut');
  link.addEventListener('click', (e) => {
    e.preventDefault();
    // chrome:// URLs can't be opened with a plain link from an extension page.
    void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });
  el.appendChild(link);
}

document.addEventListener('keydown', (e) => {
  // Let a modified key through — Ctrl+1 etc. belong to the browser — and stay
  // out of the way of the project select, where digits drive its own typeahead.
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const target = e.target as HTMLElement | null;
  if (target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)) return;
  const id = KEY_TO_ACTION_ID[e.key.toLowerCase()];
  const tile = id ? document.getElementById(id) : null;
  if (!tile || tile.hidden) return;
  e.preventDefault();
  tile.click();
});

const AUTO_OPTION_VALUE = '';

/** Populates and pre-selects the active-project picker: hidden until connected, otherwise offering every mapped project plus "Auto" (clears the manual override, falling back to URL-pattern matching). */
async function refreshActiveProjectSelect(): Promise<void> {
  const [connection, tab] = await Promise.all([getConnectionSettings(), activeTab()]);
  // The choice belongs to the tab's site.
  const tabUrl = tab?.url ?? '';
  const override = await getActiveProjectOverride(tabUrl);

  connected = isConnected(connection);
  coverageHint.textContent = connected ? t('popup_testedElementsShort') : t('popup_testedElementsConnectShort');
  if (!connected) {
    // Connected to an instance that has no pattern yet: only the offer to add this site.
    const reachable = connection.instanceUrl.trim() !== '' && connection.serverSyncedAt > 0;
    activeProjectRow.style.display = reachable ? '' : 'none';
    activeProjectRow.classList.toggle('only-add-site', reachable);
    if (reachable) renderAddSite(tab?.url, true);
    return;
  }
  activeProjectRow.style.display = '';
  activeProjectRow.classList.remove('only-add-site');

  const options = mappedProjects(connection);
  const resolved = tab?.url ? resolveActiveProject(connection, override, tab.url) : override;
  if (resolved && !options.some((o) => o.projectId === resolved.projectId)) {
    options.push({ projectId: resolved.projectId, projectLabel: resolved.projectLabel });
  }

  activeProjectSelect.innerHTML = '';
  const autoOpt = document.createElement('option');
  autoOpt.value = AUTO_OPTION_VALUE;
  autoOpt.textContent =
    tab?.url && resolveActiveProject(connection, null, tab.url) ? t('popup_autoMatched') : t('popup_autoNoMatch');
  activeProjectSelect.appendChild(autoOpt);
  for (const o of options) {
    const opt = document.createElement('option');
    opt.value = String(o.projectId);
    opt.textContent = o.projectLabel;
    activeProjectSelect.appendChild(opt);
  }
  activeProjectSelect.value = override ? String(override.projectId) : AUTO_OPTION_VALUE;
  renderAddSite(tab?.url, !resolveActiveProject(connection, null, tab?.url ?? ''));

  activeProjectSelect.addEventListener('change', () => {
    void (async () => {
      if (activeProjectSelect.value === AUTO_OPTION_VALUE) {
        await setActiveProjectOverride(tabUrl, null);
        return;
      }
      const projectId = Number(activeProjectSelect.value);
      const projectLabel = activeProjectSelect.selectedOptions[0]?.textContent ?? `#${projectId}`;
      await setActiveProjectOverride(tabUrl, { projectId, projectLabel });
    })();
  });
}

/**
 * When no pattern covers the tab's site, offers to add one: the settings open
 * with `https://<host>/**` filled in, where it goes to the instance or stays in
 * this browser.
 */
function renderAddSite(url: string | undefined, unmatched: boolean): void {
  const origin = webOrigin(url);
  addSiteRow.hidden = !(unmatched && origin);
  addSiteButton.onclick = () => {
    if (!origin) return;
    const target = `${chrome.runtime.getURL('options.html')}#add=${encodeURIComponent(`${origin}/**`)}`;
    void chrome.tabs.create({ url: target }).then(() => window.close());
  };
}

/**
 * The line under the connection: whether the instance answered the last request the extension made to it, and when;
 * after a failure, since when, with a link to the settings. Hidden until a request has gone to the instance kept.
 */
async function renderConnectionHealth(): Promise<void> {
  const connection = await getConnectionSettings();
  const health = await getConnectionHealth(connection.instanceUrl);
  const wireGap = await getWireGap(connection.instanceUrl).catch(() => null);
  wireLine.hidden = !health || health.outcome !== 'ok' || !wireGap;
  wireLine.textContent = !wireLine.hidden && wireGap ? wireGapSentence(wireGap, connection.instanceUrl) : '';
  healthLine.hidden = !health;
  if (!health) {
    healthLine.replaceChildren();
    return;
  }
  const failing = health.outcome !== 'ok';
  healthLine.classList.toggle('failing', failing);
  const settingsLink = (text: string) => {
    const link = document.createElement('a');
    link.href = '#';
    link.textContent = text;
    link.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.runtime.openOptionsPage();
    });
    return link;
  };
  iconText(healthLine, failing ? 'alert' : 'check-circle', ...healthSentence(health, Date.now(), settingsLink));
  healthLine.title = healthLine.textContent ?? '';
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (CONNECTION_HEALTH_KEY in changes || CONNECTION_KEY in changes || WIRE_GAPS_KEY in changes)) {
    void renderConnectionHealth().catch(() => undefined);
  }
});

type RecordUiState = 'idle' | 'recording' | 'stopped';

/**
 * The record button's state and the tab it applies to, resolved once on open.
 *
 * Held here rather than read inside the click handler because starting a
 * recording has to call `chrome.permissions.request` while the click's user
 * gesture is still live — Firefox rejects the call outright from anywhere
 * else, and `options/main.ts` documents the same constraint for the instance
 * origin. Reading storage or querying tabs first would spend the gesture on an
 * await. The button stays disabled until this is populated, so a click can
 * never act on a state that hasn't loaded.
 */
let uiState: RecordUiState = 'idle';
let recordTab: chrome.tabs.Tab | null = null;
/** Whether the tab's site is granted already: Record then shows no prompt, and the popup stays to start it. */
let siteGranted = false;
/** Reads the popup's tab into `recordTab`, once, and whether its site is granted: Record and Replay act on it. */
const tabRead = activeTab()
  .catch(() => null)
  .then(async (tab) => {
    recordTab = tab;
    const pattern = originPattern(tab?.url);
    siteGranted = pattern != null && (await chrome.permissions.contains({ origins: [pattern] }).catch(() => false));
  });

async function recordUiState(): Promise<{ state: RecordUiState; steps: number }> {
  const rec = await getRecordingState();
  if (rec.active) return { state: 'recording', steps: rec.events.length };
  if (rec.events.length > 0) return { state: 'stopped', steps: rec.events.length };
  return { state: 'idle', steps: 0 };
}

/** What the Record tile does now, by its icon and its color: finish what runs, or review what was recorded. */
type TileState = 'finish' | 'review';

/** Gives `tile` the icon and the color of what it does now. */
function setTileState(tile: HTMLButtonElement, state: TileState, glyph: IconName): void {
  tile.dataset.state = state;
  tile.querySelector(':scope > svg')?.replaceWith(icon(glyph));
}

async function refreshRecordButton(): Promise<void> {
  const [{ state, steps }] = await Promise.all([recordUiState(), tabRead]);
  uiState = state;
  const count = formatNumber(steps);
  if (state === 'recording') {
    recordLabel.textContent = t('popup_finishRecording', { count });
    recordHint.textContent = t('popup_stepsSoFar');
    setTileState(recordBtn, 'finish', 'check');
    // Replay plays its steps with trusted input, which a recording would capture: Take a screenshot takes its place.
    replayBtn.hidden = true;
    screenshotBtn.hidden = false;
  } else if (state === 'stopped') {
    recordLabel.textContent = t('popup_reviewRecording', { count });
    recordHint.textContent = t('popup_notExported');
    setTileState(recordBtn, 'review', 'list');
  } else {
    recordLabel.textContent = t('popup_record');
    recordHint.textContent = t('popup_recordHint');
  }
  recordBtn.disabled = false;
}

async function startRecordingFlow(pattern: string, tabId: number, granted: Promise<boolean>): Promise<void> {
  if (!(await granted.catch(() => false))) {
    showStatus(t('popup_permissionNeeded'));
    return;
  }

  const response = (await chrome.runtime
    .sendMessage({ type: 'piwi-start-recording', originPattern: pattern, tabId })
    .catch(() => undefined)) as { ok: boolean; error?: string } | undefined;
  if (!response?.ok) {
    showStatus(response?.error ?? t('common_recordingStartFailed'));
    return;
  }
  window.close();
}

/**
 * Finishes the recording as the page's own Finish does (a screenshot, the
 * outline, the evidence still on its way): answers false when no recorder of
 * this tab takes it.
 */
async function finishInPage(): Promise<boolean> {
  const tab = await activeTab();
  if (tab?.id == null) return false;
  try {
    const answer = (await chrome.tabs.sendMessage(tab.id, { type: 'piwi-bug-finish' })) as { ok?: boolean } | undefined;
    return answer?.ok === true;
  } catch {
    return false;
  }
}

async function finishRecordingFlow(): Promise<void> {
  if (await finishInPage()) {
    window.close();
    return;
  }
  await stopRecording();
  try {
    // The worker owns the fan-out that tears the HUD and border down in every
    // tab this recording touched — see `notifyRecorderTabs` in background.
    await chrome.runtime.sendMessage({ type: 'piwi-recording-stopped' });
  } catch {
    // Background may already be asleep between messages — the storage write above already stuck.
  }
  // Injecting rather than relying on that fan-out for the finish panel itself:
  // this tab may never have had the recorder attached, and the panel is what
  // the user clicked Finish to get.
  await inject('record-panel.js');
}

async function reviewRecordingFlow(): Promise<void> {
  await inject('record-panel.js');
}

/**
 * How long the popup stays after asking for the site, so the browser shows its
 * prompt first: Chrome drops a prompt whose popup closed before it showed.
 */
const PROMPT_SHOWN_MS = 400;

/**
 * Starts a recording on the popup's tab. Synchronous up to the permission
 * request, which must run inside the click's user gesture. When the site is
 * not granted yet, the popup parks the intent and closes once the prompt
 * shows, out of its way; the worker starts the recording when the grant lands.
 */
function requestRecording(): void {
  // Only a web page's site can be granted: never a browser page, a file or another extension.
  const pattern = originPattern(recordTab?.url);
  if (pattern == null || recordTab?.id == null) {
    showStatus(t('popup_cannotRecord'));
    return;
  }
  const tabId = recordTab.id;
  // Synchronous, before any await: this is the user gesture the request needs.
  let granted: Promise<boolean>;
  try {
    granted = chrome.permissions.request({ origins: [pattern] });
  } catch {
    showStatus(t('popup_permissionNeeded'));
    return;
  }
  if (siteGranted) {
    void startRecordingFlow(pattern, tabId, granted);
    return;
  }
  const parked = setRecordIntent({ originPattern: pattern, tabId }).catch(() => undefined);
  // Answered while the popup is still open (a policy, a prompt dismissed at once): the popup starts or says why.
  let answered = false;
  void granted.then(
    (ok) => {
      answered = true;
      if (ok) {
        void startRecordingFlow(pattern, tabId, granted);
        return;
      }
      void clearRecordIntent().catch(() => undefined);
      showStatus(t('popup_permissionNeeded'));
    },
    () => {
      answered = true;
      void clearRecordIntent().catch(() => undefined);
      showStatus(t('popup_permissionNeeded'));
    },
  );
  void Promise.all([parked, new Promise((resolve) => setTimeout(resolve, PROMPT_SHOWN_MS))]).then(() => {
    if (!answered) window.close();
  });
}

recordBtn.addEventListener('click', () => {
  if (uiState === 'recording') {
    void finishRecordingFlow();
    return;
  }
  if (uiState === 'stopped') {
    void reviewRecordingFlow();
    return;
  }
  requestRecording();
});

/**
 * Take a screenshot, during a recording: asks the page for one. Opening this
 * popup is what grants `activeTab`, the only grant under which the browser
 * allows one without the debugging protocol.
 */
async function screenshotFlow(): Promise<void> {
  const tab = await activeTab();
  if (tab?.id == null) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'piwi-bug-take-screenshot' });
    window.close();
  } catch {
    showStatus(t('popup_notRecordedTab'));
  }
}

screenshotBtn.addEventListener('click', () => void screenshotFlow());

/**
 * Replay a recording: asks for this site's permission (inside the click, the
 * only place the request counts as the user's), which the replay needs to
 * continue across pages, and opens the replay's chooser in the tab under the
 * `activeTab` grant opening the popup gave.
 */
replayBtn.addEventListener('click', () => {
  const pattern = originPattern(recordTab?.url);
  if (pattern == null || recordTab?.id == null) {
    showStatus(t('popup_cannotReplay'));
    return;
  }
  void chrome.permissions.request({ origins: [pattern] }).catch(() => false);
  const tabId = recordTab.id;
  void replayInOtherTab(tabId).then((elsewhere) => {
    if (elsewhere) showStatus(t('popup_replayElsewhere'));
    else void inject('replay-panel.js');
  });
});

/** Whether a replay runs, or waits paused, in a tab other than `tabId`: that tab alone plays it. */
async function replayInOtherTab(tabId: number): Promise<boolean> {
  const [state, bound] = await Promise.all([getReplayState(), getReplayTab()]).catch(() => [null, null] as const);
  if (!state || state.finished || (state.status !== 'running' && state.status !== 'paused')) return false;
  return bound?.replayId === state.id && bound.tabId !== tabId;
}

/**
 * The Runs tile: shown while an editor or the desktop app is paired, with what its runs ask of you (the tests that wait
 * for you, in the pause bar's violet, else the tests that failed, in red, those of a run that failed unseen included
 * whether or not its hub answers), else how many runs there are while one of its hubs answers, muted otherwise, its
 * line saying the Runs window tells why. The worker finds the hubs through the pairings and keeps their connections
 * (`background/run-hubs.ts`); the popup only asks it.
 */
async function showRunsTile(): Promise<void> {
  const summary = (await chrome.runtime.sendMessage({ type: 'piwi-runs-summary' }).catch(() => null)) as {
    connected?: boolean;
    paired?: boolean;
    runs?: number;
    waiting?: number;
    failed?: number;
  } | null;
  if (!summary?.connected && !summary?.paired) return;
  const runs = summary.runs ?? 0;
  const waiting = summary.waiting ?? 0;
  const failed = summary.failed ?? 0;
  if (waiting > 0) {
    runsHint.textContent = tn('popup_runsHintWaiting', waiting);
    runsButton.dataset.state = 'attention';
  } else if (failed > 0) {
    runsHint.textContent = tn('popup_runsHintFailed', failed);
    runsButton.dataset.state = 'failed';
  } else if (!summary.connected) {
    runsHint.textContent = t('popup_runsHintAway');
    runsButton.dataset.state = 'waiting';
  } else {
    runsHint.textContent = runs > 0 ? tn('popup_runsHint', runs) : t('popup_runsHintNone');
  }
  runsButton.hidden = false;
}

runsButton.addEventListener('click', () => {
  // The worker brings the Runs window to the front, or opens it in a small window beside the test's.
  void chrome.runtime
    .sendMessage({ type: 'piwi-open-runs' })
    .catch(() => undefined)
    .then(() => window.close());
});

/** Offer a reload when the background worker predates this popup's build (see `shared/build-id.ts`). */
async function showOutdatedWorkerNotice(): Promise<void> {
  if ((await workerState()) !== 'outdated') return;
  const notice = document.getElementById('worker-notice')!;
  notice.hidden = false;
  document.getElementById('worker-reload')!.addEventListener('click', () => chrome.runtime.reload());
}

// A Record prompt that closed the last popup has been answered by the time this one opens: an intent still parked
// would start a recording when another flow's grant for the site lands. One whose site is still not granted was
// refused, which reaches no code: this popup says so.
void Promise.all([getRecordIntent().catch(() => null), tabRead, getRecordingState().catch(() => null)]).then(
  async ([intent, , recording]) => {
    if (!intent) return;
    await clearRecordIntent().catch(() => undefined);
    const refused =
      intent.tabId === recordTab?.id &&
      intent.originPattern === originPattern(recordTab?.url) &&
      !recording?.active &&
      !(await chrome.permissions.contains({ origins: [intent.originPattern] }).catch(() => true));
    if (refused) showStatus(t('popup_recordNotAllowed'));
  },
);
// A recording the grant should have started and could not: the worker kept why for this tab.
void tabRead.then(async () => {
  if (recordTab?.id == null) return;
  const error = await takeRecordStartError(recordTab.id).catch(() => null);
  if (error) showStatus(error);
});
// Each tile acts on what it needs read first: Record the recording's state, Replay the tab, Tested elements the
// connection.
recordBtn.disabled = true;
replayBtn.disabled = true;
coverageButton.disabled = true;
void tabRead.then(() => {
  replayBtn.disabled = false;
});
void refreshRecordButton().catch(() => {
  // Left disabled on purpose: acting on a state we failed to read could start a
  // second recording over a live one.
  showStatus(t('popup_stateUnreadable'));
});
void refreshActiveProjectSelect()
  .catch(() => undefined)
  .then(() => {
    coverageButton.disabled = false;
  });
void renderPickShortcutHint();
void renderConnectionHealth().catch(() => undefined);
void highlightActiveTool();
void showOutdatedWorkerNotice();
void showRunsTile();

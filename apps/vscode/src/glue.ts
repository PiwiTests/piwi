/**
 * What the extension shows, computed from the editor service's answers with
 * no VS Code API, so it is tested without an editor: the status bar item, the
 * failures view's tree, the file patterns the service reads, the walkthrough
 * and the Playwright configs it opens in, the MCP
 * configuration editors without the MCP provider API are given to paste, the
 * file a dashboard's open link names, and the recorded block a recording
 * writes and follows through the edits around it, the Testing view's tree
 * of Piwi's tests with the results it publishes, and how every run of the
 * window starts.
 */
import type {
  TestAction,
  RunLine,
  RunLineState,
  BaselineChoice,
  PiwiCommand,
  ConnectionSource,
  CoverageResult,
  DesktopJobUpdate,
  DesktopResult,
  FailuresGrouping,
  FailuresResult,
  FailureTreeIcon,
  FailureTreeNode,
  FileEdit,
  LineSpan,
  LiveRun,
  RunProgress,
  McpServerDefinition,
  Notice,
  RecordingPlacement,
  RecordingStep,
  RecordingUpdate,
  RunStatus,
  RunEnded,
  RunSelectionParams,
  RunStartOptions,
  RunStatusResult,
  RunTestsArgs,
  StatusResult,
  KeptEnvironment,
  FileSummary,
  SummaryLine,
  TestAtResult,
  TestFailure,
  TestItemsResult,
  TestLineStatus,
  TestTreeNode,
  TreeTest,
  WorkspaceFailure,
} from '@piwitests/editor/protocol';
import { CONFIG_NODE } from '@piwitests/editor/protocol';
import { actionTitle, EDITOR_ACTIONS } from '@piwitests/editor/actions';
import { editorWords } from '@piwitests/editor/words';
import * as path from 'node:path';
import { isUnder } from './breakpoints';
import { countWords, waitedFor } from './run-control';

/** What Read the instance and the configs again says when the service does not answer, with `RESTART_SERVICE`. */
export const SERVICE_NOT_ANSWERING = 'Piwi: the editor service is not answering.';

/** The button that runs `piwi.restartService`. */
export const RESTART_SERVICE = 'Restart the editor service';

/** What a command that reads the instance says while no context is connected, with Connect. */
export const NOT_CONNECTED = 'Piwi: connect to an instance first.';

/**
 * What a command that reads the instance says while no context reads one: why an instance does not answer, in the
 * service's words (that it is not running, or what reaching it failed on), with Retry; that one is still being read;
 * else to connect, with Connect. Null while a context is connected.
 */
export function notConnectedNotice(
  status: Pick<StatusResult, 'contexts'> | null,
): { message: string; action: 'retry' | 'connect' | null } | null {
  const contexts = status?.contexts ?? [];
  if (contexts.some((c) => c.connected)) return null;
  const down = contexts.find((c) => c.problemKind === 'unreachable');
  if (down)
    return {
      message: `Piwi: ${asSentence(down.problem ?? `${down.serverUrl ?? 'The instance'} does not answer`)} Piwi tries again on its own.`,
      action: 'retry',
    };
  if (contexts.some((c) => c.serverUrl && !c.problem))
    return { message: 'Piwi: still reading the instance.', action: null };
  return { message: NOT_CONNECTED, action: 'connect' };
}

/** `text` ending with a stop: its own when it has one. */
function asSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** The files the editor service reads: test and application code (C# and Razor views too), and translations. */
export const DOCUMENT_PATTERN =
  '**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts,vue,svelte,astro,html,json,yaml,yml,properties,po,resx,cs,cshtml,razor}';

/** The Playwright configs the extension activates on (`workspaceContains` in `package.json`). */
export const PLAYWRIGHT_CONFIGS = '**/playwright.config.{ts,js,mjs,cjs,mts,cts}';

/** The walkthrough of `contributes.walkthroughs`, as `workbench.action.openWalkthrough` names it. */
export const WALKTHROUGH = 'piwitests.piwi#getStarted';

export interface StatusBarView {
  text: string;
  /** Markdown: what the item shows and when it was read, then links to the run and the dashboard, or to Connect. */
  tooltip: string;
  /**
   * `refresh` reads the latest run again (`piwi.refreshRun`); `retry` reads the instance again (`piwi.refresh`);
   * `connect` runs Piwi: Connect; `restart` starts the editor service again (`piwi.restartService`).
   */
  action: 'refresh' | 'retry' | 'connect' | 'restart' | 'none';
  /** The latest run's page, which `piwi.openRun` opens. */
  url: string | null;
  /** The page of the run in progress the item counts, which `piwi.openLiveRun` opens; null while none runs. */
  liveUrl: string | null;
  /** Whether the item uses the editor's error background. */
  error: boolean;
  /** The config the item speaks for, while the failures view lists flaky tests for it. */
  flakyRoot?: string | null;
}

const ACTIVE = new Set(['running', 'initializing', 'finalizing']);

/** What the status menu offers depends on. */
export interface StatusMenuState {
  /** The item's own action, the menu's first row, so Enter does what a click on the item did. */
  action: StatusBarView['action'];
  recording: 'recording' | 'paused' | null;
  run: {
    active: boolean;
    stopped: boolean;
    failed: boolean;
    pausable: boolean;
    stoppable: boolean;
    page: boolean;
    watchable: boolean;
    /** A stopped test can end, or a pausing one waits in a call: End the test. */
    endable: boolean;
    /** A run, or the window's runs, is shared live: the Live menu. */
    shared: boolean;
    /** A live run can be shared and is not: Share live. */
    shareable: boolean;
    /** A stop offers a code action: Write code at the stop. */
    code: boolean;
  };
  failing: boolean;
  /** The config whose flaky tests the failures view lists, for the item's config. */
  flakyRoot: string | null;
  connected: boolean;
  /** The latest run's page is known: Open the latest run opens it. */
  latestRun: boolean;
  /** The active editor holds a spec. */
  spec: boolean;
}

/** A row of the status menu: a command, its arguments and its title, or a separator naming the section after it. */
export type StatusMenuEntry = { command: string; label: string; args?: unknown[] } | { separator: string };

/**
 * The status menu, in the JetBrains plugin's status popup's sections: the item's action first, Go to the stopped line
 * while a test is stopped (with Open the log beside a restart, and a recording's controls after it while one runs), the
 * run's controls and its share while a run is live, the failures
 * and the dashboard, the test at the cursor and Record here, then the connection and Piwi Picker's pairing. Each row
 * is titled by the action catalog, and offered only where its command acts.
 */
export function statusMenu(state: StatusMenuState): StatusMenuEntry[] {
  const title = (command: string) => {
    const action = EDITOR_ACTIONS.find((a) => a.vscode === command);
    return action ? actionTitle(action, 'vscode') : command;
  };
  const recordingRows = [
    !!state.recording && 'piwi.stopRecording',
    state.recording === 'paused' && 'piwi.resumeRecording',
    state.recording === 'recording' && 'piwi.pauseRecording',
  ];
  const sections: Array<[string, Array<string | false>]> = [
    [
      '',
      [
        state.run.active && state.run.stopped && 'piwi.showStop',
        {
          refresh: 'piwi.refreshRun',
          retry: 'piwi.refresh',
          connect: 'piwi.connect',
          restart: 'piwi.restartService',
          none: false as const,
        }[state.action],
        state.action === 'restart' && 'piwi.openLog',
        ...recordingRows,
      ],
    ],
    [
      'Run control',
      state.run.active
        ? [
            state.run.stopped && 'piwi.resumeRun',
            state.run.stopped && !state.run.failed && 'piwi.stepRun',
            state.run.stopped && !state.run.failed && 'piwi.finishRun',
            state.run.endable && 'piwi.endTest',
            state.run.stopped && 'piwi.showPausedPage',
            state.run.code && 'piwi.codeAtStop',
            state.run.pausable && 'piwi.pauseRun',
            state.run.watchable && 'piwi.watchWorker',
            state.run.page && 'piwi.openRunPage',
            !state.run.shared && state.run.shareable && 'piwi.shareRunLive',
            state.run.stoppable && 'piwi.stopRun',
          ]
        : [],
    ],
    // The Live menu while a run, or the window's runs, are shared, with or without a run.
    ['Share live', [state.run.shared && 'piwi.liveMenu']],
    [
      'Dashboard',
      [
        state.failing && 'piwi.rerunFailing',
        state.flakyRoot !== null && 'piwi.showFlakyTests',
        state.connected && state.latestRun && 'piwi.openRun',
        state.connected && 'piwi.compareWith',
      ],
    ],
    ['Run and record', [state.spec && 'piwi.runTestAtCursor', state.spec && !state.recording && 'piwi.record']],
    ['Connection', ['piwi.refresh', 'piwi.connect', 'piwi.pairPicker', 'piwi.openSettings']],
  ];
  const seen = new Set<string>();
  const entries: StatusMenuEntry[] = [];
  for (const [name, commands] of sections) {
    const shown = commands.filter((c): c is string => !!c && !seen.has(c));
    if (!shown.length) continue;
    if (entries.length) entries.push({ separator: name });
    for (const command of shown) {
      seen.add(command);
      const args = command === 'piwi.showFlakyTests' && state.flakyRoot !== null ? [state.flakyRoot] : undefined;
      entries.push({ command, label: title(command), ...(args ? { args } : {}) });
    }
  }
  return entries;
}

/** The commands the status bar item's tooltip links to. */
export const STATUS_TOOLTIP_COMMANDS = [
  'piwi.openLiveRun',
  'piwi.openRun',
  'piwi.openInDashboard',
  'piwi.compareWith',
  'piwi.connect',
  'piwi.refresh',
  'piwi.runOptions',
  'piwi.restartService',
  'piwi.openLog',
  'piwi.showFlakyTests',
  // The window's runs' count leads the tooltip (`progressItem`).
  'piwi.openRunPage',
  'piwi.watchWorker',
  'piwi.holdFailures',
];

/** The tooltip's link to a config's flaky tests, which the failures tree lists; null while it lists none. */
function flakyLink(root: string, count: number): string | null {
  if (count <= 0) return null;
  return `[${showFlakyTestsLabel(count)}](command:piwi.showFlakyTests?${encodeURIComponent(JSON.stringify([root]))})`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A text shown as written in Markdown. */
function md(text: string): string {
  return text.replace(/[\\`*_[\]<>|]/g, '\\$&');
}

/** Markdown lines, each a paragraph of its own, without the empty ones. */
function lines(...parts: Array<string | null | undefined>): string {
  return parts.filter(Boolean).join('\n\n');
}

/** How long before `now` an ISO 8601 time is: `12 s ago`, `4 min ago`, `2 h ago`, `3 d ago`, or `just now`. */
export function relativeTime(iso: string, now: number): string {
  const seconds = Math.floor((now - Date.parse(iso)) / 1000);
  if (!(seconds >= 1)) return 'just now';
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

/**
 * A line on the desktop app when it is not in use: it runs and Connect can
 * switch to it, or it was chosen and does not run. Null otherwise.
 */
function desktopHint(status: StatusResult | null, desktopChosen: boolean): string | null {
  const inUse = status?.contexts.some((c) => c.source === 'desktop');
  if (!status || inUse) return null;
  if (status.desktopUrl) return 'The Piwi desktop app runs on this machine: Piwi: Connect to use it.';
  return desktopChosen ? 'The Piwi desktop app, chosen with Piwi: Connect, is not running.' : null;
}

/**
 * A run in progress in the status bar: `$(loading~spin) Piwi: run #124 · 4 of 9 · 1 failed · 1 stuck?`, and ` · yours`
 * for the editor's own, or who started it when a person did not (` · Started by Claude Code`); another's names its
 * branch (`CI run #130 on feature-x`).
 */
function liveText(live: LiveRun): string {
  const whose = live.own ? ` · ${live.label ?? 'yours'}` : '';
  return `$(loading~spin) Piwi: ${othersRun(live, 'run')} · ${liveCount(live)}${whose}`;
}

/** A run in progress the editor did not start, as both status lines name it: `CI run #130 on feature-x`. */
function othersRun(live: LiveRun, run: 'run' | 'Run'): string {
  const named = `${live.ci ? `CI ${run.toLowerCase()}` : run} #${live.runId}`;
  return live.own || !live.branch ? named : `${named} on ${live.branch}`;
}

/** How far a run in progress is, with how many of its tests may be stuck: `4 of 9 · 1 failed · 1 stuck?`. */
function liveCount(live: LiveRun): string {
  return `${countWords(live.done, live.total, live.failed)}${live.stuck ? ` · ${live.stuck} stuck?` : ''}`;
}

/**
 * The tooltip's line on a run in progress: `Your run #124 is running: 4 of 9 · 1 failed`, `Run #124 (Started by Claude
 * Code) is running: …` for one a person did not start, and another's where it comes from: `Run #131 on feature-x (from
 * the desktop app) is running: …`.
 */
function liveLine(live: LiveRun): string {
  const run = live.own
    ? live.label
      ? `Run #${live.runId} (${live.label})`
      : `Your run #${live.runId}`
    : `${othersRun(live, 'Run')}${live.from ? ` (${live.from})` : ''}`;
  return `${run} is running: ${liveCount(live)}`;
}

/** The tooltip's link to a run in progress, before the others: `Open run #124 (running)`. */
function liveLink(live: LiveRun | null): string | null {
  return live?.url ? `[Open run #${live.runId} (running)](command:piwi.openLiveRun)` : null;
}

/** The links of the tooltip's last line, the run in progress first. */
function linksLine(...links: Array<string | null>): string {
  return links.filter((link): link is string => !!link).join(' · ');
}

/** When the latest run was read, and how the service learns of the next: `Updated 12 s ago · live`. */
function updatedLine(run: RunStatus | undefined, now: number): string | null {
  if (!run?.updatedAt) return null;
  const how = run.stream === 'live' ? ' · live' : run.stream === 'polling' ? ' · read every minute' : '';
  return `Updated ${relativeTime(run.updatedAt, now)}${how}`;
}

/** The baseline a context compares with, as the tooltip and the failures view name it: `Baseline: CI run #120 on main`. */
export function baselineLine(label: string | undefined): string | null {
  return label ? `Baseline: ${label}` : null;
}

/** Whether a node of the service's failures tree is a run's `Flaky in this run` group, a context's or the only run's. */
export function isFlakyGroup(key: string): boolean {
  return key === 'flaky' || key.endsWith('\nflaky');
}

/**
 * The flaky tests the failures tree lists, by the folder of the Playwright config whose run's group lists them: its
 * `run` or `context` node's `root`.
 */
export function flakyTestsByRoot(result: FailuresResult | null): Map<string, number> {
  const counts = new Map<string, number>();
  const walk = (nodes: FailureTreeNode[], root: string) => {
    for (const node of nodes) {
      const at = node.root ?? root;
      if (isFlakyGroup(node.key)) counts.set(at, (counts.get(at) ?? 0) + node.children.length);
      else walk(node.children, at);
    }
  };
  walk(result?.tree ?? [], '');
  return counts;
}

/** What opens a config's flaky tests: `Show the run's 2 flaky tests`, as the JetBrains plugin's action says it. */
export function showFlakyTestsLabel(count: number): string {
  return count === 1 ? "Show the run's flaky test" : `Show the run's ${count} flaky tests`;
}

/** The states whose sentence, from the service, the failures view shows while its tree draws no node. */
const FAILURES_MESSAGE_STATES: ReadonlySet<string> = new Set([
  'clear',
  'norun',
  'unreachable',
  'desktop-unproven',
  'refused',
  'no-project',
  'loading',
]);

/**
 * What the failures view shows while its tree draws no node: the service's sentence for its state
 * (`FailuresResult.view`) as the view's message (`TreeView.message`), with a node for each action the state links, as
 * VS Code shows no welcome under a message; else, from a service that names no state, no failure in the run it read.
 * In any other state, no message, and `package.json`'s welcome shows with its links.
 */
export function failuresViewEmpty(result: FailuresResult | null): {
  message: string | undefined;
  links: FailureNode[];
} {
  const view = result?.view;
  if (view) {
    const message = FAILURES_MESSAGE_STATES.has(view.state) ? (view.message ?? undefined) : undefined;
    return {
      message,
      links: message
        ? view.links.map((l) => ({
            key: `link:${l.vscode}`,
            kind: 'link' as const,
            label: l.label,
            description: '',
            tooltip: '',
            icon: 'arrow-right',
            state: 'none' as const,
            url: null,
            command: l.vscode,
            children: [],
          }))
        : [],
    };
  }
  const run = result?.run;
  return {
    message: run ? `No failure in run #${run.id}${run.branch ? ` of ${run.branch}` : ''}.` : undefined,
    links: [],
  };
}

/** The failures view's description: how it groups, and the baseline it compares with (`by file · Baseline: …`). */
export function failuresViewDescription(grouping: FailuresGrouping, baseline: string | undefined): string {
  const by = `by ${FAILURES_GROUPINGS.find((g) => g.grouping === grouping)?.label.toLowerCase() ?? grouping}`;
  return [by, baselineLine(baseline)].filter(Boolean).join(' · ');
}

/**
 * The glyph of each state of the run line (`RunLine.state`), from the outcome palette's codicons: the error glyph for a
 * held failure and failed runs, the pause glyph for a stop and a Pause on its way.
 */
export const RUN_LINE_GLYPHS: Record<RunLineState, string> = {
  held: '$(error)',
  stopped: '$(debug-pause)',
  pausing: '$(debug-pause)',
  live: '$(broadcast)',
  running: '$(loading~spin)',
  passed: '$(pass)',
  failed: '$(error)',
  interrupted: '$(warning)',
};

/**
 * The Piwi item's text while runs are followed: the service's line after its state's glyph, and, while a pausing test
 * waits in a call, how long it has (`waits in waitForResponse · 12 s`).
 */
export function runLineText(line: RunLine, now: number): string {
  const waited = line.since ? waitedFor(line.since, now) : null;
  return `${RUN_LINE_GLYPHS[line.state]} ${line.text}${waited ? ` · ${waited}` : ''}`;
}

/** The item's text while the latest run is read again: its icon spins. */
export function refreshingText(text: string): string {
  return `$(loading~spin) ${text.replace(/^\$\([^)]*\)\s*/, '')}`;
}

type StatusContext = StatusResult['contexts'][number];

/**
 * The context the status bar item speaks for: the one whose Playwright config folder holds the active file, the
 * deepest when several do; else the first connected one, else the first the instance did not answer or the desktop app
 * did not prove itself to, else the first.
 */
export function statusContext(contexts: readonly StatusContext[], activeFile: string | null): StatusContext | null {
  const holding = activeFile
    ? contexts.filter((c) => isUnder(c.root, activeFile)).sort((a, b) => b.root.length - a.root.length)[0]
    : undefined;
  return (
    holding ??
    contexts.find((c) => c.connected) ??
    contexts.find((c) => c.problemKind === 'unreachable' || c.problemKind === 'desktop-unproven') ??
    contexts[0] ??
    null
  );
}

/**
 * With several Playwright configs, which one the item speaks for: `The active file's Playwright config, in apps/admin
 * (one of 3)`.
 */
function configLine(
  contexts: readonly StatusContext[],
  shown: StatusContext,
  activeFile: string | null,
): string | null {
  if (contexts.length < 2) return null;
  const where = shown.label ?? path.basename(shown.root);
  return activeFile && isUnder(shown.root, activeFile)
    ? md(`The active file's Playwright config, in ${where} (one of ${contexts.length})`)
    : md(`The Playwright config in ${where} (one of ${contexts.length}): open a file of another one to see its run`);
}

/**
 * The status bar item while the editor service is not running (its start failed, or the client gave up starting it
 * again): it says so, a click starts it again, and the tooltip offers the log.
 */
export function serviceDownView(): StatusBarView {
  return {
    text: '$(warning) Piwi: not running',
    tooltip: lines(
      'The Piwi editor service is not running, so nothing of the instance is read. When it does not start again, the log says why, and reloading the window starts it anew.',
      '[Restart the editor service](command:piwi.restartService) · [Open the log](command:piwi.openLog)',
    ),
    action: 'restart',
    url: null,
    liveUrl: null,
    error: false,
  };
}

/** How far a run got: the tests that ended, out of all, and how many failed. */
export type RunCounts = Pick<RunProgress, 'done' | 'total' | 'failed'>;

/** The most runs whose last count `OwnRunCounts` keeps: past them, the oldest go. */
const MAX_KEPT_COUNTS = 16;

/**
 * The count each of the editor's own runs told last through its session (`RunSession.progress`), kept once the session
 * ended while the instance still counts the run behind it, so the status bar's count never goes back: until the
 * instance's count reaches it, the instance says the run ends (`finalizing`), or another run takes the ref.
 */
export class OwnRunCounts {
  private kept = new Map<string, { runId: number; counts: RunCounts }>();

  /** The count of the run of `ref` the instance counts as `instance`: `told` by its session, else the one kept. */
  count(ref: string, told: RunCounts | undefined, instance: LiveRun): RunCounts | undefined {
    if (told) {
      this.kept.delete(ref);
      this.kept.set(ref, { runId: instance.runId, counts: told });
      for (const oldest of this.kept.keys()) {
        if (this.kept.size <= MAX_KEPT_COUNTS) break;
        this.kept.delete(oldest);
      }
      return told;
    }
    const kept = this.kept.get(ref);
    if (!kept) return undefined;
    if (kept.runId !== instance.runId || instance.status === 'finalizing' || instance.done >= kept.counts.done) {
      this.kept.delete(ref);
      return undefined;
    }
    return kept.counts;
  }
}

/**
 * The editor's own run in progress counted from its own process's events (`RunSession.progress`), which come before the
 * instance hears them and without one; any other run, or one whose events say nothing, as the instance counts it.
 */
function withOwnProgress(
  live: LiveRun | null,
  progressOf: (ref: string, instance: LiveRun) => RunCounts | undefined,
): LiveRun | null {
  const told = live?.own && live.ref ? progressOf(live.ref, live) : undefined;
  return live && told ? { ...live, done: told.done, total: told.total, failed: told.failed } : live;
}

/**
 * The status bar item, for the Playwright config of the active file (`statusContext`): the latest run on the
 * checked-out branch, with what the runs laid over it fixed or still fail, or what keeps the service from reading it.
 * While a run is in progress, the editor's own or one on the branch, the item counts it, and the tooltip has both. A
 * click opens the status menu; the tooltip names the config when there are several, says when the run was read
 * and links to the run and the dashboard, or to Connect when the editor is not connected.
 */
export function statusBarView(
  status: StatusResult | null,
  runs: RunStatusResult | null,
  desktopChosen = false,
  now = Date.now(),
  activeFile: string | null = null,
  progressOf: (ref: string, instance: LiveRun) => RunCounts | undefined = () => undefined,
  flakyListed: (root: string) => number = () => 0,
): StatusBarView {
  const contexts = status?.contexts ?? [];
  const shown = statusContext(contexts, activeFile);
  if (!shown) {
    return {
      text: '$(piwi-mark) Piwi',
      tooltip: 'No Playwright config found',
      action: 'none',
      url: null,
      liveUrl: null,
      error: false,
    };
  }
  const hint = desktopHint(status, desktopChosen);
  const connect = '[Connect…](command:piwi.connect)';
  const which = configLine(contexts, shown, activeFile);
  if (!shown.connected && shown.problemKind === 'desktop-unproven') {
    return {
      text: '$(warning) Piwi: restart the desktop app',
      tooltip: lines(
        md(shown.problem ?? 'The desktop app did not prove it holds its token'),
        which,
        hint,
        `[Retry](command:piwi.refresh) · ${connect}`,
      ),
      action: 'retry',
      url: null,
      liveUrl: null,
      error: false,
    };
  }
  if (!shown.connected && shown.problemKind === 'unreachable') {
    return {
      text: '$(piwi-unreachable) Piwi: unreachable',
      tooltip: lines(
        md(shown.problem ?? 'The instance did not answer'),
        which,
        'Piwi reads it again on its own.',
        hint,
        `[Retry](command:piwi.refresh) · [Restart the editor service](command:piwi.restartService) · ${connect}`,
      ),
      action: 'retry',
      url: null,
      liveUrl: null,
      error: false,
    };
  }
  if (!shown.connected) {
    return {
      text: '$(plug) Piwi: connect',
      tooltip: lines(md(shown.problem ?? 'Not connected'), which, hint, connect),
      action: 'connect',
      url: null,
      liveUrl: null,
      error: false,
    };
  }
  const connected = shown;
  const run =
    runs?.contexts.find((c) => c.root === connected.root) ?? (contexts.length === 1 ? runs?.contexts[0] : undefined);
  // On the ladder, the checked-out branch has no run yet: another branch's is shown.
  const ladder = !run?.baseline || run.baseline.choice.kind === 'ladder';
  const fallback =
    ladder && run?.run && run.checkedOut && run.checkedOut !== run.branch ? ` (${run.checkedOut} has no run yet)` : '';
  const where = md(`${connected.projectName ?? 'Piwi'}${run?.branch ? ` on ${run.branch}` : ''}${fallback}`);
  const from = connected.serverUrl ? md(`${connected.serverUrl}, from ${sourceLabel(connected.source)}`) : null;
  const reporter = run?.reporterVersion ? md(`reporter ${run.reporterVersion}`) : null;
  // The editor's own run in progress stays in view whichever config the active file belongs to.
  const live = withOwnProgress(run?.live ?? runs?.contexts.find((c) => c.live?.own)?.live ?? null, progressOf);
  const liveUrl = live?.url ?? null;
  const progress = live ? liveLine(live) : null;
  const updated = updatedLine(run, now);
  const baseline = run?.baseline ? md(baselineLine(run.baseline.label)!) : null;
  const dashboard = '[Open in dashboard](command:piwi.openInDashboard)';
  const compare = '[Compare with…](command:piwi.compareWith)';
  if (!run?.run) {
    const links = linksLine(liveLink(live), dashboard, compare);
    if (run?.overlays) {
      // A developer's own runs alone, with no baseline.
      const failing = run.failingTests ?? run.failures;
      return {
        text: live ? liveText(live) : failing ? `$(error) Piwi: ${failing} failing` : '$(pass) Piwi: no failure',
        tooltip: lines(
          `${plural(run.overlays, 'local run')} of ${where}, ${plural(failing, 'test')} failing`,
          which,
          baseline,
          progress,
          updated,
          from,
          reporter,
          hint,
          links,
        ),
        action: 'refresh',
        url: null,
        liveUrl,
        error: !live && !!run?.alarm,
      };
    }
    return {
      text: live ? liveText(live) : '$(piwi-mark) Piwi: no run',
      tooltip: lines(`No run of ${where} yet`, which, baseline, progress, updated, from, reporter, hint, links),
      action: 'refresh',
      url: null,
      liveUrl,
      error: false,
    };
  }
  const r = run.run;
  // The tests still failing once the later runs are laid over the run; the run's own count when the answer has none.
  const failing = run.failingTests ?? r.failedTests;
  const fixed = run.resolved ?? 0;
  const active = !!live || ACTIVE.has(r.status);
  // The item counts failing tests, the run line failed results: one test fails once per Playwright project.
  const tests = !active && !run.overlays && failing !== r.failedTests ? ` (${plural(failing, 'test')})` : '';
  const failingNow = !active && failing > 0 ? ` · ${failing} failing` : '';
  const tooltip = lines(
    `Run #${r.id} of ${where}: ${r.passedTests} passed, ${r.failedTests} failed${tests}, ${r.flakyTests} flaky, ${r.skippedTests} skipped`,
    which,
    baseline,
    run.overlays
      ? `${plural(run.overlays, 'local run')} since · ${plural(fixed, 'test')} fixed locally${failingNow}`
      : null,
    progress,
    updated,
    from,
    reporter,
    hint,
    linksLine(
      liveLink(live),
      live?.runId === r.id ? null : `[Open run #${r.id}](command:piwi.openRun)`,
      flakyLink(connected.root, flakyListed(connected.root)),
      dashboard,
      compare,
    ),
  );
  const view = {
    tooltip,
    action: 'refresh' as const,
    url: r.url,
    liveUrl,
    error: false,
    flakyRoot: flakyListed(connected.root) > 0 ? connected.root : null,
  };
  if (active) {
    const done = r.passedTests + r.failedTests + r.flakyTests + r.skippedTests;
    return {
      ...view,
      text: live
        ? liveText(live)
        : `$(loading~spin) Piwi: ${countWords(done, r.totalTests, r.failedTests, r.flakyTests)}`,
    };
  }
  const flaky = r.flakyTests ? ` · ${r.flakyTests} flaky` : '';
  // The tests failing alone: what was fixed locally and the flaky tests are the tooltip's.
  if (failing > 0) {
    return {
      ...view,
      text: `$(error) Piwi: ${failing} failing`,
      error: !!run?.alarm,
    };
  }
  if (r.status !== 'passed' && r.status !== 'failed') {
    return { ...view, text: `$(warning) Piwi: ${r.statusText ?? r.status}` };
  }
  if (fixed > 0) return { ...view, text: `$(pass) Piwi: ${fixed} fixed locally` };
  return { ...view, text: `$(pass) Piwi: ${plural(r.passedTests, 'passed', 'passed')}${flaky}` };
}

/**
 * What the notification says once a locator picked while a run was paused at a breakpoint reached the editor: it
 * replaced the locator of its line, or it went to the cursor because the line holds none, or because the file is not
 * in the workspace.
 */
export function pickNotice(at: { file: string; line: number }, outcome: 'replaced' | 'no-locator' | 'no-file'): string {
  const name = at.file.slice(at.file.lastIndexOf('/') + 1);
  if (outcome === 'replaced') return `Piwi: the picked locator replaced the one at line ${at.line} of ${name}.`;
  if (outcome === 'no-locator') {
    return `Piwi: the picked locator was inserted at the cursor: line ${at.line} of ${name} holds no locator anymore.`;
  }
  return `Piwi: the picked locator was inserted at the cursor: ${at.file} is not in this workspace.`;
}

/**
 * The runs as the files show them, in one string: without the run in progress, the stream and the time of the last
 * read, which move while the latest run and its failures stay. The files are drawn again when it changes.
 */
export function runsInFiles(runs: RunStatusResult | null): string {
  return JSON.stringify(
    runs && {
      contexts: runs.contexts.map((c) => ({ ...c, live: undefined, stream: undefined, updatedAt: undefined })),
      runTests: runs.runTests,
    },
  );
}

/**
 * What a change of the runs from `before` to `after` draws again in the files: `none` when only the run in progress
 * moved ({@link runsInFiles}); `tests` when only the tests of the run in progress began or ended (`liveTests`, and
 * `runTests` as the runs the editor follows tell them), which only a test's line shows; `all` when anything else the
 * files show changed, such as the latest run or its baseline.
 */
export function filesRedraw(before: RunStatusResult | null, after: RunStatusResult | null): 'none' | 'tests' | 'all' {
  if (runsInFiles(before) === runsInFiles(after)) return 'none';
  const withoutTests = (runs: RunStatusResult | null) =>
    runsInFiles(
      runs && {
        ...runs,
        contexts: runs.contexts.map((c) => ({ ...c, liveTests: undefined, runTests: undefined })),
        runTests: undefined,
      },
    );
  return withoutTests(before) === withoutTests(after) ? 'tests' : 'all';
}

/** The editor's own run in progress, as the failures view's first node shows it, in one string. */
export function ownLiveRun(runs: RunStatusResult | null): string {
  return JSON.stringify(runs?.contexts.find((c) => c.live?.own)?.live ?? null);
}

/** How the failures view groups the failures under the run. */
export const FAILURES_GROUPINGS: Array<{ grouping: FailuresGrouping; label: string; detail: string }> = [
  { grouping: 'file', label: 'File', detail: 'The spec each failing test is in' },
  { grouping: 'cluster', label: 'Cluster', detail: 'The failure cluster: one root cause, one group' },
  { grouping: 'owner', label: 'Owner', detail: 'The owner the test names, or CODEOWNERS' },
  { grouping: 'flat', label: 'Flat', detail: 'Every failure under the run' },
];

/** A node of the failures view: a node of the service's tree (`FailuresResult.tree`), as the view draws it. */
export interface FailureNode {
  /** Stable across refreshes: the view keeps a node's expansion and selection by it. */
  key: string;
  /** The service's node's kind, or `link`: an action the view's state links while the tree draws no failure. */
  kind: FailureTreeNode['kind'] | 'link';
  label: string;
  description: string;
  /** Markdown. */
  tooltip: string;
  /** A codicon name: `error`, `edit`, `check` for a failure's state, others for the rest. */
  icon: string;
  /** `expanded` and `collapsed` for a node with children, `none` for a leaf. */
  state: 'expanded' | 'collapsed' | 'none';
  /** The page a click on a run opens; a failure's execution page. */
  url: string | null;
  /** On a Playwright config's node and a run's: that config's folder, which their actions act on. */
  root?: string;
  /** The failure a leaf stands for. */
  failure?: WorkspaceFailure;
  /** On a flaky test: its spec and the 0-based line of its `test(…)` call. */
  place?: { uri: string; line: number };
  /** On a flaky test: what looks into it, which **Look into this flake…** offers. */
  actions?: PiwiCommand[];
  /** On a link: the command a click runs. */
  command?: string;
  children: FailureNode[];
}

/** The codicon of each icon of the service's tree, as the JetBrains plugin's `PiwiIcons.FAILURE_NODES` draws it. */
const FAILURE_ICONS: Record<FailureTreeIcon, string> = {
  context: 'root-folder',
  run: 'piwi-mark',
  history: 'history',
  failed: 'error',
  passed: 'pass',
  file: 'file',
  cluster: 'layers',
  owner: 'person',
  failing: 'error',
  edited: 'edit',
  fixed: 'check',
  // The editors' flaky mark (`media/test-flaky.svg`), as the CI view draws it.
  flaky: 'mark:flaky',
};

/**
 * The failures view's nodes, from the tree the service grouped: a run's age after its description (`4 min ago`), and,
 * while the editor's own run is `live`, that run on the node of the run of its Playwright config (`liveRoot`; any run's
 * node when either does not say which: `running 4 of 9 · 1 failed`), whose tooltip says it too.
 */
export function failureNodes(
  result: FailuresResult | null,
  options: { now?: number; live?: LiveRun | null; liveRoot?: string | null } = {},
): FailureNode[] {
  const now = options.now ?? Date.now();
  const live = options.live?.own ? options.live : null;
  const failures = new Map((result?.items ?? []).map((f) => [f.executionId, f]));
  const draw = (node: FailureTreeNode): FailureNode => {
    const age = node.startTime ? relativeTime(node.startTime, now) : null;
    const running = live && node.kind === 'run' && (!options.liveRoot || !node.root || node.root === options.liveRoot);
    const [first, ...rest] = node.tooltip.map(md);
    return {
      key: node.key,
      kind: node.kind,
      label: node.label,
      description: running
        ? `running ${countWords(live.done, live.total, live.failed)}`
        : [node.description, age].filter(Boolean).join(' · '),
      tooltip: lines(
        node.kind === 'failure' && first ? `**${first}**` : first,
        ...rest,
        running ? liveLine(live) : null,
      ),
      icon: FAILURE_ICONS[node.icon] ?? 'circle-outline',
      state: node.children.length ? (node.expanded ? 'expanded' : 'collapsed') : 'none',
      url: node.url,
      ...(node.root ? { root: node.root } : {}),
      ...(node.executionId !== undefined && failures.has(node.executionId)
        ? { failure: failures.get(node.executionId)! }
        : {}),
      ...(node.uri !== undefined && node.line !== undefined ? { place: { uri: node.uri, line: node.line } } : {}),
      ...(node.actions?.length ? { actions: node.actions } : {}),
      children: node.children.map(draw),
    };
  };
  return (result?.tree ?? []).map(draw);
}

/**
 * What **Re-run the failing tests** runs: the tests still failing of every Playwright config, one run each
 * (`FailuresResult.rerun`), or of the config at `root` alone, run from its node in the failures view.
 */
export function failingRuns(result: FailuresResult | null, root?: string): RunTestsArgs[] {
  const runs = result?.rerun ?? [];
  return root ? runs.filter((r) => r.root === root) : runs;
}

/** An entry of **Compare with…**: a baseline, or `run-by-id`, which asks for the run's id first. */
export interface BaselinePick {
  label: string;
  description: string;
  detail: string;
  choice: BaselineChoice | 'run-by-id';
}

function sameChoice(a: BaselineChoice, b: BaselineChoice): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * What **Compare with…** offers for a context: the ladder (`CI on the checked-out branch, else main (default)`), the
 * default branch and each branch with runs, a run by its id, and the developer's own runs only; the choice in force is
 * `current`.
 */
export function baselinePicks(run: RunStatus | undefined): BaselinePick[] {
  const current: BaselineChoice = run?.baseline?.choice ?? { kind: 'ladder' };
  const branches = [...(run?.branches ?? [])];
  if (current.kind === 'branch' && !branches.includes(current.branch)) branches.push(current.branch);
  const mark = (choice: BaselineChoice, also = '') =>
    [also, sameChoice(choice, current) ? 'current' : ''].filter(Boolean).join(' · ');
  const ladder: BaselineChoice = { kind: 'ladder' };
  const local: BaselineChoice = { kind: 'local' };
  return [
    {
      label: `CI on the checked-out branch, else ${run?.branches?.[0] ?? 'the default branch'} (default)`,
      description: mark(ladder),
      detail: 'The latest complete run of the branch, a CI run first, with your runs since laid over it',
      choice: ladder,
    },
    ...branches.map((branch, i) => {
      const choice: BaselineChoice = { kind: 'branch', branch };
      return {
        label: branch,
        description: mark(choice, i === 0 && run?.branches?.[0] === branch ? 'default branch' : ''),
        detail: `The latest complete run of ${branch}, a CI run first`,
        choice,
      };
    }),
    {
      label: 'A run by id…',
      description: current.kind === 'run' ? `current: run #${current.runId}` : '',
      detail: 'One run of the project, with the runs of its branch since',
      choice: 'run-by-id',
    },
    {
      label: 'My local runs only',
      description: mark(local),
      detail: 'Your runs on this machine, in the desktop app or an editor, without CI',
      choice: local,
    },
  ];
}

/** The baselines kept per context root, with `choice` for `root`: the ladder is kept as no entry. */
export function withBaseline(
  kept: Record<string, BaselineChoice> | undefined,
  root: string,
  choice: BaselineChoice,
): Record<string, BaselineChoice> {
  const next = { ...kept };
  if (choice.kind === 'ladder') delete next[root];
  else next[root] = choice;
  return next;
}

/**
 * The environment item: the environment of the config whose folder holds the active file, the deepest when several
 * do, or none when that config shows none; with the active file in no config, of the first config that shows one; null
 * when none shows one (`StatusResult.contexts[].environment`). Its text leads with the glyph of an environment, a lock
 * for a protected one.
 */
export function environmentItem(
  status: StatusResult | null,
  activeFile: string | null,
): { root: string; text: string; tooltip: string; protected: boolean } | null {
  const contexts = status?.contexts ?? [];
  const holding = activeFile
    ? contexts.filter((c) => isUnder(c.root, activeFile)).sort((a, b) => b.root.length - a.root.length)[0]
    : undefined;
  const shown = holding ?? contexts.find((c) => c.environment);
  const environment = shown?.environment;
  if (!shown || !environment) return null;
  return {
    root: shown.root,
    text: `${environment.protected ? '$(lock)' : '$(server-environment)'} ${environment.text}`,
    tooltip: environment.tooltip,
    protected: environment.protected,
  };
}

/** The environments kept for each config, by its root, with `root`'s set to `kept`: none (null) is left out. */
export function withEnvironment(
  kept: Record<string, KeptEnvironment> | undefined,
  root: string,
  choice: KeptEnvironment | null,
): Record<string, KeptEnvironment> {
  const next = { ...kept };
  if (choice === null) delete next[root];
  else next[root] = choice;
  return next;
}

/** What **Run with Piwi** runs for a failure: its test, from the Playwright config it belongs to. */
export function failureRunArgs(failure: WorkspaceFailure): RunTestsArgs | null {
  if (failure.testCaseId === undefined) return null;
  return { uri: failure.uri, ...(failure.root ? { root: failure.root } : {}), testIds: [failure.testCaseId] };
}

/** A test's latest result, drawn on the test: a gutter icon, a hover, and a background while it fails. */
export interface TestDecoration {
  status: TestLineStatus;
  line: number;
  /** The last line of a failing test's background; null for any other result. */
  failingUntil: number | null;
  /** The line a failing test failed at, when the latest run says, edited since or not; null otherwise. */
  failingLine: number | null;
  hover: string;
  dashboardUrl: string | null;
  /** The test's id, which **Run** in its hover runs; null from a service that does not give it. */
  testCaseId: number | null;
  /** The service lists the test's actions (`SummaryLine.actions`): **More…** opens them. */
  actions: boolean;
}

/**
 * Which runs pause at the editor's breakpoints (`piwi.breakpoints`): `debug`, a Debug with Piwi run alone, its default;
 * `always`, every run; `never`, none.
 */
export type BreakpointsMode = 'debug' | 'always' | 'never';

/** `piwi.breakpoints` as set: one of its choices, `true` and `false` read as `always` and `never`, else `debug`. */
export function breakpointsMode(value: unknown): BreakpointsMode {
  if (value === true || value === 'always') return 'always';
  if (value === false || value === 'never') return 'never';
  return 'debug';
}

/**
 * Whether a run pauses at the editor's breakpoints: every run with `always`, a Debug with Piwi run with `debug`; never a
 * repeated run (Verify ×3), which nobody attends.
 */
export function runTakesBreakpoints(mode: BreakpointsMode, args: RunTestsArgs | null): boolean {
  if (args?.repeat) return false;
  return mode === 'always' || (mode === 'debug' && !!(args?.debugging || args?.debug));
}

/** The commands a test's gutter hover runs: `enabledCommands` of its trusted `MarkdownString`. */
export const TEST_HOVER_COMMANDS = ['piwi.openInDashboard', 'piwi.runTests', 'piwi.testActions'];

/**
 * A test's hover in the file at `uri`: its card (`piwi/testCard`'s Markdown), else its result in one line, then
 * **Run**, **Open in dashboard** and **More…**, its actions (`piwi.testActions`), when it has them.
 */
export function testHoverMarkdown(test: TestDecoration, uri: string, card: string | null = null): string {
  const link = (title: string, command: string, args: unknown[]) =>
    `[${title}](command:${command}?${encodeURIComponent(JSON.stringify(args))})`;
  const links = [
    test.testCaseId !== null
      ? link('Run', 'piwi.runTests', [{ uri, testIds: [test.testCaseId] } satisfies RunTestsArgs])
      : '',
    test.dashboardUrl ? link('Open in dashboard', 'piwi.openInDashboard', [test.dashboardUrl]) : '',
    test.actions ? link('More…', 'piwi.testActions', [{ uri, line: test.line } satisfies TestLine]) : '',
  ].filter(Boolean);
  const head = card ?? test.hover;
  return links.length ? `${head}\n\n${links.join(' · ')}` : head;
}

/** The most lenses one line holds, as the JetBrains plugin's Code Vision slots (`Glue.CODE_VISION_SLOTS`). */
export const LENSES_PER_LINE = 8;

/**
 * The lines CodeLens draws above the code of a document of `lineCount` lines, in the service's order: the file's line,
 * then each line without a test status (a test's own line is drawn in the gutter and its hover), the first
 * `LENSES_PER_LINE` of a line, but a blank title, a line outside the document and a line `stopped` at, which its stop's
 * row draws. The JetBrains plugin's Code Vision draws the same rows (`Glue.codeVisionSlot`), a stopped line's too.
 */
export function lensLines(
  summary: FileSummary,
  lineCount: number,
  stopped: ReadonlySet<number> = new Set(),
): SummaryLine[] {
  const perLine = new Map<number, number>();
  return [...(summary.file ? [summary.file] : []), ...summary.lines.filter((l) => !l.status)].filter((l) => {
    if (l.title.trim() === '' || l.line < 0 || l.line >= lineCount) return false;
    const before = perLine.get(l.line) ?? 0;
    perLine.set(l.line, before + 1);
    return before < LENSES_PER_LINE && !stopped.has(l.line);
  });
}

/** The decorations of a file's tests: the summary lines that carry a result. */
export function testDecorations(lines: SummaryLine[]): TestDecoration[] {
  return lines.flatMap((l) =>
    l.status
      ? [
          {
            status: l.status,
            line: l.line,
            failingUntil: l.status === 'failed' ? Math.max(l.line, l.endLine ?? l.line) : null,
            failingLine: l.failure?.line ?? null,
            hover: testResultHover(l.title),
            dashboardUrl:
              l.command?.command === 'piwi.openInDashboard' && typeof l.command.arguments?.[0] === 'string'
                ? (l.command.arguments[0] as string)
                : null,
            testCaseId: l.testCaseId ?? null,
            actions: !!l.actions?.length,
          },
        ]
      : [],
  );
}

/** A test's hover: the summary the service writes, its latest result naming the run first. */
export function testResultHover(title: string): string {
  return `**Piwi**: ${md(title)}`;
}

/** The coverage marks of a file, as whole lines: those the tests ran, the executable ones none runs, those changed since. */
export interface CoverageDecorations {
  run: LineSpan[];
  notRun: LineSpan[];
  changed: LineSpan[];
  /** The lines changed since the default branch of a file no test reaches: uncovered changes. */
  uncovered: LineSpan[];
}

/**
 * The marks to draw for a file's `piwi/coverage` answer, within its `lineCount` lines: none while they are hidden, and
 * none for a file with neither line coverage nor uncovered changes.
 */
export function coverageDecorations(
  result: CoverageResult | null | undefined,
  lineCount: number,
  shown: boolean,
): CoverageDecorations {
  const within = (spans: LineSpan[] | undefined) =>
    (spans ?? [])
      .filter((s) => s.start >= 0 && s.start < lineCount && s.end >= s.start)
      .map((s) => ({ start: s.start, end: Math.min(s.end, lineCount - 1) }));
  if (!shown || !result || !hasCoverageMarks(result)) return { run: [], notRun: [], changed: [], uncovered: [] };
  return {
    run: within(result.executed),
    notRun: within(result.notRun),
    changed: within(result.changed),
    uncovered: within(result.uncovered),
  };
}

/**
 * Whether a `piwi/coverage` answer marks lines: coverage was recorded on the file as it stands, or placed on it, or the
 * file has uncovered changes.
 */
export function hasCoverageMarks(result: CoverageResult | null | undefined): boolean {
  return result?.state === 'exact' || result?.state === 'mapped' || !!result?.uncovered?.length;
}

/** A file's coverage as VS Code's Test Coverage view counts it: the lines run, of the executable ones. */
export interface CoverageCount {
  covered: number;
  total: number;
}

/**
 * What VS Code's Test Coverage view shows of a `piwi/coverageFiles` file: the lines run of the executable lines (those
 * run when a run recorded no executable lines), and each span, run by so many tests or by none.
 */
export function testCoverageOf(result: CoverageResult): {
  count: CoverageCount;
  spans: Array<{ start: number; end: number; executed: number }>;
} {
  const notRun = result.notRun.reduce((n, s) => n + s.end - s.start + 1, 0);
  return {
    count: { covered: result.executedLines, total: result.executableLines ?? result.executedLines + notRun },
    spans: [
      ...result.executed.map((s) => ({ start: s.start, end: s.end, executed: s.tests })),
      ...result.notRun.map((s) => ({ start: s.start, end: s.end, executed: 0 })),
    ].sort((a, b) => a.start - b.start),
  };
}

/** When a run the editor started says what it changed: `piwi.runNotifications`. */
export type RunNotifications = 'always' | 'failures' | 'never';

/** Whose runs a verdict comes for (`piwi.runNotificationsScope`): the editor's own, or those and the branch's CI runs. */
export type RunNotificationsScope = 'mine' | 'mineAndCi';

/** The actions a run's verdict offers. */
export const VERDICT_ACTIONS = {
  failures: 'Open the failures',
  dashboard: 'Open in dashboard',
  rerun: 'Re-run failing',
  onlyOnFailure: 'Only on failure',
  settings: 'Settings',
} as const;

/**
 * What a run changed, once it ended, in the service's words (`RunEnded.verdict`): `Piwi: run #124 · 1 of 3 CI failures
 * fixed, 2 still failing (login.spec.ts › logs in, checkout.spec.ts › pays)`, `Piwi: CI run #130 on feature-x · 1 new
 * failure (…)`. A warning when something fails, with the service's actions, then **Only on failure** while nothing
 * fails and `setting` is `always`, and last **Settings**, which opens `piwi.runNotifications`. Null when `setting` keeps
 * it quiet, or for a CI run of the branch when `scope` is `mine`; a run of each test several times says how its runs
 * went whatever the setting, with the service's actions alone.
 */
export function runVerdict(
  ended: RunEnded,
  setting: RunNotifications = 'always',
  scope: RunNotificationsScope = 'mineAndCi',
): { severity: 'information' | 'warning'; text: string; actions: string[] } | null {
  const { title, text, failing, always, actions } = ended.verdict;
  if (ended.origin === 'ci' && scope === 'mine') return null;
  if (!always && (setting === 'never' || (setting === 'failures' && !failing))) return null;
  return {
    severity: failing ? 'warning' : 'information',
    text: `Piwi: ${title} · ${text}`,
    actions: [
      ...actions.map((a) => VERDICT_ACTIONS[a]),
      ...(always
        ? []
        : [...(!failing && setting === 'always' ? [VERDICT_ACTIONS.onlyOnFailure] : []), VERDICT_ACTIONS.settings]),
    ],
  };
}

/** Where the service found the instance: the settings come last. */
export function sourceLabel(source: ConnectionSource | null | undefined): string {
  switch (source) {
    case 'environment':
      return 'the environment (PIWI_DASHBOARD_URL)';
    case 'dotenv':
      return 'the workspace .env';
    case 'desktop':
      return 'the Piwi desktop app';
    default:
      return 'the Piwi settings';
  }
}

/** What Piwi: Disconnect asks before forgetting the saved connection; null when nothing is saved. */
export function disconnectQuestion(serverUrl: string | null, project: string | null, desktop = false): string | null {
  const parts: string[] = [];
  if (serverUrl) parts.push(`${serverUrl}, the project, and the API key saved for it`);
  else if (project) parts.push(`the project ${project} saved for the desktop app`);
  if (desktop) parts.push('the choice of the desktop app');
  return parts.length ? `forget ${parts.join(', and ')}?` : null;
}

/** A connection Piwi: Connect offers when the desktop app runs. */
export interface ConnectChoice {
  target: 'desktop' | 'instance' | 'other';
  label: string;
  description: string;
  detail: string;
  /** The address of an `instance`; null otherwise. */
  serverUrl: string | null;
}

/**
 * What Piwi: Connect offers when the desktop app runs: the app, the instance
 * the environment, the `.env` or the settings name (the app does not replace
 * it: either is one pick away), and another instance. The one in use says so.
 */
export function connectChoices(
  status: StatusResult | null,
  desktop: DesktopResult,
  savedUrl: string | null,
): ConnectChoice[] {
  const context = status?.contexts.find((c) => c.connected) ?? status?.contexts[0];
  const usesDesktop = context?.source === 'desktop';
  const choices: ConnectChoice[] = [
    {
      target: 'desktop',
      label: '$(device-desktop) The Piwi desktop app',
      description: `${desktop.url ?? ''}${usesDesktop ? ' · in use' : ''}`,
      detail: desktop.linked
        ? `Runs on this machine; this folder is linked there to the project ${desktop.linked.name}.`
        : 'Runs on this machine: no address or key needed.',
      serverUrl: null,
    },
  ];
  const instance = context?.instance ?? (savedUrl ? { serverUrl: savedUrl, source: 'editor' as const } : null);
  if (instance && instance.serverUrl !== desktop.url) {
    choices.push({
      target: 'instance',
      label: `$(server) ${instance.serverUrl}`,
      description: !usesDesktop && context?.serverUrl === instance.serverUrl ? 'in use' : '',
      detail: `From ${sourceLabel(instance.source)}.`,
      serverUrl: instance.serverUrl,
    });
  }
  choices.push({
    target: 'other',
    label: '$(globe) Another instance…',
    description: '',
    detail: 'A Piwi server, by its address.',
    serverUrl: null,
  });
  return choices;
}

/**
 * Piwi's servers in `format`: VS Code's `mcp.json` (`servers`), for an editor without the MCP provider API, or the
 * `mcpServers` entry Cursor and Claude Code read.
 */
export function mcpConfiguration(servers: McpServerDefinition[], format: RunsMcpFormat = 'vscode'): string {
  const entries = Object.fromEntries(
    servers.map((s, i) => [
      i === 0 ? 'piwi' : `piwi-${i + 1}`,
      { type: 'http', url: s.url, ...(Object.keys(s.headers).length ? { headers: s.headers } : {}) },
    ]),
  );
  return JSON.stringify(format === 'vscode' ? { servers: entries } : { mcpServers: entries }, null, 2);
}

/**
 * The address the editor's agent is given for one of Piwi's servers: the desktop app's leaves its run tools out
 * (`?runs=off`) while this window lists its own runs' server, so the agent hears one set of run tools.
 */
export function agentMcpUrl(server: McpServerDefinition, ownRunsListed: boolean): string {
  if (!server.desktop || !ownRunsListed) return server.url;
  const url = new URL(server.url);
  url.searchParams.set('runs', 'off');
  return url.href;
}

/** The formats Piwi's MCP configuration is copied in (`mcpConfiguration`), as the copy command offers them. */
export const MCP_FORMATS: ReadonlyArray<{ format: RunsMcpFormat; label: string; detail: string }> = [
  {
    format: 'vscode',
    label: "VS Code's mcp.json",
    detail: "A servers entry, for an editor without VS Code's MCP provider",
  },
  { format: 'mcpServers', label: 'Cursor, Claude Code and other agents', detail: 'An mcpServers entry of type http' },
];

/** How the editor's agent lists the MCP server of the runs this window starts. */
export const RUNS_MCP_LABEL = 'Piwi runs';

/** The header an agent sends the runs' MCP server: its bearer token. */
export function runsMcpHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/**
 * How the configuration of the runs' MCP server is copied: VS Code's `mcp.json` (`servers`), or the `mcpServers` entry
 * Claude Code (`claude mcp add-json`, `.mcp.json` in the user's settings) and Cursor (`~/.cursor/mcp.json`) read.
 */
export type RunsMcpFormat = 'vscode' | 'mcpServers';

export const RUNS_MCP_FORMATS: ReadonlyArray<{ format: RunsMcpFormat; label: string; detail: string }> = [
  {
    format: 'mcpServers',
    label: 'Claude Code, Cursor and other agents',
    detail: 'An mcpServers entry of type http, with the token as a bearer header',
  },
  { format: 'vscode', label: "VS Code's mcp.json", detail: "A servers entry, for another VS Code's agent" },
];

/**
 * The MCP server of the runs this window starts, for an agent outside the editor (an agent's CLI in a terminal), in
 * `format`: one `piwi-runs` entry of type `http`, its token as a bearer header. The address and the token stay while
 * the window keeps them.
 */
export function runsMcpConfiguration(url: string, token: string, format: RunsMcpFormat = 'vscode'): string {
  const entry = { 'piwi-runs': { type: 'http', url, headers: runsMcpHeaders(token) } };
  return JSON.stringify(format === 'vscode' ? { servers: entry } : { mcpServers: entry }, null, 2);
}

/**
 * The `SecretStorage` key of the runs' MCP server's token for a workspace (its file, else its first folder): each
 * workspace keeps its own, so a new token in one leaves the agents of another connected.
 */
export function agentsTokenKey(workspace: string | null): string {
  return `piwi.agentsToken ${workspace ?? ''}`.trimEnd();
}

/** How the agent signs in to an instance's MCP server that is handed no key (`piwi.mcpAuthorization`: `sign-in`). */
export const MCP_SIGN_IN = 'The first time the agent connects, it opens the instance in your browser to sign in.';

/** What the copied MCP configuration holds, for the person pasting it: the key, or no key and the sign-in. */
export function mcpAuthorizationNote(servers: McpServerDefinition[]): string {
  if (servers.some((s) => s.authorization === 'key')) {
    return 'It holds your API key: paste it in your user settings, not in the repository.';
  }
  if (servers.some((s) => s.authorization === 'sign-in')) return `It holds no key. ${MCP_SIGN_IN}`;
  return '';
}

/**
 * How a desktop job's update shows: a job that ended without a verdict (declined, expired, the app gone, or an
 * error) as a warning, anything else as information, with the share button when the verdict can be shared.
 */
export function desktopJobNotice(update: DesktopJobUpdate): {
  severity: 'information' | 'warning';
  text: string;
  actions: string[];
} {
  const failed = update.status !== 'done' && update.status !== 'running';
  return {
    severity: failed || update.message.startsWith('The desktop app could not') ? 'warning' : 'information',
    text: `Piwi: ${update.message}`,
    actions: update.share ? [update.share.label] : [],
  };
}

/** A position in a document: 0-based line and character, as the editor counts them. */
export interface TextPosition {
  line: number;
  character: number;
}

/** A range of a document. */
export interface TextSpan {
  start: TextPosition;
  end: TextPosition;
}

/** `range` replaced with `text`: a change the document went through, or an edit to make. */
export interface TextChange {
  range: TextSpan;
  text: string;
}

const LINE_BREAK = /\r\n|\r|\n/;

function comparePositions(a: TextPosition, b: TextPosition): number {
  return a.line - b.line || a.character - b.character;
}

function point(line: number, character: number): TextSpan {
  return { start: { line, character }, end: { line, character } };
}

/** Where `text` ends once inserted at `start`. */
function endOfInsert(start: TextPosition, text: string): TextPosition {
  const lines = text.split(LINE_BREAK);
  return lines.length === 1
    ? { line: start.line, character: start.character + text.length }
    : { line: start.line + lines.length - 1, character: lines[lines.length - 1]!.length };
}

/** Where a position at or after the end of a change's range is once the change is made. */
function afterChange(position: TextPosition, change: TextChange): TextPosition {
  const end = endOfInsert(change.range.start, change.text);
  return position.line === change.range.end.line
    ? { line: end.line, character: end.character + position.character - change.range.end.character }
    : { line: position.line + end.line - change.range.end.line, character: position.character };
}

/**
 * The recorded block as the file holds it: `RecordingUpdate.code` with every non-empty line prefixed with the
 * placement's indentation.
 */
export function recordedBlockText(code: string, indent: string): string {
  return code
    .split('\n')
    .map((line) => (line ? indent + line : line))
    .join('\n');
}

/**
 * Where the recorded block is. Until its first write, `range` is the start of the line `RecordResult.placement`
 * names, and `first` says how that write places the block: `insert` it on a new line there, or `replace` that line
 * while it is blank. Null once written: every later write replaces the block.
 */
export interface RecordedBlock {
  range: TextSpan;
  first: 'insert' | 'replace' | null;
}

/** The block of a recording that has written nothing yet: the start of the line its placement names. */
export function placedBlock(placement: RecordingPlacement): RecordedBlock {
  return { range: point(placement.line, 0), first: placement.newLine ? 'insert' : 'replace' };
}

/**
 * Follows the recorded block through one change of the document. A change `above` the block moves it and one `below`
 * it leaves it; one `inside` it, or across one of its edges, changes its text, and the block then covers what the
 * change wrote. Whole lines added or removed right before the block, or added right after it, stay outside it.
 */
export function followBlock(
  block: TextSpan,
  change: TextChange,
): { block: TextSpan; where: 'above' | 'inside' | 'below' } {
  const { start, end } = change.range;
  const touchesStart = comparePositions(end, block.start);
  const touchesEnd = comparePositions(start, block.end);
  const above =
    touchesStart < 0 ||
    (touchesStart === 0 && block.start.character === 0 && endOfInsert(start, change.text).character === 0);
  if (above) {
    return { where: 'above', block: { start: afterChange(block.start, change), end: afterChange(block.end, change) } };
  }
  if (touchesEnd > 0 || (touchesEnd === 0 && /^(?:\r\n|\r|\n)/.test(change.text))) return { where: 'below', block };
  return {
    where: 'inside',
    block: {
      start: comparePositions(start, block.start) < 0 ? start : block.start,
      end: comparePositions(end, block.end) >= 0 ? endOfInsert(start, change.text) : afterChange(block.end, change),
    },
  };
}

/** An insertion the service placed, moved through the changes the document went through since. */
export function followEdit(edit: FileEdit, changes: TextChange[]): FileEdit {
  let at: TextSpan = edit.range;
  for (const change of changes) at = followBlock(at, change).block;
  return { range: { start: at.start, end: at.start }, newText: edit.newText };
}

/** The line a change edits without adding or removing a line: its range and its text on that line alone; else null. */
export function editedLine(change: TextChange): number | null {
  const { start, end } = change.range;
  return start.line === end.line && !LINE_BREAK.test(change.text) ? start.line : null;
}

/** A quick fix on a recorded line's warning: another locator of the step, for the written one at `[start, end)`. */
export interface LocatorChoice {
  /** `Piwi: use getByTestId('pay')`. */
  title: string;
  locator: string;
  start: number;
  end: number;
}

/**
 * The other locators the recorder verified for a step, best first, as quick fixes on `line`, the text of the line the
 * step is written on: each puts its locator in place of the written one (`RecordingStep.chosen`), which is found on the
 * line as it is written, after a page expression or inside a call. None when the step has a single locator, or when
 * the written one is not on the line exactly once.
 */
export function locatorChoices(line: string, step: Pick<RecordingStep, 'locators' | 'chosen'>): LocatorChoice[] {
  const locators = step.locators ?? [];
  const written = step.chosen == null ? undefined : locators[step.chosen];
  if (!written || locators.length < 2) return [];
  const start = line.indexOf(written);
  if (start < 0 || line.includes(written, start + 1)) return [];
  return locators
    .filter((locator) => locator && locator !== written)
    .map((locator) => ({ title: `Piwi: use ${locator}`, locator, start, end: start + written.length }));
}

/** The service's import edit as a change of the document; null without one. */
export function importChange(edit: FileEdit | null | undefined): TextChange | null {
  return edit ? { range: edit.range, text: edit.newText } : null;
}

/**
 * The edit that writes the recorded block's new text, with the service's import edit (`RecordingUpdate.importEdit`,
 * placed in the document as it stands) in the same edit, and the block's range once it is made. The first write
 * places the block as `first` says; every later one replaces the block, keeping it on lines of its own. An import edit
 * inside the range the block replaces is left out.
 */
export function writeBlock(
  lines: string[],
  block: RecordedBlock,
  text: string,
  importEdit: FileEdit | null,
): { changes: TextChange[]; block: TextSpan } {
  const lastLine = Math.max(lines.length - 1, 0);
  const line = block.range.start.line;
  let change: TextChange;
  let startLine: number;
  if (block.first && line >= lines.length) {
    change = { range: point(lastLine, (lines[lastLine] ?? '').length), text: `\n${text}` };
    startLine = lines.length;
  } else if (block.first === 'insert' || (block.first === 'replace' && lines[line]!.trim())) {
    change = { range: point(line, 0), text: `${text}\n` };
    startLine = line;
  } else if (block.first === 'replace') {
    change = { range: { start: { line, character: 0 }, end: { line, character: lines[line]!.length } }, text };
    startLine = line;
  } else {
    const clamp = (p: TextPosition): TextPosition =>
      p.line > lastLine
        ? { line: lastLine, character: (lines[lastLine] ?? '').length }
        : { line: p.line, character: Math.min(p.character, (lines[p.line] ?? '').length) };
    let start = clamp(block.range.start);
    let end = clamp(block.range.end);
    const startText = lines[start.line] ?? '';
    const endText = lines[end.line] ?? '';
    if (!startText.slice(0, start.character).trim()) start = { line: start.line, character: 0 };
    if (!endText.slice(end.character).trim()) end = { line: end.line, character: endText.length };
    const before = start.character > 0 ? '\n' : '';
    const after = end.character < endText.length ? '\n' : '';
    change = { range: { start, end }, text: before + text + after };
    startLine = start.line + (before ? 1 : 0);
  }
  const imported = importChange(importEdit);
  const inside =
    imported &&
    comparePositions(imported.range.start, change.range.start) > 0 &&
    comparePositions(imported.range.start, change.range.end) < 0;
  const insertion = inside ? null : imported;
  const shift =
    insertion && comparePositions(insertion.range.start, change.range.start) <= 0
      ? insertion.text.split(LINE_BREAK).length - 1
      : 0;
  const first = { line: startLine + shift, character: 0 };
  return {
    changes: insertion ? [insertion, change] : [change],
    block: { start: first, end: endOfInsert(first, text) },
  };
}

/** A button of a recording's controls: the command it runs, with the session's id as its argument. */
export interface RecordingAction {
  title: string;
  command: 'piwi.stopRecording' | 'piwi.pauseRecording' | 'piwi.resumeRecording';
}

/** What the controls above the recorded block and the status bar item show while a recording runs. */
export interface RecordingView {
  /** The first control: the state and the step count. */
  title: string;
  actions: RecordingAction[];
  status: string;
  tooltip: string;
}

/**
 * The controls of a running recording, from the service's state, the step count, and whether it is paused because
 * the block was edited (`edited`), which takes precedence. `file` is the name of the file it writes into.
 */
export function recordingView(
  state: RecordingUpdate['state'],
  steps: number,
  edited: boolean,
  file: string,
): RecordingView {
  const count = plural(steps, 'step');
  const stop: RecordingAction = { title: editorWords('recording.stop'), command: 'piwi.stopRecording' };
  const resume: RecordingAction = { title: editorWords('recording.resume'), command: 'piwi.resumeRecording' };
  const words = { steps: count };
  if (edited) {
    return {
      title: `$(circle-large-outline) ${editorWords('recording.block.edited', words)}`,
      actions: [resume, { title: editorWords('recording.keep-edits'), command: 'piwi.stopRecording' }],
      status: `$(circle-large-outline) ${editorWords('recording.status.paused', words)}`,
      tooltip: `The recording into ${file} is paused: you edited the recorded block. Click, then Stop recording keeps your edits.`,
    };
  }
  if (state === 'paused') {
    return {
      title: `$(circle-large-outline) ${editorWords('recording.block.paused', words)}`,
      actions: [stop, resume],
      status: `$(circle-large-outline) ${editorWords('recording.status.paused', words)}`,
      tooltip: `The recording into ${file} is paused. Click for Stop recording and Resume.`,
    };
  }
  if (state === 'starting') {
    return {
      title: `$(loading~spin) ${editorWords('recording.block.starting')}`,
      actions: [stop],
      status: `$(loading~spin) ${editorWords('recording.status.starting')}`,
      tooltip: `Recording into ${file}. Click for Stop recording and Pause.`,
    };
  }
  return {
    title: `$(record) ${editorWords('recording.block.recording', words)}`,
    actions: [stop, { title: editorWords('recording.pause'), command: 'piwi.pauseRecording' }],
    status: `$(record) ${editorWords('recording.status.recording', words)}`,
    tooltip: `Recording into ${file}. Click for Stop recording and Pause.`,
  };
}

/**
 * Where a recording started at a position writes, from where `piwi/pageCandidates` says the position is: outside every
 * test, function and class, a new test (`test`); anywhere else, the steps there (`steps`), which the editor service
 * refuses where they cannot go.
 */
export function recordInto(context: string): 'steps' | 'test' {
  return context === 'file' ? 'test' : 'steps';
}

/**
 * The notification after a recording stopped: what was written into `file`, or that the block keeps the edits made
 * in it.
 */
export function recordingSummary(
  update: Pick<RecordingUpdate, 'steps' | 'warnings' | 'message'>,
  keptEdits: boolean,
  file: string,
): string {
  if (keptEdits) return 'Piwi: recording stopped. The recorded block keeps your edits.';
  const warnings = update.warnings.length;
  const check = warnings ? `, ${plural(warnings, 'warning')} to check` : '';
  const written = update.steps.length
    ? `recorded ${plural(update.steps.length, 'step')} into ${file}${check}`
    : `nothing was recorded into ${file}`;
  const message = update.message?.trim();
  if (!message) return `Piwi: ${written}.`;
  return `Piwi: ${/[.!?]$/.test(message) ? message : `${message}.`} ${written[0]!.toUpperCase()}${written.slice(1)}.`;
}

/** The actions the notification after a recording offers for the test that holds the block. */
export const RECORDED_ACTIONS = { run: 'Run', verify: 'Verify ×3' } as const;

/** How many times **Verify ×3** runs a test. */
export const VERIFY_REPEAT = 3;

/** A line of a spec: the argument the notification after a recording gives the run commands. */
export interface TestLine {
  uri: string;
  /** 0-based. */
  line: number;
}

/**
 * The test line `piwi.testActions` acts on: a Testing view item's (`testing/item/*`, or the test of a message,
 * `testing/message/context`), the gutter line clicked with the Testing view off (`editor/lineNumber/context`, 1-based),
 * or a `{ uri, line }`; null for anything else.
 */
export function testActionsAt(arg: unknown): TestLine | null {
  const a = arg as {
    test?: { uri?: unknown; range?: { start: { line: number } } };
    uri?: unknown;
    range?: { start: { line: number } };
    lineNumber?: number;
  } | null;
  const item = a?.test ?? a;
  if (item?.uri && item.range) return { uri: String(item.uri), line: item.range.start.line };
  if (a?.uri && typeof a.lineNumber === 'number') return { uri: String(a.uri), line: a.lineNumber - 1 };
  return testLineArg(arg);
}

/** The test a line of a spec's summary is in, with its actions: the test whose `test(…)` call is at `line`, or spans it. */
export function testLineAt(summary: FileSummary, line: number): SummaryLine | null {
  const tests = summary.lines.filter((l) => l.actions?.length);
  return (
    tests.find((l) => l.line === line) ?? tests.find((l) => l.line <= line && line <= (l.endLine ?? l.line)) ?? null
  );
}

/**
 * A test's actions as the quick pick lists them: each group after a separator with the service's words for it
 * (`TestAction.section`), in the service's order.
 */
export function testActionPicks(actions: readonly TestAction[]): Array<{ action: TestAction } | { separator: string }> {
  const picks: Array<{ action: TestAction } | { separator: string }> = [];
  let group: TestAction['group'] | null = null;
  for (const action of actions) {
    if (action.group !== group && group !== null) picks.push({ separator: action.section });
    group = action.group;
    picks.push({ action });
  }
  return picks;
}

/** The line a run command's argument names; null for anything else, such as the file a context menu passes. */
export function testLineArg(arg: unknown): TestLine | null {
  const at = arg as Partial<TestLine> | null | undefined;
  return typeof at?.uri === 'string' && typeof at.line === 'number' && at.line >= 0
    ? { uri: at.uri, line: at.line }
    : null;
}

/**
 * What runs the test `piwi/testAt` found at a line of the spec at `uri`: by its id when Piwi knows it, else by its
 * location; with `repeat`, by its location, that many times. Null outside every test.
 */
export function testAtRun(uri: string, found: TestAtResult | null, repeat?: number): RunTestsArgs | null {
  if (found?.test && !repeat) return { uri, testIds: [found.test.id] };
  if (!found?.location) return null;
  return { uri, testIds: [], locations: [found.location], ...(repeat ? { repeat } : {}) };
}

/**
 * One run of `fn` for the calls made until `schedule` runs it: the first call schedules the run, the later ones join
 * it, and a call once it ran schedules the next.
 */
export function coalesced(fn: () => void, schedule: (run: () => void) => void): () => void {
  let scheduled = false;
  return () => {
    if (scheduled) return;
    scheduled = true;
    schedule(() => {
      scheduled = false;
      fn();
    });
  };
}

/** The longest name a test run's task gets: the start of `playwright test` and its arguments. */
const TASK_NAME_LENGTH = 80;

/**
 * The name of a test run's task, cut at `TASK_NAME_LENGTH` characters: the run's name the service gave
 * (`RunCommand.name`), else `playwright test` and its arguments, or, for a command whose arguments the service did not
 * give, the command itself (`commandTaskName`).
 */
export function runTaskName(args: readonly string[], command?: string, runName?: string): string {
  const name = runName ?? (args.length || !command ? ['playwright test', ...args].join(' ') : commandTaskName(command));
  return name.length > TASK_NAME_LENGTH ? `${name.slice(0, TASK_NAME_LENGTH - 1)}…` : name;
}

/**
 * A command as its task's name, without `npx`: a `playwright test` whole (a fix plan's verification of several
 * projects, `playwright test a.spec.ts --project=chromium && playwright test …`), any other up to its first option, the
 * reporter's package named as its command (`piwi flake verify 12`).
 */
function commandTaskName(command: string): string {
  const words = command
    .split(/\s+/)
    .filter((word) => word && word !== 'npx')
    .map((word) => (word === '@piwitests/reporter' ? 'piwi' : word));
  if (words[0] === 'playwright' && words[1] === 'test') return words.join(' ');
  const option = words.findIndex((word) => word.startsWith('-'));
  return (option < 0 ? words : words.slice(0, option)).join(' ');
}

/**
 * What a `vscode://piwitests.piwi/open` link names: the file as the run reported it, its 1-based line and column, and
 * the folder the file is relative to, when the dashboard knows it.
 */
export interface OpenLink {
  file: string;
  line: number;
  column: number;
  root: string | null;
}

/**
 * An open link's query as `vscode.Uri.query` gives it, decoded: `file=…&line=…&column=…&root=…`, each value taken as
 * written up to the next `&` that starts one of these keys, so a path may hold an `&`. A line or column missing or
 * below 1 is 1. Null without a file.
 */
export function openLink(query: string): OpenLink | null {
  const params = new Map<string, string>();
  for (const pair of query.split(/&(?=(?:file|line|column|root)=)/)) {
    const eq = pair.indexOf('=');
    if (eq > 0) params.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  const file = params.get('file')?.trim();
  if (!file) return null;
  const position = (name: string) => {
    const n = Number.parseInt(params.get(name) ?? '', 10);
    return Number.isInteger(n) && n >= 1 ? n : 1;
  };
  return { file, line: position('line'), column: position('column'), root: params.get('root')?.trim() || null };
}

/** Whether `file` is `folder` or inside it. */
function within(folder: string, file: string): boolean {
  return path.relative(folder, file) === '' || isUnder(folder, file);
}

/**
 * The file an open link names, found as the editor service finds a run's path: an absolute path as given, else joined
 * to each folder, then by ever shorter suffixes (at least the file and its directory). The folders are the link's
 * `root` when it lies in a workspace folder, then the Playwright configs' folders, then the workspace folders. Only a
 * file inside a workspace folder is returned; null when none exists. `exists` says whether a path is a file.
 */
export function resolveOpenFile(
  link: Pick<OpenLink, 'file' | 'root'>,
  places: { workspaceFolders: readonly string[]; configRoots: readonly string[] },
  exists: (file: string) => boolean,
): string | null {
  const found = (file: string) => places.workspaceFolders.some((folder) => within(folder, file)) && exists(file);
  const reported = link.file.replace(/\\/g, '/');
  if (path.isAbsolute(reported) && found(path.resolve(reported))) return path.resolve(reported);
  const root = link.root ? path.resolve(link.root) : null;
  const roots = [
    ...(root && places.workspaceFolders.some((folder) => within(folder, root)) ? [root] : []),
    ...places.configRoots,
    ...places.workspaceFolders,
  ];
  const parts = reported.split('/').filter((p) => p && p !== '.');
  for (const folder of new Set(roots)) {
    for (let from = 0; parts.length - from >= Math.min(2, parts.length); from++) {
      const candidate = path.join(folder, ...parts.slice(from));
      if (found(candidate)) return candidate;
    }
  }
  return null;
}

/** The message shown when an open link names no file of this window. */
export function openLinkMissing(file: string): string {
  return `Piwi: no file of this window matches ${file}. VS Code opens a link in the window focused last: focus the window of the project that holds it, then open the link again.`;
}

/** The editor's proxy settings, `http.*` in VS Code's configuration, which the editor service follows. */
export interface ProxySettings {
  /** `http.proxy`: the proxy's URL; empty, the environment's own variables apply. */
  proxy?: string | null;
  /** `http.proxyStrictSSL`: whether certificates are verified. */
  proxyStrictSSL?: boolean | null;
  /** `http.proxyAuthorization`: the value of the `Proxy-Authorization` header. */
  proxyAuthorization?: string | null;
  /** `http.noProxy`: the hosts reached without the proxy. */
  noProxy?: string[] | null;
}

/** The proxy's URL with a `Basic` authorization as its credentials, when it has none of its own; else as given. */
function proxyUrl(proxy: string, authorization: string | null | undefined): string {
  const basic = /^Basic\s+([A-Za-z0-9+/]+=*)$/i.exec(authorization?.trim() ?? '');
  if (!basic) return proxy;
  let url: URL;
  try {
    url = new URL(proxy);
  } catch {
    return proxy;
  }
  const credential = Buffer.from(basic[1], 'base64').toString('utf-8');
  const colon = credential.indexOf(':');
  if (url.username || url.password || colon < 0) return proxy;
  url.username = credential.slice(0, colon);
  url.password = credential.slice(colon + 1);
  return url.href;
}

/**
 * The environment the editor service starts with: the editor's, `env`, with its proxy settings as the variables the
 * service reaches an instance through: `HTTPS_PROXY` and `HTTP_PROXY` from `http.proxy`, a `Basic`
 * `http.proxyAuthorization` folded in as its credentials, `NO_PROXY` from `http.noProxy`, and
 * `NODE_TLS_REJECT_UNAUTHORIZED=0` while `http.proxyStrictSSL` is off. A setting left empty keeps the environment's
 * own variable, as it does for the editor. A private certificate authority reaches the service as
 * `NODE_EXTRA_CA_CERTS` in `env`.
 */
export function serviceEnvironment(settings: ProxySettings, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  const proxy = settings.proxy?.trim();
  if (proxy) {
    const url = proxyUrl(proxy, settings.proxyAuthorization);
    // The lower-case variables come first for Node: a setting replaces them.
    delete result.https_proxy;
    delete result.http_proxy;
    result.HTTPS_PROXY = url;
    result.HTTP_PROXY = url;
  }
  const noProxy = (settings.noProxy ?? []).map((host) => host.trim()).filter(Boolean);
  if (noProxy.length) {
    delete result.no_proxy;
    result.NO_PROXY = noProxy.join(',');
  }
  if (settings.proxyStrictSSL === false) result.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  return result;
}

/** A spec, as the editor service reads specs (`*.spec.ts`, `*.test.mjs`…): it answers those under a config's folder. */
export const SPEC_FILE = /[^/]\.(?:spec|test)\.[cm]?[jt]sx?$/;

/**
 * `text` as a notification shows it with no link in it: VS Code reads `[label](command:…)` in a message as a link that
 * runs the command, so each `](` gets a space. For a message that quotes what a link or a tested page wrote.
 */
export function inertLinks(text: string): string {
  return text.replace(/\]\(/g, '] (');
}

/** The button of a notice the service may send again (`Notice.key`): it adds the notice's kind to `piwi.hiddenMessages`. */
export const DONT_SHOW_AGAIN = "Don't Show Again";

/**
 * How a service notice shows: its text with no link in it, with Don't Show Again when the service may send it again;
 * null for a kind `piwi.hiddenMessages` holds.
 */
export function noticeShown(
  notice: Pick<Notice, 'message' | 'key'>,
  hidden: unknown,
): { text: string; actions: string[] } | null {
  if (notice.key && hiddenMessages(hidden).includes(notice.key)) return null;
  return { text: inertLinks(`Piwi: ${notice.message}`), actions: notice.key ? [DONT_SHOW_AGAIN] : [] };
}

/** The kinds `piwi.hiddenMessages` holds, as read from the settings: its strings alone, whatever was written there. */
export function hiddenMessages(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** `piwi.hiddenMessages` with `key` added, or null when it holds it already. */
export function withHiddenMessage(value: unknown, key: string): string[] | null {
  const hidden = hiddenMessages(value);
  return hidden.includes(key) ? null : [...hidden, key];
}

/** Whether the nodes hold the spec at `uri`. */
function holdsSpec(nodes: readonly TestTreeNode[], uri: string): boolean {
  return nodes.some((n) => (n.kind === 'spec' && n.uri === uri) || holdsSpec(n.children, uri));
}

/** Whether a tree holds the spec at `uri`. */
export function treeHoldsSpec(answer: TestItemsResult, uri: string): boolean {
  return answer.contexts.some((c) => holdsSpec(c.nodes, uri));
}

/** The nodes without the spec at `uri`, and without a folder that held it alone. */
function withoutSpec(nodes: readonly TestTreeNode[], uri: string): TestTreeNode[] {
  return nodes.flatMap((n) => {
    if (n.kind === 'spec' && n.uri === uri) return [];
    if (n.kind !== 'folder' || !holdsSpec(n.children, uri)) return [n];
    const children = withoutSpec(n.children, uri);
    return children.length ? [{ ...n, children }] : [];
  });
}

/** The nodes with `fresh` grafted in: a folder both hold takes the fresh one's children, any other fresh node replaces. */
function grafted(nodes: readonly TestTreeNode[], fresh: readonly TestTreeNode[]): TestTreeNode[] {
  const out = [...nodes];
  for (const node of fresh) {
    const at = out.findIndex((n) => n.id === node.id);
    if (at < 0) out.push(node);
    else if (node.kind === 'folder') out[at] = { ...out[at]!, children: grafted(out[at]!.children, node.children) };
    else out[at] = node;
  }
  return out;
}

/**
 * The tests last answered, with one spec's own answer (`piwi/testItems` with `catalog: false`, the spec with the
 * folders above it) in place of it: a spec the answer holds joins its Playwright config; one it does not hold leaves
 * the tree, with the folders it alone was in.
 */
export function withSpec(answer: TestItemsResult, uri: string, spec: TestItemsResult): TestItemsResult {
  const fresh = spec.contexts.find((c) => holdsSpec(c.nodes, uri));
  const contexts = answer.contexts.map((c) => ({ ...c, nodes: withoutSpec(c.nodes, uri) }));
  if (fresh) {
    const into = contexts.find((c) => c.root === fresh.root);
    if (into) into.nodes = grafted(into.nodes, fresh.nodes);
    else contexts.push(fresh);
  }
  return { contexts: contexts.filter((c) => c.nodes.length || c.listing?.error) };
}

/** A test of the Testing view's tree, with the Playwright config it runs from. */
export type { TreeTest };

/**
 * A node of the Testing view's Piwi tree: one of the service's (`piwi/testItems`), or a Playwright config's, which
 * holds a config's nodes and says why Playwright could not list its tests.
 */
export interface TestNode extends Omit<TestTreeNode, 'kind' | 'children'> {
  kind: TestTreeNode['kind'] | 'config';
  /** Why Playwright could not list the config's tests, on a config's node. */
  error?: string | null;
  children: TestNode[];
}

/**
 * The Testing view's tree of the service's answer: each config's nodes, under a node per config when there are several
 * or when one could not be listed, which says why.
 */
export function testTree(result: TestItemsResult): TestNode[] {
  const configs = result.contexts.length > 1 || result.contexts.some((c) => c.listing?.error);
  if (!configs) return result.contexts[0]?.nodes ?? [];
  return result.contexts.map((context): TestNode => ({
    id: `${CONFIG_NODE}${context.root}`,
    label: context.label,
    kind: 'config',
    uri: null,
    range: null,
    sortText: context.label,
    runnable: true,
    test: null,
    project: null,
    error: context.listing?.error ?? null,
    children: context.nodes,
  }));
}

/** The tests of a tree, leaves first-to-last. */
export function treeTests(nodes: readonly TestNode[]): TreeTest[] {
  return nodes.flatMap((n) => (n.test ? [n.test] : treeTests(n.children)));
}

/** What the Testing view shows of a test's latest result: a state, and for a failure its message and line. */
export type TestOutcome =
  | { state: 'passed' | 'skipped' | 'started' }
  | { state: 'failed'; message: string; line: number | null };

/**
 * The Testing view's tag of a flaky test, by which the view's filter finds it: `@piwi:flaky`, the test controller's id
 * (`piwi`) before the tag's.
 */
export const FLAKY_TAG = 'flaky';

/** The Testing view's tag of a quarantined test: `@piwi:quarantined`. */
export const QUARANTINED_TAG = 'quarantined';

/**
 * The Testing view's tag of every item a run takes (`@piwi:runnable`), which the run profiles are limited to: not the
 * Not in this checkout group.
 */
export const RUNNABLE_TAG = 'runnable';

/**
 * The tags the Testing view's filter finds a test by (`@piwi:flaky`, `@piwi:@smoke`, `@piwi:owner:alice`): flaky, for a
 * test the view shows as passed (`testOutcome`), quarantined, its Playwright tags, which start with `@` as no tag of
 * Piwi's does, and its owner. The item has no description: the view names an item by its description when it has one,
 * so a screen reader would hear it in place of the test's title.
 */
export function testItemTags(test: TreeTest | null): string[] {
  if (!test) return [];
  return [
    ...(test.status === 'flaky' ? [FLAKY_TAG] : []),
    ...(test.quarantined ? [QUARANTINED_TAG] : []),
    ...test.tags.filter((tag) => tag.startsWith('@')),
    ...(test.owner ? [`owner:${test.owner.replace(/\s+/g, '-')}`] : []),
  ];
}

/**
 * A test's latest result as the Testing view shows it: a pass for a flaky test too, a failure with why and where it
 * failed; null for a test with no result Piwi knows.
 */
export function testOutcome(status: TestLineStatus | null, failure: TestFailure | null): TestOutcome | null {
  switch (status) {
    case 'passed':
    case 'flaky':
      return { state: 'passed' };
    case 'skipped':
      return { state: 'skipped' };
    case 'running':
    case 'paused':
      return { state: 'started' };
    case 'failed':
      return { state: 'failed', message: failureMessage(failure), line: failure?.line ?? null };
    default:
      return null;
  }
}

/**
 * The message of a test's failure: its headline, then the error, and a word when the line it failed at changed since.
 * The headline is left out where the failure's diagnostic already says it on the same line (`diagnosed`).
 */
export function failureMessage(failure: TestFailure | null): string {
  const headline = failure?.diagnosed ? '' : (failure?.headline?.trim() ?? '');
  const message = failure?.message?.trim() ?? '';
  const why = [headline, message && message !== headline ? message : ''].filter(Boolean).join('\n\n') || 'Failed';
  return failure?.state === 'edited' ? `${why}\n\nThe line it failed at changed since the run.` : why;
}

/**
 * What the Testing view's published results stand for, per Playwright config: the latest run and the baseline it is
 * read against, with the runs laid over it. A change publishes them again, unless a run the view followed live
 * brought it.
 */
export function resultsKey(runs: RunStatusResult | null): string {
  return JSON.stringify(
    (runs?.contexts ?? []).map((c) => [
      c.root,
      c.run?.id ?? null,
      c.baseline?.label ?? null,
      c.overlays ?? 0,
      c.resolved ?? 0,
      c.failures,
    ]),
  );
}

/** The name of the test run that publishes the latest results: the run of the one Playwright config, else none. */
export function resultsRunName(runs: RunStatusResult | null): string {
  const shown = (runs?.contexts ?? []).filter((c) => c.run);
  if (shown.length !== 1) return 'Piwi: the latest runs';
  const run = shown[0]!;
  return `Piwi: run #${run.run!.id}${run.branch ? ` on ${run.branch}` : ''}`;
}

/**
 * What a run of the Testing view shows for a test no run Piwi followed gave a result for (a test the catalog does not
 * know, a run that did not reach the instance), once each of its commands ended with these exit codes: a pass when
 * every one exited with 0, else an error, since Piwi cannot tell which failed.
 */
export function unfollowedOutcome(
  exitCodes: ReadonlyArray<number | null>,
): { state: 'passed' } | { state: 'errored'; message: string } {
  if (exitCodes.every((c) => c === 0)) return { state: 'passed' };
  const code = exitCodes.find((c) => c !== 0);
  const how = code === null || code === undefined ? 'was stopped' : `exited with code ${code}`;
  return {
    state: 'errored',
    message: `Piwi has no result for this test: the run ${how}, and its results did not reach the instance.`,
  };
}

/**
 * The name of the test run that follows a run in progress: `Piwi: your run #124`, or `Piwi: run #124 (Started by Claude
 * Code)` for the editor's own run an agent started, `Piwi: CI run #125 on main`, else `Piwi: run #126 on main`, whoever
 * started it, by the branch it runs on when it names one.
 */
export function liveRunName(live: LiveRun): string {
  if (live.own) return live.label ? `Piwi: run #${live.runId} (${live.label})` : `Piwi: your run #${live.runId}`;
  return `Piwi: ${live.ci ? 'CI run' : 'run'} #${live.runId}${live.branch ? ` on ${live.branch}` : ''}`;
}

/** **Hold failures** from each run's start, as `piwi.runHoldFailures` holds it: `auto` leaves it to the service. */
export type HoldFailuresChoice = 'auto' | 'on' | 'off';

/** How every run of the window starts, as the person chose it (`piwi.runHeaded`, `piwi.runHoldFailures`). */
export interface RunStartChoices {
  headed: boolean;
  holdFailures: HoldFailuresChoice;
}

/** The choices of `piwi.runHoldFailures` in the editors' words, short as a line names them, whole in their detail. */
export const HOLD_FAILURES_CHOICES: Array<{ choice: HoldFailuresChoice; label: string; detail: string }> = [
  { choice: 'auto', label: editorWords('hold.auto.short'), detail: editorWords('hold.auto') },
  { choice: 'on', label: editorWords('hold.on.short'), detail: editorWords('hold.on') },
  { choice: 'off', label: editorWords('hold.off.short'), detail: editorWords('hold.off') },
];

/** The settings' values as choices: a value of another type or outside the enum reads as its default. */
export function runStartChoices(headed: unknown, holdFailures: unknown): RunStartChoices {
  return {
    headed: headed === true,
    holdFailures: holdFailures === 'on' || holdFailures === 'off' ? holdFailures : 'auto',
  };
}

/**
 * What a run sends the service of the choices (`RunStartOptions`): `headed` when on, `holdFailures` when on or off.
 * Left out, the service decides.
 */
export function runStartOptions(choices: RunStartChoices): RunStartOptions {
  return {
    ...(choices.headed ? { headed: true } : {}),
    ...(choices.holdFailures === 'auto' ? {} : { holdFailures: choices.holdFailures === 'on' }),
  };
}

/**
 * A run's arguments with the choices; a debug run (`debug`) starts as the service builds it, headed, and a run that
 * names its own start (Debug with Piwi: `headed`, `holdFailures`) keeps it.
 */
export function withRunStart<T extends RunTestsArgs | RunSelectionParams>(args: T, choices: RunStartChoices): T {
  if ('debug' in args && args.debug) return args;
  return {
    ...args,
    ...runStartOptions(choices),
    ...(args.headed ? { headed: true } : {}),
    ...(args.holdFailures !== undefined ? { holdFailures: args.holdFailures } : {}),
  };
}

/** The choices in words, as **Piwi: Run options…** names them: `Run headed: on · Hold failures: Auto`. */
export function runStartText(choices: RunStartChoices): string {
  const hold = HOLD_FAILURES_CHOICES.find((c) => c.choice === choices.holdFailures)!.label;
  return editorWords('run-options.state', { headed: choices.headed ? 'on' : 'off', hold });
}

/** The status bar item tooltip's line on the choices, with the link that changes them. */
export function runStartLine(choices: RunStartChoices): string {
  return `${runStartText(choices)} · [Run options…](command:piwi.runOptions)`;
}

/** The items of **Piwi: Run options…**: Run headed, on or off, then Hold failures, with the current choice. */
export function runOptionPicks(
  choices: RunStartChoices,
): Array<{ label: string; description: string; detail: string; option: 'headed' | 'holdFailures' }> {
  const hold = HOLD_FAILURES_CHOICES.find((c) => c.choice === choices.holdFailures)!;
  return [
    {
      label: editorWords('run-options.headed'),
      description: choices.headed ? 'On' : 'Off',
      detail: editorWords(choices.headed ? 'run-options.headed.on' : 'run-options.headed.off'),
      option: 'headed',
    },
    { label: editorWords('run-options.hold'), description: hold.label, detail: hold.detail, option: 'holdFailures' },
  ];
}

/**
 * Whether the Runs window showing `shown` shows the page again for `next`: the service listens elsewhere now, or
 * `next` names a run to show first that `shown` does not. An address's fragment, a pass of its own each time, counts
 * for nothing.
 */
export function showsRunsWindowAgain(shown: string, next: string): boolean {
  const before = new URL(shown);
  const after = new URL(next);
  return before.origin !== after.origin || (after.search !== '' && after.search !== before.search);
}

/**
 * The Runs window panel's document: the hub's page (`address`, on a loopback `http:` origin) in a frame filling the
 * panel. Its policy runs no script of its own and frames that origin alone.
 */
export function runsWindowHtml(address: string): string {
  const origin = new URL(address).origin;
  const attribute = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${attribute(origin)}; style-src 'unsafe-inline'">
<style>html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; } iframe { border: 0; width: 100%; height: 100%; display: block; }</style>
</head>
<body>
<iframe src="${attribute(address)}" title="Runs window" allow="clipboard-write"></iframe>
</body>
</html>
`;
}

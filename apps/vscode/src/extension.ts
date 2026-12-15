/**
 * The Piwi extension for VS Code: a thin client of the editor service. The
 * service (bundled beside this file) computes the diagnostics, quick fixes,
 * hover and summary lines; this file starts it, draws the summary lines as
 * CodeLens and the latest run in the status bar, runs the commands those
 * lines name, lists the failures in the Piwi view (`failures-view.ts`), keeps
 * the API key in the secret store, hands Piwi's MCP server to the editor's
 * agent, inserts what Piwi Picker sends, and records tests (`recording.ts`).
 */
import { contextKey, setContextKey } from './context-keys';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import {
  LanguageClient,
  State,
  TransportKind,
  type LanguageClientOptions,
  type NodeModule,
  type ServerOptions,
  RevealOutputChannelOn,
} from 'vscode-languageclient/node';
import {
  AGENT_CONTEXT_REQUEST,
  APPLY_PICK_REQUEST,
  COMMAND_ENDED_NOTIFICATION,
  FOLLOW_COMMAND_REQUEST,
  COMMAND_STARTED_NOTIFICATION,
  COVERAGE_NOTIFICATION,
  COVERAGE_REQUEST,
  TEST_CARD_REQUEST,
  DESKTOP_JOB_NOTIFICATION,
  DESKTOP_JOB_REQUEST,
  FAILURES_NOTIFICATION,
  HUB_REQUEST,
  NOTICE_NOTIFICATION,
  PAGE_CANDIDATES_REQUEST,
  RUN_ENDED_NOTIFICATION,
  RUN_SESSION_NOTIFICATION,
  RUN_TEST_NOTIFICATION,
  TEST_ITEMS_CHANGED_NOTIFICATION,
  RUN_LINE_NOTIFICATION,
  type RunLine,
  type RunLineParams,
  type TestAction,
  CI_SESSION_NOTIFICATION,
  STOP_CODE_NOTIFICATION,
  SHARE_DESKTOP_JOB_REQUEST,
  type AgentContextParams,
  type AgentContextResult,
  type ApplyPickParams,
  type ApplyPickResult,
  type CiSession,
  type CommandEndedParams,
  type CommandStartedParams,
  type CoverageParams,
  type CoverageResult,
  type TestCard,
  type TestCardParams,
  type DesktopJobParams,
  type DesktopJobResult,
  type DesktopJobUpdate,
  type FailuresResult,
  type FileEdit,
  type HubParams,
  type HubResult,
  type InitializationOptions,
  type Notice,
  type NoticeKey,
  type PageCandidatesParams,
  type PageCandidatesResult,
  type RenderStepsParams,
  type RunEnded,
  type RunSession,
  type RunTestEvent,
  type TestItemsResult,
  type ShareDesktopJobResult,
  type StopCode,
} from '@piwitests/editor/protocol';
import {
  FILE_SUMMARY_REQUEST,
  MCP_REQUEST,
  AGENTS_REQUEST,
  AGENTS_CHANGED_NOTIFICATION,
  REFRESH_REQUEST,
  REFRESH_RUN_REQUEST,
  RENDER_STEPS_REQUEST,
  RUN_ARGS_REQUEST,
  RUN_STATUS_NOTIFICATION,
  RUN_STATUS_REQUEST,
  DESKTOP_REQUEST,
  RUN_ID_REQUEST,
  RUN_SELECTION_REQUEST,
  SELECTIONS_REQUEST,
  SET_BASELINE_NOTIFICATION,
  SET_ENVIRONMENT_REQUEST,
  ENVIRONMENTS_REQUEST,
  SET_CREDENTIALS_NOTIFICATION,
  SET_RUN_PAIRING_NOTIFICATION,
  START_RUN_REQUEST,
  STATUS_NOTIFICATION,
  STATUS_REQUEST,
  TESTS_FOR_FILE_REQUEST,
  TEST_AT_REQUEST,
  SCREENSHOT_REQUEST,
  FILE_ISSUE_REQUEST,
  type FileIssueParams,
  type FileIssueResult,
  TRACE_REQUEST,
  type DesktopResult,
  type BaselineChoice,
  type RunIdParams,
  type RunIdResult,
  type EditorCredentials,
  type CodeLensChoice,
  type FailureSeverity,
  type StatusBarAlert,
  type McpAuthorization,
  type RunningLinesChoice,
  type SetBaselineParams,
  type SetEnvironmentParams,
  type SetEnvironmentResult,
  type KeptEnvironment,
  type EnvironmentsParams,
  type EnvironmentsResult,
  type SetRunPairingParams,
  type StartRunParams,
  type StartRunResult,
  type FileSummary,
  type McpServersResult,
  type AgentsParams,
  type AgentsResult,
  type RenderStepsResult,
  type RunCommand,
  type RunCommandArgs,
  type RunStatusResult,
  type RunTestsArgs,
  type SelectionsResult,
  type StatusResult,
  type SummaryLine,
  type TestAtResult,
  type TestsForFile,
  type ScreenshotParams,
  type ScreenshotResult,
  type TraceParams,
  type TraceResult,
  STOP_RUN_REQUEST,
  type StopRunParams,
} from '@piwitests/editor/protocol';
import { editorsDir, readLiveHubs } from '@piwitests/editor/discovery';
import type { EditorSendPayload } from '@piwitests/core/editor-send';
import { formatPairing } from '@piwitests/core/editor-send';
import {
  API_KEY_SECRET_PREFIX,
  InstanceError,
  connectFailure,
  apiKeySecret,
  listProjects,
  needsKey,
  normalizeServerUrl,
  startSignIn,
  waitForSignIn,
  type ProjectItem,
} from './connect';
import {
  DOCUMENT_PATTERN,
  PLAYWRIGHT_CONFIGS,
  WALKTHROUGH,
  coalesced,
  connectChoices,
  coverageDecorations,
  hasCoverageMarks,
  desktopJobNotice,
  testDecorations,
  lensLines,
  testHoverMarkdown,
  TEST_HOVER_COMMANDS,
  type TestDecoration,
  disconnectQuestion,
  filesRedraw,
  MCP_SIGN_IN,
  mcpAuthorizationNote,
  mcpConfiguration,
  agentMcpUrl,
  MCP_FORMATS,
  RUNS_MCP_FORMATS,
  RUNS_MCP_LABEL,
  agentsTokenKey,
  runsMcpConfiguration,
  type RunsMcpFormat,
  runsMcpHeaders,
  ownLiveRun,
  refreshingText,
  OwnRunCounts,
  serviceDownView,
  runLineText,
  testActionPicks,
  testActionsAt,
  testLineAt,
  failingRuns,
  failureRunArgs,
  runVerdict,
  VERDICT_ACTIONS,
  VERIFY_REPEAT,
  testAtRun,
  testLineArg,
  type RunNotifications,
  type RunNotificationsScope,
  sourceLabel,
  STATUS_TOOLTIP_COMMANDS,
  HOLD_FAILURES_CHOICES,
  type RunStartChoices,
  runOptionPicks,
  runStartChoices,
  runStartLine,
  withRunStart,
  pickNotice,
  statusBarView,
  baselinePicks,
  withBaseline,
  environmentItem,
  withEnvironment,
  serviceEnvironment,
  openLink,
  openLinkMissing,
  resolveOpenFile,
  noticeShown,
  withHiddenMessage,
  DONT_SHOW_AGAIN,
  runTaskName,
  type FailureNode,
  type ProxySettings,
  NOT_CONNECTED,
  notConnectedNotice,
  RESTART_SERVICE,
  SERVICE_NOT_ANSWERING,
  SPEC_FILE,
  statusMenu,
  type StatusBarView,
  breakpointsMode,
  runTakesBreakpoints,
} from './glue';
import { isUnder, placesOf, runBreakpoints } from './breakpoints';
import { openDebugLink, type DebugAsk } from './debug-from-link';
import { isDebugLink } from './debug-link';
import { FailuresView } from './failures-view';
import { registerRecording, type Recording } from './recording';
import type { CaretShown, PausedPageView, RunBreakpoint } from './run-control';
import { escapedMarkdown, progressItem, STOP_ACTIONS, stopRunAnswer } from './run-control';
import { registerRunControl } from './run-view';
import { registerRunsWindow } from './runs-window';
import { registerCiRuns } from './ci-view';
import {
  holdsToken,
  liveHubsHere,
  loopbackPort,
  onLoopback,
  oneStartAtATime,
  sendPairing,
  startSendListener,
  takeSavedPort,
  type PairingStore,
  type SendListener,
  type SendResult,
} from './send-listener';
import {
  EditorPairingRequests,
  VSCODE_PAIRING_PORTS,
  allowEditorPairing,
  editorHello,
  normalizeEditorPairingCode,
} from '@piwitests/core/editor-pairing';
import {
  PICKER_HEARD_KEY,
  PICKER_PAIRED_KEY,
  heardAgain,
  NOT_A_CODE,
  pairingPrompt,
  readPickerPaired,
  type PickerPaired,
} from './picker-pairing';
import { registerPickerView, type PickerView } from './picker-view';
import { TestExplorer, type ShownTest } from './test-explorer';

/** How often the status bar item's tooltip is written again, for the time since the latest run was read. */
const STATUS_TICK_MS = 30_000;
/** How long a run that ended waits before the next of a sequence starts, so a restart of its task is followed. */
const RESTART_GRACE_MS = 1_500;
/** How often, at most, the gutter is drawn again for the tests the run in progress begins and ends. */
const LIVE_TESTS_DRAW_MS = 1_000;
/** Pause after an edit before the gutter of the edited file is drawn again. */
const GUTTER_EDIT_MS = 300;
/** Pause after a change of the connection's settings or key before it is handed to the service. */
const CREDENTIALS_WAIT_MS = 250;

/** How long the client stays stopped before the status item says the editor service is not running. */
const SERVICE_DOWN_MS = 3_000;
/** Pause after a change of the editor's proxy settings before the service is started again with them. */
const PROXY_WAIT_MS = 250;
/** Pause after a notification before the CodeLens and the gutter are drawn again: those of a burst draw once. */
const FILES_DRAW_WAIT_MS = 50;
/** How long a test's hover waits for its card before it shows the test's result in one line. */
const CARD_WAIT_MS = 1_500;

/** What `read` gives within `ms`, else null. */
function within<T>(read: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([read, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}
/** The editor's settings the service's environment follows (`serviceEnvironment`); a change starts it again. */
const PROXY_SETTINGS = ['http.proxy', 'http.proxyStrictSSL', 'http.proxyAuthorization', 'http.noProxy'];
/** The type of a test run's task (`taskDefinitions` in `package.json`), told apart by its ref. */
const RUN_TASK_TYPE = 'piwi';
/** The one key slot shared by every instance; `forgetSharedKey` deletes it once. */
const SHARED_SECRET_KEY = 'piwi.apiKey';
const SHARED_KEY_FORGOTTEN = 'piwi.sharedKeyForgotten';
const MCP_OFFERED = 'piwi.mcpOffered';
/**
 * The port of the MCP server the service serves the runs of this window's workspace to agents with (`workspaceState`),
 * beside its token (`SecretStorage`, `agentsTokenKey`): an agent's configuration copied once still connects after a
 * restart.
 */
const AGENTS_PORT = 'piwi.agentsPort';
const WALKTHROUGH_OPENED = 'piwi.walkthroughOpened';
/** The editor extensions' documentation, which Open the documentation opens. */
const DOCS_URL = 'https://piwitests.dev/features/editors';
const SEND_TOKEN = 'piwi.sendToken';
const SEND_PORT = 'piwi.sendPort';
/**
 * The desktop app chosen with Connect, its project, and whether it was offered:
 * workspace state, on this machine only, never in a file the team shares.
 */
const DESKTOP_CHOSEN = 'piwi.desktop';
const DESKTOP_PROJECT = 'piwi.desktopProject';
const DESKTOP_OFFERED = 'piwi.desktopOffered';
/** The baseline chosen with Compare with… for each context, by its root: workspace state, on this machine only. */
const BASELINES = 'piwi.baseline';
/**
 * The environment chosen with Choose environment… for each context, by its root (an environment's id): workspace
 * state, on this machine only.
 */
const ENVIRONMENTS = 'piwi.environments';

/** The MCP provider API (VS Code 1.101 and later), read at runtime so older editors still load the extension. */
interface McpApi {
  registerMcpServerDefinitionProvider(
    id: string,
    provider: {
      onDidChangeMcpServerDefinitions: vscode.Event<void>;
      provideMcpServerDefinitions(): Promise<unknown[]>;
    },
  ): vscode.Disposable;
}
type McpHttpServerDefinitionClass = new (label: string, uri: vscode.Uri, headers?: Record<string, string>) => unknown;

let client: LanguageClient | null = null;
/** The connection last handed to the service, which each start of the service begins with. */
let handed: EditorCredentials | null = null;
let sendListener: SendListener | null = null;
let recording: Recording | null = null;

/** The extension's API, which its integration suite reads: answers of the editor service, and the failures view. */
export interface PiwiApi {
  /** `piwi/pageCandidates`: the page expressions the steps written at a position could run on. */
  pageCandidates(params: PageCandidatesParams): Promise<PageCandidatesResult>;
  /** The failures view's nodes under `node`, or its roots, once the failures are read again. */
  failureChildren(node?: FailureNode): Promise<FailureNode[]>;
  /** The command of the latest test run started from the editor, as run in its task; null before the first. */
  lastRun(): RunCommand | null;
  /** The tests last drawn in the gutter of a file, by its URI. */
  gutter(uri: string): TestDecoration[];
  /** The latest `piwi/fileSummary` answer asked for an open file, which its gutter and lenses draw from; null before one. */
  fileSummary(uri: string): Promise<FileSummary | null>;
  /** The `piwi/coverage` answer last held for a file, by its URI, and whether its marks are shown; null before one. */
  coverage(uri: string): { result: CoverageResult; shown: boolean } | null;
  /** The tests the Testing view lists with the result last shown for each; null while `piwi.testExplorer` is off. */
  testExplorer(): ShownTest[] | null;
  /** The runs started from the editor whose workers the service follows, as last heard. */
  runSessions(): RunSession[];
  /** The lines of a file drawn as where a run is stopped, by its URI. */
  executionPoints(uri: string): number[];
  /** The lines of a file marked as a watched lane's running call. */
  runningLines(uri: string): number[];
  /** What the paused page view shows; null while it is closed. */
  pausedPage(): PausedPageView | null;
  /** What the worker panel ("Piwi: worker N") shows; null while it is closed. */
  workerView(): PausedPageView | null;
  /** A message of the worker panel's script, as it posts it. */
  workerMessage(message: unknown): Promise<void>;
  /** A message of the paused page's script, as it posts it. */
  pageMessage(message: unknown): Promise<void>;
  /** A click on the paused page's image, as the view's script posts it: the pick there, once answered. */
  pickOnPage(message: unknown): Promise<void>;
  /** What the end of the cursor's line says of the locator there while a test is stopped; null while it says nothing. */
  caretCount(): CaretShown | null;
  /** The MCP server the runs are served to agents at, as the service last answered; null while it is off. */
  agents(): AgentsResult | null;
  /**
   * A debug link's query (`vscode://piwitests.piwi/open?…&debug=1`), as the URI handler takes it, its prompt answered
   * by `ask` in place of a notification.
   */
  openDebugLink(query: string, ask: DebugAsk): Promise<void>;
  /** The status bar item's text and tooltip, as last drawn. */
  statusItem(): { text: string; tooltip: string };
  /** Stops the editor service's client, as a crash it gave up restarting leaves it. */
  stopService(): Promise<void>;
}

/** A failures view node, or what a command names it by. */
function failureOf(target: unknown): FailureNode['failure'] | null {
  return (target as FailureNode | undefined)?.failure ?? null;
}

/**
 * The connection saved in the editor: the workspace's instance and project, that instance's key,
 * whether this machine reads the desktop app first, the severity of a failure's diagnostic, and how
 * the editor's agent signs in to Piwi's MCP server.
 */
async function credentials(context: vscode.ExtensionContext): Promise<EditorCredentials> {
  const settings = vscode.workspace.getConfiguration('piwi');
  const serverUrl = normalizeServerUrl(settings.get<string>('serverUrl')) ?? null;
  return {
    serverUrl,
    project: settings.get<string>('project') || null,
    apiKey: serverUrl ? ((await context.secrets.get(apiKeySecret(serverUrl))) ?? null) : null,
    desktop: context.workspaceState.get<boolean>(DESKTOP_CHOSEN) ?? false,
    desktopProject: context.workspaceState.get<string>(DESKTOP_PROJECT) ?? null,
    baselines: context.workspaceState.get<Record<string, BaselineChoice>>(BASELINES) ?? {},
    environments: context.workspaceState.get<Record<string, KeptEnvironment>>(ENVIRONMENTS) ?? {},
    failureSeverity: settings.get<FailureSeverity>('failureSeverity') ?? 'error',
    codeLens: settings.get<CodeLensChoice>('codeLens') ?? 'all',
    locatorWarnings: settings.get<boolean>('locatorWarnings') ?? true,
    statusBarAlert: settings.get<StatusBarAlert>('statusBarAlert') ?? 'new',
    mcpAuthorization: settings.get<McpAuthorization>('mcpAuthorization') ?? 'key',
    runningLines: settings.get<RunningLinesChoice>('runningLines') ?? 'all',
  };
}

/** Hand the saved connection to the service. */
async function handCredentials(context: vscode.ExtensionContext, lc: LanguageClient): Promise<void> {
  handed = await credentials(context);
  await lc.sendNotification(SET_CREDENTIALS_NOTIFICATION, handed);
}

/** Hand the saved connection to the service when it differs from the one last handed: whether it did. */
async function handChangedCredentials(context: vscode.ExtensionContext, lc: LanguageClient): Promise<boolean> {
  const next = await credentials(context);
  if (JSON.stringify(next) === JSON.stringify(handed)) return false;
  handed = next;
  await lc.sendNotification(SET_CREDENTIALS_NOTIFICATION, next);
  return true;
}

/** Hand the saved connection to the service and have it read everything again. */
async function applyCredentials(context: vscode.ExtensionContext, lc: LanguageClient): Promise<void> {
  await handCredentials(context, lc);
  await lc.sendRequest(REFRESH_REQUEST).catch(() => null);
}

/** The editor's proxy settings, which the service's environment follows. */
function proxySettings(): ProxySettings {
  const http = vscode.workspace.getConfiguration('http');
  return {
    proxy: http.get<string>('proxy'),
    proxyStrictSSL: http.get<boolean>('proxyStrictSSL'),
    proxyAuthorization: http.get<string | null>('proxyAuthorization'),
    noProxy: http.get<string[]>('noProxy'),
  };
}

/**
 * Deletes the key shared by every instance, once: a workspace naming another
 * instance would send it there. Connect again to save a key per instance.
 */
async function forgetSharedKey(context: vscode.ExtensionContext): Promise<void> {
  if (context.globalState.get(SHARED_KEY_FORGOTTEN)) return;
  await context.secrets.delete(SHARED_SECRET_KEY);
  await context.globalState.update(SHARED_KEY_FORGOTTEN, true);
}

/**
 * Once per machine, on the first activation in a workspace that holds a Playwright config: the walkthrough, unless
 * `workbench.welcomePage.walkthroughs.openOnInstall` is off. Never in the integration suite's window. Whether it opened.
 */
async function openWalkthroughOnce(context: vscode.ExtensionContext): Promise<boolean> {
  if (context.globalState.get(WALKTHROUGH_OPENED) || context.extensionMode === vscode.ExtensionMode.Test) return false;
  if (!vscode.workspace.getConfiguration('workbench').get('welcomePage.walkthroughs.openOnInstall', true)) return false;
  const configs = await vscode.workspace.findFiles(PLAYWRIGHT_CONFIGS, '**/node_modules/**', 1);
  if (!configs.length) return false;
  await context.globalState.update(WALKTHROUGH_OPENED, true);
  await vscode.commands.executeCommand('workbench.action.openWalkthrough', WALKTHROUGH, false);
  return true;
}

/**
 * The first-run queue: one offer per window, the walkthrough first. An offer that does not get the window's turn
 * keeps its flag unset, so a later window makes it.
 */
let firstRun: Promise<boolean> = Promise.resolve(false);
let firstRunTaken = false;

/** Whether an offer may show in this window now: once the walkthrough is settled, the first offer to ask. */
async function takeFirstRunTurn(): Promise<boolean> {
  if (await firstRun) firstRunTaken = true;
  if (firstRunTaken) return false;
  firstRunTaken = true;
  return true;
}

export async function activate(context: vscode.ExtensionContext): Promise<PiwiApi> {
  await forgetSharedKey(context);
  // VS Code 1.101 and later list Piwi's MCP server for the agent: the walkthrough's MCP step says so then.
  const mcpProvided = !!(vscode as unknown as { lm?: Partial<McpApi> }).lm?.registerMcpServerDefinitionProvider;
  setContextKey('piwi.mcpProvided', mcpProvided);
  firstRun = openWalkthroughOnce(context);
  const serverModule = vscode.Uri.joinPath(context.extensionUri, 'dist', 'piwi-language-server.cjs').fsPath;
  /** The service as a child process, with the editor's proxy settings in its environment. */
  const service = (): NodeModule => ({
    module: serverModule,
    transport: TransportKind.stdio,
    options: { env: serviceEnvironment(proxySettings(), process.env) },
  });
  const serverOptions = { run: service(), debug: service() } satisfies ServerOptions;
  handed = await credentials(context);
  const agentsKey = agentsTokenKey(
    vscode.workspace.workspaceFile?.toString() ?? vscode.workspace.workspaceFolders?.[0]?.uri.toString() ?? null,
  );
  // The token the next start of the service is given: a new one replaces it as the service answers or tells one.
  let agentsToken = await keptAgentsToken(context, agentsKey);
  let credentialsTimer: ReturnType<typeof setTimeout> | null = null;
  const credentialsChanged = () => {
    if (credentialsTimer) clearTimeout(credentialsTimer);
    credentialsTimer = setTimeout(() => {
      credentialsTimer = null;
      void handChangedCredentials(context, lc).then((handedNow) => {
        mcpServersChanged();
        // The lenses say a failure's reason where no diagnostic does, which `failureSeverity` decides.
        if (handedNow) filesChanged();
      });
    }, CREDENTIALS_WAIT_MS);
  };
  context.subscriptions.push({ dispose: () => credentialsTimer && clearTimeout(credentialsTimer) });
  // The service is started again with the editor's proxy settings, 250 ms after the last of a burst of changes.
  let proxyTimer: ReturnType<typeof setTimeout> | null = null;
  let restarting: Promise<void> = Promise.resolve();
  const proxyChanged = () => {
    if (proxyTimer) clearTimeout(proxyTimer);
    proxyTimer = setTimeout(() => {
      proxyTimer = null;
      restarting = restarting
        .then(async () => {
          serverOptions.run = service();
          serverOptions.debug = service();
          lc.outputChannel.info('The proxy settings changed: starting the editor service again.');
          await lc.restart();
          await updateStatus();
        })
        .catch(() => undefined);
    }, PROXY_WAIT_MS);
  };
  context.subscriptions.push({ dispose: () => proxyTimer && clearTimeout(proxyTimer) });
  // The extension's own log, kept when the client stops for a restart.
  const outputChannel = vscode.window.createOutputChannel('Piwi', { log: true });
  context.subscriptions.push(outputChannel);
  /** Where a run's picks go, once this window listens: the service names it again as it starts again. */
  let runPairingAddress: string | null = null;
  const clientOptions: LanguageClientOptions = {
    outputChannel,
    // A failed request is logged, never a toast: the Failures view says when the service is down.
    revealOutputChannelOn: RevealOutputChannelOn.Never,
    documentSelector: [{ scheme: 'file', pattern: DOCUMENT_PATTERN }],
    // Read on each start of the service, the client's restarts after it stopped unexpectedly included. The extension
    // shows where the runs it started stop, answers those stops, and writes the code made there.
    initializationOptions: (): InitializationOptions => ({
      credentials: handed ?? undefined,
      runControl: true,
      stopCode: true,
      stopsRuns: true,
      // The run control marks the line of the call the watched lane's test is in (`piwi/runningLine`).
      runningLine: true,
      // The extension hosts the Runs window, and opens it as a test waits for a person (`piwi/openRunsWindow`), in a
      // desktop window alone: a browser's window reaches no loopback address of the service's machine.
      runsWindow: vscode.env.uiKind === vscode.UIKind.Desktop,
      // The service builds an agent's run_start, and the extension runs it as a person's (`piwi/startRun`).
      startsRuns: true,
      // The runs' MCP server for agents listens at the port and with the token this window keeps.
      agents: {
        enabled: vscode.workspace.getConfiguration('piwi').get<boolean>('serveRunsToAgents') ?? true,
        port: context.workspaceState.get<number>(AGENTS_PORT) ?? null,
        token: agentsToken,
      },
      // A run started in a terminal that follows this window posts its picks here: the service's discovery file says so.
      ...(runPairingAddress ? { runPairing: runPairingAddress } : {}),
    }),
  };
  const lc = new LanguageClient('piwi', 'Piwi', serverOptions, clientOptions);
  client = lc;

  // Each test's latest result on the test: a gutter icon with a hover (a dashed ring for a test with no recent result),
  // and a background while it fails, stronger on the line it failed at (the service's hover there says why).
  const gutterIcons = new Map(
    (['failed', 'flaky', 'passed', 'skipped', 'running', 'paused', 'unknown'] as const).map((status) => [
      status,
      vscode.window.createTextEditorDecorationType({
        gutterIconPath: vscode.Uri.joinPath(context.extensionUri, 'media', `test-${status}.svg`),
        gutterIconSize: 'contain',
      }),
    ]),
  );
  const failingBackground = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('piwi.failingTestBackground'),
    overviewRulerColor: new vscode.ThemeColor('piwi.failingTestOverviewRuler'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  // While the Testing view lists Piwi's tests, its gutter shows their results; with it or with `piwi.gutterIcons` off,
  // a flaky test, which no Piwi icon marks, says so after its line.
  const flakyMark = vscode.window.createTextEditorDecorationType({
    after: {
      contentText: '  flaky',
      color: new vscode.ThemeColor('piwi.flakyForeground'),
      fontStyle: 'italic',
    },
  });
  const failingLine = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('piwi.failingLineBackground'),
    overviewRulerColor: new vscode.ThemeColor('piwi.failingLineOverviewRuler'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  context.subscriptions.push(failingBackground, failingLine, flakyMark, ...gutterIcons.values());
  const gutter = new Map<string, TestDecoration[]>();
  // A test's hover on its line, the gutter's icons shown or not: its card from the service, else its result in one
  // line, with its links.
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(
      ['typescript', 'javascript', 'typescriptreact', 'javascriptreact'].map((language) => ({
        scheme: 'file',
        language,
      })),
      {
        provideHover: async (document, position, token) => {
          const test = gutter.get(document.uri.toString())?.find((t) => t.line === position.line);
          if (!test) return null;
          const params: TestCardParams | null =
            test.testCaseId !== null ? { uri: document.uri.toString(), testCaseId: test.testCaseId } : null;
          const card = params
            ? await within(
                lc.sendRequest<TestCard | null>(TEST_CARD_REQUEST, params, token).catch(() => null),
                CARD_WAIT_MS,
              )
            : null;
          if (token.isCancellationRequested) return null;
          const hover = new vscode.MarkdownString(
            testHoverMarkdown(test, document.uri.toString(), card?.markdown ?? null),
          );
          hover.isTrusted = { enabledCommands: TEST_HOVER_COMMANDS };
          // The card's strip and failure are colored spans; the service escapes the words of a run in it.
          hover.supportHtml = true;
          return new vscode.Hover(hover, document.lineAt(test.line).range);
        },
      },
    ),
  );
  let explorer: TestExplorer | null = null;
  const decorateTests = (document: vscode.TextDocument, lines: SummaryLine[]) => {
    const tests = testDecorations(lines);
    // `piwi.failingTestTint` off leaves a failing test and its failing line untinted; the gutter still marks them.
    const tinted = vscode.workspace.getConfiguration('piwi').get<boolean>('failingTestTint') ?? true;
    // With `piwi.gutterIcons` off, or the Testing view's gutter showing the results, Piwi draws no icon.
    const icons = !explorer && (vscode.workspace.getConfiguration('piwi').get<boolean>('gutterIcons') ?? true);
    gutter.set(document.uri.toString(), tests);
    const rangesOf = (shown: TestDecoration[]) =>
      shown.filter((t) => t.line < document.lineCount).map((t) => document.lineAt(t.line).range);
    for (const editor of vscode.window.visibleTextEditors.filter((e) => e.document === document)) {
      for (const [status, type] of gutterIcons) {
        editor.setDecorations(type, icons ? rangesOf(tests.filter((t) => t.status === status)) : []);
      }
      editor.setDecorations(
        flakyMark,
        !icons
          ? tests
              .filter((t) => t.status === 'flaky' && t.line < document.lineCount)
              .map((t) => document.lineAt(t.line).range)
          : [],
      );
      editor.setDecorations(
        failingBackground,
        tests
          .filter((t) => tinted && t.failingUntil !== null && t.line < document.lineCount)
          .map((t) => new vscode.Range(t.line, 0, Math.min(t.failingUntil!, document.lineCount - 1), 0)),
      );
      editor.setDecorations(
        failingLine,
        tests
          .filter((t) => tinted && t.failingLine !== null && t.failingLine < document.lineCount)
          .map((t) => document.lineAt(t.failingLine!).range),
      );
    }
  };

  const lensesChanged = new vscode.EventEmitter<void>();
  /**
   * Each open file's `piwi/fileSummary`, by URI: asked once per text version and drawing of the files (`drawing`), and
   * shared by the CodeLens and the gutter, which draws with CodeLens turned off too.
   */
  const summaries = new Map<string, { version: number; drawing: number; summary: Promise<FileSummary | null> }>();
  let drawing = 0;
  const summaryOf = (document: vscode.TextDocument): Promise<FileSummary | null> => {
    const uri = document.uri.toString();
    const known = summaries.get(uri);
    if (known && known.version === document.version && known.drawing === drawing) return known.summary;
    const summary = lc.sendRequest<FileSummary>(FILE_SUMMARY_REQUEST, { uri }).catch(() => null);
    summaries.set(uri, { version: document.version, drawing, summary });
    return summary;
  };
  const piwiFile = (document: vscode.TextDocument) =>
    vscode.languages.match({ scheme: 'file', pattern: DOCUMENT_PATTERN }, document) > 0;
  /** Draw the tests of the visible files in the gutter, or of `document` alone. */
  const decorateVisible = (document?: vscode.TextDocument) => {
    const shown = new Set(vscode.window.visibleTextEditors.map((e) => e.document));
    for (const d of document ? [document] : shown) {
      if (shown.has(d) && piwiFile(d)) void summaryOf(d).then((summary) => decorateTests(d, summary?.lines ?? []));
    }
  };
  /** The files' CodeLens and gutter drawn again, from a summary asked again, once for the notifications of a burst. */
  let filesDraw: ReturnType<typeof setTimeout> | null = null;
  const filesChanged = coalesced(
    () => {
      drawing++;
      lensesChanged.fire();
      decorateVisible();
    },
    (run) => {
      filesDraw = setTimeout(() => {
        filesDraw = null;
        run();
      }, FILES_DRAW_WAIT_MS);
    },
  );
  context.subscriptions.push({ dispose: () => filesDraw && clearTimeout(filesDraw) });
  const gutterEdits = new Map<string, ReturnType<typeof setTimeout>>();
  context.subscriptions.push(
    vscode.window.onDidChangeVisibleTextEditors(() => decorateVisible()),
    // The gutter follows the edits, 300 ms after the last.
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (!e.contentChanges.length || !piwiFile(e.document)) return;
      const uri = e.document.uri.toString();
      clearTimeout(gutterEdits.get(uri));
      gutterEdits.set(
        uri,
        setTimeout(() => {
          gutterEdits.delete(uri);
          decorateVisible(e.document);
        }, GUTTER_EDIT_MS),
      );
    }),
    vscode.workspace.onDidCloseTextDocument((d) => {
      summaries.delete(d.uri.toString());
      gutter.delete(d.uri.toString());
    }),
    { dispose: () => gutterEdits.forEach((t) => clearTimeout(t)) },
  );
  // The coverage the project's tests recorded of the visible files, as whole-line marks at their left edge: the lines
  // tests ran, the executable lines none runs, and the lines changed since the coverage run; in a file no test reaches,
  // the lines changed since the default branch. The service's hover says which tests ran a line. Drawn from the answer each file's `piwi/coverage` gave, then from what
  // `piwi/coverageChanged` pushes: an edit moves them there, the service placing the lines.
  const leftMark = (color: string, style: 'solid' | 'dashed', ruler: boolean) =>
    vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      borderStyle: style,
      borderWidth: '0 0 0 3px',
      borderColor: new vscode.ThemeColor(color),
      ...(ruler
        ? { overviewRulerColor: new vscode.ThemeColor(color), overviewRulerLane: vscode.OverviewRulerLane.Center }
        : {}),
    });
  const coverageRun = leftMark('piwi.coverageRunBorder', 'solid', false);
  const coverageNotRun = leftMark('piwi.coverageNotRunBorder', 'solid', true);
  const coverageChanged = leftMark('piwi.coverageChangedBorder', 'dashed', true);
  const uncoveredChange = leftMark('piwi.uncoveredChangeBorder', 'solid', true);
  context.subscriptions.push(coverageRun, coverageNotRun, coverageChanged, uncoveredChange);
  /** Each file's `piwi/coverage` answer, by URI: the one the service pushes changes against. */
  const coverage = new Map<string, CoverageResult>();
  /** `piwi.coverageMarks`: each person's own, which **Piwi: Show or hide the coverage marks** writes. */
  const coverageShown = () => vscode.workspace.getConfiguration('piwi').get<boolean>('coverageMarks') ?? true;
  /** Whether a file shows coverage marks: the command that hides them is offered from then on. */
  let coverageKnown = false;
  const drawCoverage = (document: vscode.TextDocument) => {
    const marks = coverageDecorations(coverage.get(document.uri.toString()), document.lineCount, coverageShown());
    const ranges = (spans: Array<{ start: number; end: number }>) =>
      spans.map((s) => new vscode.Range(s.start, 0, s.end, 0));
    for (const editor of vscode.window.visibleTextEditors.filter((e) => e.document === document)) {
      editor.setDecorations(coverageRun, ranges(marks.run));
      editor.setDecorations(coverageNotRun, ranges(marks.notRun));
      editor.setDecorations(coverageChanged, ranges(marks.changed));
      editor.setDecorations(uncoveredChange, ranges(marks.uncovered));
    }
  };
  /** Keep a file's coverage answer and draw it; the first one with marks offers the command that hides them. */
  const coverageArrived = (result: CoverageResult) => {
    coverage.set(result.uri, result);
    if (!coverageKnown && hasCoverageMarks(result)) {
      coverageKnown = true;
      setContextKey('piwi.hasCoverage', true);
    }
    const document = vscode.workspace.textDocuments.find((d) => d.uri.toString() === result.uri);
    if (document) drawCoverage(document);
  };
  /** Ask the coverage of the visible files the service reads, every one or those it was not asked for yet. */
  const askCoverage = (all = false) => {
    for (const editor of vscode.window.visibleTextEditors) {
      const uri = editor.document.uri.toString();
      if (!piwiFile(editor.document) || (!all && coverage.has(uri))) continue;
      void lc
        .sendRequest<CoverageResult>(COVERAGE_REQUEST, { uri } satisfies CoverageParams)
        .then(coverageArrived)
        .catch(() => null);
    }
  };
  context.subscriptions.push(
    vscode.window.onDidChangeVisibleTextEditors(() => {
      askCoverage();
      for (const editor of vscode.window.visibleTextEditors) drawCoverage(editor.document);
    }),
    vscode.workspace.onDidCloseTextDocument((d) => coverage.delete(d.uri.toString())),
  );

  /** How every run of the window starts: `piwi.runHeaded` and `piwi.runHoldFailures`, read at each run. */
  const runChoices = (): RunStartChoices => {
    const settings = vscode.workspace.getConfiguration('piwi');
    return runStartChoices(settings.get('runHeaded'), settings.get('runHoldFailures'));
  };

  /** Save a run setting in the user's settings: each person's own, which no workspace's settings override. */
  const saveRunOption = async (key: 'runHeaded' | 'runHoldFailures', value: unknown) => {
    await vscode.workspace.getConfiguration('piwi').update(key, value, vscode.ConfigurationTarget.Global);
  };

  const mcpChanged = new vscode.EventEmitter<void>();
  const statusItem = vscode.window.createStatusBarItem('piwi.status', vscode.StatusBarAlignment.Left, 50);
  statusItem.name = 'Piwi';
  // The environment the runs of the active file's config are for, beside the status item; a click chooses another.
  const environmentStatusItem = vscode.window.createStatusBarItem(
    'piwi.environment',
    vscode.StatusBarAlignment.Left,
    49,
  );
  environmentStatusItem.name = 'Piwi environment';
  let statusUrl: string | null = null;
  /** The page of the run in progress the status bar item counts, which `piwi.openLiveRun` opens. */
  let liveUrl: string | null = null;
  let lastServers = '';
  context.subscriptions.push(lensesChanged, mcpChanged, statusItem, environmentStatusItem);

  /** The service's last answers the status bar item renders, and whether a click is reading the run again. */
  let status: StatusResult | null = null;
  /** The writes of `piwi.hiddenMessages`, one after the other, each adding its key to what the last one wrote. */
  let hiding: Promise<void> = Promise.resolve();
  const hideMessage = (key: NoticeKey) => {
    hiding = hiding.then(async () => {
      const piwi = vscode.workspace.getConfiguration('piwi');
      const hidden = withHiddenMessage(piwi.get('hiddenMessages'), key);
      if (!hidden) return;
      try {
        await piwi.update('hiddenMessages', hidden, vscode.ConfigurationTarget.Global);
      } catch (e) {
        void vscode.window.showWarningMessage(
          `Piwi: could not hide the message in the settings: ${(e as Error).message}`,
        );
      }
    });
  };
  /** Whether a context reads an instance; otherwise says to connect first, with Connect, and is false. */
  const connectedOrSay = (): boolean => {
    // A service that is down answers nothing: it is restarted, not connected.
    if (menuDown) {
      void vscode.window
        .showWarningMessage(SERVICE_NOT_ANSWERING, RESTART_SERVICE)
        .then((answer) => answer && vscode.commands.executeCommand('piwi.restartService'));
      return false;
    }
    const notice = notConnectedNotice(status);
    if (!notice) return true;
    const button = notice.action === 'retry' ? 'Retry' : notice.action === 'connect' ? 'Connect' : null;
    void (
      button
        ? vscode.window.showInformationMessage(notice.message, button)
        : vscode.window.showInformationMessage(notice.message)
    ).then(
      (answer) => answer && vscode.commands.executeCommand(notice.action === 'retry' ? 'piwi.refresh' : 'piwi.connect'),
    );
    return false;
  };
  let runs: RunStatusResult | null = null;
  /** The runs the CodeLens and the gutter were last drawn with, and when the run in progress's tests were. */
  let runsShown: RunStatusResult | null = null;
  let testsDrawnAt = 0;
  let testsDraw: ReturnType<typeof setTimeout> | null = null;
  let refreshing = false;
  context.subscriptions.push({ dispose: () => testsDraw && clearTimeout(testsDraw) });

  /**
   * Draw the CodeLens and the gutter again as far as the runs they show changed (`filesRedraw`): at once for another
   * run, at most once a second for the tests the run in progress begins and ends.
   */
  const drawFiles = () => {
    const change = filesRedraw(runsShown, runs);
    if (change === 'none') return;
    if (change === 'tests') {
      const wait = testsDrawnAt + LIVE_TESTS_DRAW_MS - Date.now();
      if (wait > 0) {
        testsDraw ??= setTimeout(() => {
          testsDraw = null;
          drawFiles();
        }, wait);
        return;
      }
      testsDrawnAt = Date.now();
    }
    runsShown = runs;
    filesChanged();
  };
  /** The active editor's file on disk, whose Playwright config the status bar item speaks for. */
  const activeFile = () => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return uri?.scheme === 'file' ? uri.fsPath : null;
  };
  /**
   * The editor service is down: its start failed, or it stayed stopped `SERVICE_DOWN_MS` (the client gave up starting
   * it again). The status item says so.
   */
  let serviceDown = false;
  let downTimer: ReturnType<typeof setTimeout> | null = null;
  context.subscriptions.push({ dispose: () => downTimer && clearTimeout(downTimer) });
  /** The run sessions the run control keeps, once it exists. */
  let runSessions: () => RunSession[] = () => [];
  /** The line of the runs the service last sent (`piwi/runLineChanged`), which the item shows. */
  let runLine: RunLine | null = null;
  /** Draws the item again each second while a pausing test waits in a call, for how long it has. */
  let ticking: ReturnType<typeof setInterval> | null = null;
  context.subscriptions.push({ dispose: () => ticking && clearInterval(ticking) });
  const ownRunCounts = new OwnRunCounts();
  /** The flaky tests the failures view lists for a config, once the view exists. */
  let flakyListed: (root: string) => number = () => 0;
  /** What the status menu offers first, and whether the failures view lists flaky tests, as the item last said. */
  let menuAction: StatusBarView['action'] = 'none';
  let menuFlakyRoot: string | null = null;
  let menuDown = false;
  const render = () => {
    const desktopChosen = !!context.workspaceState.get<boolean>(DESKTOP_CHOSEN);
    const view = serviceDown
      ? serviceDownView()
      : statusBarView(
          status,
          runs,
          desktopChosen,
          Date.now(),
          activeFile(),
          (ref, instance) => ownRunCounts.count(ref, runSessions().find((s) => s.ref === ref)?.progress, instance),
          (root) => flakyListed(root),
        );
    // The service's line of the window's runs takes the item's text, and their count leads its tooltip: one line of
    // the runs, the JetBrains plugin's single item's.
    const sessions = runSessions();
    const counted = serviceDown ? null : progressItem(new Map(sessions.map((s) => [s.ref, s])));
    const line = serviceDown ? null : runLine;
    const text = line ? runLineText(line, Date.now()) : view.text;
    statusItem.text = refreshing && !line ? refreshingText(text) : text;
    // The runs' line and their count lead the tooltip; how every run of the window starts, with the link that changes
    // it, ends it wherever a config is found.
    const said = line ? `${escapedMarkdown(line.text)}${line.calls ? ' · a test waits for you' : ''}` : null;
    const windowShared = contextKey('piwi.windowSharedLive') ? "This window's runs are shared live." : null;
    const runsSaid = [said, counted?.tooltip, windowShared].filter(Boolean).join('\n\n');
    const own = runsSaid ? `${runsSaid}\n\n---\n\n${view.tooltip}` : view.tooltip;
    const tooltip = new vscode.MarkdownString(view.action === 'none' ? own : `${own}\n\n${runStartLine(runChoices())}`);
    tooltip.isTrusted = { enabledCommands: STATUS_TOOLTIP_COMMANDS };
    statusItem.tooltip = tooltip;
    // A screen reader hears the line, and a test that waits, which the background alone shows.
    statusItem.accessibilityInformation = line
      ? { label: `${line.text}${line.calls ? ', a test waits for you' : ''}` }
      : undefined;
    statusUrl = view.url;
    liveUrl = view.liveUrl;
    setContextKey('piwi.liveRun', !!liveUrl);
    menuAction = view.action;
    menuFlakyRoot = view.flakyRoot ?? null;
    menuDown = serviceDown;
    statusItem.command = 'piwi.statusMenu';
    // A recording in progress takes the item, its controls in the status menu, as the JetBrains plugin's item shows it.
    // A test that waits for the person keeps the item, its warning and its words, over a recording.
    const recorded = line?.calls ? null : recording?.status();
    if (recorded) {
      statusItem.text = recorded.text;
      statusItem.tooltip = recorded.tooltip;
      statusItem.accessibilityInformation = undefined;
    }
    // A stop that waits for the person marks the item until it is answered; a run the item counts is never the alarm.
    statusItem.backgroundColor = recorded
      ? undefined
      : line?.calls
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : view.error && !line
          ? new vscode.ThemeColor('statusBarItem.errorBackground')
          : undefined;
    statusItem.show();
    const environment = serviceDown ? null : environmentItem(status, activeFile());
    // The palette offers Choose environment… while the item shows, whatever the connection.
    setContextKey('piwi.environmentShown', !!environment);
    if (environment) {
      environmentStatusItem.text = environment.text;
      environmentStatusItem.tooltip = environment.tooltip;
      environmentStatusItem.command = {
        title: 'Choose environment…',
        command: 'piwi.chooseEnvironment',
        arguments: [environment.root],
      };
      environmentStatusItem.backgroundColor = environment.protected
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
      environmentStatusItem.show();
    } else {
      environmentStatusItem.hide();
    }
  };
  // The item speaks for the active file's Playwright config: drawn again from the answers it holds.
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => render()));

  /**
   * Render the runs a `piwi/runStatusChanged` brought; without them, read the connection, the runs and the failures
   * again. The CodeLens and the gutter are drawn again after a full read, and as far as the runs as the files show them
   * changed (`drawFiles`): a run in progress moves the status bar item alone, and the failures view's first node while
   * it is the editor's own. The failures come with `piwi/failuresChanged`.
   */
  const updateStatus = async (next?: RunStatusResult) => {
    const full = !next || !status;
    if (full) status = await lc.sendRequest<StatusResult>(STATUS_REQUEST).catch(() => null);
    const before = runs;
    runs = next ?? (await lc.sendRequest<RunStatusResult>(RUN_STATUS_REQUEST).catch(() => null));
    render();
    explorer?.runsChanged(runs, full);
    if (full) {
      failuresView.refresh();
      runsShown = runs;
      filesChanged();
    } else {
      if (ownLiveRun(runs) !== ownLiveRun(before)) failuresView.render();
      drawFiles();
    }
    if (!full) return;
    // A connection that changed: the visible files' coverage is asked again.
    askCoverage(true);
    setContextKey('piwi.active', !!status?.contexts.some((c) => c.connected));
    if (status) void offerDesktop(context, lc, status);
    await mcpServersChanged();
  };

  /** Piwi's MCP servers asked again: the editor's agent hears of a change, and the first is offered once. */
  const mcpServersChanged = async () => {
    const servers = await lc.sendRequest<McpServersResult>(MCP_REQUEST).catch(() => null);
    const serialized = JSON.stringify(servers?.servers ?? []);
    if (serialized === lastServers) return;
    lastServers = serialized;
    mcpChanged.fire();
    if (servers?.servers.length) void offerMcp(context, servers);
  };

  const failuresView = new FailuresView(
    context,
    lc,
    () => status,
    () => runs,
    () => render(),
  );
  context.subscriptions.push(failuresView);
  flakyListed = (root) => failuresView.flakyListed(root);

  // A command without a ref (the Flake Lab, a trace viewer) runs in the terminal of its directory and environment,
  // reused while it is open.
  const terminals = new Map<string, vscode.Terminal>();
  const runInTerminal = (cwd: string, command: string, env?: Record<string, string>) => {
    const key = `${cwd}\0${JSON.stringify(env ?? {})}`;
    let terminal = terminals.get(key);
    if (!terminal || terminal.exitStatus) {
      terminal = vscode.window.createTerminal({ name: 'Piwi', cwd, env });
      terminals.set(key, terminal);
    }
    terminal.show();
    terminal.sendText(command);
  };
  context.subscriptions.push(
    vscode.window.onDidCloseTerminal((t) => {
      for (const [key, terminal] of terminals) if (terminal === t) terminals.delete(key);
    }),
  );

  // A test run is a task of its own, `{ type: 'piwi', ref }`, in a terminal of its own: the start of its process sends
  // `piwi/commandStarted` and its end `piwi/commandEnded` with the exit code. **Tasks: Rerun Last Task** runs the same
  // command with the same ref, which the service follows as a rerun of a run it knows.
  /** The refs of the tasks started from Piwi whose process has not started yet: their start was already sent. */
  const pendingStarts = new Set<string>();
  /** The tasks VS Code is starting, by ref, which a Stop ends once they started. */
  const executing = new Map<string, Thenable<vscode.TaskExecution>>();
  /** The end of each task started from Piwi that has not ended yet, by ref. */
  const running = new Map<string, { ended: Promise<void>; end: () => void }>();
  /** A test run's task ended, or never started: whoever waits for it goes on. */
  const runEnded = (ref: string) => {
    running.get(ref)?.end();
    running.delete(ref);
  };
  /** Follow the task of the run `ref` until it ends. */
  const follow = (ref: string) => {
    let end = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    running.set(ref, { ended, end });
  };
  /**
   * Resolves once the task of the run `ref` ended and did not start again within `RESTART_GRACE_MS` (a restart of the
   * task runs under its ref); at once for a run whose task is not running.
   */
  const untilRunEnds = async (ref: string): Promise<void> => {
    for (let ended = running.get(ref)?.ended; ended; ended = running.get(ref)?.ended) {
      await ended;
      await new Promise((resolve) => setTimeout(resolve, RESTART_GRACE_MS));
    }
  };
  /** Run a test command as a task: whether VS Code started it. */
  const runAsTask = async (
    command: RunCommand & { ref: string },
    env: Record<string, string> | undefined,
  ): Promise<boolean> => {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(command.cwd));
    const task = new vscode.Task(
      { type: RUN_TASK_TYPE, ref: command.ref, ...(command.protected ? { protected: true } : {}) },
      folder ?? vscode.TaskScope.Workspace,
      // The run's name (`RunCommand.name`), as its other places say it; a command the service did not register, its line.
      command.label
        ? `${runTaskName(command.args, command.command, command.name)} · ${command.label}`
        : runTaskName(command.args, command.command, command.name),
      'Piwi',
      new vscode.ShellExecution(command.command, { cwd: command.cwd, env }),
    );
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      panel: vscode.TaskPanelKind.Dedicated,
      clear: true,
    };
    pendingStarts.add(command.ref);
    follow(command.ref);
    void lc.sendNotification(COMMAND_STARTED_NOTIFICATION, { ref: command.ref } satisfies CommandStartedParams);
    const execution = vscode.tasks.executeTask(task);
    executing.set(command.ref, execution);
    try {
      await execution;
      return true;
    } catch (err) {
      pendingStarts.delete(command.ref);
      void vscode.window.showErrorMessage(`Piwi: could not run the tests: ${(err as Error).message}`);
      // No task ran, so none will end: the Testing view's run hears it now, and the service as its command's end.
      runEnded(command.ref);
      explorer?.taskEnded(command.ref, null);
      void lc.sendNotification(COMMAND_ENDED_NOTIFICATION, {
        ref: command.ref,
        exitCode: null,
      } satisfies CommandEndedParams);
      return false;
    } finally {
      if (executing.get(command.ref) === execution) executing.delete(command.ref);
    }
  };
  /** The ref of a test run's task; null for another task. */
  const taskRef = (execution: vscode.TaskExecution): string | null => {
    const definition = execution.task.definition;
    return definition.type === RUN_TASK_TYPE && typeof definition.ref === 'string' ? definition.ref : null;
  };
  context.subscriptions.push(
    // A run for a protected environment is confirmed for that run alone: Tasks: Rerun Last Task starting it again is
    // ended as it starts, and the person starts it from Piwi, which asks again.
    vscode.tasks.onDidStartTask((e) => {
      const ref = taskRef(e.execution);
      if (!ref || e.execution.task.definition.protected !== true || pendingStarts.has(ref)) return;
      e.execution.terminate();
      void vscode.window.showWarningMessage(
        'Piwi: a run against a protected environment is confirmed each time. Start it again from Piwi to be asked.',
      );
    }),
    vscode.tasks.onDidStartTaskProcess((e) => {
      const ref = taskRef(e.execution);
      // A restart of the task (Tasks: Rerun Last Task) runs under its ref: whoever waits for the run waits for it too.
      if (ref && !running.has(ref)) follow(ref);
      if (!ref || pendingStarts.delete(ref)) return;
      void lc.sendNotification(COMMAND_STARTED_NOTIFICATION, { ref } satisfies CommandStartedParams);
    }),
    // A task that ended before its process started (its terminal closed first) ends its command all the same.
    vscode.tasks.onDidEndTask((e) => {
      const ref = taskRef(e.execution);
      if (ref) runEnded(ref);
      if (!ref || !pendingStarts.delete(ref)) return;
      explorer?.taskEnded(ref, null);
      void lc.sendNotification(COMMAND_ENDED_NOTIFICATION, { ref, exitCode: null } satisfies CommandEndedParams);
    }),
    vscode.tasks.onDidEndTaskProcess((e) => {
      const ref = taskRef(e.execution);
      if (!ref) return;
      runEnded(ref);
      explorer?.taskEnded(ref, e.exitCode ?? null);
      void lc.sendNotification(COMMAND_ENDED_NOTIFICATION, {
        ref,
        exitCode: e.exitCode ?? null,
      } satisfies CommandEndedParams);
    }),
  );

  // Debug in my editor: an open link with `debug=1` opens the failing line, and runs the test to stop there only once
  // the person said yes.
  const debugFromLink = (query: string, ask?: DebugAsk) =>
    openDebugLink(
      query,
      { configRoots: () => status?.contexts.map((c) => c.root) ?? [], runTests: (args) => runTests(args, true) },
      ask,
    );

  // The dashboard's Open in IDE: `vscode://piwitests.piwi/open?file=…&line=…&column=…&root=…` opens the file the run
  // reported, found under the link's root, the Playwright configs' folders and the workspace folders, and never
  // outside the workspace folders. VS Code hands the link to the window focused last.
  context.subscriptions.push(
    vscode.window.registerUriHandler({
      handleUri: async (uri) => {
        if (uri.path === '/open' && isDebugLink(uri.query)) return debugFromLink(uri.query);
        const link = uri.path === '/open' ? openLink(uri.query) : null;
        if (!link) return;
        const isFile = (file: string) => {
          try {
            return fs.statSync(file).isFile();
          } catch {
            return false;
          }
        };
        const file = resolveOpenFile(
          link,
          {
            workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
            configRoots: status?.contexts.map((c) => c.root) ?? [],
          },
          isFile,
        );
        if (!file) {
          void vscode.window.showWarningMessage(openLinkMissing(link.file));
          return;
        }
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
        const at = document.validatePosition(new vscode.Position(link.line - 1, link.column - 1));
        await vscode.window.showTextDocument(document, { selection: new vscode.Range(at, at), preview: false });
      },
    }),
  );

  // Send to editor: the token lives in the secret store, the port in global state, so a pairing survives restarts.
  const sendStore: PairingStore = {
    token: (await context.secrets.get(SEND_TOKEN)) ?? '',
    port: context.globalState.get<number>(SEND_PORT),
    saveToken: (token) => context.secrets.store(SEND_TOKEN, token),
    savePort: (port) => context.globalState.update(SEND_PORT, port),
  };
  /** The address the browser's machine reaches an address of this one at: a remote window forwards a loopback port. */
  const external = async (address: string) =>
    (await vscode.env.asExternalUri(vscode.Uri.parse(address))).toString(true);
  /** The port of the browser's machine a remote window forwards to the listener, which it then takes in `Host`. */
  let pairingForwarded: number[] = [];
  const forwardListener = async (url: string) => {
    const address = onLoopback(await external(url));
    const port = loopbackPort(address);
    pairingForwarded = port !== null && port !== loopbackPort(url) ? [port] : [];
    return address;
  };
  const hubOf = (params: HubParams) => lc.sendRequest<HubResult>(HUB_REQUEST, params);
  /**
   * Tell the service where a run's picks go once this window listens (the saved port, Piwi Picker's pairing, or a run's
   * own), and again as the listener or the token changes. It never starts a listener itself: one started for this alone
   * would keep the window off the saved port another window lets go.
   */
  const announceRunPairing = () => {
    const listener = sendListener;
    const address = listener && sendStore.token ? formatPairing({ url: listener.url, token: sendStore.token }) : null;
    if (address === runPairingAddress) return;
    runPairingAddress = address;
    if (lc.isRunning()) {
      void lc
        .sendNotification(SET_RUN_PAIRING_NOTIFICATION, { address } satisfies SetRunPairingParams)
        .catch(() => undefined);
    }
  };
  // Piwi Picker's pairing by code: the requests this window's listener takes, answered in a notification or the view.
  const TYPE_THE_CODE = 'Type the code…';
  let pickerView: PickerView | null = null;
  /** The pairing port another window of this editor holds, which answers Piwi Picker while this one listens on none. */
  let heldPort: number | null = null;
  const prompted = new Set<string>();
  const pickerRequests = new EditorPairingRequests({
    changed: () => {
      pickerView?.changed();
      for (const request of pickerRequests.waiting()) {
        if (prompted.has(request.id)) continue;
        prompted.add(request.id);
        void pickerView?.reveal();
        void vscode.window.showInformationMessage(pairingPrompt(request), TYPE_THE_CODE, 'Deny').then((choice) => {
          if (choice === TYPE_THE_CODE) void allowPickerPairing(request.id);
          else if (choice === 'Deny') denyPickerPairing(request.id);
        });
      }
    },
  });
  const expireRequests = setInterval(() => pickerRequests.expire(), 5_000);
  context.subscriptions.push({ dispose: () => clearInterval(expireRequests) });
  /** Piwi Picker reached the pairing: the time is kept, once a minute at most, for the view. */
  const pickerHeard = () => {
    const now = Date.now();
    if (!heardAgain(context.globalState.get<number>(PICKER_HEARD_KEY), now)) return;
    void Promise.resolve(context.globalState.update(PICKER_HEARD_KEY, now)).then(() => pickerView?.changed());
  };
  const startListener = async (port: number) => {
    const started = await startSendListener({
      port,
      token: () => sendStore.token,
      pairing: {
        hello: () =>
          editorHello(
            'vscode',
            vscode.env.appName,
            (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.name),
          ),
        requests: pickerRequests,
      },
      heard: pickerHeard,
      onPayload: (payload) => insertFromPicker(lc, payload, hideMessage),
      // A remote window's services listen on the remote machine's loopback interface: its own hub is forwarded.
      live: () =>
        liveHubsHere(vscode.env.remoteName, () => readLiveHubs(editorsDir()), {
          own: async () => (await hubOf({})).url,
          external,
          forward: async (forwarded) => void (await hubOf({ forwarded: [forwarded] })),
        }),
      forwarded: () => pairingForwarded,
    });
    sendListener = started;
    announceRunPairing();
    return started;
  };
  // A pairing asked while another start is on its way waits for that one.
  const listen = oneStartAtATime(startListener);
  // Another window may hold the port: that window keeps the pairing, and this one takes the port once it lets it go.
  // A remote window forwards it again, as it was.
  const savedPort = takeSavedPort({
    // Another window may have paired since this one started: the port and the token are read again each time.
    saved: async () => {
      sendStore.port = context.globalState.get<number>(SEND_PORT);
      sendStore.token = (await context.secrets.get(SEND_TOKEN)) ?? '';
      return sendStore;
    },
    listener: () => sendListener,
    listen,
    // A window of this editor, sharing this token, holds the pairing port: it answers Piwi Picker.
    held: async (port) => {
      if (!sendStore.token) {
        sendStore.token = randomBytes(24).toString('base64url');
        await sendStore.saveToken(sendStore.token);
      }
      const sibling = await holdsToken(port, sendStore.token);
      if (sibling && heldPort !== port) {
        heldPort = port;
        pickerView?.changed();
      }
      return sibling;
    },
    started: (started) => {
      if (vscode.env.remoteName) void forwardListener(started.url).catch(() => undefined);
      heldPort = null;
      pickerView?.changed();
    },
  });
  context.subscriptions.push(savedPort);
  // A pairing another window makes is this window's too: a run's pairing here never mints another token over it.
  context.subscriptions.push(
    context.secrets.onDidChange((change) => {
      if (change.key !== SEND_TOKEN) return;
      void context.secrets.get(SEND_TOKEN).then((token) => {
        sendStore.token = token ?? '';
        announceRunPairing();
      });
    }),
  );
  await savedPort.ready;
  const pairing = sendPairing({
    store: sendStore,
    listener: () => sendListener,
    listen,
    mint: () => randomBytes(24).toString('base64url'),
  });
  /**
   * The pairing address Piwi Picker pastes: the listener's address as the browser's machine reaches it, which a
   * remote window (SSH, WSL, a dev container) forwards to the local machine, on `127.0.0.1`. Its port is saved for the
   * next start.
   */
  const pickerPairing = async (): Promise<string> => {
    // Another window may have saved another port since: the one given now is the one saved.
    sendStore.port = context.globalState.get<number>(SEND_PORT);
    const { url, token } = await pairing(true);
    return formatPairing({ url: await forwardListener(url), token });
  };
  /**
   * The pairing address a run's reporter posts a pick to: the loopback address of the machine the run is on, on a
   * port of the run's time when another window holds the saved one, which stays saved.
   */
  const runPairing = async (): Promise<string> => formatPairing(await pairing(false));

  /** Keeps the pairing Piwi Picker was given by code, its browser named. */
  const keepPickerPaired = async (client: string) => {
    await context.globalState.update(PICKER_PAIRED_KEY, { at: Date.now(), client } satisfies PickerPaired);
    pickerView?.changed();
  };
  const gone = () =>
    void vscode.window.showWarningMessage(
      "Piwi: this pairing request no longer waits. Click Pair in Piwi Picker's settings again.",
    );
  /**
   * Allow: the person types the code Piwi Picker shows (`typed`, else asked in an input box), and the token goes to
   * the Piwi Picker that asked, on its next poll, with the proof of that code; the port it reached is saved. Piwi
   * Picker keeps the pairing only when the code is its own.
   */
  const allowPickerPairing = async (id: string, typed?: string) => {
    const request = pickerRequests.waiting().find((r) => r.id === id);
    if (!request) return gone();
    const code =
      typed ??
      (await vscode.window.showInputBox({
        title: `Pair Piwi Picker in ${request.client}`,
        prompt: 'The code Piwi Picker shows, under Editor in its settings',
        placeHolder: 'BCDF-GHJK',
        ignoreFocusOut: true,
        validateInput: (value) => (normalizeEditorPairingCode(value) ? null : NOT_A_CODE),
      }));
    if (code === undefined) return;
    // Another window may have saved another port since: the one Piwi Picker reached is the one saved.
    sendStore.port = context.globalState.get<number>(SEND_PORT);
    const { token } = await pairing(true);
    const answered = await allowEditorPairing(pickerRequests, id, token, code);
    if (answered === 'not-a-code') {
      void vscode.window.showWarningMessage(`Piwi: ${NOT_A_CODE}`);
      return;
    }
    if (answered === 'gone') return gone();
    await keepPickerPaired(request.client);
    announceRunPairing();
    void vscode.window.showInformationMessage(
      `Piwi: the pairing went to Piwi Picker in ${request.client}. It keeps it if the code you typed is the one it shows.`,
    );
  };
  const denyPickerPairing = (id: string) => {
    pickerRequests.answer(id, null);
  };
  /** The id of the request a command names: a row of the view, or the id itself. */
  const requestIdOf = (arg: unknown): string | null =>
    typeof arg === 'string' ? arg : (((arg as { requestId?: unknown } | undefined)?.requestId as string) ?? null);
  pickerView = registerPickerView(() => ({
    waiting: pickerRequests.waiting(),
    paired: readPickerPaired(context.globalState.get(PICKER_PAIRED_KEY)),
    heard: context.globalState.get<number>(PICKER_HEARD_KEY) ?? null,
    port: sendListener?.port ?? null,
    heldPort: heldPort ?? context.globalState.get<number>(SEND_PORT) ?? null,
  }));
  context.subscriptions.push(pickerView);

  /** Which runs pause at the editor's breakpoints (`piwi.breakpoints`). */
  const breakpointsModeNow = () => breakpointsMode(vscode.workspace.getConfiguration('piwi').get('breakpoints'));
  /** The enabled breakpoints a run that takes them pauses at; none outside the Playwright configs, or with `never`. */
  const enabledBreakpoints = () =>
    breakpointsModeNow() === 'never'
      ? []
      : runBreakpoints(vscode.debug.breakpoints, status?.contexts.map((c) => c.root) ?? []);

  /** Ends the task of the run `ref` started in this window: whether there was one. */
  const terminateRun = (ref: string): boolean => {
    const execution = vscode.tasks.taskExecutions.find((e) => taskRef(e) === ref);
    if (execution) {
      execution.terminate();
      return true;
    }
    // A task VS Code is still starting ends as soon as it started.
    const starting = executing.get(ref);
    starting?.then(
      (started) => started.terminate(),
      () => {},
    );
    return !!starting;
  };

  /** The CI runs of the branch while they run, read-only. */
  const ciRuns = registerCiRuns(context.extensionUri);
  context.subscriptions.push(ciRuns);

  /** The Runs window the service's hub serves. */
  registerRunsWindow(context, lc);
  /** Where the runs started here stop, and their controls. */
  const runControl = registerRunControl(context, lc, {
    breakpoints: enabledBreakpoints,
    breakpointsMode: breakpointsModeNow,
    terminate: terminateRun,
    // Once the status is read: before, the item shows the service starting.
    changed: () => {
      if (status || runs) render();
    },
    stopsDrawn: () => lensesChanged.fire(),
  });
  context.subscriptions.push(runControl);
  runSessions = () => runControl.sessions();

  /** The notices of `RunCommand.notice` already shown: each is shown once. */
  const noticesShown = new Set<string>();
  let lastRun: RunCommand | null = null;

  /**
   * Run a test command started with `breakpoints`: its notice shown once, and, when it can pause in the browser
   * (breakpoints, `PIWI_PAUSE_AT`, a `page.pause()`, `RunCommand.pauses`, or a Pause on its run channel,
   * `PIWI_RUN_CHANNEL`), the Send to editor pairing the picker posts a pick to (`PIWI_EDITOR_SEND`). Whether it started.
   */
  const startRun = async (
    command: RunCommand,
    breakpoints: readonly RunBreakpoint[],
    takes = breakpointsModeNow() === 'always',
  ): Promise<boolean> => {
    if (command.notice && !noticesShown.has(command.notice)) {
      noticesShown.add(command.notice);
      void vscode.window.showWarningMessage(`Piwi: ${command.notice}`);
    }
    let env = command.env;
    if (env?.PIWI_PAUSE_AT || command.pauses || env?.PIWI_RUN_CHANNEL) {
      const address = await runPairing().catch(() => null);
      if (address) env = { ...env, PIWI_EDITOR_SEND: address };
    }
    lastRun = { ...command, env };
    if (command.ref) {
      runControl.started(command.ref, breakpoints, takes);
      return runAsTask({ ...command, ref: command.ref }, env);
    }
    runInTerminal(command.cwd, command.command, env);
    return true;
  };

  // An agent's run_start: the command the service built runs as a person's does, its task named after the agent.
  context.subscriptions.push(
    lc.onRequest(START_RUN_REQUEST, async (params: StartRunParams): Promise<StartRunResult> => {
      if (!(await startRun(params.command, []))) {
        return { ok: false, message: `${vscode.env.appName} could not start the task that runs it.` };
      }
      void vscode.window.showInformationMessage(`Piwi: ${params.command.label}: ${params.command.command}`);
      return { ok: true, message: `${vscode.env.appName} runs it.` };
    }),
  );

  /**
   * Run tests as the service's command for them says, started as the person chose for every run of the window
   * (`withRunStart`); the command started, or null when there is none, said unless `quiet`.
   */
  const runTests = async (args: RunTestsArgs, quiet = false): Promise<RunCommand | null> => {
    // A plain Run pauses at the breakpoints with `always` alone; a Debug with Piwi run with `debug` too.
    const takes = runTakesBreakpoints(breakpointsModeNow(), args);
    const breakpoints = takes ? enabledBreakpoints() : [];
    const started = withRunStart(args, runChoices());
    const command = await lc.sendRequest<RunCommand | null>(
      RUN_ARGS_REQUEST,
      breakpoints.length ? { ...started, breakpoints: placesOf(breakpoints) } : started,
    );
    if (!command) {
      if (!quiet) void vscode.window.showWarningMessage('Piwi: no command to run these tests (not connected?).');
      return null;
    }
    await startRun(command, breakpoints, takes);
    return command;
  };

  /** The Testing view's Piwi tests, as `piwi.testExplorer` allows (default on); the gutter draws again for it. */
  const showTestExplorer = () => {
    const wanted = vscode.workspace.getConfiguration('piwi').get<boolean>('testExplorer', true);
    if (wanted === !!explorer) return;
    explorer?.dispose();
    explorer = wanted ? new TestExplorer(lc, runTests, untilRunEnds) : null;
    explorer?.runsChanged(runs, true);
    decorateVisible();
  };
  context.subscriptions.push({ dispose: () => explorer?.dispose() });

  const activeUri = () => vscode.window.activeTextEditor?.document.uri.toString() ?? null;
  // The editor whose cursor a command acts on: the active one, else the last one active while a view such as the
  // walkthrough has the focus.
  let lastTextEditor = vscode.window.activeTextEditor;
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) lastTextEditor = editor;
    }),
  );
  const cursorEditor = () =>
    vscode.window.activeTextEditor ??
    (lastTextEditor && !lastTextEditor.document.isClosed ? lastTextEditor : undefined);

  /** Saves the open document at `uri` when it has unsaved changes: a run reads its spec as saved. */
  const saveSpec = async (uri: string) => {
    const document = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri);
    return !document?.isDirty || document.save();
  };

  /** Run every test of the spec (`target`, else the active one) by its path, as every test run does, saved first. */
  const runSpec = async (target?: vscode.Uri) => {
    const uri = target?.toString() ?? activeUri();
    if (!uri) return;
    const found = await lc.sendRequest<TestAtResult>(TEST_AT_REQUEST, { uri, line: 0, character: 0 }).catch(() => null);
    // Every test of the spec as saved, by its path, known to the instance or not.
    const spec = found?.spec?.location;
    if (!spec) {
      void vscode.window.showInformationMessage('Piwi: no Playwright config holds this file.');
      return;
    }
    if (await saveSpec(uri)) await runTests({ uri, testIds: [], locations: [spec] });
  };

  /**
   * Run the test whose `test(…)` call spans a line of a spec, the spec saved first: the line `at` names (the
   * notification after a recording names the line its block ends on), else the cursor's. By its id when Piwi knows it,
   * else by its location; with `repeat`, by its location, that many times.
   */
  const runTestAt = async (at: unknown, repeat?: number, debug = false) => {
    const editor = cursorEditor();
    const target =
      testLineArg(at) ?? (editor && { uri: editor.document.uri.toString(), line: editor.selection.active.line });
    if (!target) {
      void vscode.window.showInformationMessage('Piwi: open a spec and put the cursor in a test, then run it.');
      return;
    }
    const found = await lc
      .sendRequest<TestAtResult>(TEST_AT_REQUEST, { uri: target.uri, line: target.line, character: 0 })
      .catch(() => null);
    const run = testAtRun(target.uri, found, repeat);
    // Debug with Piwi: headed, each failure held at its line, the editor's breakpoints taken.
    const args = run && debug ? { ...run, headed: true, holdFailures: true, debugging: true } : run;
    if (!args) {
      void vscode.window.showInformationMessage('Piwi: the cursor is in no test.');
      return;
    }
    if (await saveSpec(target.uri)) await runTests(args);
  };

  /** The execution a trace or a screenshot command names: its arguments, or a failure of the failures view. */
  const evidenceParams = (target: TraceParams | FailureNode): TraceParams => {
    const failure = failureOf(target);
    return failure ? { uri: failure.uri, executionId: failure.executionId } : (target as TraceParams);
  };

  /** Pass a failure of the failures view to the desktop app. */
  const desktopJobOf = async (target: FailureNode, kind: 'reproduce' | 'bisect' | 'flake-lab') => {
    const failure = failureOf(target);
    const inside = (root: string) => !!failure && failure.uri.startsWith(`${vscode.Uri.file(root).toString()}/`);
    const root =
      status?.contexts.find((c) => c.root === failure?.root) ??
      status?.contexts.filter((c) => inside(c.root)).sort((a, b) => b.root.length - a.root.length)[0] ??
      status?.contexts.find((c) => c.connected);
    if (!failure || !root) return;
    await vscode.commands.executeCommand('piwi.desktopJob', {
      root: root.root,
      executionId: failure.executionId,
      ...(kind === 'flake-lab' && failure.testCaseId !== undefined ? { testCaseId: failure.testCaseId } : {}),
      kind,
    } satisfies DesktopJobParams);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('piwi.connect', async () => {
      if (await connect(context, lc)) await updateStatus();
    }),
    vscode.commands.registerCommand('piwi.disconnect', async () => {
      if (await disconnect(context, lc)) await updateStatus();
    }),
    vscode.commands.registerCommand('piwi.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', '@ext:piwitests.piwi'),
    ),
    vscode.commands.registerCommand('piwi.openLog', () => lc.outputChannel.show()),
    // The Failures view of the Piwi panel, as JetBrains' Open the failures opens its tool window's.
    vscode.commands.registerCommand('piwi.openFailures', () => vscode.commands.executeCommand('piwi.failures.focus')),
    vscode.commands.registerCommand('piwi.getStarted', () =>
      vscode.commands.executeCommand('workbench.action.openWalkthrough', WALKTHROUGH, false),
    ),
    vscode.commands.registerCommand('piwi.openDocumentation', () =>
      vscode.env.openExternal(vscode.Uri.parse(DOCS_URL)),
    ),
    vscode.commands.registerCommand('piwi.refresh', async () => {
      try {
        await lc.sendRequest(REFRESH_REQUEST);
      } catch {
        const answer = await vscode.window.showWarningMessage(SERVICE_NOT_ANSWERING, RESTART_SERVICE);
        if (answer) await vscode.commands.executeCommand('piwi.restartService');
        return;
      }
      await updateStatus();
    }),
    // The run's flaky tests, from the status item's tooltip: the failures view with the config's flaky group open.
    vscode.commands.registerCommand('piwi.showFlakyTests', async (root?: string) => {
      if (!(await failuresView.revealFlaky(typeof root === 'string' ? root : undefined)))
        vscode.window.setStatusBarMessage('Piwi: no flaky test in the run', 4000);
    }),
    // A service the client gave up restarting, or one that does not answer, is stopped and started again.
    vscode.commands.registerCommand('piwi.restartService', async () => {
      restarting = restarting
        .then(async () => {
          lc.outputChannel.info('Starting the editor service again.');
          await lc.stop().catch(() => undefined);
          await lc.start();
          await updateStatus();
        })
        .catch((e: unknown) => {
          lc.outputChannel.error(`The editor service did not start again: ${(e as Error).message}`);
          void vscode.window
            .showErrorMessage(
              'Piwi: the editor service did not start again. The log says why; reloading the window starts it anew.',
              'Open the log',
            )
            .then((a) => a && lc.outputChannel.show());
        });
      await restarting;
    }),
    // The status bar item's click: the status menu, the item's own action first, so Enter does what it calls for.
    vscode.commands.registerCommand('piwi.statusMenu', async () => {
      const recording = contextKey('piwi.recording')
        ? contextKey('piwi.recordingPaused')
          ? 'paused'
          : 'recording'
        : null;
      const entries = statusMenu({
        action: menuAction,
        recording,
        run: {
          active: !!contextKey('piwi.runActive'),
          stopped: !!contextKey('piwi.runStopped'),
          failed: !!contextKey('piwi.runFailed'),
          pausable: !!contextKey('piwi.runPausable'),
          stoppable: !!contextKey('piwi.runStoppable'),
          page: !!contextKey('piwi.runPage'),
          watchable: !!contextKey('piwi.runWatchable'),
          endable: !!contextKey('piwi.runCanEnd'),
          shared: !!contextKey('piwi.runSharedLive') || !!contextKey('piwi.windowSharedLive'),
          shareable: !!contextKey('piwi.runLiveOffered'),
          code: STOP_ACTIONS.some((a) => !!contextKey(a.key)),
        },
        failing: contextKey('piwi.failuresView') === 'failures',
        flakyRoot: menuFlakyRoot,
        connected: !menuDown && !!contextKey('piwi.active'),
        latestRun: !!statusUrl,
        spec: SPEC_FILE.test(vscode.window.activeTextEditor?.document.uri.path ?? ''),
      });
      type Item = vscode.QuickPickItem & { command?: string; args?: unknown[] };
      const items: Item[] = entries.map((e) =>
        'separator' in e
          ? { label: e.separator, kind: vscode.QuickPickItemKind.Separator }
          : { label: e.label, command: e.command, args: e.args },
      );
      const pick = vscode.window.createQuickPick<Item>();
      pick.title = 'Piwi';
      pick.items = items;
      const chosen = await new Promise<Item | undefined>((resolve) => {
        pick.onDidAccept(() => resolve(pick.selectedItems[0]));
        pick.onDidHide(() => resolve(undefined));
        pick.show();
      });
      pick.dispose();
      if (chosen?.command) await vscode.commands.executeCommand(chosen.command, ...(chosen.args ?? []));
    }),
    // The latest run and its failures alone, none of the indexes.
    vscode.commands.registerCommand('piwi.refreshRun', async () => {
      if (refreshing || !connectedOrSay()) return;
      refreshing = true;
      render();
      const answer = await lc.sendRequest<RunStatusResult>(REFRESH_RUN_REQUEST).catch(() => null);
      refreshing = false;
      await updateStatus(answer ?? undefined);
    }),
    vscode.commands.registerCommand('piwi.runTests', async (args: RunTestsArgs) => {
      await runTests(args);
    }),
    // Debug with Piwi: the run the service built for it (`WorkspaceFailure.debug`), once every file is saved.
    vscode.commands.registerCommand('piwi.debugFailure', async (target: FailureNode) => {
      const debug = failureOf(target)?.debug;
      if (!debug) {
        void vscode.window.showInformationMessage('Piwi: this failure has no test to debug.');
        return;
      }
      // Every file as saved, a page object's stop included; the service says why it refuses.
      if (await vscode.workspace.saveAll(false)) await runTests(debug, true);
    }),
    // Verify ×3 with Piwi: the failure's test by its location, three times (`WorkspaceFailure.verify`), every file saved.
    vscode.commands.registerCommand('piwi.verifyFailure', async (target: FailureNode) => {
      const verify = failureOf(target)?.verify;
      if (!verify) {
        void vscode.window.showInformationMessage('Piwi: this failure has no test to verify.');
        return;
      }
      if (await vscode.workspace.saveAll(false)) await runTests(verify);
    }),
    // Go to the test: the failure's `test(…)` line in its spec (`WorkspaceFailure.test`).
    vscode.commands.registerCommand('piwi.goToFailureTest', async (target: FailureNode) => {
      const test = failureOf(target)?.test;
      if (!test) {
        void vscode.window.showInformationMessage('Piwi: this failure has no test to go to.');
        return;
      }
      const at = new vscode.Position(test.line, 0);
      await vscode.window.showTextDocument(vscode.Uri.parse(test.uri), { selection: new vscode.Range(at, at) });
    }),
    // From the failures view, a failure; from elsewhere, the tests to run.
    vscode.commands.registerCommand('piwi.runTest', async (target: FailureNode | RunTestsArgs) => {
      const failure = failureOf(target);
      const args = failure ? failureRunArgs(failure) : null;
      if (args) await runTests(args);
      else if ((target as RunTestsArgs)?.testIds) await runTests(target as RunTestsArgs);
    }),
    // From a Playwright config's node of the failures view, that config's; from elsewhere, every config's.
    vscode.commands.registerCommand('piwi.rerunFailing', async (node?: FailureNode) => {
      const runs = failingRuns(await failuresView.read(), node?.root);
      if (!runs.length) {
        void vscode.window.showInformationMessage('Piwi: no failing test to re-run.');
        return;
      }
      if (runs.length === 1) {
        await runTests(runs[0]!);
        return;
      }
      // One run after another: runs in one folder share its output folder and its web server. Canceling the progress
      // starts no more of them.
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Piwi', cancellable: true },
        async (progress, token) => {
          const canceled = new Promise<void>((resolve) => token.onCancellationRequested(() => resolve()));
          for (const [index, args] of runs.entries()) {
            if (token.isCancellationRequested) return;
            const command = await runTests(args).catch(() => null);
            if (!command?.ref || index === runs.length - 1) continue;
            progress.report({ message: `run ${index + 1} of ${runs.length} running` });
            await Promise.race([untilRunEnds(command.ref), canceled]);
          }
        },
      );
    }),
    vscode.commands.registerCommand('piwi.groupFailuresBy', () => failuresView.pickGrouping()),
    // From a Playwright config's node or a run's node of the failures view, that config's baseline.
    vscode.commands.registerCommand('piwi.compareWith', async (node?: FailureNode) => {
      if (!connectedOrSay()) return;
      const contexts = runs?.contexts ?? [];
      const file = vscode.window.activeTextEditor?.document.uri.fsPath;
      // The context of the active file: the deepest config folder holding it.
      const inFile = file
        ? contexts.filter((c) => isUnder(c.root, file)).sort((a, b) => b.root.length - a.root.length)
        : [];
      const labelOf = (root: string) => status?.contexts.find((c) => c.root === root)?.label ?? root;
      const target =
        (node?.root ? contexts.find((c) => c.root === node.root) : undefined) ??
        inFile[0] ??
        (contexts.length > 1
          ? await vscode.window
              .showQuickPick(
                contexts.map((c) => ({ label: labelOf(c.root), description: c.root, c })),
                { placeHolder: 'Compare which Playwright config?' },
              )
              .then((p) => p?.c)
          : contexts[0]);
      if (!target) {
        if (!contexts.length) {
          void vscode.window
            .showInformationMessage(NOT_CONNECTED, 'Connect')
            .then((answer) => answer && vscode.commands.executeCommand('piwi.connect'));
        }
        return;
      }
      const picked = await vscode.window.showQuickPick(baselinePicks(target), {
        placeHolder: `Compare with… (now: ${target.baseline?.label || 'the latest run'})`,
        matchOnDetail: true,
      });
      if (!picked) return;
      let choice: BaselineChoice;
      if (picked.choice === 'run-by-id') {
        const runIdOf = async (text: string) =>
          (await lc.sendRequest<RunIdResult>(RUN_ID_REQUEST, { text } satisfies RunIdParams).catch(() => null))
            ?.runId ?? null;
        const typed = await vscode.window.showInputBox({
          prompt: 'The id of the run to compare with (its page in the dashboard shows it)',
          placeHolder: '118',
          validateInput: async (text) => ((await runIdOf(text)) ? null : 'A run id: a positive number, such as 118'),
        });
        const runId = typed === undefined ? null : await runIdOf(typed);
        if (!runId) return;
        choice = { kind: 'run', runId };
      } else {
        choice = picked.choice;
      }
      const kept = context.workspaceState.get<Record<string, BaselineChoice>>(BASELINES);
      const baselines = withBaseline(kept, target.root, choice);
      await context.workspaceState.update(BASELINES, baselines);
      if (handed) handed = { ...handed, baselines };
      await lc.sendNotification(SET_BASELINE_NOTIFICATION, { root: target.root, choice } satisfies SetBaselineParams);
    }),
    // From the environment item, its config; else the active file's, else the one picked among those with a project
    // or an environment chosen, which can always be set to None, whatever the connection.
    vscode.commands.registerCommand('piwi.chooseEnvironment', async (root?: string) => {
      const contexts = (status?.contexts ?? []).filter((c) => c.projectId !== null || c.environment?.id != null);
      if (menuDown || !contexts.length) {
        connectedOrSay();
        return;
      }
      const file = activeFile();
      const inFile = file
        ? contexts.filter((c) => isUnder(c.root, file)).sort((a, b) => b.root.length - a.root.length)
        : [];
      const target =
        (typeof root === 'string' ? contexts.find((c) => c.root === root) : undefined) ??
        inFile[0] ??
        (contexts.length > 1
          ? await vscode.window
              .showQuickPick(
                contexts.map((c) => ({ label: c.label ?? c.root, description: c.projectName ?? '', c })),
                { placeHolder: 'Choose the environment of which Playwright config?' },
              )
              .then((p) => p?.c)
          : contexts[0]);
      if (!target) return;
      const choices = await lc
        .sendRequest<EnvironmentsResult | null>(ENVIRONMENTS_REQUEST, {
          root: target.root,
        } satisfies EnvironmentsParams)
        .catch(() => null);
      if (!choices) return;
      const picked = await vscode.window.showQuickPick(
        choices.items.map((item) => ({
          label: `${item.protected ? '$(lock) ' : ''}${item.label}`,
          description: item.picked ? `${item.description} · current` : item.description,
          detail: item.detail ?? undefined,
          id: item.id,
        })),
        { placeHolder: choices.title, matchOnDescription: true, matchOnDetail: true },
      );
      if (!picked) return;
      // The service answers the choice the config holds, with the instance and the project it belongs to.
      const answer = await lc
        .sendRequest<SetEnvironmentResult | null>(SET_ENVIRONMENT_REQUEST, {
          root: target.root,
          environmentId: picked.id,
        } satisfies SetEnvironmentParams)
        .catch(() => null);
      if (!answer) return;
      const kept = context.workspaceState.get<Record<string, KeptEnvironment>>(ENVIRONMENTS);
      const environments = withEnvironment(kept, target.root, answer.kept);
      await context.workspaceState.update(ENVIRONMENTS, environments);
      if (handed) handed = { ...handed, environments };
    }),
    vscode.commands.registerCommand('piwi.toggleFollowEditor', () => failuresView.toggleFollow()),
    vscode.commands.registerCommand('piwi.toggleCoverage', async () => {
      await vscode.workspace
        .getConfiguration('piwi')
        .update('coverageMarks', !coverageShown(), vscode.ConfigurationTarget.Global);
    }),
    vscode.commands.registerCommand('piwi.stopFollowingEditor', () => failuresView.toggleFollow()),
    // From the failures view, a failure; from a quick fix, the failure it names.
    vscode.commands.registerCommand('piwi.copyAgentContext', async (target: FailureNode | AgentContextParams) => {
      const failure = failureOf(target);
      const params: AgentContextParams | null = failure
        ? { uri: failure.uri, executionId: failure.executionId }
        : typeof (target as AgentContextParams)?.executionId === 'number'
          ? (target as AgentContextParams)
          : null;
      if (!params) return;
      const answer = await lc.sendRequest<AgentContextResult | null>(AGENT_CONTEXT_REQUEST, params).catch(() => null);
      if (!answer) {
        void vscode.window.showWarningMessage('Piwi: this failure is no longer in the latest run.');
        return;
      }
      await vscode.commands.executeCommand('piwi.copyText', answer.text);
    }),
    vscode.commands.registerCommand('piwi.reproduceInDesktop', (target: FailureNode) =>
      desktopJobOf(target, 'reproduce'),
    ),
    vscode.commands.registerCommand('piwi.bisectInDesktop', (target: FailureNode) => desktopJobOf(target, 'bisect')),
    vscode.commands.registerCommand('piwi.flakeLabInDesktop', (target: FailureNode) =>
      desktopJobOf(target, 'flake-lab'),
    ),
    // File an issue: the failure's cluster in the dashboard, or which ticket is linked already.
    vscode.commands.registerCommand('piwi.fileIssue', async (target: FailureNode) => {
      const failure = failureOf(target);
      if (!failure || !connectedOrSay()) return;
      const params: FileIssueParams = { uri: failure.uri, executionId: failure.executionId };
      const result = await lc.sendRequest<FileIssueResult>(FILE_ISSUE_REQUEST, params).catch(() => null);
      if (result?.url) {
        await vscode.env.openExternal(vscode.Uri.parse(result.url));
        return;
      }
      const open = 'Open the issue';
      const picked = await vscode.window.showInformationMessage(
        result?.message ?? 'Piwi: the editor service did not answer.',
        ...(result?.issueUrl ? [open] : []),
      );
      if (picked === open && result?.issueUrl) await vscode.env.openExternal(vscode.Uri.parse(result.issueUrl));
    }),
    // A flaky test's Flakiness tab and the Flake Lab commands it can run, as the service lists them.
    vscode.commands.registerCommand('piwi.lookIntoFlake', async (node?: FailureNode) => {
      const actions = node?.actions ?? [];
      if (!node || !actions.length) return;
      const pick = await vscode.window.showQuickPick(
        actions.map((action) => ({ label: action.title, action })),
        { title: `Look into ${node.label}`, placeHolder: node.description },
      );
      if (pick) await vscode.commands.executeCommand(pick.action.command, ...(pick.action.arguments ?? []));
    }),
    vscode.commands.registerCommand('piwi.runTestsForFile', async (target?: vscode.Uri) => {
      const uri = target?.toString() ?? activeUri();
      if (!uri || !connectedOrSay()) return;
      const found = await lc.sendRequest<TestsForFile>(TESTS_FOR_FILE_REQUEST, { uri });
      if (!found.tests.length) {
        void vscode.window.showInformationMessage('Piwi: no test reaches this file yet.');
        return;
      }
      await runTests({ uri, testIds: found.tests.map((t) => t.id) });
    }),
    vscode.commands.registerCommand('piwi.runTestAtCursor', (at?: unknown) => runTestAt(at)),
    vscode.commands.registerCommand('piwi.debugTestAtCursor', (at?: unknown) => runTestAt(at, undefined, true)),
    vscode.commands.registerCommand('piwi.verifyTestAtCursor', (at?: unknown) => runTestAt(at, VERIFY_REPEAT)),
    // A test's actions from its gutter (the Testing view's, or the line number's with the view off), in the service's
    // order: Run and Verify ×3 as the commands at the cursor run them, at the test's line; every other its command.
    vscode.commands.registerCommand('piwi.testActions', async (arg?: unknown) => {
      // A menu's item is the test the command acts on; the palette's, the cursor's.
      const editor = vscode.window.activeTextEditor;
      const at =
        arg === undefined
          ? editor && { uri: editor.document.uri.toString(), line: editor.selection.active.line }
          : testActionsAt(arg);
      if (!at) {
        void vscode.window.showInformationMessage('Piwi: choose a test to act on.');
        return;
      }
      const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(at.uri)).then(
        (d) => d,
        () => null,
      );
      const summary = document ? await summaryOf(document) : null;
      const line = summary ? testLineAt(summary, at.line) : null;
      if (!line?.actions) {
        void vscode.window.showInformationMessage('Piwi: no test Piwi knows is on this line.');
        return;
      }
      type Item = vscode.QuickPickItem & { action?: TestAction };
      const items: Item[] = testActionPicks(line.actions).map((p) =>
        'separator' in p
          ? { label: p.separator, kind: vscode.QuickPickItemKind.Separator }
          : { label: p.action.title, action: p.action },
      );
      const picked = await vscode.window.showQuickPick(items, { title: 'Piwi', placeHolder: line.title });
      const action = picked?.action;
      if (!action) return;
      const here = { uri: at.uri, line: line.line };
      if (action.kind === 'run') await vscode.commands.executeCommand('piwi.runTestAtCursor', here);
      else if (action.kind === 'verify') await vscode.commands.executeCommand('piwi.verifyTestAtCursor', here);
      else if (action.kind === 'debug') {
        // Debug with Piwi reads every file as saved, a page object's stop included; the service says why it refuses.
        if (await vscode.workspace.saveAll(false)) await runTests(action.command.arguments[0] as RunTestsArgs, true);
      } else await vscode.commands.executeCommand(action.command.command, ...action.command.arguments);
    }),
    vscode.commands.registerCommand('piwi.runSpec', (target?: vscode.Uri) => runSpec(target)),
    vscode.commands.registerCommand('piwi.openInDashboard', async (target?: string | FailureNode) => {
      const url = typeof target === 'string' ? target : target?.url;
      if (typeof url === 'string' && url) {
        await vscode.env.openExternal(vscode.Uri.parse(url));
        return;
      }
      if (!connectedOrSay()) return;
      const uri = activeUri();
      const found = uri ? await lc.sendRequest<TestsForFile>(TESTS_FOR_FILE_REQUEST, { uri }) : null;
      if (!found?.tests.length) {
        if (statusUrl) await vscode.env.openExternal(vscode.Uri.parse(statusUrl));
        return;
      }
      const picked =
        found.tests.length === 1
          ? found.tests[0]
          : await vscode.window
              .showQuickPick(
                found.tests.map((t) => ({ label: t.title, description: t.file, detail: t.status ?? undefined, t })),
                { placeHolder: 'Open which test in the dashboard?' },
              )
              .then((p) => p?.t);
      if (picked) await vscode.env.openExternal(vscode.Uri.parse(picked.url));
    }),
    vscode.commands.registerCommand('piwi.runCommand', async (args: RunCommandArgs) => {
      // A command the service follows runs as a test run of its own, listed, paused and stopped as the others.
      const followed = args.follow
        ? await lc.sendRequest<RunCommand | null>(FOLLOW_COMMAND_REQUEST, args).catch(() => null)
        : null;
      if (followed) await startRun(followed, []);
      else runInTerminal(args.cwd, args.command, args.env);
    }),
    vscode.commands.registerCommand('piwi.copyText', async (text: string) => {
      await vscode.env.clipboard.writeText(text);
      void vscode.window.showInformationMessage('Piwi: copied. Paste it to your agent.');
    }),
    vscode.commands.registerCommand('piwi.runSelection', async () => {
      if (!connectedOrSay()) return;
      const uri = activeUri() ?? vscode.workspace.workspaceFolders?.[0]?.uri.toString() ?? '';
      const { items } = await lc.sendRequest<SelectionsResult>(SELECTIONS_REQUEST, { uri });
      if (!items.length) {
        void vscode.window.showInformationMessage('Piwi: this project has no selection yet.');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        items.map((i) => ({
          label: i.name,
          description: `${i.count} ${i.count === 1 ? 'test' : 'tests'}`,
          detail: i.includesFile ? 'Includes a test of this file' : undefined,
          key: i.key,
        })),
        { placeHolder: 'Run which selection?' },
      );
      if (!picked) return;
      const breakpoints = breakpointsModeNow() === 'always' ? enabledBreakpoints() : [];
      const command = await lc.sendRequest<RunCommand | null>(
        RUN_SELECTION_REQUEST,
        withRunStart(
          { uri, key: picked.key, ...(breakpoints.length ? { breakpoints: placesOf(breakpoints) } : {}) },
          runChoices(),
        ),
      );
      if (command) await startRun(command, breakpoints);
    }),
    // Run headed, and Hold failures from each run's start, for every run of the window (`saveRunOption`); Run options…
    // offers both.
    vscode.commands.registerCommand('piwi.runOptions', async () => {
      const picked = await vscode.window.showQuickPick(runOptionPicks(runChoices()), {
        placeHolder: 'How every test run of this window starts',
      });
      if (!picked) return;
      await vscode.commands.executeCommand(
        picked.option === 'headed' ? 'piwi.toggleRunHeaded' : 'piwi.setRunHoldFailures',
      );
    }),
    vscode.commands.registerCommand('piwi.toggleRunHeaded', async () => {
      const headed = !runChoices().headed;
      await saveRunOption('runHeaded', headed);
      vscode.window.setStatusBarMessage(`Piwi: the runs start ${headed ? 'headed' : 'headless'}`, 4000);
    }),
    vscode.commands.registerCommand('piwi.setRunHoldFailures', async () => {
      const current = runChoices().holdFailures;
      const hold = await vscode.window.showQuickPick(
        HOLD_FAILURES_CHOICES.map((c) => ({
          label: c.label,
          description: c.choice === current ? 'current' : undefined,
          detail: c.detail,
          choice: c.choice,
        })),
        { placeHolder: "Hold failures from each run's start" },
      );
      if (hold) await saveRunOption('runHoldFailures', hold.choice);
    }),
    vscode.commands.registerCommand('piwi.openLiveRun', async () => {
      if (liveUrl) await vscode.env.openExternal(vscode.Uri.parse(liveUrl));
    }),
    vscode.commands.registerCommand('piwi.openRun', async () => {
      if (!connectedOrSay()) return;
      if (statusUrl) await vscode.env.openExternal(vscode.Uri.parse(statusUrl));
    }),
    vscode.commands.registerCommand('piwi.openTrace', async (target: TraceParams | FailureNode) => {
      const params = evidenceParams(target);
      const trace = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Piwi: downloading the trace…' },
        () => lc.sendRequest<TraceResult | null>(TRACE_REQUEST, params),
      );
      if (!trace) {
        void vscode.window.showWarningMessage('Piwi: this failure has no trace to open.');
        return;
      }
      runInTerminal(trace.cwd, trace.command);
    }),
    vscode.commands.registerCommand('piwi.openScreenshot', async (target: ScreenshotParams | FailureNode) => {
      const params = evidenceParams(target);
      const shot = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Piwi: downloading the screenshot…' },
        () => lc.sendRequest<ScreenshotResult | null>(SCREENSHOT_REQUEST, params),
      );
      if (!shot) {
        void vscode.window.showWarningMessage('Piwi: this failure has no screenshot to open.');
        return;
      }
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(shot.path), {
        preview: true,
        viewColumn: vscode.ViewColumn.Beside,
      });
    }),
    // The format the configuration is copied in: chosen, or named by the command's argument.
    vscode.commands.registerCommand('piwi.copyMcpConfiguration', async (asked?: unknown) => {
      // Refused only while the service is down: it lists a context's servers whether the instance answers or not.
      if (menuDown) {
        void vscode.window
          .showWarningMessage(SERVICE_NOT_ANSWERING, RESTART_SERVICE)
          .then((answer) => answer && vscode.commands.executeCommand('piwi.restartService'));
        return;
      }
      const servers = await lc.sendRequest<McpServersResult>(MCP_REQUEST);
      if (!servers.servers.length) {
        void vscode.window
          .showWarningMessage(NOT_CONNECTED, 'Connect')
          .then((answer) => answer && vscode.commands.executeCommand('piwi.connect'));
        return;
      }
      const format: RunsMcpFormat | undefined = MCP_FORMATS.some((f) => f.format === asked)
        ? (asked as RunsMcpFormat)
        : (
            await vscode.window.showQuickPick(
              MCP_FORMATS.map((f) => ({ label: f.label, detail: f.detail, format: f.format })),
              { title: 'Piwi: copy the MCP server configuration for' },
            )
          )?.format;
      if (!format) return;
      await vscode.env.clipboard.writeText(mcpConfiguration(servers.servers, format));
      void vscode.window.showInformationMessage(
        `Piwi: the MCP configuration is on the clipboard. ${mcpAuthorizationNote(servers.servers)}`.trimEnd(),
      );
    }),
    vscode.languages.registerCodeLensProvider(
      { scheme: 'file', pattern: DOCUMENT_PATTERN },
      {
        onDidChangeCodeLenses: lensesChanged.event,
        async provideCodeLenses(document) {
          const summary = await summaryOf(document);
          if (!summary) return [];
          const stopped = new Set(runControl.executionPoints(document.uri.toString()));
          return lensLines(summary, document.lineCount, stopped).map((line) => {
            const range = new vscode.Range(line.line, 0, line.line, 0);
            // The command's title says what a click does, as the lens's tooltip.
            return new vscode.CodeLens(range, {
              title: line.title,
              command: line.command?.command ?? '',
              arguments: line.command?.arguments ?? [],
              ...(line.command?.title ? { tooltip: line.command.title } : {}),
            });
          });
        },
      },
    ),
    // The settings and the key the connection reads; a burst of changes, such as Connect's, is handed once. The
    // editor's proxy settings start the service again.
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('piwi.serverUrl') ||
        e.affectsConfiguration('piwi.project') ||
        e.affectsConfiguration('piwi.failureSeverity') ||
        e.affectsConfiguration('piwi.codeLens') ||
        e.affectsConfiguration('piwi.locatorWarnings') ||
        e.affectsConfiguration('piwi.statusBarAlert') ||
        e.affectsConfiguration('piwi.mcpAuthorization') ||
        e.affectsConfiguration('piwi.runningLines')
      )
        credentialsChanged();
      if (PROXY_SETTINGS.some((setting) => e.affectsConfiguration(setting))) proxyChanged();
      if (e.affectsConfiguration('piwi.testExplorer')) showTestExplorer();
      if (e.affectsConfiguration('piwi.failingTestTint') || e.affectsConfiguration('piwi.gutterIcons'))
        decorateVisible();
      if (e.affectsConfiguration('piwi.coverageMarks')) {
        for (const editor of vscode.window.visibleTextEditors) drawCoverage(editor.document);
      }
      if (e.affectsConfiguration('piwi.runHeaded') || e.affectsConfiguration('piwi.runHoldFailures')) render();
    }),
    context.secrets.onDidChange((e) => {
      if (e.key.startsWith(API_KEY_SECRET_PREFIX)) credentialsChanged();
    }),
  );

  const lm = (vscode as unknown as { lm?: Partial<McpApi> }).lm;
  const McpHttpServerDefinition = (vscode as unknown as { McpHttpServerDefinition?: McpHttpServerDefinitionClass })
    .McpHttpServerDefinition;
  /**
   * The runs this window starts, served to the agents of this machine (`piwi/agents`), unless `piwi.serveRunsToAgents`
   * is off: asked as the service starts, again after each of its restarts and as the setting changes. The port it
   * listens at is kept for the next start.
   */
  let agents: AgentsResult | null = null;
  const runsMcpChanged = new vscode.EventEmitter<void>();
  context.subscriptions.push(runsMcpChanged);
  /**
   * What the service says of the server, asked or not (`piwi/agentsChanged`): kept, its port and its token for the
   * next start (a new token when the kept port was taken, or reset), and the provider's entry follows.
   */
  const agentsHeard = async (answer: AgentsResult | null) => {
    const before = JSON.stringify(agents);
    agents = answer?.url ? answer : null;
    if (agents?.url) await context.workspaceState.update(AGENTS_PORT, Number(new URL(agents.url).port));
    if (agents?.token && agents.token !== agentsToken) {
      agentsToken = agents.token;
      await context.secrets.store(agentsKey, agents.token);
    }
    if (JSON.stringify(agents) !== before) runsMcpChanged.fire();
    // The desktop app's server is listed without its run tools while this window lists its own runs' server.
    if (!!agents?.url !== (before !== 'null')) mcpChanged.fire();
  };
  const agentsChanged = async (newToken = false) => {
    const enabled = vscode.workspace.getConfiguration('piwi').get<boolean>('serveRunsToAgents') ?? true;
    const answer = await lc
      .sendRequest<AgentsResult>(AGENTS_REQUEST, { enabled, ...(newToken ? { newToken } : {}) } satisfies AgentsParams)
      .catch(() => null);
    await agentsHeard(answer);
    return answer;
  };
  context.subscriptions.push(
    lc.onDidChangeState((e) => {
      if (e.newState === State.Running) void agentsChanged();
      // A start that failed is down at once; a stop, once the client is still stopped: a restart, or the client's own
      // after a crash, starts it again within that time.
      if (downTimer) clearTimeout(downTimer);
      downTimer = null;
      const down = () => {
        serviceDown = true;
        render();
        void failuresView.read();
      };
      if (e.newState === State.StartFailed) down();
      else if (e.newState === State.Stopped) {
        downTimer = setTimeout(() => {
          downTimer = null;
          if (lc.state === State.Stopped) down();
        }, SERVICE_DOWN_MS);
      } else if (serviceDown) {
        serviceDown = false;
        render();
      }
      if (e.newState === State.Stopped && agents) {
        agents = null;
        runsMcpChanged.fire();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('piwi.serveRunsToAgents')) void agentsChanged();
    }),
    lc.onNotification(AGENTS_CHANGED_NOTIFICATION, (told: AgentsResult) => void agentsHeard(told)),
    // The format the configuration is copied in: chosen, or named by the command's argument.
    vscode.commands.registerCommand('piwi.copyRunsMcpConfiguration', async (asked?: unknown) => {
      if (!agents?.url || !agents.token) {
        void vscode.window.showWarningMessage(
          "Piwi: this window does not serve its runs to agents: turn on Piwi's Serve Runs To Agents setting.",
        );
        return;
      }
      const format: RunsMcpFormat | undefined = RUNS_MCP_FORMATS.some((f) => f.format === asked)
        ? (asked as RunsMcpFormat)
        : (
            await vscode.window.showQuickPick(
              RUNS_MCP_FORMATS.map((f) => ({ label: f.label, detail: f.detail, format: f.format })),
              { title: "Piwi: copy the runs' MCP server configuration for" },
            )
          )?.format;
      if (!format || !agents?.url || !agents.token) return;
      await vscode.env.clipboard.writeText(runsMcpConfiguration(agents.url, agents.token, format));
      void vscode.window.showInformationMessage(
        "Piwi: the runs' MCP configuration is on the clipboard. It holds this window's token: paste it in your agent's user settings, never in a file of the repository such as a project's .mcp.json. It serves while this window is open.",
      );
    }),
    // A token copied where it should not be: a new one, the one before refused from then on.
    vscode.commands.registerCommand('piwi.resetRunsMcpToken', async (confirmed?: unknown) => {
      const reset = 'Reset the token';
      if (
        confirmed !== true &&
        (await vscode.window.showWarningMessage(
          "Piwi: give the runs' MCP server a new token? Every agent you copied its configuration to is refused until you copy it again; the editor's own agent follows.",
          { modal: true },
          reset,
        )) !== reset
      ) {
        return;
      }
      const answer = await agentsChanged(true);
      // Served or not, the token kept for the next start is a new one.
      if (!answer?.token) {
        agentsToken = randomBytes(32).toString('base64url');
        await context.secrets.store(agentsKey, agentsToken);
      }
      void vscode.window.showInformationMessage(
        answer?.token
          ? "Piwi: the runs' MCP server has a new token. The editor's agent uses it already; copy the runs' MCP server configuration again for any other agent."
          : "Piwi: the runs' MCP server takes a new token from its next start.",
      );
    }),
  );

  if (lm?.registerMcpServerDefinitionProvider && McpHttpServerDefinition) {
    context.subscriptions.push(
      lm.registerMcpServerDefinitionProvider('piwi.runs', {
        onDidChangeMcpServerDefinitions: runsMcpChanged.event,
        async provideMcpServerDefinitions() {
          return agents?.url && agents.token
            ? [new McpHttpServerDefinition(RUNS_MCP_LABEL, vscode.Uri.parse(agents.url), runsMcpHeaders(agents.token))]
            : [];
        },
      }),
    );
    context.subscriptions.push(
      lm.registerMcpServerDefinitionProvider('piwi.mcp', {
        onDidChangeMcpServerDefinitions: mcpChanged.event,
        async provideMcpServerDefinitions() {
          const servers = await lc.sendRequest<McpServersResult>(MCP_REQUEST).catch(() => null);
          const ownRunsListed = !!(agents?.url && agents.token);
          return (servers?.servers ?? []).map(
            (s) => new McpHttpServerDefinition(s.label, vscode.Uri.parse(agentMcpUrl(s, ownRunsListed)), s.headers),
          );
        },
      }),
    );
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('piwi.pairPicker', async () => {
      await pickerView?.reveal();
      // Piwi Picker finds this window's listener on a pairing port, or another window's of this editor; never a
      // forwarded one.
      const port = sendListener?.port ?? heldPort;
      const found = !vscode.env.remoteName && port !== null && VSCODE_PAIRING_PORTS.includes(port);
      const copy = 'Copy the pairing address';
      void vscode.window
        .showInformationMessage(
          found
            ? "Piwi: in Piwi Picker's settings, under Editor, click Pair, then type here the code it shows."
            : "Piwi: Piwi Picker does not find this window on its own. Copy the pairing address, and paste it in Piwi Picker's settings under Editor, Pair with an address.",
          copy,
        )
        .then((choice) => {
          if (choice === copy) void vscode.commands.executeCommand('piwi.copyPickerAddress');
        });
    }),
    vscode.commands.registerCommand('piwi.copyPickerAddress', async () => {
      await vscode.env.clipboard.writeText(await pickerPairing());
      void vscode.window.showInformationMessage(
        "Piwi: the pairing address is on the clipboard. Paste it in Piwi Picker's settings, under Editor, Pair with an address.",
      );
    }),
    vscode.commands.registerCommand('piwi.allowPickerPairing', async (arg?: unknown) => {
      const id = requestIdOf(arg) ?? pickerRequests.waiting()[0]?.id;
      const code = (arg as { code?: unknown } | undefined)?.code;
      if (id) await allowPickerPairing(id, typeof code === 'string' ? code : undefined);
    }),
    vscode.commands.registerCommand('piwi.denyPickerPairing', (arg?: unknown) => {
      const id = requestIdOf(arg) ?? pickerRequests.waiting()[0]?.id;
      if (id) denyPickerPairing(id);
    }),
    vscode.commands.registerCommand('piwi.unpairPicker', async () => {
      const unpair = 'Unpair';
      const choice = await vscode.window.showWarningMessage(
        'Unpair Piwi Picker?',
        {
          modal: true,
          detail:
            'This editor takes a new token: Piwi Picker reaches it again only once you pair again, and so do the runs started before. The connections to the runs Piwi Picker holds already last until the editor service restarts.',
        },
        unpair,
      );
      if (choice !== unpair) return;
      sendStore.token = randomBytes(24).toString('base64url');
      await sendStore.saveToken(sendStore.token);
      pickerRequests.forgetTokens();
      sendStore.port = context.globalState.get<number>(SEND_PORT);
      await context.globalState.update(PICKER_PAIRED_KEY, undefined);
      await context.globalState.update(PICKER_HEARD_KEY, undefined);
      // A port of an earlier pairing that Piwi Picker does not look at is let go, for the first pairing port free.
      if (sendStore.port && !VSCODE_PAIRING_PORTS.includes(sendStore.port)) {
        sendStore.port = undefined;
        await context.globalState.update(SEND_PORT, undefined);
        const listening = sendListener;
        sendListener = null;
        await listening?.close();
        await savedPort.tryNow();
      }
      announceRunPairing();
      pickerView?.changed();
      void vscode.window.showInformationMessage('Piwi: Piwi Picker is unpaired from this editor.');
    }),
    { dispose: () => void sendListener?.close() },
  );

  context.subscriptions.push(
    // Another tool asks through the hub to stop a run started here: its task ends, as with Piwi: Stop.
    lc.onRequest(STOP_RUN_REQUEST, (params: StopRunParams) =>
      stopRunAnswer(typeof params?.ref === 'string' && terminateRun(params.ref)),
    ),
    lc.onNotification(RUN_STATUS_NOTIFICATION, (next: RunStatusResult) => void updateStatus(next)),
    // The Playwright configs the breakpoints are read under may change with the status.
    lc.onNotification(STATUS_NOTIFICATION, () => void updateStatus().then(() => runControl.breakpointsChanged())),
    // A failure moved with an edit, or its line changed since the run: the lenses, the decorations and the view again.
    lc.onNotification(FAILURES_NOTIFICATION, (failures: FailuresResult) => {
      filesChanged();
      failuresView.show(failures);
    }),
    // A file's coverage marks moved with an edit, or its coverage was read again: the marks, the lenses and the gutter.
    lc.onNotification(COVERAGE_NOTIFICATION, (result: CoverageResult) => {
      coverageArrived(result);
      filesChanged();
    }),
    // A run started here, or a CI run of the branch, ended and was read: what it changed, as
    // `piwi.runNotifications` and `piwi.runNotificationsScope` allow.
    lc.onNotification(RUN_ENDED_NOTIFICATION, async (ended: RunEnded) => {
      explorer?.runEnded(ended);
      const config = vscode.workspace.getConfiguration('piwi');
      const verdict = runVerdict(
        ended,
        config.get<RunNotifications>('runNotifications'),
        config.get<RunNotificationsScope>('runNotificationsScope'),
      );
      if (!verdict) return;
      const picked = await (verdict.severity === 'warning'
        ? vscode.window.showWarningMessage(verdict.text, ...verdict.actions)
        : vscode.window.showInformationMessage(verdict.text, ...verdict.actions));
      if (picked === VERDICT_ACTIONS.failures) await vscode.commands.executeCommand('piwi.failures.focus');
      else if (picked === VERDICT_ACTIONS.dashboard) await vscode.env.openExternal(vscode.Uri.parse(ended.url));
      else if (picked === VERDICT_ACTIONS.rerun) await vscode.commands.executeCommand('piwi.rerunFailing');
      else if (picked === VERDICT_ACTIONS.settings) {
        await vscode.commands.executeCommand('workbench.action.openSettings', 'piwi.runNotifications');
      } else if (picked === VERDICT_ACTIONS.onlyOnFailure) {
        const config = vscode.workspace.getConfiguration('piwi');
        await config.update(
          'runNotifications',
          'failures' satisfies RunNotifications,
          vscode.ConfigurationTarget.Global,
        );
        vscode.window.setStatusBarMessage(
          "Piwi: a run's notice now comes only when a test fails; a verification still says how it went",
          5000,
        );
      }
    }),
    // The line of the runs the item shows, drawn each second while a pausing test waits in a call.
    lc.onNotification(RUN_LINE_NOTIFICATION, (params: RunLineParams) => {
      runLine = params.line;
      if (runLine?.since && !ticking) ticking = setInterval(render, 1000);
      if (!runLine?.since && ticking) {
        clearInterval(ticking);
        ticking = null;
      }
      render();
    }),
    // A run started here: a worker started or ended a test, stopped or went on.
    lc.onNotification(RUN_SESSION_NOTIFICATION, (session: RunSession) => {
      runControl.heard(session);
      explorer?.sessionChanged(session);
    }),
    // A worker of a run began or ended a test: the Testing view shows its result from the run's own events.
    lc.onNotification(RUN_TEST_NOTIFICATION, (event: RunTestEvent) => explorer?.testEvent(event)),
    lc.onNotification(TEST_ITEMS_CHANGED_NOTIFICATION, (answer: TestItemsResult) => explorer?.itemsChanged(answer)),
    // A CI run of the branch moved: the CI Runs view and the CI positions.
    lc.onNotification(CI_SESSION_NOTIFICATION, (session: CiSession) => {
      ciRuns.heard(session);
      runControl.ciChanged(ciRuns.sessions());
    }),
    // The code made at a stop, from here or Piwi Picker: written above the stopped line.
    lc.onNotification(STOP_CODE_NOTIFICATION, (code: StopCode) => runControl.write(code)),
    // A service that stops closes its runs' connections: their sessions end with it.
    lc.onDidChangeState((e) => {
      if (e.newState === State.Stopped) {
        // A service started again sends its line once a run says one.
        runLine = null;
        if (ticking) clearInterval(ticking);
        ticking = null;
        render();
        runControl.clear();
        ciRuns.clear();
        runControl.ciChanged(ciRuns.sessions());
        explorer?.sessionsCleared();
      }
      // A service started again hears the editor's breakpoints, for a run a terminal starts.
      else if (e.newState === State.Running) runControl.breakpointsChanged();
    }),
    lc.onNotification(NOTICE_NOTIFICATION, async (notice: Notice) => {
      // A notice may quote what a tested page wrote (a debug run's suggested locator): it shows as text alone.
      const shown = noticeShown(notice, vscode.workspace.getConfiguration('piwi').get('hiddenMessages'));
      if (!shown) return;
      const picked = await (notice.severity === 'warning'
        ? vscode.window.showWarningMessage(shown.text, ...shown.actions)
        : vscode.window.showInformationMessage(shown.text, ...shown.actions));
      if (picked === DONT_SHOW_AGAIN && notice.key) hideMessage(notice.key);
    }),
  );
  context.subscriptions.push(...registerDesktopJobs(lc));
  recording = registerRecording(context, lc);
  context.subscriptions.push(
    recording,
    recording.onDidChangeStatus(() => render()),
  );
  await lc.start();
  announceRunPairing();
  showTestExplorer();
  await updateStatus();
  runControl.breakpointsChanged();
  const tick = setInterval(render, STATUS_TICK_MS);
  context.subscriptions.push({ dispose: () => clearInterval(tick) });
  return {
    pageCandidates: (params) => lc.sendRequest<PageCandidatesResult>(PAGE_CANDIDATES_REQUEST, params),
    failureChildren: async (node) => {
      if (!node) await failuresView.read();
      return failuresView.getChildren(node);
    },
    lastRun: () => lastRun,
    gutter: (uri) => gutter.get(uri) ?? [],
    fileSummary: async (uri) => (await summaries.get(uri)?.summary) ?? null,
    coverage: (uri) => {
      const result = coverage.get(uri);
      return result ? { result, shown: coverageShown() } : null;
    },
    testExplorer: () => explorer?.shown() ?? null,
    runSessions: () => runControl.sessions(),
    executionPoints: (uri) => runControl.executionPoints(uri),
    runningLines: (uri) => runControl.runningLines(uri),
    pausedPage: () => runControl.pausedPage(),
    workerView: () => runControl.workerView(),
    workerMessage: (message) => runControl.workerMessage(message),
    pageMessage: (message) => runControl.pageMessage(message),
    pickOnPage: (message) => runControl.pickOnPage(message),
    caretCount: () => runControl.caretCount(),
    agents: () => agents,
    openDebugLink: (query, ask) => debugFromLink(query, ask),
    statusItem: () => ({
      text: statusItem.text,
      tooltip: typeof statusItem.tooltip === 'string' ? statusItem.tooltip : (statusItem.tooltip?.value ?? ''),
    }),
    stopService: () => lc.stop(),
  };
}

/** The token the runs' MCP server takes from agents, kept in `SecretStorage` under `key`: a new one the first time. */
async function keptAgentsToken(context: vscode.ExtensionContext, key: string): Promise<string> {
  const kept = await context.secrets.get(key);
  if (kept && /^[A-Za-z0-9_-]{32,256}$/.test(kept)) return kept;
  const token = randomBytes(32).toString('base64url');
  await context.secrets.store(key, token);
  return token;
}

/**
 * Jobs passed to the desktop app: `piwi.desktopJob` (a quick fix on a failure from the team instance, or a flaky
 * test's lens) sends one, each update of it shows as a notification, and its share button records the verdict on the
 * instance.
 */
function registerDesktopJobs(lc: LanguageClient): vscode.Disposable[] {
  const show = (severity: 'information' | 'warning', text: string, ...actions: string[]) =>
    severity === 'warning'
      ? vscode.window.showWarningMessage(text, ...actions)
      : vscode.window.showInformationMessage(text, ...actions);
  return [
    vscode.commands.registerCommand('piwi.desktopJob', async (params: DesktopJobParams) => {
      const result = await lc.sendRequest<DesktopJobResult>(DESKTOP_JOB_REQUEST, params);
      void show(result.ok ? 'information' : 'warning', `Piwi: ${result.message}`);
    }),
    lc.onNotification(DESKTOP_JOB_NOTIFICATION, async (update: DesktopJobUpdate) => {
      const notice = desktopJobNotice(update);
      const picked = await show(notice.severity, notice.text, ...notice.actions);
      if (!picked) return;
      const shared = await lc.sendRequest<ShareDesktopJobResult>(SHARE_DESKTOP_JOB_REQUEST, { jobId: update.jobId });
      const open = 'Open in the dashboard';
      const next = await show(
        shared.ok ? 'information' : 'warning',
        `Piwi: ${shared.message}`,
        ...(shared.url ? [open] : []),
      );
      if (next === open && shared.url) await vscode.env.openExternal(vscode.Uri.parse(shared.url));
    }),
  ];
}

/**
 * Insert what Piwi Picker sent at the cursor of the active editor, or in a new editor when none is open. A recorded
 * flow is rendered for the cursor's place, and the import lines it needs that the file lacks go after the file's
 * imports, in the same edit.
 */
async function insertFromPicker(
  lc: LanguageClient,
  payload: EditorSendPayload,
  hideMessage: (key: NoticeKey) => void,
): Promise<SendResult> {
  let notice: string | null = null;
  if (payload.kind === 'locator' && payload.at) {
    const at = payload.at;
    const answer = await lc
      .sendRequest<ApplyPickResult>(APPLY_PICK_REQUEST, {
        file: at.file,
        line: at.line - 1,
        locator: payload.text,
      } satisfies ApplyPickParams)
      .catch(() => null);
    if (answer?.uri && answer.edit) {
      const uri = vscode.Uri.parse(answer.uri);
      const { start, end } = answer.edit.range;
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, new vscode.Range(start.line, start.character, end.line, end.character), answer.edit.newText);
      if (await vscode.workspace.applyEdit(edit)) {
        // The line the locator landed on, which edits made since the run may have moved from the run's.
        void vscode.window.showInformationMessage(pickNotice({ file: at.file, line: start.line + 1 }, 'replaced'));
        return { inserted: true, file: uri.scheme === 'file' ? uri.fsPath : null };
      }
    }
    notice = pickNotice(at, answer?.uri ? 'no-locator' : 'no-file');
  }
  const active = vscode.window.activeTextEditor;
  let text: string;
  let importEdit: FileEdit | null = null;
  if (payload.kind === 'locator') {
    text = payload.text;
  } else {
    const caret = active?.selection.active;
    const rendered = await lc.sendRequest<RenderStepsResult>(RENDER_STEPS_REQUEST, {
      uri: active?.document.uri.toString() ?? '',
      steps: payload.steps,
      line: caret?.line ?? null,
      character: caret?.character ?? null,
      imports: 'separate',
    } satisfies RenderStepsParams);
    if (!rendered.code) throw new Error(rendered.warnings.join('; ') || 'nothing to insert');
    text = rendered.code;
    importEdit = rendered.importEdit ?? null;
  }
  if (!active) {
    const content = `${importEdit?.newText ?? ''}${text}`;
    const document = await vscode.workspace.openTextDocument({ language: 'typescript', content });
    await vscode.window.showTextDocument(document);
    return { inserted: true, file: null };
  }
  const { selection } = active;
  // The code goes at the caret, indented by the service for its line; the import lines go where the service placed
  // them, in the text before the code goes in.
  const inserted = await active.edit((edit) => {
    if (importEdit) {
      const at = new vscode.Position(importEdit.range.start.line, importEdit.range.start.character);
      // Inside the selection the code replaces, the imports go at the start of its first line.
      const within = selection.start.isBefore(at) && at.isBefore(selection.end);
      edit.insert(within ? new vscode.Position(selection.start.line, 0) : at, importEdit.newText);
    }
    edit.replace(selection, text);
  });
  if (inserted && notice) void vscode.window.showInformationMessage(notice);
  else if (inserted) {
    // The plain confirmation of each pick, which the edit itself shows, may be hidden.
    const shown = noticeShown(
      {
        message:
          payload.kind === 'locator'
            ? 'inserted the locator from Piwi Picker.'
            : 'inserted the recorded steps from Piwi Picker.',
        key: 'picker-inserted',
      },
      vscode.workspace.getConfiguration('piwi').get('hiddenMessages'),
    );
    if (shown) {
      void vscode.window
        .showInformationMessage(shown.text, ...shown.actions)
        .then((picked) => picked === DONT_SHOW_AGAIN && hideMessage('picker-inserted'));
    }
  }
  return { inserted, file: active.document.uri.scheme === 'file' ? active.document.uri.fsPath : null };
}

/**
 * Once per machine, when the first-run queue gives it the window's turn: tell where Piwi's MCP server went, unless the
 * walkthrough said it, or offer its configuration where the editor has no provider API.
 */
async function offerMcp(context: vscode.ExtensionContext, servers: McpServersResult): Promise<void> {
  if (context.globalState.get(MCP_OFFERED) || !servers.servers.length) return;
  const hasApi = !!(vscode as unknown as { lm?: Partial<McpApi> }).lm?.registerMcpServerDefinitionProvider;
  // Where the editor lists the server itself, the walkthrough's MCP step said so already.
  if (hasApi && context.globalState.get(WALKTHROUGH_OPENED)) return void context.globalState.update(MCP_OFFERED, true);
  if (!(await takeFirstRunTurn())) return;
  await context.globalState.update(MCP_OFFERED, true);
  if (hasApi) {
    void vscode.window.showInformationMessage(
      `Piwi's MCP server is listed for the editor's agent: it can read your suite's failures, flaky tests and healings. ${
        servers.servers.some((s) => s.authorization === 'sign-in') ? MCP_SIGN_IN : ''
      }`.trimEnd(),
    );
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    "Add Piwi's MCP server to your agent? It can read your suite's failures, flaky tests and healings.",
    'Copy the configuration',
  );
  if (choice) await vscode.commands.executeCommand('piwi.copyMcpConfiguration');
}

/**
 * Piwi: Connect — the instance, a key for it (signed in with the browser, or pasted; kept in
 * the secret store under that instance), and the project. Returns whether it saved a connection.
 */
async function connect(context: vscode.ExtensionContext, lc: LanguageClient): Promise<boolean> {
  const settings = vscode.workspace.getConfiguration('piwi');
  await context.workspaceState.update(DESKTOP_OFFERED, true);
  // The desktop app running on this machine needs no address or sign-in: offer it first,
  // beside the instance the workspace names, so either is one pick away.
  const desktop = await lc
    .sendRequest<DesktopResult>(DESKTOP_REQUEST)
    .then((d) => (d.url ? d : null))
    .catch(() => null);
  if (desktop) {
    const status = await lc.sendRequest<StatusResult>(STATUS_REQUEST).catch(() => null);
    const choice = await vscode.window.showQuickPick(
      connectChoices(status, desktop, normalizeServerUrl(settings.get<string>('serverUrl')) ?? null),
      { title: 'Piwi: Connect', placeHolder: 'Read this workspace from', ignoreFocusOut: true },
    );
    if (!choice) return false;
    if (choice.target === 'desktop') return useDesktop(context, lc, desktop);
    if (choice.target === 'instance' && choice.serverUrl) return useInstance(context, lc, choice.serverUrl);
  }
  const input = await vscode.window.showInputBox({
    title: 'Piwi: Connect',
    prompt: "The Piwi instance's address",
    value: settings.get<string>('serverUrl') || 'http://localhost:3000',
    ignoreFocusOut: true,
    validateInput: (v) => (normalizeServerUrl(v) ? null : 'An http(s) URL, such as https://piwi.example.com'),
  });
  const base = normalizeServerUrl(input);
  if (!base) return false;
  if (desktop && base === desktop.url) return useDesktop(context, lc, desktop);
  let apiKey: string | null = null;
  let projects: ProjectItem[];
  try {
    const asks = await progress(`Piwi: reaching ${base}…`, () => needsKey(base));
    if (asks) {
      const how = await vscode.window.showQuickPick(
        [
          {
            label: '$(globe) Sign in with the browser',
            detail: 'Allow this editor on the instance; it creates an API key named after it.',
            how: 'browser' as const,
          },
          {
            label: '$(key) Paste an API key',
            detail: "From the dashboard's Settings → API keys.",
            how: 'paste' as const,
          },
        ],
        { title: 'Piwi: Connect', placeHolder: `${base} asks for an API key`, ignoreFocusOut: true },
      );
      if (!how) return false;
      apiKey = how.how === 'browser' ? await signIn(base) : await pasteKey();
      if (!apiKey) return false;
    }
    projects = await progress(`Piwi: listing the projects of ${base}…`, () => listProjects(base, apiKey));
  } catch (e) {
    void vscode.window.showErrorMessage(
      `Piwi: could not connect to ${base}: ${connectFailure(e, base, vscode.env.appName)}`,
    );
    return false;
  }
  let project = '';
  if (projects.length) {
    const picked = await vscode.window.showQuickPick(
      projects.map((p) => ({ label: p.name, description: `#${p.id}` })),
      { title: 'Piwi: Connect', placeHolder: 'The project this workspace reports to', ignoreFocusOut: true },
    );
    if (!picked) return false;
    project = picked.label;
  }
  await settings.update('serverUrl', base, vscode.ConfigurationTarget.Workspace);
  await settings.update('project', project || undefined, vscode.ConfigurationTarget.Workspace);
  if (apiKey) await context.secrets.store(apiKeySecret(base), apiKey);
  else await context.secrets.delete(apiKeySecret(base));
  await context.workspaceState.update(DESKTOP_CHOSEN, undefined);
  await applyCredentials(context, lc);
  const status = await lc.sendRequest<StatusResult>(STATUS_REQUEST).catch(() => null);
  // The environment and a workspace `.env` come before the settings.
  const first = status?.contexts.find(
    (c) => (c.source === 'environment' || c.source === 'dotenv') && c.serverUrl !== base,
  );
  if (first) {
    void vscode.window.showWarningMessage(
      `Piwi: saved, but ${sourceLabel(first.source)} names ${first.serverUrl}, which comes before the settings.`,
    );
  } else if (!project) {
    void vscode.window.showInformationMessage(
      `Piwi: ${base} has no project yet. Send a run with the Piwi reporter, then run Piwi: Connect again.`,
    );
  } else {
    void vscode.window.showInformationMessage(`Piwi: connected to ${project} on ${base}.`);
  }
  return true;
}

/**
 * Use the desktop app on this machine: it comes first while it runs, and the instance the
 * workspace names stays saved for when it does not. The project is the one linked there to
 * this folder, else the one picked.
 */
async function useDesktop(
  context: vscode.ExtensionContext,
  lc: LanguageClient,
  desktop: DesktopResult,
): Promise<boolean> {
  let project: string | undefined;
  if (!desktop.linked && desktop.projects.length) {
    const picked = await vscode.window.showQuickPick(
      desktop.projects.map((p) => ({ label: p.name, description: `#${p.id}` })),
      {
        title: 'Piwi: Connect',
        placeHolder: 'The project this workspace reports to (link this folder in the desktop app to skip this step)',
        ignoreFocusOut: true,
      },
    );
    if (!picked) return false;
    project = picked.label;
  }
  await context.workspaceState.update(DESKTOP_CHOSEN, true);
  await context.workspaceState.update(DESKTOP_PROJECT, project);
  await context.workspaceState.update(DESKTOP_OFFERED, true);
  await applyCredentials(context, lc);
  const name = desktop.linked?.name ?? project;
  void vscode.window.showInformationMessage(
    name
      ? `Piwi: connected to the desktop app, project ${name}${desktop.linked ? ' (linked to this folder)' : ''}.`
      : "Piwi: the desktop app has no project yet. Import or send a run to it, then link this folder on the project's page there.",
  );
  return true;
}

/** Read the instance the environment, the `.env` or the settings name again, rather than the desktop app. */
async function useInstance(context: vscode.ExtensionContext, lc: LanguageClient, serverUrl: string): Promise<boolean> {
  await context.workspaceState.update(DESKTOP_CHOSEN, undefined);
  await applyCredentials(context, lc);
  void vscode.window.showInformationMessage(`Piwi: connected to ${serverUrl}.`);
  return true;
}

let offeringDesktop = false;

/**
 * Once per workspace, when the first-run queue gives it the window's turn: when the desktop app runs while another
 * instance is in use, offer to read the workspace from the app. The other instance stays saved, one Piwi: Connect away.
 */
async function offerDesktop(context: vscode.ExtensionContext, lc: LanguageClient, status: StatusResult): Promise<void> {
  if (!status.desktopUrl || offeringDesktop || context.workspaceState.get<boolean>(DESKTOP_OFFERED)) return;
  const current = status.contexts.find((c) => c.connected) ?? status.contexts[0];
  if (!current?.serverUrl || current.source === 'desktop') return;
  if (offeringDesktop || !(await takeFirstRunTurn())) return;
  offeringDesktop = true;
  try {
    await context.workspaceState.update(DESKTOP_OFFERED, true);
    const choice = await vscode.window.showInformationMessage(
      `Piwi: the desktop app runs on this machine. Read this workspace from it rather than ${current.serverUrl}? ` +
        'Piwi: Connect switches back.',
      'Use the desktop app',
    );
    if (!choice) return;
    const desktop = await lc.sendRequest<DesktopResult>(DESKTOP_REQUEST).catch(() => null);
    if (desktop?.url) await useDesktop(context, lc, desktop);
  } finally {
    offeringDesktop = false;
  }
}

/**
 * Piwi: Disconnect — forget the workspace's instance and project, the key saved for that instance,
 * and the choice of the desktop app.
 */
async function disconnect(context: vscode.ExtensionContext, lc: LanguageClient): Promise<boolean> {
  const settings = vscode.workspace.getConfiguration('piwi');
  const serverUrl = normalizeServerUrl(settings.get<string>('serverUrl'));
  const question = disconnectQuestion(
    serverUrl,
    settings.get<string>('project') || null,
    !!context.workspaceState.get<boolean>(DESKTOP_CHOSEN),
  );
  if (!question) {
    void vscode.window.showInformationMessage('Piwi: nothing is saved in the settings.');
    return false;
  }
  const answer = await vscode.window.showWarningMessage(`Piwi: ${question}`, { modal: true }, 'Disconnect');
  if (answer !== 'Disconnect') return false;
  if (serverUrl) await context.secrets.delete(apiKeySecret(serverUrl));
  await settings.update('serverUrl', undefined, vscode.ConfigurationTarget.Workspace);
  await settings.update('project', undefined, vscode.ConfigurationTarget.Workspace);
  await context.workspaceState.update(DESKTOP_CHOSEN, undefined);
  await context.workspaceState.update(DESKTOP_PROJECT, undefined);
  await applyCredentials(context, lc);
  return true;
}

function progress<T>(title: string, task: () => Promise<T>): Promise<T> {
  return Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task));
}

async function pasteKey(): Promise<string | null> {
  const key = await vscode.window.showInputBox({
    title: 'Piwi: Connect',
    prompt: "An API key (pd_…), from the dashboard's Settings → API keys",
    password: true,
    ignoreFocusOut: true,
  });
  return key?.trim() || null;
}

/** The browser sign-in: the instance's page opens, the user allows this editor, and the key comes back. */
async function signIn(base: string): Promise<string | null> {
  let started;
  try {
    started = await progress('Piwi: starting the sign-in…', () =>
      startSignIn(base, { editor: vscode.env.appName, os: osName() }),
    );
  } catch (e) {
    if (!(e instanceof InstanceError && e.status === 404)) throw e;
    void vscode.window.showInformationMessage('Piwi: this instance predates the browser sign-in; paste an API key.');
    return pasteKey();
  }
  const page = vscode.Uri.parse(started.verificationUrl);
  await vscode.env.openExternal(page);
  const cancel = new AbortController();
  // While the browser decides, a picker holds the code and the link to copy; it closes with the sign-in, and closing it
  // first cancels the sign-in.
  const pick = vscode.window.createQuickPick<vscode.QuickPickItem & { act: () => Thenable<unknown> }>();
  pick.title = `Piwi: allow the request in your browser. It shows the code ${started.userCode}.`;
  pick.placeholder = 'Waiting for the browser. Escape cancels the sign-in.';
  pick.busy = true;
  pick.ignoreFocusOut = true;
  pick.items = [
    {
      label: '$(copy) Copy code',
      description: started.userCode,
      act: () => vscode.env.clipboard.writeText(started.userCode),
    },
    {
      label: '$(link) Copy link',
      description: started.verificationUrl,
      act: () => vscode.env.clipboard.writeText(started.verificationUrl),
    },
    { label: '$(link-external) Open browser again', act: () => vscode.env.openExternal(page) },
  ];
  pick.onDidAccept(() => {
    const chosen = pick.selectedItems[0];
    pick.selectedItems = [];
    if (chosen) void Promise.resolve(chosen.act()).catch(() => undefined);
  });
  let ended = false;
  pick.onDidHide(() => {
    if (!ended) cancel.abort();
  });
  pick.show();
  let result: Awaited<ReturnType<typeof waitForSignIn>> | null;
  try {
    result = await waitForSignIn(base, started, cancel.signal).catch((e: unknown) => {
      if (cancel.signal.aborted) return null;
      throw e;
    });
  } finally {
    ended = true;
    pick.dispose();
  }
  // A sign-in closed while its last answer was on the way takes no key.
  if (cancel.signal.aborted) return null;
  if (!result) return null;
  if (result.status === 'approved' && result.apiKey) return result.apiKey;
  void vscode.window.showInformationMessage(
    result.status === 'denied'
      ? 'Piwi: the request was denied in the browser.'
      : 'Piwi: the request expired. Run Piwi: Connect again.',
  );
  return null;
}

function osName(): string {
  return process.platform === 'darwin'
    ? 'macOS'
    : process.platform === 'win32'
      ? 'Windows'
      : process.platform === 'linux'
        ? 'Linux'
        : process.platform;
}

export async function deactivate(): Promise<void> {
  await sendListener?.close();
  sendListener = null;
  await recording?.stopAll();
  recording = null;
  await client?.stop();
  client = null;
}

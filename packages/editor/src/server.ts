/**
 * The Piwi language server. VS Code and the JetBrains IDEs both run it, so
 * both show the same answers:
 *
 * - in test files, a warning on each brittle locator the index knows at that
 *   line (a hint for one worth a look), with the stable alternative stored at
 *   that call site as a quick fix, and a hover with its tests;
 * - in application files, a warning on each changed line whose string the
 *   project's locators find elements by, with the rewrite of every call site
 *   as a quick fix, as `piwi preflight` computes it for the unsaved buffer;
 * - the failures of the latest run on the checked-out branch, as errors at
 *   their failing lines in every file (the Problems panel), followed through
 *   the edits since the run (an information once the failing line changed),
 *   with the healing's edit as a quick fix and the test's run, the trace, the
 *   screenshot and the execution page one action away, read again as soon as
 *   a run ends (`run-watch.ts`);
 * - custom requests (`protocol.ts`) for the summary lines each editor draws
 *   natively above a file, a test and a locator line, the run status, a trace
 *   to open, and the MCP server to register;
 * - the lines of an application file the tests ran, placed on the file as it
 *   stands (`coverage.ts`), as marks the editors draw, a line above each
 *   function that ran, and the tests behind a line on hover.
 */
import { runLine } from './run-line.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CodeActionKind,
  CompletionItemKind,
  DiagnosticSeverity,
  DidChangeWatchedFilesNotification,
  InsertTextFormat,
  TextDocuments,
  TextDocumentSyncKind,
  type CodeAction,
  type CompletionItem,
  type Connection,
  type Diagnostic,
  type DidChangeTextDocumentParams,
  type Hover,
  type InitializeParams,
  type TextEdit,
  type WorkspaceEdit,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { renderSpec } from '@piwitests/core/codegen';
import { codegenConfigOf } from '@piwitests/core/piwi-config';
import { RECORD_CHANNEL_ENV } from '@piwitests/core/ide-recorder';
import {
  RUN_VARIABLE_NAMES_VARIABLE,
  runVariableAssignments,
  runVariableNamesValue,
  type RunVariable,
} from '@piwitests/core/run-variables';
import { ENVIRONMENT_VARIABLE, type EnvironmentForRun } from '@piwitests/core/environments';
import {
  RUN_CHANNEL_ENV,
  RUN_REF_ENV,
  TERMINAL_REF_PREFIX,
  checkoutCommitOf,
  isUnattendedRef,
} from '@piwitests/core/run-channel';
import { canStopRun, forwardedPorts } from '@piwitests/core/run-hub';
import type { EditorDiscovery } from '@piwitests/core/editor-discovery';
import { parsePairing, type EditorPairing } from '@piwitests/core/editor-send';
import { editorsDir, readLiveHubs } from './discovery.js';
import type { DiffHunk } from '@piwitests/core/diff-anchors';
import { diffLines } from '@piwitests/core/line-diff';
import { canonicalLocator } from '@piwitests/core/locator-chain';
import { parseSteps, sessionFromSteps } from '@piwitests/core/steps';
import type { LocatorBreak } from '@piwitests/core/locator-break';
import { stabilityLabels } from '@piwitests/core/locator-stability';
import type { LocatorIndexTest } from '@piwitests/core/locator-index';
import {
  applyPatchFile,
  breakMessage,
  breakpointRunHeaded,
  breakpointsNotice,
  breaksByAnchor,
  breaksOfChange,
  callsLocatorsFrom,
  filePages,
  flakeLabLens,
  flakeRateText,
  functionSnippet,
  functionSuggestions,
  headedCommand,
  locatorCompletionSite,
  locatorRange,
  locatorSuggestions,
  locatorsInFile,
  pageSummary,
  parsePatch,
  pauseAtValue,
  pickEditOnLine,
  placeLine,
  reachFrom,
  replaceLocatorOnLine,
  rewriteEdits,
  stabilityFindings,
  stableReplacement,
  testCalls,
  describeEnds,
  caseOfCall,
  caseOfCallOrTitle,
  withoutComments,
  routesHandledIn,
  testsReaching,
  timeoutEdit,
  timeoutMessage,
  type LineLocator,
  type LineState,
  type TestCall,
  locatorLineTellsMore,
  piwiActionTitle,
  testActions,
  sameText,
} from './analysis.js';
import {
  BlobTexts,
  COVERAGE_MARKS_EXPLAINED,
  UNCOVERED_EXPLAINED,
  changedSince,
  uncoveredFile,
  chooseVersion,
  coverageIndexFor,
  coverageMarks,
  coverageOfTests,
  coveredFiles,
  recordedRuntime,
  coverageNote,
  coverageResult,
  coverageVersions,
  mayHaveCoverage,
  type CoverageMarks,
} from './coverage.js';
import {
  CI_ORIGINS,
  PiwiContext,
  desktopConfigPath,
  keptEnvironmentOf,
  linkedDesktopProject,
  parseBaselineChoice,
  pruneEvidence,
  readDesktopDiscovery,
  runIdOf,
  withServerUrl,
} from './context.js';
import {
  failuresAnswer,
  failuresView,
  flakyTestLab,
  parseFailuresGrouping,
  type ContextFailures,
  type ContextViewState,
} from './failure-tree.js';
import {
  PiwiClient,
  forgetShared,
  type ResponseCache,
  type BranchFailure,
  type BranchFailures,
  type BranchFlaky,
  type BranchResolved,
  type CatalogCase,
  type FileCoverage,
  type TestExecution,
  type FixPlan,
  type FlakeLabEntry,
  type RunArgsAnswer,
  type RunVariablesRead,
} from './piwi-client.js';
import { testCard } from './test-card.js';
import { onWireGap, requireDesktopProof } from './http.js';
import {
  isTestLocation,
  locationSpec,
  playwrightArgsOf,
  followableCommand,
  playwrightTestCommand,
  repeatArgs,
  runName,
  commandName,
  verificationCommand,
  withRequiredTags,
  playwrightNodeCommand,
} from './commands.js';
import { DesktopJobs } from './desktop-jobs.js';
import { statusWords } from './status-words.js';
import { newTestFile } from './new-test-file.js';
import { RunWatch, exitVerdict, newRunRef } from './run-watch.js';
import { RunStreams } from './run-stream.js';
import { CiSessions } from './ci-sessions.js';
import { CiWatch } from './ci-watch.js';
import {
  breakpointLines,
  declaredNamesAt,
  fileFixtures,
  pageCandidates,
  recordPlace,
  recordPlacer,
} from './recorder/page-candidates.js';
import { listWithReporter, readProjectOptions, type ProjectOptions } from './recorder/project-options.js';
import { LIST_TESTS_ENV } from './recorder/use-reporter.js';
import { namedProjectsAt, onlyNamedIds, TestListings, type ListedTest, type ListRunner } from './test-listing.js';
import {
  configTree,
  locationArg,
  longerTitleGrep,
  nodeRuns,
  titleGrep,
  type MissingTest,
  type TreeSpec,
} from './test-tree.js';
import { canonicalPath, resolvePlaywrightCli } from './recorder/playwright.js';
import {
  RecordingSessions,
  blockImports,
  freeTestTitle,
  indentBlock,
  newTestModule,
  originOf,
  repositoryCodegen,
  siblingSpecs,
  type LauncherFactory,
} from './recorder/sessions.js';
import { expectModuleOf, importInsertion, testImportOf } from './recorder/imports.js';
import { RecordChannel, type Handoff } from './recorder/handoff.js';
import { RunLines, type DiskFile, type LineNow } from './run-lines.js';
import { OwnRunTests, type OwnRunTest } from './own-run-tests.js';
import { RunSessions } from './run-sessions.js';
import { startTraceViewer, type TraceViewerLauncher } from './trace-viewer.js';
import { ClientLaneView, ClientPageView } from './client-page-view.js';
import { RunningLines } from './running-lines.js';
import { RunHub } from './run-hub.js';
import { StopActions, checkoutCopyWhy, checkoutRecordWhy } from './stop-actions.js';
import { AgentServer } from './agent-server.js';
import { RunAgent, type AgentRunStart } from './run-agent.js';
import { DebugRuns, checkedDebugRun, debugArgs, debugRunOf, debugTest } from './debug-run.js';
import {
  DESKTOP_JOB_NOTIFICATION,
  DESKTOP_JOB_REQUEST,
  SHARE_DESKTOP_JOB_REQUEST,
  type DesktopJobParams,
  type DesktopJobResult,
  type ShareDesktopJobParams,
  type ShareDesktopJobResult,
} from './protocol.js';
import { HubWindows } from './hub-windows.js';
import { RunsWindowPasses, runsWindowRoot, runsWindowUrl, serveRunsWindow } from './runs-window-http.js';
import { LANE_STREAM_PATH, LaneStream, laneFrameMessage } from './lane-stream.js';
import {
  AGENT_CONTEXT_REQUEST,
  APPLY_PICK_REQUEST,
  COMMAND_ENDED_NOTIFICATION,
  COMMAND_STARTED_NOTIFICATION,
  COVERAGE_FILES_REQUEST,
  COVERAGE_NOTIFICATION,
  COVERAGE_REQUEST,
  COVERAGE_TESTS_REQUEST,
  TEST_CARD_REQUEST,
  MAX_COVERAGE_FILES,
  FAILURES_NOTIFICATION,
  FAILURES_REQUEST,
  FILE_SUMMARY_REQUEST,
  MCP_REQUEST,
  NOTICE_NOTIFICATION,
  PAGE_CANDIDATES_REQUEST,
  RECORD_PLACE_REQUEST,
  RECORD_REQUEST,
  NEW_TEST_FILE_REQUEST,
  RECORDING_COMMAND_REQUEST,
  RECORDING_NOTIFICATION,
  RECORD_REQUESTED_NOTIFICATION,
  DECLINE_RECORD_NOTIFICATION,
  REFRESH_REQUEST,
  REFRESH_RUN_REQUEST,
  RENDER_STEPS_REQUEST,
  STOP_RECORDING_REQUEST,
  RUN_ENDED_NOTIFICATION,
  RUN_STATUS_NOTIFICATION,
  CI_SESSION_NOTIFICATION,
  CI_WATCH_REQUEST,
  CI_LET_GO_REQUEST,
  CI_CONTROL_REQUEST,
  CI_FRAME_NOTIFICATION,
  CI_LAYER_NOTIFICATION,
  type CiControlParams,
  type CiLetGoParams,
  type CiWatchParams,
  RUN_STATUS_REQUEST,
  RUN_SELECTION_REQUEST,
  RUN_ID_REQUEST,
  SCREENSHOT_REQUEST,
  FILE_ISSUE_REQUEST,
  type FileIssueParams,
  type FileIssueResult,
  SELECTIONS_REQUEST,
  TRACE_REQUEST,
  RUN_ARGS_REQUEST,
  FOLLOW_COMMAND_REQUEST,
  SET_BASELINE_NOTIFICATION,
  SET_ENVIRONMENT_REQUEST,
  ENVIRONMENTS_REQUEST,
  SET_RUN_PAIRING_NOTIFICATION,
  START_RUN_REQUEST,
  SET_CREDENTIALS_NOTIFICATION,
  DESKTOP_REQUEST,
  STATUS_NOTIFICATION,
  STATUS_REQUEST,
  TESTS_FOR_FILE_REQUEST,
  TEST_AT_REQUEST,
  TEST_ITEMS_REQUEST,
  TEST_ITEMS_CHANGED_NOTIFICATION,
  TEST_RUNS_REQUEST,
  PAUSED_PAGE_REQUEST,
  PAGE_VIEW_REQUEST,
  PAGE_INPUT_REQUEST,
  DRIVE_STOP_REQUEST,
  PAGE_FRAME_NOTIFICATION,
  PICK_AT_REQUEST,
  HUB_REQUEST,
  RUNS_WINDOW_REQUEST,
  OPEN_RUNS_WINDOW_NOTIFICATION,
  AGENTS_REQUEST,
  AGENTS_CHANGED_NOTIFICATION,
  STOP_BIND_REQUEST,
  RUN_CONTROL_REQUEST,
  SHARE_RUN_REQUEST,
  SHARE_WINDOW_NOTIFICATION,
  ASK_TO_WATCH_NOTIFICATION,
  ANSWER_ASK_REQUEST,
  HOLD_RUN_REQUEST,
  STOP_RUN_REQUEST,
  RUN_SESSION_NOTIFICATION,
  RUN_TEST_NOTIFICATION,
  RUN_LINE_NOTIFICATION,
  type RunLineParams,
  SET_BREAKPOINTS_NOTIFICATION,
  SET_RUN_BREAKPOINTS_NOTIFICATION,
  LOCATOR_AT_CARET_REQUEST,
  STOP_ACTION_REQUEST,
  STOP_CODE_NOTIFICATION,
  STOP_REQUESTS_REQUEST,
  type LocatorAtCaretParams,
  type LocatorAtCaretResult,
  type StopActionParams,
  type StopActionResult,
  type StopRequestsParams,
  type StopRequestsResult,
  type AgentContextParams,
  type AgentContextResult,
  type ApplyPickParams,
  type LiveRun,
  type LiveTestStatus,
  type ApplyPickResult,
  type CommandEndedParams,
  type CommandStartedParams,
  type CoverageFilesParams,
  type CoverageFilesResult,
  type CoverageParams,
  type CoverageResult,
  type CoverageTestsParams,
  type CoverageTestsResult,
  type TestCard,
  type TestCardParams,
  type LineSpan,
  type DesktopResult,
  type EditorBreakpoint,
  type EditorCredentials,
  type EditorTest,
  type CodeLensChoice,
  type FailureSeverity,
  type FailuresGrouping,
  type FailuresParams,
  type FailuresFlaky,
  type FailuresResult,
  type FileSummary,
  type FileSummaryParams,
  type InitializationOptions,
  type McpServersResult,
  type Notice,
  type PausedPageParams,
  type PageViewParams,
  type LaneViewParams,
  LANE_STREAM_REQUEST,
  type LaneStreamResult,
  LANE_VIEW_REQUEST,
  LANE_PIN_REQUEST,
  type LanePinParams,
  type OpenTraceParams,
  OPEN_TRACE_REQUEST,
  LANE_FRAME_NOTIFICATION,
  LANE_LAYER_NOTIFICATION,
  RUNNING_LINE_NOTIFICATION,
  type RunningLinesChoice,
  type PageInputParams,
  type PausedPageResult,
  type PickAtParams,
  type PickAtResult,
  type HubParams,
  type HubResult,
  type OpenRunsWindowParams,
  type RunsWindowParams,
  type RunsWindowResult,
  type AgentsParams,
  type AgentsResult,
  type StopBindParams,
  type StopBindResult,
  type RunControlParams,
  type ShareRunParams,
  type ShareWindowParams,
  type AskToWatchParams,
  type AnswerAskParams,
  type HoldRunParams,
  type DriveStopParams,
  type RunControlResult,
  type StopRunParams,
  type SetBreakpointsParams,
  type SetRunBreakpointsParams,
  type PageCandidatesParams,
  type PageCandidatesResult,
  type RecordPlaceParams,
  type RecordPlaceResult,
  type RecordParams,
  type NewTestFileParams,
  type NewTestFileResult,
  type RecordRequested,
  type DeclineRecordParams,
  type RecordResult,
  type RecordingCommandParams,
  type RenderStepsParams,
  type RenderStepsResult,
  type RunCommand,
  type RunIdParams,
  type RunIdResult,
  type RunStatus,
  type RunStatusResult,
  type StatusBarAlert,
  type SetBaselineParams,
  type SetEnvironmentParams,
  type SetEnvironmentResult,
  type EnvironmentsParams,
  type EnvironmentsResult,
  type StatusEnvironment,
  type SetRunPairingParams,
  type StartRunParams,
  type StartRunResult,
  type RunSelectionParams,
  type RunStartOptions,
  type ScreenshotParams,
  type ScreenshotResult,
  type SelectionsParams,
  type SelectionsResult,
  type RunSession,
  type RunTestEvent,
  type RunTestsArgs,
  type StatusResult,
  type StopRecordingParams,
  type SummaryLine,
  type TestAtParams,
  type TestAtResult,
  type TestFailure,
  type TestLineStatus,
  type TestsForFile,
  type TestsForFileParams,
  type TestItemsParams,
  type TestItemsResult,
  type TreeTest,
  type TestRunsParams,
  type RunCommandArgs,
  type TraceParams,
  type PiwiCommand,
  type TraceResult,
  type WorkspaceFailure,
} from './protocol.js';
import {
  contextLabel,
  findPlaywrightRoots,
  headFiles,
  playwrightConfigFile,
  relativeTo,
  repositoryRoot,
  resolveReportedFile,
  splitLocation,
} from './workspace.js';

/** How often every context fetches its indexes again. */
const REFRESH_MS = 5 * 60_000;
/** How long Playwright may take to list a config's tests. */
const LIST_TIMEOUT_MS = 120_000;
/** How long a run waits for the listing of a spec the config's listing has not seen yet. */
const LIST_FIRST_WAIT_MS = 15_000;
/** The most output kept from a listing. */
const LIST_MAX_OUTPUT = 64 * 1024 * 1024;
/** The wait after a listing ends before the tree it changed is pushed, so listings that end together push once. */
const TEST_ITEMS_PUSH_MS = 200;
/** The wait after a file changes on disk before the specs that changed are listed, so a burst lists them once. */
const WATCHED_FILES_MS = 300;
/** The scripts whose changes the service follows, for the listing: a spec saved, created or deleted. */
const WATCHED_SCRIPTS = '**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}';
/** The first wait before an instance that did not answer is read again; doubled each time, up to `REFRESH_MS`. */
const UNREACHABLE_RETRY_MS = 15_000;
/** How often the latest run is read again while it runs, and otherwise. */
const RUN_POLL_ACTIVE_MS = 15_000;
const RUN_POLL_MS = 60_000;
/** While the instance's event stream is connected, the latest run is read this many times less often. */
const STREAM_POLL_FACTOR = 5;
/** How often the desktop app's discovery file is checked. */
const DESKTOP_WATCH_MS = 2_000;
/** How often the repositories' `HEAD` files are checked for a checkout or a commit. */
const GIT_WATCH_MS = 2_000;
const ACTIVE_RUN = new Set(['running', 'initializing', 'finalizing']);
/** Pause after a keystroke before an application file is compared with `HEAD`. */
const DEBOUNCE_MS = 500;
/** The largest file of a desktop app's throwaway checkout read to make the code of a stop in it, in bytes. */
const MAX_CHECKOUT_FILE = 2 * 1024 * 1024;
/**
 * How long `piwi/renderSteps` waits for a config's project options before writing URLs as paths, and
 * `piwi/newTestFile` before reading the test folders from the config's text.
 */
const OPTIONS_WAIT_MS = 3_000;
/**
 * How long a quick fix or a hover waits for what it fetches from the instance: past it, it answers without, and the
 * fetch goes on, so the next ask has it.
 */
const LOOKUP_WAIT_MS = 1_500;
/** The latest commands that run each test several times whose end the service says, at most. */
const MAX_REPEATED_COMMANDS = 50;
const SPEC_FILE = /(?:^|\/)[^/]+\.(?:spec|test)\.[cm]?[jt]sx?$/;
/** The modules other test runners give `test` from. */
const OTHER_TEST_MODULES = new Set(['vitest', '@jest/globals', 'node:test', 'bun:test']);
/** A JavaScript or TypeScript file, where Record here writes. */
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
/** A `page.pause()` call, on any page expression (`adminPage.pause()`, `this.page.pause()`). */
const PAGE_PAUSE = /(?<![\w$])(?:this\.)?[\w$]*[pP]age\.pause\(\s*\)/;
/** The commands whose runs the hub names to Piwi Picker, at most. */
const MAX_RUN_COMMANDS = 50;

/** The longest the filters of a run by test id may be together, written by the service (`cmd.exe` stops at 8,191). */
const MAX_TEST_FILTER_CHARS = 8000;

/** The service's version, which the build writes in; `0.0.0-dev` unbundled. */
declare const __PIWI_EDITOR_VERSION__: string | undefined;
export const SERVICE_VERSION = typeof __PIWI_EDITOR_VERSION__ === 'string' ? __PIWI_EDITOR_VERSION__ : '0.0.0-dev';

export interface ServerOptions {
  /** The environment the connection is read from; the process's by default. */
  env?: Record<string, string | undefined>;
  refreshMs?: number;
  /** The first wait before an instance that did not answer is read again. */
  unreachableRetryMs?: number;
  /** How long a quick fix or a hover waits for what it fetches from the instance. */
  lookupWaitMs?: number;
  debounceMs?: number;
  /**
   * How often the latest run is read while none runs; a quarter of it while one runs, and five times it while the
   * instance's event stream is connected.
   */
  runPollMs?: number;
  /** How often the instance is asked for the run of a command the service built; every 2 s by default. */
  ownRunPollMs?: number;
  /** How long after a command ends its run may take to reach the instance before a notice says it did not; 5 s. */
  commandEndWaitMs?: number;
  /** How often the desktop app's discovery file is checked for its start, stop and folder links. */
  desktopWatchMs?: number;
  /** How often the repositories' `HEAD` files are checked for a checkout or a commit. */
  gitWatchMs?: number;
  /**
   * The folder holding the files the language server ships beside itself: the recorder's launcher, its IDE bundle
   * and catalogs, and the reporter that reads a config's options. `PIWI_EDITOR_DIST`, else the folder of the running
   * bundle.
   */
  distDir?: string;
  /** Starts a recording's launcher; the bundled one by default. */
  launchRecorder?: LauncherFactory;
  /** Starts Playwright's trace viewer on a running test's trace (`piwi/openTrace`); the project's own by default. */
  traceViewer?: TraceViewerLauncher;
  /** Whether this machine shows the trace viewer's window; `hasDisplay` of `trace-viewer.ts` by default. */
  traceDisplay?: () => boolean;
  /** The platform the runs the service builds start on; `process.platform` by default. */
  platform?: NodeJS.Platform;
  /** Reads the resolved options of a config's projects; with the config's own Playwright by default. */
  readProjectOptions?: (configFile: string) => Promise<ProjectOptions>;
  /** Runs a config's Playwright in list mode for the test tree; with the config's own Playwright by default. */
  listTests?: ListRunner;
  /**
   * What the service's discovery file says (`~/.piwi/editors/<pid>.json`): called once the run channel and the hub
   * listen, and with null as the service stops. The process's entry writes and removes the file (`main.ts`).
   */
  publish?: (discovery: EditorDiscovery | null) => void;
  /**
   * Writes an error to the editor's log: the process's entry writes it to stderr (`main.ts`), which both clients show in
   * their log; `window/logMessage` by default.
   */
  logError?: (text: string) => void;
  /** How often the hub sends its keepalive, and how long it waits for `hello`. */
  hubKeepaliveMs?: number;
  hubHelloMs?: number;
  /**
   * The editors' discovery folder the hub names its peers from (`readLiveHubs`), and how often it reads it while a
   * connection is subscribed; `editorsDir()` and `PEERS_MS` by default.
   */
  editorsDir?: string;
  hubPeersMs?: number;
  /** How long an agent follows a run after its last call on it; `FOLLOW_IDLE_S` by default. */
  agentFollowIdleMs?: number;
}

/** What the last analysis of an application file found, for its quick fixes and hover. */
interface AppAnalysis {
  context: PiwiContext;
  groups: Array<{ anchor: LocatorBreak['anchor']; breaks: LocatorBreak[] }>;
}

/** The folder of the running bundle, `dist/` in an installed client. */
function bundleDir(): string {
  return typeof __dirname === 'string' ? __dirname : process.cwd();
}

/** The canonical locators a context's tests use, which a rendering prefers among a step's alternatives. */
function suiteLocators(context: PiwiContext | null): Set<string> {
  return new Set(
    (context?.index?.locators ?? []).flatMap((l) => {
      const canonical = canonicalLocator(l.locator);
      return canonical ? [canonical] : [];
    }),
  );
}

function uriToPath(uri: string): string | null {
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

/**
 * What a `ci-failure` diagnostic carries, for its quick fixes and hover: `edited` once its line changed since the run.
 */
interface FailureData {
  root: string;
  executionId: number;
  edited?: boolean;
}

/** A failure, or a failure a later run passed, as the service places it on the files. */
type Placeable = Pick<BranchFailure, 'executionId' | 'runId' | 'title' | 'file' | 'line'> &
  Partial<Pick<BranchFailure, 'location' | 'frames'>>;

/** Where a failure shows, followed through the edits since its run. */
interface Placement {
  /** The file it shows in, and its line there (1-based). */
  file: string;
  line: number;
  /** How the edits left that line; `gone` once the test's `test(…)` call left its spec. */
  state: LineState;
  /** The workspace files of its stack, innermost first, each at its line as the file stands. */
  frames: Array<{ file: string; line: number }>;
}

/** What a placing pass hands the next one: the texts it read, the files it diffed and where it placed each failure. */
interface PlacerSeed {
  texts: ReadonlyMap<string, string | null>;
  diffed: ReadonlySet<string>;
  placed: ReadonlyMap<Placeable, Placement | null>;
}

/** The `test(…)` call spanning a 0-based line of a file's lines, the outermost when calls nest; else null. */
function testCallAt(lines: string[], line: number): TestCall | null {
  return testCalls(lines).find((call) => call.line <= line && call.endLine >= line) ?? null;
}

/** The titles of the `test(…)` calls of a file's text, as `testCalls` reads them. */
function testTitles(text: string): Set<string> {
  return new Set(testCalls(text.split(/\r?\n/)).map((call) => call.title));
}

/**
 * The lines of a summary the person's choice of lenses shows (`EditorCredentials.codeLens`): every one; with
 * `problems`, a failure's and an uncovered change's alone; with `off`, none. A test's line, its gutter mark, stays.
 */
function lensesShown(summary: FileSummary, lens: CodeLensChoice): FileSummary {
  if (lens !== 'problems' && lens !== 'off') return summary;
  const kept = (l: SummaryLine) => l.status !== undefined || (lens === 'problems' && l.problem === true);
  return { file: summary.file && kept(summary.file) ? summary.file : null, lines: summary.lines.filter(kept) };
}

/**
 * The severity of a failure's diagnostic as the client's setting chooses it (`error` when unset): a warning at most for
 * a run on another branch, an information for a line edited since the run; null with `off`.
 */
function failureSeverity(
  setting: FailureSeverity | null | undefined,
  otherBranch: boolean,
  edited: boolean,
): DiagnosticSeverity | null {
  if (setting === 'off') return null;
  if (edited || setting === 'information') return DiagnosticSeverity.Information;
  if (setting === 'warning' || otherBranch) return DiagnosticSeverity.Warning;
  return DiagnosticSeverity.Error;
}

function toEditorTest(context: PiwiContext, t: LocatorIndexTest): EditorTest {
  return { id: t.id, title: t.title, file: t.file, status: t.status, url: context.client?.testUrl(t.id) ?? '' };
}

function caseToEditorTest(context: PiwiContext, c: CatalogCase): EditorTest {
  return {
    id: c.id,
    title: c.title,
    file: c.filePath,
    status: (['passed', 'failed', 'flaky', 'skipped'].includes(c.status ?? '')
      ? c.status
      : null) as EditorTest['status'],
    url: context.client?.testUrl(c.id) ?? '',
  };
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Whether a run the context reads ran in CI: its baseline when the instance does not say (it is the CI run the editor
 * shows), a run laid over it by its origin.
 */
function isCiRun(context: PiwiContext, runId: number | undefined): boolean {
  const answer = context.failures;
  const overlay = runId === undefined ? undefined : answer?.overlays?.find((o) => o.id === runId);
  if (overlay && runId !== answer?.run?.id) return CI_ORIGINS.has(overlay.origin);
  if (!answer?.run || runId === undefined || runId === answer.run.id) {
    return !answer?.run?.origin || CI_ORIGINS.has(answer.run.origin);
  }
  return false;
}

/** Whether a failure is listed from a run that did not run in CI: a run laid over the baseline, or the baseline itself. */
/**
 * What a failure diagnostic's message starts with: `Local failure: ` for a developer's own run's, `Edited since run
 * #120: ` for one whose line changed since `editedSince`, both as `Local failure, edited since your run #42: `.
 */
function failureLead(local: boolean, editedSince: string | null): string {
  if (local) return editedSince ? `Local failure, edited since ${editedSince}: ` : 'Local failure: ';
  return editedSince ? `Edited since ${editedSince}: ` : '';
}

function isLocalFailure(context: PiwiContext, f: BranchFailure): boolean {
  return !isCiRun(context, f.runId ?? context.failures?.run?.id);
}

/**
 * The commit whose files a run's failures are followed from: the commit of a run that ran in CI, whose checkout it is;
 * null for a run on a developer's machine, which ran their files as saved, and for a run that recorded none.
 */
function ciCommit(context: PiwiContext, runId: number | undefined): string | null {
  const answer = context.failures;
  if (!answer?.run || !isCiRun(context, runId)) return null;
  if (runId === undefined || runId === answer.run.id) return answer.run.commit ?? null;
  return answer.overlays?.find((o) => o.id === runId)?.commit ?? null;
}

/**
 * Whether the run is the developer's own: a command of `piwi/runArgs` or `piwi/runSelection`, or a run started in a
 * terminal or in the IDE's test runner that the run watch adopted (`RunWatch.adopt`).
 */
function isOwnRun(context: PiwiContext, runId: number | undefined): boolean {
  return runId !== undefined && context.ownRuns.has(runId);
}

/**
 * Whether the status item shows its alarm for `context` (`RunStatus.alarm`): with `new`, a test the editor's own run
 * failed (an overlay of `ownRuns`, which the service knows while it runs) that did not fail on that project in the
 * baseline (`isNew`) and that the baseline failed on no other project (listed from it, failed again by a later run, or
 * fixed since); with `any`, any failing test; never with `never`.
 */
export function statusAlarm(context: PiwiContext, alert: StatusBarAlert): boolean {
  const failures = context.failures?.failures ?? [];
  if (alert === 'never') return false;
  if (alert === 'any') return failures.length > 0;
  const baseline = new Set([
    ...failures.filter((f) => f.source !== 'overlay' || !f.isNew).map((f) => f.testCaseId),
    ...(context.failures?.resolved ?? []).map((r) => r.testCaseId),
  ]);
  return failures.some(
    (f) => f.source === 'overlay' && f.isNew && isOwnRun(context, f.runId) && !baseline.has(f.testCaseId),
  );
}

/** A test's quarantine in words: `quarantined 3 d · 2/5 passes toward release`; null when it is not quarantined. */
function quarantineWords(context: PiwiContext, testCaseId: number): string | null {
  const quarantined = context.quarantined.get(testCaseId);
  if (!quarantined) return null;
  const toward = quarantined.releaseProposed
    ? 'ready to release'
    : `${quarantined.consecutivePasses}${context.releaseAfter ? `/${context.releaseAfter}` : ''} passes toward release`;
  return `quarantined ${Math.max(1, Math.round(quarantined.ageMs / 86_400_000))} d · ${toward}`;
}

/**
 * The run a failure is listed from: `run #120`, `your run #124` for the developer's own (`isOwnRun`), or `local run #124` for
 * another run that did not run in CI, the baseline included.
 */
function runLabel(context: PiwiContext, f: BranchFailure): string {
  const runId = f.runId ?? context.failures?.run?.id;
  if (isOwnRun(context, runId)) return `your run #${runId}`;
  return isLocalFailure(context, f) ? `local run #${runId ?? ''}` : `run #${runId ?? ''}`;
}

/**
 * What the lens of a test fixed since the latest complete run says: `fixed locally in run #124 (failing in run #120)`,
 * `fixed locally in your run #124 (…)` when the editor started that run.
 */
function fixedLabel(context: PiwiContext, r: BranchResolved): string {
  const where = isCiRun(context, r.runId) ? 'fixed' : 'fixed locally';
  const run = `${isOwnRun(context, r.runId) ? 'your ' : ''}run #${r.runId}`;
  return `${where} in ${run} (failing in run #${context.failures?.run?.id ?? ''})`;
}

/**
 * A test's latest result, as its line's summary leads with it, in the dashboard's words: in the run in progress while
 * it follows the test (`running in your run #130`, `running in run #130 (Started by Claude Code)` for an agent's,
 * `label`), else in the latest run the failures are read from, named as the failure's other lines name it (`failing in
 * run #124 on main, its line edited since`, `fixed locally in your run #124 (failing in run #120)`), else the
 * catalog's, which names no run (`didn't run in its latest run`, `flaky in recent runs`, `never run`, `no recent
 * result`). Another's run in progress follows that result, named as CI's or a plain run (`passed in its latest run ·
 * running in CI run #130`, `… · running in run #131`).
 */
function testVerdict(
  context: PiwiContext,
  found: CatalogCase,
  failed: BranchFailure | undefined,
  fixed: BranchResolved | undefined,
  failure: TestFailure | undefined,
  label?: string,
): string {
  const lineLive = lineLiveState(context, found.id);
  if (lineLive && context.live) {
    const run = label ? `run #${context.live.runId} (${label})` : `your run #${context.live.runId}`;
    return `${liveWords(context, found.id, lineLive)} in ${run}`;
  }
  const settled = settledVerdict(context, found, failed, fixed, failure);
  const other = context.live && !context.live.own ? context.liveTests.get(found.id) : undefined;
  return other
    ? `${settled} · ${liveWords(context, found.id, other)} in ${context.live!.ci ? 'CI ' : ''}run #${context.live!.runId}`
    : settled;
}

/**
 * A test's state in the run in progress, in the dashboard's words: `running`, `failing`, `passed`, and for a test the
 * instance said may be stuck, `Stuck? running over 4 min, usually 40 s` (`liveStuck`).
 */
function liveWords(context: PiwiContext, testCaseId: number, live: LiveTestStatus): string {
  const stuck = live === 'running' ? context.liveStuck.get(testCaseId) : undefined;
  if (stuck) return `${stuck},`;
  return live === 'failed' ? 'failing' : statusWords(live);
}

/**
 * A test's state in the run in progress that its line takes: the developer's own run's alone. Another's, CI's or a
 * teammate's, the line names beside its own result and never draws as the developer's tests running.
 */
function lineLiveState(context: PiwiContext, testCaseId: number): LiveTestStatus | undefined {
  return context.live?.own ? context.liveTests.get(testCaseId) : undefined;
}

/** A test's result in the latest run the failures are read from, else the catalog's: `testVerdict` without a live run. */
function settledVerdict(
  context: PiwiContext,
  found: CatalogCase,
  failed: BranchFailure | undefined,
  fixed: BranchResolved | undefined,
  failure: TestFailure | undefined,
): string {
  if (failed) {
    const otherBranch =
      context.runBranch !== context.checkedOutBranch ? ` on ${context.runBranch ?? 'another branch'}` : '';
    const edited = failure?.state === 'edited' ? ', its line edited since' : '';
    return `failing in ${runLabel(context, failed)}${otherBranch}${edited}`;
  }
  if (fixed) return fixedLabel(context, fixed);
  if (!found.status) return 'no recent result';
  // The catalog calls a test flaky when one of its recent runs was.
  if (found.status === 'flaky') return 'flaky in recent runs';
  if (found.status === 'never-run') return statusWords(found.status);
  return `${statusWords(found.status)} in its latest run`;
}

/** What a `piwi/failures` item says launched its run. */
function failureSource(context: PiwiContext, runId: number | undefined): 'ci' | 'local' | 'own' {
  if (isOwnRun(context, runId)) return 'own';
  return isCiRun(context, runId) ? 'ci' : 'local';
}

/** How often, at most, the run status says the tests of the editor's own runs changed, as the sessions are paced. */
const RUN_TESTS_PACE_MS = 300;

/** A catalog status as a test line shows it. */
function testLineStatus(status: string | null | undefined): TestLineStatus {
  return status === 'passed' || status === 'failed' || status === 'flaky' || status === 'skipped' ? status : 'unknown';
}

/** Whether two absolute paths name the same file (case-insensitively on Windows). */
function samePath(a: string, b: string): boolean {
  return path.relative(a, b) === '';
}

function clip(text: string, max: number): string {
  const line = text.split('\n')[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** A Markdown code block around a text, its fence longer than any run of backticks in it. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

/** A catalog's tags as Playwright writes them, `@` first (`@smoke`), each once. */
function playwrightTags(tags: unknown[] | null | undefined): string[] {
  const named = (tags ?? []).filter((tag): tag is string => typeof tag === 'string' && tag.trim() !== '');
  return [...new Set(named.map((tag) => `@${tag.trim().replace(/^@/, '')}`))];
}

function testCounts(tests: Array<{ status: string | null }>): string {
  const failing = tests.filter((t) => t.status === 'failed').length;
  const flaky = tests.filter((t) => t.status === 'flaky').length;
  return [failing ? `${failing} failing` : null, flaky ? `${flaky} flaky` : null].filter(Boolean).join(' · ');
}

/** A test's latest result as a hover lists it: a mark, and a flaky test's pass with the word. */
function statusIcon(status: string | null): string {
  return status === 'passed'
    ? '✓'
    : status === 'failed'
      ? '✗'
      : status === 'flaky'
        ? '✓ *flaky*'
        : status === 'skipped'
          ? '−'
          : '·';
}

/** A hover's Markdown, empty without one. */
function hoverText(hover: Hover | null): string {
  return hover && typeof hover.contents === 'object' && 'value' in hover.contents ? hover.contents.value : '';
}

/**
 * The environment a test run adds for the coverage its lens asks for (`RunTestsArgs.coverage`): the backend's coverage
 * by line for a server file's lens, the browser's by function for a browser file's, which the reporter reads when the
 * Playwright config leaves it unset.
 */
function coverageRunEnv(coverage: RunTestsArgs['coverage']): Record<string, string> {
  if (coverage === 'server') return { PIWI_COVERAGE_SERVER: 'lines' };
  if (coverage === 'browser') return { PIWI_COVERAGE_BROWSER: 'functions' };
  return {};
}

/**
 * The environment of a test run the editor starts: the reporter records the run as started from an editor, with the
 * ref the service finds it by when there is one.
 */
export function editorRunEnv(ref?: string): Record<string, string> {
  return ref ? { PIWI_ORIGIN: 'editor', PIWI_ORIGIN_REF: ref } : { PIWI_ORIGIN: 'editor' };
}

/**
 * A context's run variables as the environment of a command the service builds, before the service's own variables
 * (which a run variable never names), with their names in `PIWI_RUN_VARIABLE_NAMES` when there are any, which the
 * reporter's runner snapshot reads, and `PIWI_ENVIRONMENT` set to the key of the environment chosen; or the words why
 * nothing runs: not read yet, refused by `parseRunVariables` or `parseEnvironmentForRun`, or not readable.
 */
export function runVariablesEnv(read: RunVariablesRead | null): Record<string, string> | string {
  if (!read) return 'The project’s run variables are not read yet, so Piwi runs nothing: try again in a moment.';
  if (!read.ok) return `The project’s run variables cannot be set, so Piwi runs nothing: ${read.problems.join(' ')}`;
  const variables: Record<string, string> = Object.fromEntries(
    read.value.map((variable) => [variable.name, variable.value]),
  );
  if (read.value.length > 0) variables[RUN_VARIABLE_NAMES_VARIABLE] = runVariableNamesValue(read.value);
  return read.environment ? { ...variables, [ENVIRONMENT_VARIABLE]: read.environment.key } : variables;
}

/**
 * What a command the client runs on its own gets, a Flake Lab line's or a fix plan's verification: the run variables
 * and the environment once the person allowed them (`runVariablesEnv`), or the words why it offers no run. A protected
 * environment offers none: every run against it is confirmed, which a command the client runs on its own cannot ask.
 */
export function ownCommandEnv(context: PiwiContext, read: RunVariablesRead | null): Record<string, string> | string {
  if (read?.ok && read.environment?.protected) {
    return `${read.environment.name} is protected: each run against it is confirmed, so only a run Piwi starts runs against it.`;
  }
  if (read?.ok && !context.runVariablesAllowed(read.value, read.environment?.key ?? null)) {
    return 'The project’s run variables are not allowed yet.';
  }
  return runVariablesEnv(read);
}

/** An environment's id as a client names it: a positive whole number; null for anything else. */
function environmentIdOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * What a protected environment's run keeps to: the tests carrying one of its required tags, beside the setup and
 * teardown projects they depend on, which Playwright runs whole (a CLI filter leaves out none of a dependency's tests).
 */
export function requiredTagsWords(tags: readonly string[]): string {
  return `only the tests tagged ${tags.join(', ')} run, beside the setup and teardown projects they depend on, which Playwright runs whole`;
}

/**
 * The Playwright arguments of a run for `environment`: as they are, but for a protected one, kept to the tests
 * carrying one of its required tags (`withRequiredTags`); a sentence saying why the run's own `--grep-invert` cannot be
 * kept with them, or null, when they cannot be.
 */
function keptToEnvironment(args: string[], environment: EnvironmentForRun | null): string[] | string | null {
  return environment?.protected ? withRequiredTags(args, environment.requiredTags) : args;
}

/** Why a run for `environment` cannot keep its own `--grep-invert` (`keptToEnvironment`), as a notice says it. */
function ownGrepInvertRefused(environment: EnvironmentForRun | null, why: string): string {
  return `Piwi runs nothing against ${environment?.name ?? 'this environment'}: ${why}.`;
}

/** What **Choose environment…** offers for a context: **None**, then its project's environments. */
export function environmentChoices(context: PiwiContext): EnvironmentsResult {
  const project = context.project?.name ?? 'this project';
  const chosen = context.environmentId;
  return {
    root: context.root,
    title: `Run the tests of ${project} for…`,
    items: [
      {
        id: null,
        label: 'None',
        description: 'the Playwright config decides',
        detail: `Piwi sets no ${ENVIRONMENT_VARIABLE} and only the project’s run variables.`,
        picked: chosen === null,
        protected: false,
      },
      ...context.environments.map((environment) => ({
        id: environment.id,
        label: environment.name,
        description: environment.key,
        detail:
          [
            environment.description,
            environment.protected
              ? `Protected: each run is confirmed, and ${requiredTagsWords(environment.requiredTags)}.`
              : null,
          ]
            .filter(Boolean)
            .join(' ') || null,
        picked: chosen === environment.id,
        protected: environment.protected,
      })),
    ],
  };
}

/**
 * A context's environment as the clients' environment item shows it: the one chosen, or none; null while the project
 * lists no environment and none is chosen.
 */
export function statusEnvironment(context: PiwiContext): StatusEnvironment | null {
  const id = context.environmentId;
  const chosen = context.chosenEnvironment();
  const project = context.project?.name ?? 'the project';
  const change = 'Piwi: Choose environment… changes it.';
  if (id === null) {
    if (!context.environments.length) return null;
    return {
      id: null,
      text: 'No environment',
      tooltip: `The runs Piwi starts for ${project} set no environment: the Playwright config decides. ${change}`,
      protected: false,
    };
  }
  const name = chosen?.name ?? context.environmentChoice?.name ?? `Environment #${id}`;
  if (!context.client || !context.project || !context.environmentsRead || context.problem !== null) {
    const why = context.problem ? ` (${context.problem})` : '';
    return {
      id,
      text: name,
      tooltip: `Piwi cannot read the instance or the project${why}, so it runs nothing for ${name}. Piwi: Choose environment… can choose None, to run without one.`,
      protected: chosen?.protected ?? false,
    };
  }
  if (!chosen) {
    return {
      id,
      text: name,
      tooltip: `${name} is no longer one of ${project}’s environments: Piwi runs nothing for it. ${change}`,
      protected: false,
    };
  }
  const limit = chosen.protected
    ? ` It is protected: each run is confirmed, and ${requiredTagsWords(chosen.requiredTags)}.`
    : '';
  return {
    id: chosen.id,
    text: chosen.name,
    tooltip: `The runs Piwi starts for ${project} are for ${chosen.name} (${ENVIRONMENT_VARIABLE}=${chosen.key}).${limit} ${change}`,
    protected: chosen.protected,
  };
}

/**
 * The folder a command of a context runs in: the config's folder as the file system spells it (`canonicalPath`), so
 * the project's Playwright and the config it loads resolve `@playwright/test` to one path whatever the case the
 * editor gave the folder in (`c:\…` for `C:\…` on Windows).
 */
export function commandFolder(context: PiwiContext): string {
  return canonicalPath(context.root);
}

/**
 * The Flake Lab lines above a flaky test: its flaky N% and top suspect, which
 * open its Flakiness tab, then the `piwi flake` commands it can run, each through
 * `piwi.runCommand` in the config's folder and reporting to the instance the
 * context reads. With `desktop`, while the desktop app runs beside a team
 * instance, the reproduction is also offered as a job for the app.
 */
export function flakeLabLines(
  context: PiwiContext,
  testCaseId: number,
  line: number,
  env: Record<string, string | undefined>,
  desktop = false,
): SummaryLine[] {
  const entry = context.flakeLab.get(testCaseId);
  const lens = entry && context.client ? flakeLabLens(testCaseId, entry) : null;
  if (!lens || !context.client) return [];
  const serverUrl = context.client.connection.serverUrl;
  // A command runs only with the project's run variables and environment, once the person allowed them: until then,
  // and for a protected environment, the lines offer none.
  const variables = ownCommandEnv(context, context.runVariables);
  return [
    {
      line,
      title: lens.title,
      command: {
        title: 'Open its Flakiness tab',
        command: 'piwi.openInDashboard',
        arguments: [context.client.flakinessUrl(testCaseId)],
      },
    },
    ...lens.actions.flatMap((a): SummaryLine[] => [
      ...(typeof variables === 'string'
        ? []
        : [
            {
              line,
              title: a.title,
              command: {
                title: a.title,
                command: 'piwi.runCommand',
                arguments: [
                  {
                    cwd: commandFolder(context),
                    command: withServerUrl(a.command, serverUrl, context.root, env),
                    env: { ...variables, ...editorRunEnv() },
                    follow: true,
                  } satisfies RunCommandArgs,
                ],
              },
            } satisfies SummaryLine,
          ]),
      ...(desktop && a.kind === 'reproduce' ? [flakeLabJobLine(context, testCaseId, line)] : []),
    ]),
  ];
}

/** The line that passes a flaky test's Flake Lab run to the desktop app. */
function flakeLabJobLine(context: PiwiContext, testCaseId: number, line: number): SummaryLine {
  const title = 'Reproduce this flake in the desktop app';
  return {
    line,
    title,
    command: {
      title,
      command: 'piwi.desktopJob',
      arguments: [{ root: context.root, testCaseId, kind: 'flake-lab' } satisfies DesktopJobParams],
    },
  };
}

/** Whether a test's Flake Lab entry names a suspect no experiment tested yet. */
export function hasUntestedSuspect(entry: FlakeLabEntry | undefined): boolean {
  return !!entry && ((entry.untestedSuspects ?? 0) > 0 || entry.suspect?.standing === 'untested');
}

/** Whether a client's answer reads as a `RunControlResult`. */
function isRunControlResult(value: unknown): value is RunControlResult {
  if (typeof value !== 'object' || value === null) return false;
  const { ok, message } = value as Record<string, unknown>;
  return typeof ok === 'boolean' && typeof message === 'string' && message.length > 0;
}

/** Start serving on a connection. Returns a function that stops the refresh timer. */
export function startServer(connection: Connection, options: ServerOptions = {}): () => void {
  const env = options.env ?? process.env;
  const logError = options.logError ?? ((text: string) => connection.console.error(text));
  /** What `asked` settles with, or `fallback` once a quick fix or a hover has waited long enough. */
  const within = <T>(asked: Promise<T>, fallback: T): Promise<T> =>
    Promise.race([
      asked,
      new Promise<T>((resolve) => setTimeout(() => resolve(fallback), options.lookupWaitMs ?? LOOKUP_WAIT_MS).unref()),
    ]);
  const desktopFile = desktopConfigPath(env);
  const onDesktopFile = (now: fs.Stats, before: fs.Stats) => {
    if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) void refreshAll();
  };
  /** The `HEAD` files watched, with the listener of their repository. */
  const headWatches: Array<{ file: string; listener: (now: fs.Stats, before: fs.Stats) => void }> = [];
  const documents = new TextDocuments(TextDocument);
  const contexts: PiwiContext[] = [];
  /** The instance's answers the contexts share: the configs of a repository reading one project read its indexes once. */
  const answers: ResponseCache = new Map();
  let credentials: EditorCredentials = {};
  let folders: string[] = [];
  /** A sentence for the client to show once (`piwi/notice`), its `key` kept as sent. */
  const sendNotice = (notice: Notice) => void connection.sendNotification(NOTICE_NOTIFICATION, notice);
  // A gap between this service's wire version and an instance's is shown to the developer, once per instance.
  onWireGap((warning) => void connection.window.showWarningMessage(warning));
  const appAnalyses = new Map<string, AppAnalysis>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  /** The next read of an instance that did not answer, and the wait before it. */
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryWait = 0;
  let runTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  /**
   * Diagnostics of the analysis of open documents, by the URI the client sent, and of the latest run's failures, by
   * `pathToFileURL`: `publish` sends a file's two together.
   */
  const analysisDiagnostics = new Map<string, Diagnostic[]>();
  let failureDiagnostics = new Map<string, Diagnostic[]>();
  /** How the failures tree groups the failures: as the client last asked `piwi/failures`. */
  let failuresGrouping: FailuresGrouping = 'file';
  let lastRunStatus = '';
  /** Whether the client previews an edit whose change annotation asks for confirmation. */
  let previewsEdits = false;
  /** Whether the client watches files for the service when asked (`workspace/didChangeWatchedFiles`). */
  let watchesFiles = false;
  /** The runs' streams: the contexts' runs in progress and the CI sessions read one connection per run. */
  const runStreams = new RunStreams();
  /** The client's one watch of a CI run's lane on the instance, read-only. */
  const ciWatch: CiWatch = new CiWatch({
    target: (root, runId, shard, lane) => ciSessions.watchTarget(root, runId, shard, lane),
    send: (frame) => connection.sendNotification(CI_FRAME_NOTIFICATION, frame),
    sendLayer: (layer) => connection.sendNotification(CI_LAYER_NOTIFICATION, layer),
    changed: () => ciSessions.watchChanged(),
  });
  /** The CI runs of the contexts' branches while they run, read-only but for Let it go on a held failure. */
  const ciSessions: CiSessions = new CiSessions({
    contexts: () => contexts,
    streams: runStreams,
    watching: (root, runId) => ciWatch.watching(root, runId),
    changed: (session) => {
      ciWatch.sessionChanged(session);
      void connection.sendNotification(CI_SESSION_NOTIFICATION, session);
    },
  });

  /** The diagnostics of `map` kept for the file of `uri`, under any form of its URI. */
  const heldFor = (map: ReadonlyMap<string, Diagnostic[]>, uri: string): Diagnostic[] => {
    const file = uriToPath(uri);
    return [...map].flatMap(([key, list]) => {
      if (key === uri) return list;
      const at = file ? uriToPath(key) : null;
      return file && at && samePath(at, file) ? list : [];
    });
  };
  /** The URI each file's diagnostics were last sent under, by the file's path. */
  const sentUnder = new Map<string, string>();
  /**
   * Send a file's diagnostics, its analysis's and its failures', in one set under one URI: its open document's, as the
   * client sent it (`file:///c%3A/…` on Windows), else `pathToFileURL`'s. A client keeps one set per file, so two sets
   * under two forms of its URI would replace each other; the form it was sent under before gets an empty set first.
   */
  const publish = (uri: string) => {
    const diagnostics = [...heldFor(analysisDiagnostics, uri), ...heldFor(failureDiagnostics, uri)];
    const file = uriToPath(uri);
    if (!file) return connection.sendDiagnostics({ uri, diagnostics });
    const under = openDocument(file)?.uri ?? pathToFileURL(file).href;
    const before = [...sentUnder].find(([path]) => samePath(path, file));
    if (before) sentUnder.delete(before[0]);
    if (before && before[1] !== under) void connection.sendDiagnostics({ uri: before[1], diagnostics: [] });
    if (diagnostics.length) sentUnder.set(file, under);
    return connection.sendDiagnostics({ uri: under, diagnostics });
  };

  /** The open document of a file, whichever form of its URI the client sent (`file:///c%3A/…` on Windows). */
  const openDocument = (file: string): TextDocument | undefined =>
    documents.get(pathToFileURL(file).href) ??
    documents.all().find((d) => {
      const open = uriToPath(d.uri);
      return !!open && samePath(open, file);
    });

  const readText = (file: string): string | null => {
    const open = openDocument(file);
    if (open) return open.getText();
    try {
      return fs.readFileSync(file, 'utf-8');
    } catch {
      return null;
    }
  };

  const contextFor = (file: string): PiwiContext | null => {
    const owning = contexts
      .filter((c) => relativeTo(c.root, file) !== null)
      .sort((a, b) => b.root.length - a.root.length)[0];
    return owning ?? contexts.find((c) => relativeTo(c.repoRoot, file) !== null) ?? null;
  };

  /** Whether a file is test code: a spec, or a file the index calls locators from. */
  const isTestCode = (context: PiwiContext, relative: string | null): boolean => {
    if (!relative) return false;
    if (SPEC_FILE.test(relative)) return true;
    if (!context.index) return false;
    return callsLocatorsFrom(context.index, relative);
  };

  const lineOf = (file: string, line: number): string | null => {
    const text = readText(file);
    if (text === null) return null;
    return text.split(/\r?\n/)[line - 1] ?? null;
  };

  /** Where a failure shows: its failing call when that file is in the workspace, else its `test(…)` line. */
  const failureSite = (
    context: PiwiContext,
    f: Pick<Placeable, 'location' | 'file' | 'line'>,
  ): { file: string; line: number } | null => {
    const roots = [context.root, context.repoRoot];
    const at = f.location ? splitLocation(f.location) : null;
    const located = at ? resolveReportedFile(roots, at.file) : null;
    if (located && at) return { file: located, line: at.line };
    const spec = resolveReportedFile(roots, f.file);
    return spec ? { file: spec, line: f.line ?? 1 } : null;
  };

  /**
   * Where the run reported a failure in the workspace: its site, its stack's frames that are workspace files, innermost
   * first, and its test's spec. Kept until the run is read again, or the file of its site is deleted.
   */
  const reportedAt = new WeakMap<
    Placeable,
    {
      site: { file: string; line: number } | null;
      frames: Array<{ file: string; line: number }>;
      spec: string | null;
    }
  >();
  const reportedOf = (context: PiwiContext, f: Placeable) => {
    const known = reportedAt.get(f);
    // Resolved again once the file of its site is deleted.
    if (known && (!known.site || fs.existsSync(known.site.file) || openDocument(known.site.file))) return known;
    const roots = [context.root, context.repoRoot];
    const frames = (f.frames?.length ? f.frames : f.location ? [f.location] : []).flatMap((location) => {
      const at = splitLocation(location);
      const file = at ? resolveReportedFile(roots, at.file) : null;
      return file && at ? [{ file, line: at.line }] : [];
    });
    const reported = { site: failureSite(context, f), frames, spec: resolveReportedFile(roots, f.file) };
    reportedAt.set(f, reported);
    return reported;
  };

  /** A file's text as saved; null when it cannot be read. */
  const readSaved = (file: string): string | null => {
    try {
      return fs.readFileSync(file, 'utf-8');
    } catch {
      return null;
    }
  };

  /**
   * The latest diffs of each file a failure goes through against the texts its failures are followed from, reused while
   * neither text changes: an edit diffs its own file again, not the others.
   */
  const diffs = new Map<string, Array<{ before: string; after: string; hunks: DiffHunk[] }>>();

  /**
   * One pass placing failures on the files as they stand (an open file's buffer, else the disk): each file is read
   * once, diffed against each text a failure is followed from when either changed, and scanned once for its tests.
   * `known` is a file's text the pass reads as given. `seed` is an earlier pass whose texts and placements this one
   * starts from: a file it read is not read again, a failure it placed is not placed again.
   */
  const placer = (known?: { file: string; text: string }, seed?: PlacerSeed) => {
    const texts = new Map<string, string | null>(seed?.texts ?? []);
    if (known) texts.set(known.file, known.text);
    const read = (file: string): string | null => {
      if (!texts.has(file)) texts.set(file, readText(file));
      return texts.get(file) ?? null;
    };
    const lines = new Map<string, string[]>();
    /** A line (1-based) of a file as it stands; null when the file has no such line. */
    const lineAt = (file: string, line: number): string | null => {
      if (!lines.has(file)) lines.set(file, read(file)?.split(/\r?\n/) ?? []);
      return lines.get(file)![line - 1] ?? null;
    };
    const saved = new Map<string, string | null>();
    /** The files this pass placed a line of. */
    const diffed = new Set<string>(seed?.diffed ?? []);
    const titles = new Map<string, Set<string>>();
    const titlesIn = (text: string): Set<string> => {
      if (!titles.has(text)) titles.set(text, testTitles(text));
      return titles.get(text)!;
    };
    const placed = new Map<Placeable, Placement | null>(seed?.placed ?? []);

    /**
     * The text a file had for the run a failure is listed from: at the run's commit when it ran in CI and the
     * repository holds that commit, else as saved when the service first placed the failure. The commit's file is read
     * once; until it is, the saved text stands in, and the failures are placed again once it is read.
     */
    const anchorOf = (context: PiwiContext, f: Placeable, file: string): string | null => {
      const commit = ciCommit(context, f.runId);
      const repoRelative = commit ? relativeTo(context.repoRoot, file) : null;
      if (commit && repoRelative) {
        const atCommit = context.textAtCommit(commit, repoRelative);
        if (typeof atCommit.text === 'string') return atCommit.text;
        if (atCommit.text === undefined) placeAgainOnRead(atCommit.read);
      }
      let anchors = context.failureAnchors.get(f.executionId);
      if (!anchors) context.failureAnchors.set(f.executionId, (anchors = new Map()));
      if (!anchors.has(file)) {
        if (!saved.has(file)) saved.set(file, readSaved(file));
        const text = saved.get(file) ?? null;
        if (text === null) return null;
        anchors.set(file, text);
      }
      return anchors.get(file)!;
    };

    /** Where a line (1-based) of a file, as the run reported it, is in the file as it stands. */
    const placeIn = (
      context: PiwiContext,
      f: Placeable,
      file: string,
      line: number,
    ): { line: number; state: LineState } => {
      const before = anchorOf(context, f, file);
      const after = read(file);
      if (before === null || after === null) return { line, state: 'same' };
      diffed.add(file);
      const done = diffs.get(file) ?? [];
      let hunks = done.find((d) => d.before === before && d.after === after)?.hunks;
      if (!hunks) {
        hunks = before === after ? [] : diffLines(file, before, after).hunks;
        diffs.set(file, [...done.filter((d) => d.before !== before), { before, after, hunks }]);
      }
      return placeLine(line, hunks);
    };

    /**
     * Whether a failure's test left its spec: its `test(…)` call is in the spec the run saw, not in the spec as it
     * stands.
     */
    const testLeft = (context: PiwiContext, f: Placeable): boolean => {
      const { spec } = reportedOf(context, f);
      const before = spec ? anchorOf(context, f, spec) : null;
      const current = spec ? read(spec) : null;
      return before !== null && current !== null && titlesIn(before).has(f.title) && !titlesIn(current).has(f.title);
    };

    /** Whether a config folder holds a spec (relative to a config, as a failure names it): checked once per pass. */
    const specsUnder = new Map<string, boolean>();
    const holdsSpec = (root: string, spec: string): boolean => {
      const key = `${root}\n${spec}`;
      if (!specsUnder.has(key)) specsUnder.set(key, resolveReportedFile([root], spec) !== null);
      return specsUnder.get(key)!;
    };

    /**
     * Whether another context shows `f`: its spec is not under this context's config folder, and is under another's.
     * The configs of a repository that read one project each list all its failures: each shows once, from the config
     * its spec belongs to.
     */
    const placedElsewhere = (context: PiwiContext, f: Placeable): boolean =>
      !holdsSpec(context.root, f.file) && contexts.some((c) => c !== context && holdsSpec(c.root, f.file));

    /** Where a failure shows; null when none of its files is in the workspace, or another context shows it. */
    const place = (context: PiwiContext, f: Placeable): Placement | null => {
      if (placed.has(f)) return placed.get(f)!;
      const { site, frames } = reportedOf(context, f);
      let result: Placement | null = null;
      if (site && !placedElsewhere(context, f)) {
        const here = placeIn(context, f, site.file, site.line);
        result = {
          file: site.file,
          line: Math.max(1, here.line),
          state: testLeft(context, f) ? 'gone' : here.state,
          frames: frames.map((frame) => ({
            file: frame.file,
            line: Math.max(1, placeIn(context, f, frame.file, frame.line).line),
          })),
        };
      }
      placed.set(f, result);
      return result;
    };

    return { place, lineAt, diffed, texts, placed };
  };
  type Placer = ReturnType<typeof placer>;

  /** The latest pass of `publishFailures`. */
  let lastPass: PlacerSeed | null = null;

  /**
   * The latest pass without the placements of the failures `file` holds: their site, a frame of their stack or their
   * spec, or a failure not placed yet. The files it read stand as they were, but `file`.
   */
  const seedWithout = (seed: PlacerSeed, file: string): PlacerSeed => {
    const placed = new Map(seed.placed);
    for (const context of contexts) {
      for (const f of [...(context.failures?.failures ?? []), ...(context.failures?.resolved ?? [])]) {
        const reported = reportedAt.get(f);
        const holds =
          !reported ||
          (!!reported.site && samePath(reported.site.file, file)) ||
          reported.frames.some((frame) => samePath(frame.file, file)) ||
          (!!reported.spec && samePath(reported.spec, file));
        if (holds) placed.delete(f);
      }
    }
    return { texts: seed.texts, diffed: seed.diffed, placed };
  };

  /** The commit reads whose end places the failures again. */
  const awaitedReads = new WeakSet<Promise<string | null>>();
  const placeAgainOnRead = (read: Promise<string | null>) => {
    if (awaitedReads.has(read)) return;
    awaitedReads.add(read);
    void read.then(() => placeAgainSoon());
  };
  let placeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether the next placement places every failure again. */
  let placeAll = false;
  /** The URIs of the documents edited since the latest placement, by file. */
  const editedSincePlaced = new Map<string, string>();
  /**
   * Place the failures again on the next turn: once for the edits and the reads that ask meanwhile. With `edited`, a
   * document that changed, only the failures it holds are placed again, unless another caller asks for all of them.
   */
  const placeAgainSoon = (edited?: TextDocument) => {
    if (stopped) return;
    const file = edited ? uriToPath(edited.uri) : null;
    // A document that is no file holds no failure.
    if (edited && !file) return;
    if (edited && file) editedSincePlaced.set(file, edited.uri);
    else placeAll = true;
    if (placeTimer) return;
    placeTimer = setTimeout(() => {
      placeTimer = null;
      const edits = [...editedSincePlaced];
      editedSincePlaced.clear();
      if (placeAll || !lastPass) {
        placeAll = false;
        publishFailures();
        return;
      }
      for (const [file, uri] of edits) {
        const document = documents.get(uri);
        publishFailures(document ? { file, text: document.getText() } : undefined);
      }
    }, 0);
  };

  /**
   * The 0-based line of `file` a failure went through: its innermost frame within `from`–`to` (the test),
   * else within the file, else `from`.
   */
  const failureLine = (frames: Placement['frames'], file: string, from: number, to: number): number => {
    const here = frames.filter((frame) => samePath(frame.file, file)).map((frame) => frame.line - 1);
    return here.find((line) => line >= from && line <= to) ?? here[0] ?? from;
  };

  /** A failure's spec relative to the Playwright config's folder, with forward slashes, as the run reported it otherwise. */
  const specOf = (context: PiwiContext, f: Placeable): string => {
    const spec = reportedOf(context, f).spec;
    return (spec ? relativeTo(context.root, spec) : null) ?? f.file.replace(/\\/g, '/');
  };

  /** One placeable per flaky test of an answer, so the placer's caches, keyed by it, hold across passes. */
  /**
   * A flaky test's Flake Lab part of the tree (`flakyTestLab`), built once per Flake Lab read: its commands read the
   * desktop app's discovery file and the `.env`, which placing the failures again on an edit does not.
   */
  const flakyLabs = new WeakMap<FlakeLabEntry, ReturnType<typeof flakyTestLab>>();
  const flakyLab = (context: PiwiContext, testCaseId: number, client: PiwiClient) => {
    const entry = context.flakeLab.get(testCaseId);
    const kept = entry && flakyLabs.get(entry);
    if (kept) return kept;
    const lines = entry ? flakeLabLines(context, testCaseId, 0, env, desktopJobs.available(context)) : [];
    const lab = flakyTestLab(lines, flakeRateText(entry?.flakeRate), client.flakinessUrl(testCaseId));
    if (entry) flakyLabs.set(entry, lab);
    return lab;
  };
  const flakyPlaceables = new WeakMap<BranchFlaky, Placeable>();
  const flakyPlaceable = (f: BranchFlaky, runId: number): Placeable => {
    let placeable = flakyPlaceables.get(f);
    if (!placeable) flakyPlaceables.set(f, (placeable = { ...f, runId }));
    return placeable;
  };

  /**
   * Each context's failures where they show, then the failures a later run passed, at their `test(…)` line, with its
   * latest complete run, the runs laid over it and its baseline: one context's as the answer's, several under a node
   * each (`failuresAnswer`).
   */
  /**
   * What a failure's node offers on its test, the one test of its spec, as it stands, titled as it failed; nothing when
   * the spec holds no such test or several: the test's `test(…)` line (`WorkspaceFailure.test`), Verify ×3 by its
   * location (`verify`), and Debug with Piwi (`debug`), the dashboard's Debug in my editor run stopping once at the
   * line it failed through (`debugRunOf`).
   */
  const failureTestActions = (
    context: PiwiContext,
    spec: string,
    f: BranchFailure,
    stop: EditorBreakpoint,
  ): Pick<WorkspaceFailure, 'test' | 'verify' | 'debug'> => {
    const file = path.join(context.root, spec);
    const text = readText(file);
    if (text === null) return {};
    const titled = testCalls(text.split(/\r?\n/)).filter((c) => c.title === f.title);
    if (titled.length !== 1) return {};
    const call = titled[0]!;
    const uri = pathToFileURL(file).href;
    const debug = debugRunOf(
      { uri, root: context.root, text, name: spec },
      call,
      stop,
      f.browserName ?? null,
      f.executionId,
    );
    return {
      test: { uri, line: call.line },
      verify: { uri, root: context.root, testIds: [], locations: [`${spec}:${call.line + 1}`], repeat: 3 },
      ...(debug ? { debug } : {}),
    };
  };

  const failuresResult = (pass: Placer): FailuresResult => {
    const views = contexts.flatMap((context): ContextFailures[] => {
      const client = context.client;
      if (!client) return [];
      const failing = (context.failures?.failures ?? []).flatMap((f): WorkspaceFailure[] => {
        const at = pass.place(context, f);
        if (!at || at.state === 'gone') return [];
        const spec = specOf(context, f);
        const failingUri = pathToFileURL(at.file).href;
        const onTest = failureTestActions(context, spec, f, { uri: failingUri, line: at.line - 1 });
        return [
          {
            uri: failingUri,
            root: context.root,
            line: at.line - 1,
            title: f.title,
            headline: f.headline,
            executionId: f.executionId,
            runId: f.runId ?? context.failures?.run?.id ?? 0,
            url: client.executionUrl(f.executionId),
            hasTrace: f.traces.length > 0,
            source: failureSource(context, f.runId ?? context.failures?.run?.id),
            state: at.state === 'edited' ? 'edited' : 'failing',
            browserName: f.browserName ?? null,
            file: spec,
            status: f.status === 'timedOut' ? 'timedOut' : 'failed',
            testCaseId: f.testCaseId,
            clusterId: f.clusterId ?? null,
            clusterTitle: f.clusterTitle ?? null,
            owner: f.owner ?? null,
            isNew: f.isNew ?? false,
            duration: f.duration ?? null,
            hasScreenshot: !!f.screenshot,
            ...(f.clusterId && context.source !== 'desktop' ? { fileIssue: true as const } : {}),
            ...(context.source !== 'desktop' && hasUntestedSuspect(context.flakeLab.get(f.testCaseId))
              ? { untestedSuspects: true as const }
              : {}),
            ...onTest,
          },
        ];
      });
      const fixed = (context.failures?.resolved ?? []).flatMap((r): WorkspaceFailure[] => {
        const at = pass.place(context, r);
        if (!at || at.state === 'gone') return [];
        const failed = context.failures?.failures.find((f) => f.testCaseId === r.testCaseId);
        return [
          {
            uri: pathToFileURL(at.file).href,
            root: context.root,
            line: at.line - 1,
            title: r.title,
            headline: null,
            executionId: r.executionId,
            runId: r.runId,
            url: client.executionUrl(r.executionId),
            hasTrace: false,
            source: failureSource(context, r.runId),
            state: 'fixed-locally',
            browserName: r.browserName,
            file: specOf(context, r),
            testCaseId: r.testCaseId,
            clusterId: null,
            clusterTitle: null,
            owner: failed?.owner ?? null,
            isNew: false,
            duration: null,
            hasScreenshot: false,
          },
        ];
      });
      const run = context.failures?.run;
      // The run's flaky tests at their `test(…)` line as the spec stands, once each, but those a later run failed.
      const failingNow = new Set(failing.map((f) => `${f.testCaseId}\n${f.browserName ?? ''}`));
      const flaky = run
        ? (context.failures?.flaky ?? []).flatMap((f): FailuresFlaky[] => {
            if (failingNow.has(`${f.testCaseId}\n${f.browserName ?? ''}`)) return [];
            const placeable = flakyPlaceable(f, run.id);
            const at = pass.place(context, placeable);
            if (!at || at.state === 'gone') return [];
            const lab = flakyLab(context, f.testCaseId, client);
            return [
              {
                testCaseId: f.testCaseId,
                uri: pathToFileURL(at.file).href,
                line: at.line - 1,
                title: f.title,
                file: specOf(context, placeable),
                browserName: f.browserName,
                retries: f.retries,
                url: client.executionUrl(f.executionId),
                ...lab,
              },
            ];
          })
        : [];
      return [
        {
          root: context.root,
          label: contextLabel(context.root, folders),
          projectName: context.project?.name ?? null,
          items: [...failing, ...fixed],
          flaky,
          run: run
            ? {
                id: run.id,
                branch: run.branch,
                status: run.status,
                startTime: run.startTime,
                totalTests: run.totalTests,
                passedTests: run.passedTests,
                failedTests: run.failedTests,
                flakyTests: run.flakyTests,
                skippedTests: run.skippedTests,
                url: client.runUrl(run.id),
                ...(run.origin ? { origin: run.origin } : {}),
                own: isOwnRun(context, run.id),
              }
            : null,
          overlays: (context.failures?.overlays ?? []).map((o) => ({
            id: o.id,
            origin: o.origin,
            startTime: o.startTime,
            status: o.status,
            totalTests: o.totalTests,
            passedTests: o.passedTests,
            failedTests: o.failedTests,
            url: client.runUrl(o.id),
            own: isOwnRun(context, o.id),
          })),
          baseline: { choice: context.baseline, label: context.baselineLabel },
          ...(context.runReadAt !== null ? { updatedAt: new Date(context.runReadAt).toISOString() } : {}),
        },
      ];
    });
    const answer = failuresAnswer(views, failuresGrouping);
    const states = contexts.map((c): ContextViewState => ({
      connected: !!c.index && !c.problem,
      loading: !!c.client && !c.index && !c.problem,
      hasRun: !!c.failures?.run || !!c.failures?.overlays?.length,
      runId: c.failures?.run?.id ?? null,
      problemKind: c.problemKind,
      problem: c.problem,
      branch: c.failures?.run?.branch ?? c.runBranch,
      projectName: c.project?.name ?? null,
      baseline: c.baseline.kind === 'ladder' ? null : c.baselineLabel || null,
    }));
    return { ...answer, view: failuresView(states, answer.failing) };
  };
  /** The failures last sent in `piwi/failuresChanged`. */
  let failuresSent = JSON.stringify(failuresAnswer([], 'file'));

  /**
   * Place every context's failures on the files as they stand, publish the files whose failure diagnostics changed,
   * and send `piwi/failuresChanged` when the failures' list did. A failure whose test left its spec publishes nothing;
   * the others publish with the severity the credentials choose (`failureSeverity`), none with `off`. With `edited`, a
   * document's text as it stands, only the failures it holds are placed again, on the texts the latest pass read for
   * the other files.
   */
  const publishFailures = (edited?: { file: string; text: string }) => {
    const pass = edited && lastPass ? placer(edited, seedWithout(lastPass, edited.file)) : placer();
    lastPass = { texts: pass.texts, diffed: pass.diffed, placed: pass.placed };
    const next = new Map<string, Diagnostic[]>();
    for (const context of contexts) {
      for (const f of context.failures?.failures ?? []) {
        const at = pass.place(context, f);
        if (!at || at.state === 'gone') continue;
        const text = pass.lineAt(at.file, at.line) ?? '';
        const start = text.length - text.trimStart().length;
        const uri = pathToFileURL(at.file).href;
        const edited = at.state === 'edited';
        const otherBranch = context.runBranch !== context.checkedOutBranch;
        const severity = failureSeverity(credentials.failureSeverity, otherBranch, edited);
        if (severity === null) continue;
        const run = runLabel(context, f);
        const where = `${f.title}, ${run}${otherBranch ? ` on ${context.runBranch ?? 'another branch'}` : ''}`;
        const headline = f.headline ?? 'Failed';
        (next.get(uri) ?? next.set(uri, []).get(uri)!).push({
          range: {
            start: { line: at.line - 1, character: start },
            end: { line: at.line - 1, character: Math.max(start, text.trimEnd().length) },
          },
          severity,
          source: 'Piwi',
          code: 'ci-failure',
          codeDescription: context.client ? { href: context.client.executionUrl(f.executionId) } : undefined,
          // The code stays `ci-failure` for every failure (D25 freezes it); the message names a developer's own run's.
          message: `${failureLead(isLocalFailure(context, f), edited ? run : null)}${headline} (${where})`,
          data: {
            root: context.root,
            executionId: f.executionId,
            ...(edited ? { edited: true } : {}),
          } satisfies FailureData,
        });
      }
    }
    const previous = failureDiagnostics;
    failureDiagnostics = next;
    for (const uri of new Set([...previous.keys(), ...next.keys()])) {
      if (JSON.stringify(previous.get(uri) ?? []) !== JSON.stringify(next.get(uri) ?? [])) publish(uri);
    }
    const failures = failuresResult(pass);
    for (const file of diffs.keys()) if (!pass.diffed.has(file)) diffs.delete(file);
    // A read that changed nothing but its time is not a change.
    const serialized = JSON.stringify({ ...failures, updatedAt: undefined });
    if (serialized !== failuresSent) {
      failuresSent = serialized;
      void connection.sendNotification(FAILURES_NOTIFICATION, failures);
    }
  };

  /** The texts of the versions of the files the coverage names, beside the repository's. */
  const blobTexts = new BlobTexts();
  /**
   * The `piwi/coverage` answer the client holds for each document it asked about, serialized: a change is pushed
   * against it (`piwi/coverageChanged`).
   */
  const coverageHeld = new Map<string, string>();
  /** How many computations of each document's answer started: only the latest one is pushed. */
  const coverageTurns = new Map<string, number>();
  /** The latest marks of each file, by URI, for the text and the coverage they were computed from. */
  const marksKept = new Map<string, { text: string; coverage: FileCoverage; marks: Promise<CoverageMarks> }>();
  /** The URIs whose marks are kept at most; the least recently computed goes first. */
  const MAX_MARKS = 100;
  /** How long a test's history is reused for its card, and how many tests' are kept. */
  const TEST_HISTORY_MS = 30_000;
  const MAX_HISTORIES = 100;
  /** The files `piwi/coverageFiles` reads at once. */
  const COVERAGE_FILES_AT_ONCE = 6;

  /** An application file the coverage may name: its context and repository-relative path; null for test code. */
  const coverageTarget = (uri: string): { file: string; context: PiwiContext; repoRelative: string } | null => {
    const file = uriToPath(uri);
    const context = file ? contextFor(file) : null;
    if (!file || !context?.client || !context.project || isTestCode(context, relativeTo(context.root, file)))
      return null;
    const repoRelative = relativeTo(context.repoRoot, file);
    return repoRelative ? { file, context, repoRelative } : null;
  };

  /**
   * A file's coverage as its context reads it; null without asking the instance when the instance has no coverage
   * route, or the code index says no coverage reaches the file.
   */
  const coverageOfTarget = (target: { context: PiwiContext; repoRelative: string }): Promise<FileCoverage | null> =>
    target.context.coverageRoute &&
    mayHaveCoverage(
      coverageIndexFor(
        target.context.codeIndex,
        target.context.branch,
        target.context.coverageBranch(),
        target.context.index?.defaultBranch ?? null,
      ),
      target.repoRelative,
    )
      ? target.context.coverage(target.repoRelative)
      : Promise.resolve(null);

  /**
   * The coverage of a file and its marks on the file as it stands, open or saved, computed once per text and coverage;
   * null when no coverage names the file.
   */
  const coverageMarksOf = async (uri: string): Promise<{ coverage: FileCoverage; marks: CoverageMarks } | null> => {
    const target = coverageTarget(uri);
    if (!target) return null;
    const coverage = await coverageOfTarget(target);
    const text = readText(target.file);
    if (!coverage?.fragments.length || text === null) return null;
    const kept = marksKept.get(uri);
    if (kept && kept.text === text && kept.coverage === coverage) return { coverage, marks: await kept.marks };
    const versions = coverageVersions(coverage);
    const marks = chooseVersion(
      versions,
      text,
      () => readSaved(target.file),
      (blob) => blobTexts.textOf(target.context.repoRoot, blob),
      (seen, blob) => blobTexts.remember(seen, blob),
    ).then((chosen) => coverageMarks(coverage, versions, chosen, text));
    marksKept.delete(uri);
    marksKept.set(uri, { text, coverage, marks });
    for (const oldest of [...marksKept.keys()].slice(0, Math.max(0, marksKept.size - MAX_MARKS)))
      marksKept.delete(oldest);
    return { coverage, marks: await marks };
  };

  /**
   * The uncovered changes of an application file as it stands, open or saved (`uncoveredFile`): its lines changed
   * since the change's base (`PiwiContext.atChangeBase`), and what they are in a few words; null when its changes are
   * not uncovered, or it has none.
   */
  const uncoveredOf = async (uri: string): Promise<{ uncovered: LineSpan[]; label: string } | null> => {
    const target = coverageTarget(uri);
    if (!target) return null;
    const { context, file, repoRelative } = target;
    const coverage = await coverageOfTarget(target).catch(() => null);
    if (!uncoveredFile(context.codeIndex, context.index, repoRelative, coverage)) return null;
    const text = readText(file);
    const base = text === null ? null : await context.atChangeBase(repoRelative);
    if (text === null || !base) return null;
    const uncovered = changedSince(base.text, text, repoRelative);
    const lines = uncovered.reduce((n, span) => n + span.end - span.start + 1, 0);
    if (!lines) return null;
    return { uncovered, label: `${plural(lines, 'line')} changed since ${base.branch}, and no test reaches this file` };
  };

  /** A document's `piwi/coverage` answer as it stands, computed in full: its coverage marks, else its uncovered changes. */
  const coverageNow = async (uri: string): Promise<CoverageResult> => {
    const marks = (await coverageMarksOf(uri).catch(() => null))?.marks ?? null;
    const result = coverageResult(uri, marks);
    if (result.state !== 'none') return result;
    const uncovered = await uncoveredOf(uri).catch(() => null);
    return uncovered ? { ...result, ...uncovered } : result;
  };

  const nextCoverageTurn = (uri: string): number => {
    const turn = (coverageTurns.get(uri) ?? 0) + 1;
    coverageTurns.set(uri, turn);
    return turn;
  };

  /** Tell the client a document's marks changed from the answer it holds, when no later computation started. */
  const pushCoverage = (uri: string, turn: number, result: CoverageResult) => {
    const held = coverageHeld.get(uri);
    if (coverageTurns.get(uri) !== turn || held === undefined) return;
    const serialized = JSON.stringify(result);
    if (serialized === held) return;
    coverageHeld.set(uri, serialized);
    void connection.sendNotification(COVERAGE_NOTIFICATION, result);
  };

  /**
   * The URIs the client holds an answer for that name the file of `uri`, whatever form of its URI each was asked with
   * (`file:///c%3A/…` and `file:///C:/…` on Windows), `uri` first.
   */
  const urisOf = (uri: string): string[] => {
    const file = uriToPath(uri);
    const held = [...coverageHeld.keys()].filter((other) => {
      const path = other === uri ? null : uriToPath(other);
      return !!file && !!path && samePath(path, file);
    });
    return [uri, ...held];
  };

  /** Compute the answers of `uris` again, and push those that changed from what the client holds. */
  const coverageAgain = (uris: string[]) => {
    for (const uri of uris) {
      const turn = nextCoverageTurn(uri);
      if (coverageHeld.has(uri)) void coverageNow(uri).then((result) => pushCoverage(uri, turn, result));
    }
  };

  /** The run each context's coverage was last read after, by the ids of its latest run and the runs laid over it. */
  const coverageRuns = new WeakMap<PiwiContext, string>();
  const rereading = new Set<PiwiContext>();
  const rereadAgain = new Set<PiwiContext>();
  /**
   * A run of the context ended: its code index and the coverage of the files the client holds are read again, with
   * their `ETag`, and the marks that changed are pushed. A run that ends meanwhile reads them once more after.
   */
  const coverageAfterRun = async (context: PiwiContext): Promise<void> => {
    if (rereading.has(context)) {
      rereadAgain.add(context);
      return;
    }
    rereading.add(context);
    try {
      do {
        rereadAgain.delete(context);
        await context.refreshCodeIndex();
        context.staleCoverage();
        coverageAgain([...coverageHeld.keys()].filter((uri) => coverageTarget(uri)?.context === context));
      } while (rereadAgain.has(context));
    } finally {
      rereading.delete(context);
    }
  };

  /** Read the coverage again after each context whose latest run or the runs laid over it changed since. */
  const coverageAfterRuns = () => {
    for (const c of contexts) {
      const key = JSON.stringify([c.failures?.run?.id ?? null, (c.failures?.overlays ?? []).map((o) => o.id)]);
      const before = coverageRuns.get(c);
      coverageRuns.set(c, key);
      if (before !== undefined && before !== key) void coverageAfterRun(c);
    }
  };

  /**
   * What the coverage says of a line (0-based): the tests that ran it, that none does, or that it changed since, then
   * what the marks mean; in a file without coverage, that the line is an uncovered change.
   */
  const coverageHover = async (uri: string, line: number): Promise<string | null> => {
    const target = coverageTarget(uri);
    const found = target
      ? await within(
          coverageMarksOf(uri).catch(() => null),
          null,
        )
      : null;
    const marks = found?.marks;
    if (target && !marks) {
      const uncovered = await within(
        uncoveredOf(uri).catch(() => null),
        null,
      );
      const marked = uncovered?.uncovered.some((span) => span.start <= line && line <= span.end);
      return marked
        ? `**Piwi** · uncovered change: ${uncovered!.label}. The pull request's change coverage will list it.\n\n${UNCOVERED_EXPLAINED}`
        : null;
    }
    if (!target || !found || !marks || (marks.state !== 'exact' && marks.state !== 'mapped')) return null;
    const at = line + 1;
    if (marks.changed.has(at)) {
      return `**Piwi coverage** · changed since the coverage run: no test has run this line as it stands yet\n\n${COVERAGE_MARKS_EXPLAINED}`;
    }
    const tests = (marks.executed.get(at) ?? []).flatMap((i) => found.coverage.tests[i] ?? []);
    if (tests.length) {
      const list = tests
        .slice(0, 10)
        .map(
          (t) =>
            `- ${statusIcon(t.status)} [${t.title.replace(/[[\]]/g, '')}](${target.context.client?.testUrl(t.id) ?? ''}) · \`${t.file}\``,
        );
      if (tests.length > 10) list.push(`- and ${tests.length - 10} more`);
      const where = marks.state === 'mapped' ? ' · recorded on another version of this file' : '';
      return `**Piwi coverage** · run by ${plural(tests.length, 'test')}${where}\n\n${list.join('\n')}\n\n${COVERAGE_MARKS_EXPLAINED}`;
    }
    return marks.notRun.has(at) ? `**Piwi coverage** · no test runs this line\n\n${COVERAGE_MARKS_EXPLAINED}` : null;
  };

  /** The tests of the runs the editor follows, as their workers tell them, which the test lines show. */
  const ownRunTests = new OwnRunTests();
  /** The runs the editor follows now (`RunSessions.current`), once they are. */
  let followedSessions: () => RunSession[] = () => [];
  /**
   * What a test's line says of it from the editor's own run: `paused, line 14, in your run #124`, `passed in your run
   * (Verify ×3)`, the run's number when the instance streams it.
   */
  const ownRunWords = (context: PiwiContext, own: OwnRunTest): string => {
    const label = runLabels.get(own.ref);
    const id = context.live?.own && context.live.ref === own.ref ? ` #${context.live.runId}` : '';
    return `${own.words} in ${label ? `run${id} (${label})` : `your run${id}`}`;
  };
  /** A test of the spec at `file` as the editor's own runs of `context` have it now. */
  const ownTestOf = (context: PiwiContext, file: string, call: TestCall): OwnRunTest | undefined =>
    ownRunTests.stateOf(context.root, file, [...call.suite, call.title], followedSessions());

  const runStatus = (): RunStatusResult => ({
    contexts: contexts
      .filter((c) => c.client && c.project)
      .map((c): RunStatus => {
        const run = c.failures?.run ?? null;
        const failing = new Set((c.failures?.failures ?? []).map((f) => f.testCaseId));
        const fixed = new Set((c.failures?.resolved ?? []).map((r) => r.testCaseId).filter((id) => !failing.has(id)));
        return {
          root: c.root,
          branch: c.runBranch,
          checkedOut: c.checkedOutBranch,
          run: run
            ? {
                id: run.id,
                status: run.status,
                statusText: statusWords(run.status),
                startTime: run.startTime,
                totalTests: run.totalTests,
                passedTests: run.passedTests,
                failedTests: run.failedTests,
                flakyTests: run.flakyTests,
                skippedTests: run.skippedTests,
                url: c.client!.runUrl(run.id),
              }
            : null,
          failures: c.failures?.failures.length ?? 0,
          failingTests: failing.size,
          alarm: statusAlarm(c, credentials.statusBarAlert ?? 'new'),
          resolved: fixed.size,
          overlays: c.failures?.overlays?.length ?? 0,
          live: c.live
            ? liveAnswer(
                c.live,
                c.client!.runUrl(c.live.runId),
                [...c.liveStuck.keys()].filter((id) => c.liveTests.get(id) === 'running').length,
              )
            : null,
          stream: runWatch.isConnected(c) ? 'live' : 'polling',
          ...(c.runReadAt !== null ? { updatedAt: new Date(c.runReadAt).toISOString() } : {}),
          ...(() => {
            const runTests = ownRunTests.testsOf(c.root, followedSessions());
            return runTests.length ? { runTests } : {};
          })(),
          ...(c.liveTests.size
            ? {
                liveTests: [...c.liveTests].map(([testCaseId, status]) => {
                  const stuck = status === 'running' ? c.liveStuck.get(testCaseId) : undefined;
                  return { testCaseId, status, ...(stuck ? { stuck } : {}) };
                }),
              }
            : {}),
          reporterVersion: c.reporterVersion,
          baseline: { choice: c.baseline, label: c.baselineLabel },
          branches: c.branches,
        };
      }),
    ...(() => {
      // A config no instance reads has no run status of its own; its runs' tests still mark their lines.
      const unread = contexts
        .filter((c) => !(c.client && c.project))
        .map((c) => ({ root: c.root, tests: ownRunTests.testsOf(c.root, followedSessions()) }))
        .filter((c) => c.tests.length);
      return unread.length ? { runTests: unread } : {};
    })(),
  });

  /** The latest run each config's context last read, by root: a newer one drops the results kept of its own runs. */
  const latestRead = new Map<string, number | null>();
  /** Tell the client when the run status changed; a CI run a context reads in progress is followed. */
  const sendRunStatus = () => {
    for (const c of contexts) {
      const id = c.failures?.run?.id ?? null;
      const before = latestRead.get(c.root);
      latestRead.set(c.root, id);
      if (before !== undefined && before !== id) ownRunTests.forget(c.root);
    }
    ciSessions.sync();
    const status = runStatus();
    const serialized = JSON.stringify(status);
    if (serialized !== lastRunStatus) {
      lastRunStatus = serialized;
      void connection.sendNotification(RUN_STATUS_NOTIFICATION, status);
    }
  };

  /** Publish the failures, tell the client when the run status changed, and read the coverage again after a run. */
  const runChanged = () => {
    publishFailures();
    sendRunStatus();
    coverageAfterRuns();
  };

  /**
   * How often a context's latest run is read: every `runPollMs`, a quarter of it while a run is in progress, five times
   * it while the instance's event stream is connected, which says when a run ends. A live run is read a quarter of it
   * whatever the stream: its own stream may have closed for good.
   */
  const pollEvery = (c: PiwiContext): number => {
    const base = options.runPollMs ?? RUN_POLL_MS;
    const active = Math.min(base, RUN_POLL_ACTIVE_MS, Math.max(1, Math.floor(base / 4)));
    if (c.live) return active;
    if (runWatch.isConnected(c)) return base * STREAM_POLL_FACTOR;
    return ACTIVE_RUN.has(c.failures?.run?.status ?? '') ? active : base;
  };

  /** When each context was last polled, read or not. */
  const polledAt = new Map<PiwiContext, number>();
  const dueAt = (c: PiwiContext): number => {
    if (!polledAt.has(c)) polledAt.set(c, Date.now());
    return Math.max(polledAt.get(c)!, c.runReadAt ?? 0) + pollEvery(c);
  };

  /** Read each context's latest run again when its turn comes, and its live run with it. */
  const pollRuns = () => {
    if (stopped) return;
    if (runTimer) clearTimeout(runTimer);
    const now = Date.now();
    const next = contexts.length ? Math.min(...contexts.map(dueAt)) : now + (options.runPollMs ?? RUN_POLL_MS);
    runTimer = setTimeout(
      async () => {
        runTimer = null;
        const due = contexts.filter((c) => dueAt(c) <= Date.now());
        for (const c of due) polledAt.set(c, Date.now());
        // The due contexts read afresh, together: those of one project share each read.
        forgetShared(answers);
        const read = await Promise.all(
          due.map(async (c) => {
            const before = c.failures;
            const [changed, ended] = await Promise.all([c.refreshRun(), runWatch.readLive(c)]);
            if (ended) runWatch.end(c, before);
            return changed;
          }),
        );
        // A read that found the same runs and failures moves the time of the read and the run in progress alone.
        if (read.some(Boolean)) runChanged();
        else if (due.length) sendRunStatus();
        if (!runTimer) pollRuns();
      },
      Math.max(0, next - now),
    );
    runTimer.unref?.();
  };

  const runWatch = new RunWatch({
    contexts: () => contexts,
    changed: () => {
      runChanged();
      pollRuns();
    },
    // A run in progress moves no failure: its status alone.
    progressed: () => {
      sendRunStatus();
      pollRuns();
    },
    notice: (notice) => sendNotice(notice),
    // Created below, before any command can end.
    reporterHeard: (ref) => runSessions.heardFrom(ref),
    endedAtStop: (ref) => runSessions.endedAtStopOf(ref),
    runEnded: (ended) => {
      void connection.sendNotification(RUN_ENDED_NOTIFICATION, ended);
      // The run may have recorded coverage: the files the client holds show it.
      const context = contextOfRoot(ended.root);
      if (context) void coverageAfterRun(context);
    },
    ownRunPollMs: options.ownRunPollMs,
    commandEndWaitMs: options.commandEndWaitMs,
    runStreams,
    runStarted: (context, run) => ciSessions.offer(context, run),
    instanceEvent: (context, event) => ciSessions.instanceEvent(context, event),
  });

  /**
   * A fix plan as one workspace edit: its validated patch applied to each file it
   * names, else its locator rewrites whose line still reads as captured. Null when
   * nothing applies to the workspace as it is.
   */
  const fixPlanEdit = (context: PiwiContext, plan: FixPlan): { edit: WorkspaceEdit; files: number } | null => {
    const roots = [context.root, context.repoRoot];
    const next = new Map<string, string>();
    const patch = plan.diagnosis?.patch;
    const validation = plan.diagnosis?.patchValidation?.status;
    if (patch && validation !== 'stale-file' && validation !== 'invalid') {
      for (const file of parsePatch(patch)) {
        const target = resolveReportedFile(roots, file.path);
        const text = target ? (next.get(target) ?? readText(target)) : null;
        const patched = text !== null ? applyPatchFile(text, file) : null;
        if (!target || patched === null) return null;
        next.set(target, patched);
      }
    } else {
      for (const e of plan.edits) {
        if (!e.edit?.filePath) continue;
        const target = resolveReportedFile(roots, e.edit.filePath);
        const text = target ? (next.get(target) ?? readText(target)) : null;
        if (!target || text === null) continue;
        const lines = text.split(/\r?\n/);
        const current = lines[e.edit.line - 1];
        if (current === undefined || current.trim() !== e.edit.oldLine.trim()) continue;
        lines[e.edit.line - 1] =
          current.slice(0, current.length - current.trimStart().length) + e.edit.newLine.trimStart();
        next.set(target, lines.join(text.includes('\r\n') ? '\r\n' : '\n'));
      }
    }
    if (!next.size) return null;
    const whole = (text: string) => {
      const lines = text.split(/\r?\n/);
      return {
        start: { line: 0, character: 0 },
        end: { line: lines.length - 1, character: lines[lines.length - 1]!.length },
      };
    };
    const entries = [...next].map(([file, text]) => ({
      uri: pathToFileURL(file).href,
      range: whole(readText(file) ?? ''),
      newText: text,
    }));
    const edit: WorkspaceEdit = previewsEdits
      ? {
          documentChanges: entries.map((e) => ({
            textDocument: { uri: e.uri, version: null },
            edits: [{ range: e.range, newText: e.newText, annotationId: 'piwi.fixPlan' }],
          })),
          changeAnnotations: {
            'piwi.fixPlan': {
              label: `Piwi fix plan: ${plan.cluster.title ?? plan.cluster.signature}`,
              needsConfirmation: true,
            },
          },
        }
      : { changes: Object.fromEntries(entries.map((e) => [e.uri, [{ range: e.range, newText: e.newText }]])) };
    return { edit, files: next.size };
  };

  /** One block about a failure for a coding agent: the failure, its healing and its cluster's fix plan. */
  const agentContext = async (context: PiwiContext, failure: BranchFailure): Promise<string> => {
    const healing = await context.healing(failure.executionId);
    const plan = failure.clusterId ? await context.fixPlanText(failure.clusterId) : null;
    const recommended = healing?.recommendation?.recommended?.locator;
    return [
      `# Failing test: ${failure.title}`,
      '',
      failure.headline ?? 'Failed',
      failure.location ? `At ${failure.location}` : `In ${failure.file}${failure.line ? `:${failure.line}` : ''}`,
      context.client ? `Execution: ${context.client.executionUrl(failure.executionId)}` : null,
      recommended
        ? `\n## Locator healing\n\nReplace the failing locator with \`${recommended}\`${healing?.edit ? `:\n\n\`\`\`diff\n- ${healing.edit.oldLine.trim()}\n+ ${healing.edit.newLine.trim()}\n\`\`\`` : '.'}`
        : null,
      plan ? `\n${plan.trim()}` : null,
    ]
      .filter((part) => part !== null)
      .join('\n');
  };

  const contextOfRoot = (root: string) => contexts.find((c) => c.root === root) ?? null;

  const failureOf = (data: FailureData): { context: PiwiContext; failure: BranchFailure } | null => {
    const context = contextOfRoot(data.root);
    const failure = context?.failures?.failures.find((f) => f.executionId === data.executionId);
    return context && failure ? { context, failure } : null;
  };

  const isOpen = (document: TextDocument) => documents.get(document.uri) === document;

  const desktopJobs = new DesktopJobs(env, (update) => {
    void connection.sendNotification(DESKTOP_JOB_NOTIFICATION, update);
  });

  const distDir = options.distDir ?? (env.PIWI_EDITOR_DIST || bundleDir());
  /** The folder of the Runs window's page beside the bundle; null in a build without it. */
  const runsWindowPage = runsWindowRoot(distDir);
  const runsWindowPasses = new RunsWindowPasses();
  /** The client's lane stream: the frames of the lane it watches, as bytes. */
  const laneStream = new LaneStream();
  const projectOptions =
    options.readProjectOptions ??
    ((configFile: string) => readProjectOptions(configFile, path.join(distDir, 'piwi-use-reporter.cjs')));
  /** Each config's listing, for the test tree: asked for by the first `piwi/testItems` of the whole tree. */
  const testListings = new TestListings(
    options.listTests ??
      ((configFile, args) =>
        listWithReporter(configFile, path.join(distDir, 'piwi-use-reporter.cjs'), args, {
          timeoutMs: LIST_TIMEOUT_MS,
          doing: `list the tests of ${path.basename(configFile)}`,
          env: { [LIST_TESTS_ENV]: '1' },
          maxOutput: LIST_MAX_OUTPUT,
        })),
    () => pushTestItemsSoon(),
  );
  /**
   * The record channel every test run the service builds names (`PIWI_RECORD_CHANNEL`, and `PIWI_RUN_CHANNEL`): a test
   * paused there asks to record from where it is, which the client is asked to start (`piwi/recordRequested`), and
   * each worker of the run keeps its run connection there (`runSessions`). Null until it listens, and on a machine
   * that refuses the socket.
   */
  let recordChannel: RecordChannel | null = null;
  /** The client asked the service to shut down: a channel that opens after it is closed at once. */
  let shutDown = false;
  /** Whether the client shows where a run stops and answers it (`InitializationOptions.runControl`). */
  let answersStops = false;
  /** Whether the client writes the code made at a stop (`InitializationOptions.stopCode`). */
  let writesCode = false;
  /** Whether the client stops a run it started as another tool asks (`InitializationOptions.stopsRuns`). */
  let stopsRuns = false;
  /** Whether the client runs a command the service built for an agent (`InitializationOptions.startsRuns`). */
  let startsRuns = false;
  /** Whether the client marks the running call's line of each lane (`InitializationOptions.runningLine`). */
  let marksRunningLine = false;
  /** Whether the client hosts the Runs window and opens it as the service asks (`InitializationOptions.runsWindow`). */
  let hostsRunsWindow = false;
  /** The waits for a person the client was asked to open the Runs window for, by run, worker and start. */
  const waitsOpened = new Set<string>();
  /** The running lines the client marks, as its setting chooses (`EditorCredentials.runningLines`); null for none. */
  const runningLinesChoice = (): RunningLinesChoice | null => {
    if (!marksRunningLine) return null;
    const choice = credentials.runningLines;
    return choice === 'watched' || choice === 'off' ? choice : 'all';
  };
  /** The editor's display language, as `initialize` names it. */
  let clientLocale: string | null = null;
  /** The editor running the service, as `initialize` names it. */
  let clientName: string | null = null;
  /** Where a run's picks go, as the client names it (`InitializationOptions.runPairing`, `piwi/setRunPairing`). */
  let runPairing: EditorPairing | null = null;
  /** The discovery file as the service last wrote it, without `send` and `agents`: null until it listens. */
  let discovered: EditorDiscovery | null = null;
  /** Write the discovery file again, naming where a run's picks go as the client last said. */
  const publishDiscovery = () => {
    if (!discovered) return;
    options.publish?.({
      ...discovered,
      ...(runPairing ? { send: runPairing } : {}),
      // The token of this process alone: the one the client keeps outlives it, and stays off the disk.
      ...(agentServer ? { agents: { url: agentServer.url, token: agentServer.localToken } } : {}),
    });
  };
  /** The hub's WebSocket, for Piwi Picker: null until it listens, and on a machine that refuses a port. */
  let runHub: RunHub | null = null;
  /** The loopback ports the client forwards to the hub from the browser's machine (`piwi/hub`). */
  let hubForwarded: number[] = [];
  /** The MCP server for agents, once `piwi/agents` turned it on; the port and the token the client keeps for it. */
  let agentServer: AgentServer | null = null;
  let agentOpening: Promise<AgentServer | null> | null = null;
  /** What the client last asked of it: a server that opens after it was turned off is closed at once. */
  let agentWanted = false;
  let agentPrefs: InitializationOptions['agents'] = undefined;
  /** The command lines of the runs the service built, by ref, which the hub names to Piwi Picker. */
  const runCommands = new Map<string, string>();
  /**
   * The runs the service built to be watched (with the editor's breakpoints, or a `page.pause()`) or whose start options
   * hold their failures, by ref.
   */
  const watchedRuns = new Set<string>();
  /** Who started a run the service built when a person did not (`Started by Claude Code`), by ref. */
  const runLabels = new Map<string, string>();
  /**
   * A context's run in progress as the clients get it: its page, who started an own run when a person did not, and how
   * many of its tests may be stuck.
   */
  function liveAnswer(live: LiveRun, url: string, stuck: number): LiveRun {
    const label = live.own && live.ref ? runLabels.get(live.ref) : undefined;
    return { ...live, url, ...(label ? { label } : {}), ...(stuck ? { stuck } : {}) };
  }
  /** What each registered run is called (`runName`) and where it runs, by its ref, kept as long as its command line or its live run. */
  const runNames = new Map<string, { name: string; cwd: string }>();
  /** The runs the service built for nobody to attend (`unattended`), by ref, the latest `MAX_RUN_COMMANDS` of them. */
  const unattendedRuns = new Set<string>();
  /** The lines of the files the runs stop in, as each run has them and as the editor holds them now. */
  const runLines = new RunLines();
  /** A file as `RunLines` names it: its absolute path, in lower case on Windows, as `samePath` compares them. */
  const lineKey = (file: string): string =>
    process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  /**
   * A file's text and modification time on disk; null when it cannot be read. Its text is an editor's: without the byte
   * order mark a file saved with one starts with, which an editor's document never holds.
   */
  const diskFile = (file: string): DiskFile => {
    try {
      return { text: fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''), mtime: fs.statSync(file).mtimeMs };
    } catch {
      return null;
    }
  };
  /** Whether a checkout's file is one to read for a stop's code: a regular file, at most `MAX_CHECKOUT_FILE` bytes. */
  const isCheckoutFile = (file: string): boolean => {
    try {
      const stat = fs.statSync(file);
      return stat.isFile() && stat.size <= MAX_CHECKOUT_FILE;
    } catch {
      return false;
    }
  };
  /** Whether a worker of a job the desktop app runs in a throwaway checkout stands stopped in `file`. */
  const inCheckoutStop = (file: string): boolean =>
    runSessions.current().some(
      (session) =>
        !!session.checkout &&
        session.workers.some((worker) => {
          const stopped = worker.stop ? uriToPath(worker.stop.uri) : null;
          return stopped !== null && lineKey(stopped) === lineKey(file);
        }),
    );
  /** The files the editor holds with changes it has not saved, which a run starting now does not have. */
  const unsavedFiles = (): string[] =>
    documents.all().flatMap((document) => {
      const file = uriToPath(document.uri);
      if (!file || !contextFor(file)) return [];
      const disk = diskFile(file);
      return disk && !sameText(disk.text, document.getText()) ? [lineKey(file)] : [];
    });
  /** The run line the client holds (`piwi/runLineChanged`), as last sent. */
  let lineSent = JSON.stringify(null);
  /**
   * The tests the editor's own runs show on their lines changed, or may have: the run status says so, at most every
   * `RUN_TESTS_PACE_MS`, as the sessions are paced.
   */
  let runTestsPending: ReturnType<typeof setTimeout> | null = null;
  const runTestsChanged = () => {
    runTestsPending ??= setTimeout(() => {
      runTestsPending = null;
      sendRunStatus();
    }, RUN_TESTS_PACE_MS);
  };
  /** Send the run line once it changed, after the change the session brings is heard. */
  const lineChanged = () =>
    queueMicrotask(() => {
      const line = runLine(runSessions.current(), runSessions.sharingWindow);
      const json = JSON.stringify(line);
      if (json === lineSent) return;
      lineSent = json;
      void connection.sendNotification(RUN_LINE_NOTIFICATION, { line } satisfies RunLineParams);
    });
  /** The runs the service built, as their workers tell them on the run channel. */
  let clientPageView: ClientPageView | null = null;
  let clientLaneView: ClientLaneView | null = null;
  let runningLines: RunningLines | null = null;
  /** Whether a page is one of the instance at `serverUrl`: its origin, and under its path. */
  const onInstance = (page: string, serverUrl: string): boolean => {
    try {
      const at = new URL(page);
      const instance = new URL(serverUrl);
      const base = instance.pathname.replace(/\/+$/, '');
      return at.origin === instance.origin && (at.pathname === base || at.pathname.startsWith(`${base}/`));
    } catch {
      return false;
    }
  };

  /**
   * A run the developer started outside the editor (a terminal's, the IDE's test runner's), once its own process names
   * its page on a context's instance: the run watch follows it as the developer's own, and tells its verdict as it ends.
   */
  const adoptOutsideRun = (session: RunSession) => {
    if (session.ended || !session.page || !session.root || !(session.terminal || session.runner)) return;
    // A run nobody attends (its output piped elsewhere, an agent's) is nobody's to be told of.
    if (isUnattendedRef(session.ref)) return;
    const context = contexts.find((c) => c.root === session.root);
    const serverUrl = context?.client?.connection.serverUrl;
    if (!context || !serverUrl || !onInstance(session.page.url, serverUrl)) return;
    runWatch.adopt(context, session.page.id, session.ref, session.runner ? 'runner' : 'terminal');
  };

  const runSessions = new RunSessions({
    // A run's page is linked under the instances the configs connect to, the desktop app's included.
    instances: () => contexts.map((c) => c.client?.connection.serverUrl),
    // The workers' lines name the editor (`Visual Studio Code`), as it named itself at `initialize`.
    workerHost: () => clientName,
    notify: (session) => {
      adoptOutsideRun(session);
      ownRunTests.sessionChanged(session);
      runTestsChanged();
      clientPageView?.changed();
      clientLaneView?.changed();
      runningLines?.changed();
      void connection.sendNotification(RUN_SESSION_NOTIFICATION, session);
      runHub?.push(session);
      lineChanged();
      openRunsWindowForWaits(session);
    },
    presenceChanged: (session) => runHub?.push(session),
    attempt: (ref, started, attempt) => runHub?.attempt(ref, started, attempt),
    cost: (ref, memory, lanes) => runHub?.cost(ref, memory, lanes),
    wantsPositions: () => runningLines?.wantsPositions() ?? false,
    position: (at, call) => runningLines?.fromPosition(at, call),
    // The client, or a Piwi Picker subscribed to the hub.
    answersStops: () => answersStops || !!runHub?.answersStops(),
    // A reproduction the desktop app runs in a throwaway checkout holds its failures from its start, as the app's own.
    watched: (ref) => watchedRuns.has(ref) || (checkoutCommitOf(ref) !== null && !isUnattendedRef(ref)),
    // A run nobody attends: one the service built so, and one started in a terminal piped elsewhere.
    holdsFailures: (ref) => !unattendedRuns.has(ref) && !isUnattendedRef(ref),
    labelOf: (ref) => runLabels.get(ref) ?? null,
    nameOf: (ref) => runNames.get(ref)?.name ?? null,
    // A run started in a terminal names itself so, by no command the service built.
    terminal: (ref) => ref.startsWith(TERMINAL_REF_PREFIX) && !runCommands.has(ref),
    // A run's code is the files as they stood when its command was built, or, for a rerun, as they stand now.
    sessionStarted: (ref, again) => runLines.started(ref, unsavedFiles, !again),
    askedToWatch: (ask) => void connection.sendNotification(ASK_TO_WATCH_NOTIFICATION, ask satisfies AskToWatchParams),
    shareWindowChanged: (on) => {
      void connection.sendNotification(SHARE_WINDOW_NOTIFICATION, { on } satisfies ShareWindowParams);
      runHub?.shareWindowChanged(on);
      lineChanged();
    },
    notice: (root, severity, message, key) => sendNotice({ root, severity, message, key }),
    // A run runs in its config's folder as the file system spells it (`commandFolder`).
    rootOf: (cwd) => contexts.find((c) => samePath(commandFolder(c), cwd) || samePath(c.root, cwd))?.root ?? null,
    writesCode: () => writesCode,
    onRegion: (stop, region) =>
      'refused' in region
        ? stopActions.regionRefused(stop, region.refused)
        : stopActions.region(stop, region.locator, region.snapshot),
    // An agent following the runs through the MCP server hears what each worker says, and a debug run its stops.
    // So does the client, for a test tree of the run: each test as it begins and ends.
    heard: (ref, worker, what, root) => {
      runAgent.heard(ref, worker, what, root);
      debugRuns.heard(ref, worker, what, root);
      ownRunTests.heard(ref, worker, what, root);
      if (what.type === 'test-end' || what.type === 'left' || what.type === 'ended') runTestsChanged();
      const tell = (event: Omit<RunTestEvent, 'ref' | 'worker' | 'root'>) =>
        void connection.sendNotification(RUN_TEST_NOTIFICATION, { ref, worker, root, ...event });
      if (what.type === 'test-begin') tell({ type: 'test-begin', test: what.test });
      else if (what.type === 'test-end') tell({ type: 'test-end', status: what.status, ok: what.ok });
      // A worker gone before its test ended (it crashed, or the run was stopped): that test was interrupted.
      else if (what.type === 'left') tell({ type: 'test-end', status: 'interrupted' });
    },
    // The run runs a file as it stood on disk when it started: one written since keeps each line as it is.
    runText: (ref, file) => {
      const disk = diskFile(file);
      const started = runLines.startedAt(ref);
      return disk && (started === null || disk.mtime <= started) ? disk.text : null;
    },
    traceViewer: options.traceViewer ?? startTraceViewer,
    ...(options.traceDisplay ? { traceDisplay: options.traceDisplay } : {}),
    // A test waits for a person only where the client opens the Runs window the hub serves.
    showsPerson: () => hostsRunsWindow && runsWindowPage !== null && runHub !== null,
  });
  followedSessions = () => runSessions.current();
  /** The Runs window's streams on the hub, for the page it serves. */
  const runsWindows = new HubWindows({
    hub: () => runHub,
    sessions: runSessions,
    who: { kind: 'editor', name: 'the Runs window' },
  });
  /**
   * The address of the Runs window, showing `ref` first, with a new pass to it; null while the hub does not listen or
   * has no page.
   */
  const runsWindowAddress = (ref?: string | null): string | null =>
    runHub && runsWindowPage ? runsWindowUrl(`http://127.0.0.1:${runHub.port}`, runsWindowPasses.give(), ref) : null;
  /** A test of `session` began to wait for a person: the client opens the Runs window, once a wait. */
  function openRunsWindowForWaits(session: RunSession): void {
    const prefix = `${session.ref}\n`;
    if (session.ended) {
      for (const key of waitsOpened) if (key.startsWith(prefix)) waitsOpened.delete(key);
      return;
    }
    if (!hostsRunsWindow) return;
    // A wait that ended is forgotten: only the waits of the run now stay.
    const waiting = new Set(
      session.workers.flatMap((worker) => (worker.person ? [`${prefix}${worker.worker}\n${worker.person.since}`] : [])),
    );
    for (const key of waitsOpened) if (key.startsWith(prefix) && !waiting.has(key)) waitsOpened.delete(key);
    for (const worker of session.workers) {
      if (!worker.person) continue;
      const key = `${prefix}${worker.worker}\n${worker.person.since}`;
      if (waitsOpened.has(key)) continue;
      const url = runsWindowAddress(session.ref);
      if (!url) return;
      waitsOpened.add(key);
      void connection.sendNotification(OPEN_RUNS_WINDOW_NOTIFICATION, {
        ref: session.ref,
        text: worker.person.text,
        url,
      } satisfies OpenRunsWindowParams);
    }
  }
  clientPageView = new ClientPageView(
    runSessions,
    (frame) => connection.sendNotification(PAGE_FRAME_NOTIFICATION, frame),
    () => clientName,
  );
  runningLines = new RunningLines({
    laneRunning: (ref, lane) => runSessions.laneRunning(ref, lane),
    lanePositions: (ref, lane) => runSessions.lanePositions(ref, lane),
    notify: (line) => connection.sendNotification(RUNNING_LINE_NOTIFICATION, line),
    choice: runningLinesChoice,
  });
  clientLaneView = new ClientLaneView(
    runSessions,
    (frame) => {
      const message = () => connection.sendNotification(LANE_FRAME_NOTIFICATION, laneFrameMessage(frame));
      return laneStream.open ? laneStream.send(frame).catch(message) : message();
    },
    () => clientName,
    (layer) => connection.sendNotification(LANE_LAYER_NOTIFICATION, layer),
    runningLines,
  );
  /** The running lines' choice changed: what is marked follows it, and the workers are asked for positions or not. */
  const runningLinesSwitched = (before: RunningLinesChoice | null) => {
    if (runningLinesChoice() === before) return;
    runningLines?.switched();
    void clientLaneView?.switched();
    runSessions.positionsChanged();
  };
  /** The runs that debug a failure: the line each stops at once, and the suggested locator outlined there. */
  const debugRuns = new DebugRuns({
    sessions: runSessions,
    notice: (root, severity, message) =>
      void connection.sendNotification(NOTICE_NOTIFICATION, { root: root ?? '', severity, message } satisfies Notice),
  });
  const recordRequested = (handoff: Handoff) => {
    // The run ran in its config's folder as the file system spells it (`commandFolder`): the test names its file so,
    // and the editor as its workspace does (a folder opened through a link).
    const spelled = (c: PiwiContext): string | null => {
      if (relativeTo(c.root, handoff.file) !== null) return handoff.file;
      const relative = relativeTo(commandFolder(c), handoff.file);
      return relative === null ? null : path.join(c.root, relative);
    };
    const file =
      contexts.map(spelled).find((f): f is string => f !== null && !!contextFor(f)) ??
      (contextFor(handoff.file) ? handoff.file : null);
    if (!file) {
      // A test stopped in a desktop app's throwaway checkout records nothing into the checkout's file.
      const stopped = pathToFileURL(handoff.file).href;
      const checkout = runSessions
        .current()
        .find((s) => s.checkout && s.workers.some((w) => w.stop?.uri === stopped))?.checkout;
      recordChannel?.refuse(
        handoff.id,
        checkout
          ? checkoutRecordWhy(checkout.commit)
          : `no Playwright config of this editor's workspace holds ${handoff.file}.`,
      );
      return;
    }
    // The steps go above the paused call where it stands now, which an earlier recording at this stop moved down.
    const now = stopLineNow(file, handoff.line - 1);
    if ('refusal' in now) {
      recordChannel?.refuse(handoff.id, now.refusal);
      return;
    }
    handoff.file = file;
    handoff.line = now.line + 1;
    void connection.sendNotification(RECORD_REQUESTED_NOTIFICATION, {
      handoff: handoff.id,
      uri: pathToFileURL(handoff.file).href,
      line: handoff.line - 1,
      reason: handoff.reason,
    } satisfies RecordRequested);
  };

  const recordings = new RecordingSessions({
    distDir,
    notify: (update) => void connection.sendNotification(RECORDING_NOTIFICATION, update),
    readOptions: projectOptions,
    launch: options.launchRecorder,
    env,
    readText: (uri) => documents.get(uri)?.getText() ?? null,
  });

  /** The code made at the stops of the runs the service built, written by the client. */
  const stopActions = new StopActions({
    sessions: runSessions,
    recordings,
    writesCode: () => writesCode,
    notify: (code) => void connection.sendNotification(STOP_CODE_NOTIFICATION, code),
    notice: (root, message) =>
      void connection.sendNotification(NOTICE_NOTIFICATION, {
        root: root ?? folders[0] ?? '',
        severity: 'warning',
        message,
      } satisfies Notice),
    // Piwi Picker hears what each code from a stop came to, whichever surface started it.
    outcome: (outcome) => runHub?.code(outcome),
    lineNow: (stop, target) => {
      const file = uriToPath(target.uri);
      if (!file) return { refusal: `${target.uri} is not a file.` };
      const open = !!openDocument(file);
      return runLines.lineNow(stop.ref, lineKey(file), stop.line, open, open ? null : diskFile(file));
    },
    target: (file) => {
      const context = contextFor(file);
      const text = context && playwrightConfigFile(context.root) ? readText(file) : null;
      if (text === null) return null;
      const open = openDocument(file);
      return {
        uri: open?.uri ?? pathToFileURL(file).href,
        text,
        version: open?.version ?? null,
        preferLocators: suiteLocators(context),
        expectModule: expectModuleOf(text, { siblings: () => siblingSpecs(file) }),
      };
    },
    // A stop of a job the desktop app runs in a throwaway checkout: its code is made from the checkout's file as the
    // editor holds it, else as it is on disk, to copy.
    copy: (stop, file) => {
      const commit = checkoutCommitOf(stop.ref);
      const open = commit && isCheckoutFile(file) ? openDocument(file) : undefined;
      const text = commit && isCheckoutFile(file) ? (open?.getText() ?? diskFile(file)?.text ?? null) : null;
      if (!commit || text === null) return null;
      return {
        why: checkoutCopyWhy(commit),
        target: {
          uri: open?.uri ?? pathToFileURL(file).href,
          text,
          version: null,
          preferLocators: new Set<string>(),
          expectModule: expectModuleOf(text, { siblings: () => siblingSpecs(file) }),
        },
      };
    },
    language: () => clientLocale,
    editor: () => clientName,
  });

  /** The runs the service built, as the tools of its MCP server for the agents of this machine (`piwi/agents`). */
  const runAgent = new RunAgent({
    sessions: runSessions,
    // The client writes the code into the file, where the agent reads it: the answer says where it went.
    writeCode: (stop, input) => {
      const { ok, message } = stopActions.agentCode(stop, input);
      return { ok, message };
    },
    notice: (root, message, key) =>
      sendNotice({ root: root ?? folders[0] ?? '', severity: 'information', message, key }),
    command: (ref) => runCommands.get(ref) ?? null,
    startRun: (start) => startAgentRun(start),
    startsRuns: () => startsRuns,
    preferLocators: (root) => suiteLocators(root ? contextOfRoot(root) : null),
    ...(options.agentFollowIdleMs === undefined ? {} : { followIdleMs: options.agentFollowIdleMs }),
  });

  /**
   * How a flow's URLs are written for a context: as paths when a project's `baseURL` is on the origin it was recorded
   * on, else whole; as paths when the config's options cannot be read within a few seconds.
   */
  const stepUrls = async (context: PiwiContext, origin: string | null): Promise<'relative' | 'absolute'> => {
    const configFile = playwrightConfigFile(context.root);
    if (!configFile) return 'relative';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = await Promise.race([
      projectOptions(configFile).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), OPTIONS_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (!read) return 'relative';
    const bases = read.projects.map((p) => originOf(p.use.baseURL));
    return origin && bases.includes(origin) ? 'relative' : 'absolute';
  };

  async function validate(document: TextDocument): Promise<void> {
    const file = uriToPath(document.uri);
    const context = file ? contextFor(file) : null;
    if (!file || !context?.index) {
      analysisDiagnostics.delete(document.uri);
      publish(document.uri);
      return;
    }
    const lines = document.getText().split(/\r?\n/);
    const relative = relativeTo(context.root, file);
    const diagnostics: Diagnostic[] = [];
    if (isTestCode(context, relative)) {
      appAnalyses.delete(document.uri);
      if (SPEC_FILE.test(relative!) && context.timeouts.size) {
        const cases = await context.casesOf(relative!);
        for (const call of testCalls(lines)) {
          const found = caseOfCallOrTitle(cases, call);
          const advice = found ? context.timeouts.get(found.id) : undefined;
          if (!advice) continue;
          const i = call.line;
          const text = lines[i]!;
          const start = text.length - text.trimStart().length;
          diagnostics.push({
            range: { start: { line: i, character: start }, end: { line: i, character: text.trimEnd().length } },
            severity: DiagnosticSeverity.Information,
            source: 'Piwi',
            code: 'timeout',
            message: timeoutMessage(advice),
            data: { testCaseId: advice.testCaseId, line: i },
          });
        }
      }
      const findings =
        credentials.locatorWarnings === false ? [] : stabilityFindings(locatorsInFile(context.index, relative!));
      for (const finding of findings) {
        const text = lines[finding.line - 1] ?? '';
        const range = locatorRange(text, finding.locator);
        diagnostics.push({
          range: {
            start: { line: finding.line - 1, character: range.start },
            end: { line: finding.line - 1, character: range.end },
          },
          severity: finding.level === 'brittle' ? DiagnosticSeverity.Warning : DiagnosticSeverity.Hint,
          source: 'Piwi',
          code: finding.level,
          message: finding.message,
          data: { locator: finding.locator, line: finding.line },
        });
      }
    } else {
      // Read once the file is open, so its marks and lenses have it when the client asks.
      const target = coverageTarget(document.uri);
      if (target) void coverageOfTarget(target);
      const repoRelative = relativeTo(context.repoRoot, file);
      const before = repoRelative ? await context.committed(repoRelative) : null;
      if (repoRelative && before !== null) {
        const maps = await context.translationMaps();
        const groups = breaksByAnchor(
          breaksOfChange(diffLines(repoRelative, before, document.getText()), context.index, {
            translations: (key, side) => (side === 'old' ? maps.old : maps.new).get(key),
            readFile: (_p, side) => (side === 'old' ? before : document.getText()),
            reach: reachFrom(context.codeIndex),
          }),
        );
        if (!isOpen(document)) return;
        appAnalyses.set(document.uri, { context, groups });
        for (const group of groups) {
          const line = Math.max(0, group.anchor.line - 1);
          const text = lines[line] ?? '';
          const at = text.indexOf(group.anchor.after ?? group.anchor.before);
          const likely = group.breaks.some((b) => b.confidence === 'likely');
          diagnostics.push({
            range: {
              start: { line, character: at >= 0 ? at : text.length - text.trimStart().length },
              end: { line, character: at >= 0 ? at + (group.anchor.after ?? group.anchor.before).length : text.length },
            },
            severity: likely ? DiagnosticSeverity.Warning : DiagnosticSeverity.Information,
            source: 'Piwi',
            code: 'locator-break',
            message: breakMessage(group.anchor, group.breaks),
            data: { anchorLine: group.anchor.line, before: group.anchor.before },
          });
        }
      } else {
        appAnalyses.delete(document.uri);
      }
    }
    // Closed while the committed text, translations or cases were read: nothing to show.
    if (!isOpen(document)) return;
    analysisDiagnostics.set(document.uri, diagnostics);
    publish(document.uri);
  }

  const schedule = (document: TextDocument, delay = options.debounceMs ?? DEBOUNCE_MS) => {
    clearTimeout(timers.get(document.uri));
    timers.set(
      document.uri,
      setTimeout(() => {
        timers.delete(document.uri);
        // The failures and the coverage marks follow the edit: placed again on the edited buffer.
        placeAgainSoon(document);
        coverageAgain(urisOf(document.uri));
        void validate(document).catch((e) => logError(`Piwi: ${(e as Error).message}`));
      }, delay),
    );
  };

  const currentStatus = (): StatusResult => ({
    contexts: contexts.map((c) => ({
      root: c.root,
      label: contextLabel(c.root, folders),
      connected: !!c.index && !c.problem,
      serverUrl: c.client?.connection.serverUrl ?? null,
      source: c.source,
      projectId: c.project?.id ?? null,
      projectName: c.project?.name ?? null,
      environment: statusEnvironment(c),
      branch: c.branch ?? c.index?.defaultBranch ?? null,
      locators: c.index?.locators.length ?? 0,
      reachedFiles: c.codeIndex?.files.length ?? 0,
      problem: c.problem,
      problemKind: c.problemKind,
      instance: c.instance,
    })),
    desktopUrl: readDesktopDiscovery(env)?.url ?? null,
  });

  let lastStatus = '';
  /**
   * The baselines the client keeps, applied to the contexts: every choice they name when the credentials carry them,
   * the ladder for a context they leave out; the choices held stay when the credentials carry none.
   */
  const applyBaselines = () => {
    const baselines = credentials.baselines;
    if (!baselines || typeof baselines !== 'object') return;
    for (const c of contexts) c.baseline = parseBaselineChoice(baselines[c.root]) ?? { kind: 'ladder' };
  };

  /**
   * The environments the client keeps, applied to the contexts: every choice they name when the credentials carry
   * them, none for a context they leave out; the choices held stay when the credentials carry none.
   */
  const applyEnvironments = () => {
    const environments = credentials.environments;
    if (!environments || typeof environments !== 'object') return;
    for (const c of contexts) c.keepEnvironment(keptEnvironmentOf(environments[c.root]));
  };

  /** Tell the client the contexts' status when it changed. */
  const statusChanged = () => {
    const next = currentStatus();
    const serialized = JSON.stringify(next);
    if (serialized !== lastStatus) {
      lastStatus = serialized;
      void connection.sendNotification(STATUS_NOTIFICATION, next);
    }
  };

  /** The refresh running, and the one asked for meanwhile, which follows it. */
  let refreshing: Promise<void> | null = null;
  let refreshNext: Promise<void> | null = null;

  /**
   * Read every context's connection, latest run and indexes again. Refreshes never overlap: one asked for while another
   * runs follows it, once for all the asks meanwhile, and reads with the credentials of the latest.
   */
  function refreshAll(): Promise<void> {
    if (!refreshing) {
      refreshing = refreshContexts().finally(() => {
        refreshing = null;
      });
      return refreshing;
    }
    refreshNext ??= refreshing
      .catch(() => undefined)
      .then(() => {
        refreshNext = null;
        return refreshAll();
      });
    return refreshNext;
  }

  async function refreshContexts(): Promise<void> {
    // The contexts read afresh, together: those of one project share each read.
    forgetShared(answers);
    // A context's failures are published once its run is read, without waiting for the indexes read after it.
    const runRead = () => {
      runChanged();
      statusChanged();
    };
    await Promise.all(contexts.map((c) => c.refresh(env, credentials, runRead)));
    runWatch.sync();
    // A key the instance refused may be valid again: the streams it refused are opened again on each refresh.
    runWatch.retryRefused();
    runChanged();
    statusChanged();
    // The coverage is asked again with its `ETag`: the open documents' marks as they are analyzed again, the others now.
    // A version the repository lacked may have been fetched since: the marks are placed again.
    void blobTexts.forgetMissing();
    marksKept.clear();
    for (const c of contexts) c.staleCoverage();
    for (const document of documents.all()) schedule(document, 0);
    coverageAgain([...coverageHeld.keys()].filter((uri) => !documents.get(uri)));
    retryUnreachable();
  }

  /** Read again soon while an instance does not answer: 15 s, then twice as long each time, up to the refresh's pace. */
  function retryUnreachable(): void {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    if (stopped || !contexts.some((c) => c.problemKind === 'unreachable')) {
      retryWait = 0;
      return;
    }
    const refreshMs = options.refreshMs ?? REFRESH_MS;
    retryWait = Math.min(refreshMs, retryWait ? retryWait * 2 : (options.unreachableRetryMs ?? UNREACHABLE_RETRY_MS));
    if (retryWait >= refreshMs) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void refreshAll();
    }, retryWait);
    retryTimer.unref?.();
  }

  /**
   * A repository's `HEAD` moved, by a checkout or a commit: its contexts drop what `HEAD` gave them and read the latest
   * run again, the checked-out branch's, published when it changed, and the open documents are analyzed again, so the
   * locators a change breaks are compared with the new `HEAD`.
   */
  async function headMoved(members: PiwiContext[]): Promise<void> {
    forgetShared(answers);
    const changed = await Promise.all(
      members.map(async (c) => {
        await c.headMoved();
        return c.refreshRun();
      }),
    );
    if (stopped) return;
    if (changed.some(Boolean)) {
      runChanged();
      pollRuns();
    }
    for (const document of documents.all()) schedule(document, 0);
    // The uncovered changes of a file the client holds marks of are counted from the new base.
    coverageAgain([...coverageHeld.keys()].filter((uri) => !documents.get(uri)));
  }

  /**
   * Watch `HEAD` and `logs/HEAD` of each repository the contexts are in, as the desktop app's file is watched: a
   * checkout writes the first, a commit the second. A move while one is read is read once more after it.
   */
  async function watchRepositories(): Promise<void> {
    const byRoot = new Map<string, PiwiContext[]>();
    for (const c of contexts) {
      const root = await repositoryRoot(c.root);
      byRoot.set(root, [...(byRoot.get(root) ?? []), c]);
    }
    for (const [root, members] of byRoot) {
      const files = await headFiles(root);
      if (stopped) return;
      let moving: Promise<void> | null = null;
      let again = false;
      const listener = (now: fs.Stats, before: fs.Stats) => {
        if (now.mtimeMs === before.mtimeMs && now.size === before.size) return;
        if (moving) {
          again = true;
          return;
        }
        moving = (async () => {
          do {
            again = false;
            await headMoved(members);
          } while (again && !stopped);
        })().finally(() => {
          moving = null;
        });
      };
      for (const file of files) {
        fs.watchFile(file, { interval: options.gitWatchMs ?? GIT_WATCH_MS, persistent: false }, listener);
        headWatches.push({ file, listener });
      }
    }
  }

  connection.onInitialize((params: InitializeParams) => {
    folders = (params.workspaceFolders ?? []).map((f) => uriToPath(f.uri)).filter((f): f is string => !!f);
    if (!folders.length && params.rootUri) {
      const root = uriToPath(params.rootUri);
      if (root) folders = [root];
    }
    watchesFiles = params.capabilities.workspace?.didChangeWatchedFiles?.dynamicRegistration === true;
    const workspaceEdit = params.capabilities.workspace?.workspaceEdit;
    previewsEdits = !!workspaceEdit?.documentChanges && !!workspaceEdit.changeAnnotationSupport;
    const init = params.initializationOptions as InitializationOptions | undefined;
    credentials = init?.credentials ?? {};
    answersStops = init?.runControl === true;
    writesCode = init?.stopCode === true;
    stopsRuns = init?.stopsRuns === true;
    startsRuns = init?.startsRuns === true;
    marksRunningLine = init?.runningLine === true;
    hostsRunsWindow = init?.runsWindow === true;
    if (init?.shareWindow === true) runSessions.share({ on: true, scope: 'window' });
    agentPrefs = init?.agents && typeof init.agents === 'object' ? init.agents : undefined;
    runPairing = typeof init?.runPairing === 'string' ? parsePairing(init.runPairing) : null;
    clientLocale = typeof params.locale === 'string' && params.locale ? params.locale : null;
    const name = params.clientInfo?.name;
    clientName = typeof name === 'string' && name ? name.slice(0, 200) : null;
    return {
      capabilities: {
        textDocumentSync: TextDocumentSyncKind.Incremental,
        hoverProvider: true,
        completionProvider: { triggerCharacters: ['.', '('] },
        codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] },
      },
      serverInfo: { name: 'Piwi' },
    };
  });

  /**
   * Another tool asks through the hub to stop the run of `ref` (`stop`): the client stops it as its own Stop does
   * (`piwi/stopRun`), a run that ended or one started in a terminal refused here, an answer the client did not give
   * read as a refusal.
   */
  const stopRunAsked = async (ref: string): Promise<RunControlResult> => {
    const session = runSessions.current().find((s) => s.ref === ref);
    if (session?.terminal) return { ok: false, message: 'The run was started in a terminal: stop it there.' };
    if (session?.checkout) return { ok: false, message: 'The desktop app runs this reproduction: stop it there.' };
    if (!session || !canStopRun(session)) return { ok: false, message: 'The run has ended.' };
    try {
      const answer: unknown = await connection.sendRequest(STOP_RUN_REQUEST, { ref } satisfies StopRunParams);
      if (isRunControlResult(answer)) return { ok: answer.ok, message: answer.message.slice(0, 500) };
    } catch {
      // The client did not answer: said below.
    }
    return { ok: false, message: 'The editor did not stop the run: stop it there.' };
  };

  connection.onInitialized(() => {
    for (const folder of folders) {
      for (const root of findPlaywrightRoots(folder)) {
        if (!contexts.some((c) => c.root === root)) contexts.push(new PiwiContext(root, answers));
      }
    }
    applyBaselines();
    applyEnvironments();
    void refreshAll();
    void pruneEvidence();
    // A spec saved, created or deleted is listed again, for the test tree.
    if (watchesFiles) {
      void connection.client
        .register(DidChangeWatchedFilesNotification.type, { watchers: [{ globPattern: WATCHED_SCRIPTS }] })
        .catch(() => {});
    }
    refreshTimer = setInterval(() => void refreshAll(), options.refreshMs ?? REFRESH_MS);
    refreshTimer.unref?.();
    pollRuns();
    // The desktop app writes its discovery file when it starts or a folder link
    // changes, and removes it on quit: read the connection again then.
    fs.watchFile(
      desktopFile,
      { interval: options.desktopWatchMs ?? DESKTOP_WATCH_MS, persistent: false },
      onDesktopFile,
    );
    // A checkout or a commit is read within seconds: the latest run and the diagnostics follow the new `HEAD`.
    void watchRepositories();
    // A client that serves its runs to agents from the start says so as it starts the service.
    if (agentPrefs?.enabled === true) void setAgents(true, false, false);
    void Promise.all([
      RecordChannel.open({
        onAttach: recordRequested,
        onCheck: (handoff) => stopActions.check(handoff),
        onRun: (socket, attach) => runSessions.attach(socket, attach),
        onRunMain: (socket, begin) => runSessions.attachMain(socket, begin),
      }),
      RunHub.open({
        sessions: runSessions,
        actions: stopActions,
        // An editor window shares its runs until the person stops: Piwi Picker offers it too.
        sharesWindow: true,
        lineNow: (ref, uri, line) => {
          const file = uriToPath(uri);
          if (!file) return null;
          const open = !!openDocument(file);
          const now = runLines.lineNow(ref, lineKey(file), line, open, open ? null : diskFile(file));
          return 'line' in now ? now.line : null;
        },
        runInfo: (ref, root) => {
          const context = root ? contextOfRoot(root) : null;
          return {
            command: runCommands.get(ref) ?? null,
            label: root ? contextLabel(root, folders) : null,
            project: context?.project?.name ?? null,
          };
        },
        welcome: () => ({ pid: process.pid, version: SERVICE_VERSION, client: clientName, roots: folders }),
        surfacesChanged: () => runSessions.surfacesChanged(),
        ...(stopsRuns ? { stopRun: stopRunAsked } : {}),
        forwarded: () => hubForwarded,
        // The lane stream is the client's own, read on this machine: never through a port the client forwards.
        serve: async (req, res, forwarded) =>
          (!forwarded && laneStream.serve(req, res)) ||
          serveRunsWindow(req, res, forwarded, {
            token: runHub?.token ?? '',
            passes: runsWindowPasses,
            windows: runsWindows,
            root: runsWindowPage,
          }),
        servesRunsWindow: () => runsWindowPage !== null,
        runsPagePass: () => (runsWindowPage ? runsWindowPasses.give() : null),
        peers: () => readLiveHubs(options.editorsDir ?? editorsDir()),
        peersMs: options.hubPeersMs,
        keepaliveMs: options.hubKeepaliveMs,
        helloMs: options.hubHelloMs,
      }),
    ]).then(([channel, hub]) => {
      if (stopped || shutDown) {
        channel?.close();
        hub?.close();
        return;
      }
      recordChannel = channel;
      runHub = hub;
      if (!channel && !hub) return;
      const bundle = path.join(distDir, 'record-ide.js');
      discovered = {
        pid: process.pid,
        host: os.hostname(),
        version: SERVICE_VERSION,
        client: clientName,
        startedAt: new Date().toISOString(),
        roots: folders,
        hub: hub && { url: hub.url, token: hub.token },
        runChannel: channel && { path: channel.path, token: channel.token },
        recorderBundle: fs.existsSync(bundle) ? bundle : null,
        unattended: true,
        checkout: true,
      };
      publishDiscovery();
    });
  });

  documents.onDidOpen((e) => {
    const file = uriToPath(e.document.uri);
    if (file && (contextFor(file) || inCheckoutStop(file))) {
      runLines.opened(lineKey(file), e.document.getText(), diskFile(file));
    }
    schedule(e.document, 0);
  });
  documents.onDidChangeContent((e) => schedule(e.document));
  documents.onDidClose((e) => {
    const file = uriToPath(e.document.uri);
    if (file) runLines.closed(lineKey(file), e.document.getText());
    recordings.stopFile(e.document.uri);
    clearTimeout(timers.get(e.document.uri));
    timers.delete(e.document.uri);
    appAnalyses.delete(e.document.uri);
    analysisDiagnostics.delete(e.document.uri);
    for (const uri of urisOf(e.document.uri)) {
      coverageHeld.delete(uri);
      coverageTurns.delete(uri);
      marksKept.delete(uri);
    }
    publish(e.document.uri);
    // Its failures, on the file as saved.
    placeAgainSoon();
  });

  connection.onCodeAction(async (params, token): Promise<CodeAction[]> => {
    const file = uriToPath(params.textDocument.uri);
    const context = file ? contextFor(file) : null;
    const document = documents.get(params.textDocument.uri);
    if (!file || !context || !document) return [];
    const actions: CodeAction[] = [];
    const lines = document.getText().split(/\r?\n/);
    for (const diagnostic of params.context.diagnostics) {
      // A request the client canceled, as it does once the cursor moved, is not answered further.
      if (token.isCancellationRequested) return [];
      if (diagnostic.source !== 'Piwi') continue;
      if (diagnostic.code === 'brittle' || diagnostic.code === 'watch') {
        const { locator, line } = diagnostic.data as { locator: string; line: number };
        const relative = relativeTo(context.root, file);
        if (!relative) continue;
        const replacement = stableReplacement(locator, line, relative, await context.alternativesOf(relative));
        const text = lines[line - 1] ?? '';
        const next = replacement ? replaceLocatorOnLine(text, locator, replacement.locator) : null;
        if (!replacement || next === null) continue;
        actions.push({
          title: `Use ${replacement.locator} (as of the last passing run)`,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          isPreferred: true,
          edit: {
            changes: {
              [params.textDocument.uri]: [
                {
                  range: { start: { line: line - 1, character: 0 }, end: { line: line - 1, character: text.length } },
                  newText: next,
                },
              ],
            },
          },
        });
      } else if (diagnostic.code === 'timeout') {
        const { testCaseId, line } = diagnostic.data as { testCaseId: number; line: number };
        const advice = context.timeouts.get(testCaseId);
        const change = advice ? timeoutEdit(lines, line, advice) : null;
        if (!advice || !change) continue;
        const current = lines[change.line] ?? '';
        actions.push({
          title:
            advice.kind === 'stale-slow' ? 'Remove test.slow()' : `Set the timeout to ${advice.recommendedTimeout} ms`,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          isPreferred: true,
          edit: {
            changes: {
              [params.textDocument.uri]: [
                change.replace
                  ? change.text
                    ? {
                        range: {
                          start: { line: change.line, character: 0 },
                          end: { line: change.line, character: current.length },
                        },
                        newText: change.text,
                      }
                    : {
                        range: {
                          start: { line: change.line, character: 0 },
                          end: { line: change.line + 1, character: 0 },
                        },
                        newText: '',
                      }
                  : {
                      range: { start: { line: change.line, character: 0 }, end: { line: change.line, character: 0 } },
                      newText: `${change.text}\n`,
                    },
              ],
            },
          },
        });
      } else if (diagnostic.code === 'locator-break') {
        const analysis = appAnalyses.get(params.textDocument.uri);
        const { anchorLine, before } = diagnostic.data as { anchorLine: number; before: string };
        const group = analysis?.groups.find((g) => g.anchor.line === anchorLine && g.anchor.before === before);
        if (!group) continue;
        const edits = rewriteEdits(group.breaks, (f, l) => lineOf(path.resolve(context.root, f), l));
        if (!edits.length) continue;
        const changes: Record<string, TextEdit[]> = {};
        for (const edit of edits) {
          const uri = pathToFileURL(path.resolve(context.root, edit.file)).href;
          (changes[uri] ??= []).push({
            range: {
              start: { line: edit.line - 1, character: 0 },
              end: { line: edit.line - 1, character: edit.oldText.length },
            },
            newText: edit.newText,
          });
        }
        const files = [...new Set(edits.map((e) => path.basename(e.file)))];
        actions.push({
          title: `Update ${plural(edits.length, 'locator')} in ${files.slice(0, 3).join(', ')}${files.length > 3 ? '…' : ''}`,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          isPreferred: true,
          edit: { changes },
        });
      } else if (diagnostic.code === 'ci-failure') {
        const data = diagnostic.data as FailureData;
        const found = failureOf(data);
        if (!found) continue;
        const { context: owner, failure } = found;
        const fixes: CodeAction[] = [];
        // Asked together; each waited for a while at most.
        const healingAsked = within(owner.healing(failure.executionId), null);
        const fixPlanAsked = failure.clusterId ? within(owner.fixPlan(failure.clusterId), null) : null;
        const healing = await healingAsked;
        const edit = healing?.edit;
        const line = diagnostic.range.start.line;
        const current = lines[line] ?? '';
        // The healing's edit names the line the run reported, wherever the edits since moved it.
        const reported = reportedOf(owner, failure).site?.line ?? line + 1;
        if (edit && edit.line === reported && current.trim() === edit.oldLine.trim() && edit.newLine.trim()) {
          const indent = current.slice(0, current.length - current.trimStart().length);
          fixes.push({
            title: `Heal: use ${healing!.recommendation?.recommended?.locator ?? edit.newLine.trim()}`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            isPreferred: true,
            edit: {
              changes: {
                [params.textDocument.uri]: [
                  {
                    range: { start: { line, character: 0 }, end: { line, character: current.length } },
                    newText: indent + edit.newLine.trimStart(),
                  },
                ],
              },
            },
          });
        }
        // A quick fix edits, but for checking an edit of the line that failed, first: running the test otherwise, its
        // trace, its context, its page, the desktop app's jobs and File an issue are the failure node's.
        if (data.edited) {
          fixes.unshift({
            title: 'Run with Piwi',
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            command: {
              title: 'Run with Piwi',
              command: 'piwi.runTests',
              arguments: [
                {
                  uri: params.textDocument.uri,
                  root: owner.root,
                  testIds: [failure.testCaseId],
                } satisfies RunTestsArgs,
              ],
            },
          });
        }
        actions.push(...fixes);
        const fixPlan = await fixPlanAsked;
        const planEdit = fixPlan ? fixPlanEdit(owner, fixPlan) : null;
        const verification = fixPlan ? verificationCommand(fixPlan.verify.command) : null;
        // The quick fix waits for the run variables as long as for its other lookups, and offers no run without them.
        const verifyRead = verification
          ? await within(
              owner.readRunVariables().catch(() => null),
              null,
            )
          : null;
        const verifyVariables =
          verifyRead && verifyRead.unknown === undefined ? ownCommandEnv(owner, verifyRead) : null;
        if (planEdit && verification && verifyVariables && typeof verifyVariables !== 'string') {
          actions.push({
            title: `Apply the fix plan (${plural(planEdit.files, 'file')}), then run its verification`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: planEdit.edit,
            command: {
              title: 'Run the verification',
              command: 'piwi.runCommand',
              arguments: [
                {
                  cwd: commandFolder(owner),
                  command: verification,
                  env: { ...verifyVariables, ...editorRunEnv() },
                  follow: true,
                } satisfies RunCommandArgs,
              ],
            },
          });
        } else if (planEdit) {
          actions.push({
            title: `Apply the fix plan (${plural(planEdit.files, 'file')})`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: planEdit.edit,
          });
        }
      }
    }
    return actions.map((a) => ({ ...a, title: piwiActionTitle(a.title) }));
  });

  // In test code: after a page expression's `.` (`page.`, `adminPage.`, `this.page.`), the chains the suite uses on the
  // pages this file's tests visit, and in `expect(` the same chains on the page in use there; at the start of a
  // statement, the project's functions for those pages; inside `piwi:` annotations and tags, their known values.
  connection.onCompletion(async (params): Promise<CompletionItem[]> => {
    const file = uriToPath(params.textDocument.uri);
    const context = file ? contextFor(file) : null;
    const document = documents.get(params.textDocument.uri);
    if (!file || !context?.index || !document) return [];
    const relative = relativeTo(context.root, file);
    if (!relative || !isTestCode(context, relative)) return [];
    const text = document.getText();
    const line = text.split(/\r?\n/)[params.position.line] ?? '';
    const before = line.slice(0, params.position.character);
    const annotation = await annotationItems(context, before, params.position);
    if (annotation) return annotation;
    const statement = /^(\s*)((?:await\s+)?[A-Za-z_$][\w$]*)?$/.exec(before);
    if (statement) {
      const functions = functionSuggestions(await context.functionCatalog(), filePages(context.index, relative));
      const start = { line: params.position.line, character: statement[1]!.length };
      return functions.map((f, i) => ({
        label: f.kind === 'page-object-method' && f.receiver ? `${f.receiver}.${f.name}` : f.name,
        kind: CompletionItemKind.Function,
        detail: [f.kind === 'page-object-method' ? f.importName : f.module, f.urlPattern].filter(Boolean).join(' · '),
        sortText: `~${String(i).padStart(3, '0')}`,
        filterText: `await ${f.receiver ? `${f.receiver}.` : ''}${f.name} ${f.name}`,
        insertTextFormat: InsertTextFormat.Snippet,
        textEdit: { range: { start, end: params.position }, newText: functionSnippet(f) },
      }));
    }
    const site = locatorCompletionSite(text, params.position.line, before);
    if (!site) return [];
    const start = { line: params.position.line, character: params.position.character - site.typed.length };
    return locatorSuggestions(context.index, relative).map((s, i) => ({
      label: site.prefix + s.locator,
      kind: CompletionItemKind.Value,
      detail: [
        plural(s.tests, 'test'),
        s.pages.slice(0, 3).join(', '),
        s.stability && s.stability.level !== 'stable' ? `${s.stability.level}: ${stabilityLabels(s.stability)}` : '',
      ]
        .filter(Boolean)
        .join(' · '),
      sortText: String(i).padStart(3, '0'),
      filterText: site.prefix + s.locator,
      textEdit: { range: { start, end: params.position }, newText: site.prefix + s.locator },
    }));
  });

  /** Completion inside a `piwi:` annotation or a tag; null when the cursor is in neither. */
  const annotationItems = async (
    context: PiwiContext,
    before: string,
    position: { line: number; character: number },
  ): Promise<CompletionItem[] | null> => {
    const item = (label: string, typed: string, detail?: string): CompletionItem => ({
      label,
      kind: CompletionItemKind.EnumMember,
      detail,
      textEdit: {
        range: { start: { line: position.line, character: position.character - typed.length }, end: position },
        newText: label,
      },
    });
    const type = /\btype:\s*(['"`])([\w:-]*)$/.exec(before);
    if (type) {
      return [
        item('piwi:owner', type[2]!, 'Who owns the test'),
        item('piwi:priority', type[2]!, 'critical, high, medium or low'),
        item('piwi:feature', type[2]!, 'The product area it covers'),
        item('piwi:link', type[2]!, 'A ticket, spec or runbook URL'),
      ];
    }
    const value = /\btype:\s*(['"`])piwi:(owner|priority|feature)\1\s*,\s*description:\s*(['"`])([^'"`]*)$/.exec(
      before,
    );
    if (value) {
      const words = await context.vocabulary();
      const values =
        value[2] === 'priority'
          ? ['critical', 'high', 'medium', 'low']
          : value[2] === 'owner'
            ? words.owners
            : words.features;
      return values.map((v) => item(v, value[4]!));
    }
    const tag = /\btag:\s*(?:\[[^\]]*)?(['"`])(@[\w-]*)$/.exec(before);
    if (tag) return (await context.vocabulary()).tags.map((t) => item(t.startsWith('@') ? t : `@${t}`, tag[2]!));
    return null;
  };

  connection.onHover(async (params, token): Promise<Hover | null> => {
    const file = uriToPath(params.textDocument.uri);
    const found = new Map<number, { context: PiwiContext; failure: BranchFailure }>();
    // The file's diagnostics, whichever form of its URI the client sent (`file:///c%3A/…` on Windows).
    const published = heldFor(failureDiagnostics, params.textDocument.uri);
    // These failures' diagnostics, under the pointer, say what failed, in which run and why beside the hover, which
    // gives the error's detail, then the failure's page; an editor shows a diagnostic only within its range.
    const diagnosedHere = new Set<number>();
    for (const d of published) {
      if (d.range.start.line !== params.position.line) continue;
      const hit = failureOf(d.data as FailureData);
      if (!hit) continue;
      found.set(hit.failure.executionId, hit);
      const { character } = params.position;
      if (character >= d.range.start.character && character <= d.range.end.character) {
        diagnosedHere.add(hit.failure.executionId);
      }
    }
    // A line of the failing call chain (the test's own line calling a page object) shows the failure too.
    const context = file ? contextFor(file) : null;
    const pass = placer();
    for (const failure of context?.failures?.failures ?? []) {
      const at = pass.place(context!, failure);
      const through =
        at?.state !== 'gone' &&
        !!at?.frames.some((frame) => frame.line - 1 === params.position.line && samePath(frame.file, file!));
      if (through && !found.has(failure.executionId)) found.set(failure.executionId, { context: context!, failure });
    }
    const analysis = await hoverOfAnalysis(params);
    const covered = file ? await coverageHover(params.textDocument.uri, params.position.line) : null;
    if (token.isCancellationRequested) return null;
    if (!found.size) {
      const value = [hoverText(analysis), covered].filter(Boolean).join('\n\n---\n\n');
      return value ? { contents: { kind: 'markdown', value } } : null;
    }
    const parts: string[] = [];
    // Asked together; each waited for a while at most.
    const lookups = [...found.values()].map(({ context, failure }) => ({
      shot: failure.screenshot ? within(context.evidence(failure.screenshot), null) : null,
      issues: within(context.issuesOf(failure), []),
    }));
    for (const [i, { context, failure }] of [...found.values()].entries()) {
      const shot = await lookups[i]!.shot;
      const issues = await lookups[i]!.issues;
      if (token.isCancellationRequested) return null;
      const message = failure.message?.trim();
      const at = pass.place(context, failure);
      const chain = (at?.frames ?? [])
        .slice(0, 5)
        .map(
          (frame) => `[${path.basename(frame.file)}:${frame.line}](${pathToFileURL(frame.file).href}#L${frame.line})`,
        );
      const run = runLabel(context, failure);
      const title = failure.title.replace(/[[\]]/g, '');
      const url = context.client?.executionUrl(failure.executionId) ?? '';
      const diagnosed = diagnosedHere.has(failure.executionId);
      // Several failures on one line: each part names its test.
      const named = diagnosed && found.size > 1 ? `${title} · ${run}` : '';
      parts.push(
        [
          diagnosed
            ? ''
            : `**${isLocalFailure(context, failure) ? 'Local failure' : 'CI failure'}** · [${title}](${url}) · ${run}${at?.state === 'edited' ? ` · edited since ${run}` : ''}`,
          diagnosed ? '' : (failure.headline ?? ''),
          message && message !== failure.headline ? fenced(message) : '',
          chain.length > 1 ? `Called from ${chain.join(' ← ')}` : '',
          ...issues.map(
            (l) =>
              `Known issue: [${[l.key, l.title].filter(Boolean).join(' ').replace(/[[\]]/g, '') || l.url}](${l.url})${l.statusText ? ` · ${l.statusText}` : ''}`,
          ),
          // Above the screenshot, which a hover shows past its first screen.
          diagnosed ? [url ? `[Open in dashboard](${url})` : '', named].filter(Boolean).join(' · ') : '',
          shot ? `![Failure screenshot](${pathToFileURL(shot).href})` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      );
    }
    const value = [...parts, hoverText(analysis), covered].filter(Boolean).join('\n\n---\n\n');
    return value ? { contents: { kind: 'markdown', value } } : null;
  });

  const hoverOfAnalysis = async (params: {
    textDocument: { uri: string };
    position: { line: number };
  }): Promise<Hover | null> => {
    const file = uriToPath(params.textDocument.uri);
    const context = file ? contextFor(file) : null;
    if (!file || !context?.index) return null;
    const line = params.position.line + 1;
    const analysis = appAnalyses.get(params.textDocument.uri);
    if (analysis) {
      const groups = analysis.groups.filter((g) => g.anchor.line === line);
      if (!groups.length) return null;
      const parts = groups.flatMap((g) =>
        g.breaks.map((b) => {
          const sites = [...new Set(b.uses.flatMap((u) => u.callSites))].slice(0, 3).map((s) => `\`${s}\``);
          const fix = b.rewrite ? `\n  → \`${b.rewrite}\`` : '';
          return `- \`${b.locator}\` · ${plural(b.tests.length, 'test')} · ${b.confidence} · ${sites.join(', ')}${fix}`;
        }),
      );
      return { contents: { kind: 'markdown', value: `**Piwi: locators this change breaks**\n\n${parts.join('\n')}` } };
    }
    const relative = relativeTo(context.root, file);
    if (!relative) return null;
    const here = locatorsInFile(context.index, relative).filter((l) => l.line === line);
    if (!here.length) return null;
    return { contents: { kind: 'markdown', value: here.map((l) => hoverFor(context, l)).join('\n\n---\n\n') } };
  };

  const hoverFor = (context: PiwiContext, l: LineLocator): string => {
    const tests = l.tests
      .slice(0, 10)
      .map(
        (t) =>
          `- ${statusIcon(t.status)} [${t.title.replace(/[[\]]/g, '')}](${context.client?.testUrl(t.id) ?? ''}) · \`${t.file}\``,
      )
      .join('\n');
    const pages = [
      ...new Set(l.uses.flatMap((u) => (u.pages ?? []).map((p) => context.index?.pages?.[p]).filter(Boolean))),
    ].slice(0, 5);
    const stability =
      l.stability && l.stability.level !== 'stable' ? `\n\n${l.stability.level}: ${stabilityLabels(l.stability)}` : '';
    return [
      `**\`${l.entry.locator}\`** · ${plural(l.tests.length, 'test')} · ${l.actions.slice(0, 4).join(', ')}`,
      tests,
      pages.length ? `Pages: ${pages.map((p) => `\`${p}\``).join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n')
      .concat(stability);
  };

  /**
   * The tests of a spec as it stands (`lines`): each `test(…)` call, the catalog's case of its title in its describe
   * blocks, the latest run's failure of that test placed on the files as they stand, a later run's pass of it, and its
   * latest result: the run in progress the service follows while it runs the test and once it ended it, else the
   * failure, the pass, or the catalog's status. Null for a test the catalog does not know.
   */
  /** The tests failing in a read of the failures, and those that failed in the latest complete run and passed since. */
  const failuresByCase = new WeakMap<
    BranchFailures,
    { failingNow: Map<number, BranchFailure>; fixedNow: Map<number, BranchResolved> }
  >();
  const byCase = (failures: BranchFailures | null) => {
    if (!failures) return { failingNow: new Map<number, BranchFailure>(), fixedNow: new Map<number, BranchResolved>() };
    let held = failuresByCase.get(failures);
    if (!held) {
      const failingNow = new Map<number, BranchFailure>();
      for (const f of failures.failures) if (!failingNow.has(f.testCaseId)) failingNow.set(f.testCaseId, f);
      // On every project they failed on.
      const fixedNow = new Map<number, BranchResolved>();
      for (const r of failures.resolved ?? [])
        if (!failingNow.has(r.testCaseId) && !fixedNow.has(r.testCaseId)) fixedNow.set(r.testCaseId, r);
      held = { failingNow, fixedNow };
      failuresByCase.set(failures, held);
    }
    return held;
  };

  const specTests = (
    context: PiwiContext,
    file: string,
    lines: string[],
    cases: CatalogCase[],
    pass: Placer,
    calls: TestCall[] = testCalls(lines),
  ): Array<{
    call: TestCall;
    found?: CatalogCase;
    failed?: BranchFailure;
    fixed?: BranchResolved;
    failure?: TestFailure;
    status: TestLineStatus | null;
    /** The duration of the result `status` stands for, in ms; null for a run in progress or one Piwi does not say. */
    duration: number | null;
    /** The test as the editor's own run has it, when `status` is that run's. */
    own?: OwnRunTest;
  }> => {
    const { failingNow, fixedNow } = byCase(context.failures);
    return calls.map((call) => {
      const found = caseOfCall(cases, call);
      const own = ownTestOf(context, file, call);
      if (!found) return { call, status: own?.status ?? null, duration: null, ...(own ? { own } : {}) };
      const failed = failingNow.get(found.id);
      const fixed = failed ? undefined : fixedNow.get(found.id);
      const at = failed ? pass.place(context, failed) : null;
      const line = failureLine(at?.frames ?? [], file, call.line, call.endLine);
      const failure: TestFailure | undefined = failed && {
        line,
        headline: failed.headline,
        message: failed.message ?? null,
        executionId: failed.executionId,
        url: context.client!.executionUrl(failed.executionId),
        state: at?.state === 'edited' ? 'edited' : 'failing',
        // On any project the test failed on: each failure has a diagnostic of its own.
        diagnosed:
          credentials.failureSeverity !== 'off' &&
          (context.failures?.failures ?? []).some((f) => {
            if (f.testCaseId !== found.id) return false;
            const site = f === failed ? at : pass.place(context, f);
            return !!site && site.state !== 'gone' && samePath(site.file, file) && site.line - 1 === line;
          }),
      };
      // A test running or at a stop of the editor's own run, as its worker tells it; else its state in the run the
      // instance streams; else its result in an own run no instance reads.
      const instanceLive = lineLiveState(context, found.id);
      const shown = own && (own.live || !instanceLive) ? own : undefined;
      // A result of the editor's own run newer than the failure read, which no longer stands on the line.
      const outdated = shown && !shown.live && shown.status !== 'failed';
      const live = shown?.status ?? instanceLive;
      const status = live ?? (failed ? 'failed' : fixed ? 'passed' : testLineStatus(found.status));
      // The failure's own, the catalog's latest run's for a result the catalog gives, none for a run in progress.
      const duration = live ? null : failed ? (failed.duration ?? null) : fixed ? null : (found.lastDuration ?? null);
      return {
        call,
        found,
        failed: outdated ? undefined : failed,
        fixed,
        failure: outdated ? undefined : failure,
        status,
        duration: duration === null ? null : Math.round(duration),
        ...(shown ? { own: shown } : {}),
      };
    });
  };

  connection.onRequest(FILE_SUMMARY_REQUEST, async (params: FileSummaryParams): Promise<FileSummary> =>
    lensesShown(await fileSummaryOf(params), credentials.codeLens ?? 'all'),
  );

  /**
   * A spec's summary in a config no instance reads: each test's line as the editor's own runs have it, its state
   * alone, and nothing for a test none of them ran.
   */
  const ownRunSummary = (context: PiwiContext, file: string, uri: string): FileSummary => {
    if (!relativeTo(context.root, file)) return { file: null, lines: [] };
    const document = documents.get(uri);
    const text = document ? document.getText() : (readText(file) ?? '');
    const lines: SummaryLine[] = testCalls(text.split(/\r?\n/)).flatMap((call) => {
      const own = ownTestOf(context, file, call);
      return own
        ? [{ line: call.line, title: ownRunWords(context, own), status: own.status, endLine: call.endLine }]
        : [];
    });
    return { file: null, lines };
  };

  /** A file's summary, every line of it, before the person's choice of lenses (`lensesShown`) filters it. */
  const fileSummaryOf = async (params: FileSummaryParams): Promise<FileSummary> => {
    const empty: FileSummary = { file: null, lines: [] };
    const file = uriToPath(params.uri);
    const context = file ? contextFor(file) : null;
    if (!file || !context) return empty;
    if (!context.index || !context.client) return ownRunSummary(context, file, params.uri);
    const relative = relativeTo(context.root, file);
    const document = documents.get(params.uri);
    const text = document ? document.getText() : fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
    const lines = text.split(/\r?\n/);
    const pass = placer({ file, text });
    /** A click that runs `testIds`, its title saying which: `Run the 7 tests of this spec with Piwi`. */
    const run = (testIds: number[], which: string, coverage?: RunTestsArgs['coverage']) => ({
      title: `Run ${testIds.length === 1 ? 'the test' : `the ${testIds.length} tests`} ${which} with Piwi${coverage ? ', recording its coverage' : ''}`,
      command: 'piwi.runTests' as const,
      arguments: [{ uri: params.uri, testIds, ...(coverage ? { coverage } : {}) } satisfies RunTestsArgs],
    });

    if (isTestCode(context, relative)) {
      const out: SummaryLine[] = [];
      /** Each locator line's one test, when it has one, which a lens inside that test's own call does not repeat. */
      const onlyTest = new Map<SummaryLine, number>();
      for (const l of locatorsInFile(context.index, relative!)) {
        const counts = testCounts(l.tests);
        const locatorLine: SummaryLine = {
          line: l.line - 1,
          title: [plural(l.tests.length, 'test'), l.actions.slice(0, 2).join(', '), counts].filter(Boolean).join(' · '),
          command: run(
            l.tests.map((t) => t.id),
            l.tests.length === 1 ? 'that uses this locator' : 'that use this locator',
          ),
        };
        out.push(locatorLine);
        if (l.tests.length === 1) onlyTest.set(locatorLine, l.tests[0]!.id);
      }
      /** The lines each test's call spans in the spec, by its id. */
      const spans: Array<{ id: number; from: number; to: number }> = [];
      const cases = SPEC_FILE.test(relative!) ? await context.casesOf(relative!) : [];
      /** The reason of each failure and Run with Piwi, above its failing line: first on that line. */
      const reasons: SummaryLine[] = [];
      const placeOf = recordPlacer(text);
      for (const { call, found, failed, fixed, failure, status: testStatus, own } of specTests(
        context,
        file,
        lines,
        cases,
        pass,
      )) {
        // A test the catalog does not know shows on its line only what the editor's own run says of it.
        if (!found) {
          if (own) {
            out.push({ line: call.line, title: ownRunWords(context, own), status: own.status, endLine: call.endLine });
          }
          continue;
        }
        const i = call.line;
        spans.push({ id: found.id, from: call.line, to: call.endLine ?? call.line });
        const passed = found.passedRuns ?? 0;
        // The pass rate's runs: those that passed or failed; every run from an instance that sends no failed count.
        const runs = found.failedRuns == null ? (found.totalRuns ?? 0) : passed + found.failedRuns;
        const label = context.live?.own && context.live.ref ? runLabels.get(context.live.ref) : undefined;
        const verdict = own ? ownRunWords(context, own) : testVerdict(context, found, failed, fixed, failure, label);
        // A test the catalog has no run of has no pass rate to give.
        const passRate =
          runs > 0
            ? ` · passed ${passed} of ${plural(runs, 'run')}`
            : !found.status || found.status === 'never-run'
              ? ''
              : ' · no pass rate (no passed or failed run)';
        const quarantined = quarantineWords(context, found.id);
        const quarantine = quarantined ? ` · ${quarantined}` : '';
        const inSelections = context.selections.filter((sel) => sel.tests.has(found.id)).map((sel) => sel.name);
        const selectionsText = inSelections.length
          ? ` · in ${inSelections.slice(0, 3).join(', ')}${inSelections.length > 3 ? '…' : ''}`
          : '';
        const flaky = context.flaky.get(found.id);
        const flakiness = flaky
          ? [
              ` · flaky score ${flaky.score}`,
              flaky.wastedCiMinutes >= 1 ? ` · ${Math.round(flaky.wastedCiMinutes)} CI min wasted` : '',
              flaky.rootCause ? ` · ${flaky.rootCause}` : '',
            ].join('')
          : '';
        const endLine = call.endLine;
        // Steps recorded in the test go after its last line before the one that closes it, where Record here writes steps.
        const lastBodyLine = endLine !== undefined ? endLine - 1 : -1;
        const recordAt = lastBodyLine > i && placeOf(lastBodyLine) === 'steps' ? lastBodyLine : null;
        const open: PiwiCommand = {
          title: 'Open in dashboard',
          command: 'piwi.openInDashboard',
          arguments: [context.client!.testUrl(found.id)],
        };
        const lab = flakeLabLines(context, found.id, i, env, desktopJobs.available(context));
        out.push({
          line: i,
          title: `${verdict}${passRate}${quarantine}${flakiness}${selectionsText}`,
          command: open,
          status: testStatus!,
          endLine,
          ...(failure ? { failure } : {}),
          testCaseId: found.id,
          actions: testActions(
            params.uri,
            relative!,
            i,
            found.id,
            open,
            failed && failure ? failed : null,
            lab,
            failed && failure
              ? debugRunOf(
                  { uri: params.uri, text: lines.join('\n'), name: relative! },
                  call,
                  { uri: params.uri, line: failure.line },
                  failed.browserName ?? null,
                  failed.executionId,
                )
              : null,
            recordAt,
          ),
        });
        out.push(...lab);
        // The failing line holds the reason and Run with Piwi; the evidence is among the test's actions.
        if (!failed || !failure) continue;
        // The failure's diagnostic says why it failed: the line above says so only where no diagnostic does.
        const why = failure.diagnosed || !failed.headline ? null : clip(failed.headline, 120);
        const mark = failure.state === 'edited' ? `✎ edited since ${runLabel(context, failed)}` : '✗ Failed here';
        reasons.push({
          problem: true,
          line: failure.line,
          title: why ? `${mark} · ${why}` : mark,
          command: {
            title: 'Open the failure in the dashboard',
            command: 'piwi.openInDashboard',
            arguments: [failure.url],
          },
        });
        reasons.push({
          problem: true,
          line: failure.line,
          title: 'Run with Piwi',
          command: {
            title: 'Run with Piwi',
            command: 'piwi.runTests',
            arguments: [{ uri: params.uri, testIds: [found.id] } satisfies RunTestsArgs],
          },
        });
      }
      const fileLine: SummaryLine | null = cases.length
        ? {
            line: 0,
            title: [
              `${plural(cases.length, 'test')} in Piwi`,
              testCounts(cases.map((c) => ({ status: c.status ?? null }))),
            ]
              .filter(Boolean)
              .join(' · '),
            // Every test of the spec as saved, by its path, as Run this spec runs it.
            command: {
              title: 'Run every test of this spec with Piwi',
              command: 'piwi.runTests',
              arguments: [{ uri: params.uri, testIds: [], locations: [relative!] } satisfies RunTestsArgs],
            },
          }
        : null;
      // A locator line whose only test is the one whose call holds it says nothing that test's line does not.
      const shown = out.filter((l) => locatorLineTellsMore(l.line, onlyTest.get(l) ?? null, spans));
      return { file: fileLine, lines: [...reasons, ...shown].sort((a, b) => a.line - b.line) };
    }

    const repoRelative = relativeTo(context.repoRoot, file);
    const covered = await within(
      coverageMarksOf(params.uri).catch(() => null),
      null,
    );
    const reached = new Map((repoRelative ? testsReaching(context.codeIndex, repoRelative) : []).map((t) => [t.id, t]));
    for (const t of covered?.coverage.tests ?? []) if (!reached.has(t.id)) reached.set(t.id, t);
    const tests = [...reached.values()];
    // A run from a file's coverage lens records the coverage of its runtime, so it refreshes the marks.
    const recordCoverage = recordedRuntime(covered?.coverage);
    const page = repoRelative
      ? (pageSummary(context.index, repoRelative) ?? pageSummary(context.index, relative ?? ''))
      : null;
    const reachLine: SummaryLine | null = tests.length
      ? {
          line: 0,
          title: [
            `Reached by ${plural(tests.length, 'test')}`,
            testCounts(tests),
            covered ? coverageNote(covered.marks) : null,
          ]
            .filter(Boolean)
            .join(' · '),
          command: run(
            tests.map((t) => t.id),
            tests.length === 1 ? 'that reaches this file' : 'that reach this file',
            recordCoverage,
          ),
        }
      : null;
    /** Each function its tests ran, at its first line as the file stands. */
    const functionLines = (covered?.marks.functions ?? []).flatMap((f): SummaryLine[] => {
      const ran = f.tests.flatMap((i) => covered!.coverage.tests[i] ?? []);
      if (!ran.length) return [];
      return [
        {
          line: f.line - 1,
          title: [`Reached by ${plural(ran.length, 'test')}`, testCounts(ran)].filter(Boolean).join(' · '),
          command: run(
            ran.map((t) => t.id),
            ran.length === 1 ? 'that reaches this function' : 'that reach this function',
            recordCoverage,
          ),
        },
      ];
    });
    /**
     * Each route the file handles that tests called, at its handler's line in the build the tests called (`GET
     * /api/orders/:id · 4 tests · 1 failing`); none past the file's end.
     */
    const routeLines = (repoRelative ? routesHandledIn(context.codeIndex, repoRelative) : [])
      .filter((r) => r.line <= lines.length)
      .map((r): SummaryLine => ({
        line: r.line - 1,
        title: [r.route, plural(r.tests.length, 'test'), testCounts(r.tests)].filter(Boolean).join(' · '),
        command: run(
          r.tests.map((t) => t.id),
          r.tests.length === 1 ? 'that calls this route' : 'that call this route',
          recordCoverage,
        ),
      }));
    const codeLines = [...functionLines, ...routeLines].sort((a, b) => a.line - b.line);
    if (!page) {
      if (reachLine || codeLines.length) return { file: reachLine, lines: codeLines };
      // A file no test reaches whose changes the pull request will count as uncovered says so at its top.
      const uncovered = await within(
        uncoveredOf(params.uri).catch(() => null),
        null,
      );
      if (!uncovered) return empty;
      const target = coverageTarget(params.uri);
      const gaps =
        target?.context.client && target.context.project
          ? {
              title: 'Open its gap in the dashboard',
              command: 'piwi.openInDashboard' as const,
              arguments: [target.context.client.gapsOfFileUrl(target.context.project.id, target.repoRelative)],
            }
          : undefined;
      return {
        file: {
          problem: true,
          line: 0,
          title: `Uncovered changes: ${uncovered.label}`,
          ...(gaps ? { command: gaps } : {}),
        },
        lines: [],
      };
    }
    const pageLine: SummaryLine = {
      line: 0,
      title: [
        `Page ${page.pages.slice(0, 2).join(', ')}: ${plural(page.tests.length, 'test')} act on it`,
        plural(page.locators, 'locator'),
        page.brittle ? `${page.brittle} brittle` : '',
        testCounts(page.tests),
      ]
        .filter(Boolean)
        .join(' · '),
      command: run(
        page.tests.map((t) => t.id),
        page.tests.length === 1 ? 'that acts on this page' : 'that act on this page',
      ),
    };
    return { file: pageLine, lines: [...(reachLine ? [reachLine] : []), ...codeLines] };
  };

  connection.onRequest(TESTS_FOR_FILE_REQUEST, async (params: TestsForFileParams): Promise<TestsForFile> => {
    const file = uriToPath(params.uri);
    const context = file ? contextFor(file) : null;
    if (!file || !context?.index) return { tests: [], basis: 'none' };
    const relative = relativeTo(context.root, file);
    if (relative && SPEC_FILE.test(relative)) {
      const cases = await context.casesOf(relative);
      return { basis: 'defined', tests: cases.map((c) => caseToEditorTest(context, c)) };
    }
    if (isTestCode(context, relative)) {
      const tests = new Map<number, LocatorIndexTest>();
      for (const l of locatorsInFile(context.index, relative!)) for (const t of l.tests) tests.set(t.id, t);
      return { basis: 'locators', tests: [...tests.values()].map((t) => toEditorTest(context, t)) };
    }
    const repoRelative = relativeTo(context.repoRoot, file);
    const reached = new Map((repoRelative ? testsReaching(context.codeIndex, repoRelative) : []).map((t) => [t.id, t]));
    const covered = await within(
      coverageMarksOf(params.uri).catch(() => null),
      null,
    );
    for (const t of covered?.coverage.tests ?? []) if (!reached.has(t.id)) reached.set(t.id, t);
    return {
      basis: reached.size ? 'reach' : 'none',
      tests: [...reached.values()].map((t) => toEditorTest(context, t)),
    };
  });

  connection.onRequest(TEST_AT_REQUEST, async (params: TestAtParams): Promise<TestAtResult> => {
    const none: TestAtResult = { test: null, spec: null, location: null };
    const file = uriToPath(params.uri);
    const context = file ? contextFor(file) : null;
    const relative = file && context ? relativeTo(context.root, file) : null;
    if (!file || !context || !relative || !SPEC_FILE.test(relative)) return none;
    const text = readText(file) ?? '';
    // A spec whose `test` another runner gives (a Vitest or Jest file beside the suite) is none of Playwright's.
    if (OTHER_TEST_MODULES.has(testImportOf(text) ?? '')) return none;
    const lines = text.split(/\r?\n/);
    const call = testCallAt(lines, params.line);
    const cases = await context.casesOf(relative);
    const found = call ? caseOfCallOrTitle(cases, call) : undefined;
    return {
      test: found ? caseToEditorTest(context, found) : null,
      spec: { uri: params.uri, testIds: cases.map((c) => c.id), location: relative },
      location: call ? `${relative}:${call.line + 1}` : null,
    };
  });

  /** Whether a spec open in the editor has changes it did not save: its text differs from the file's, line endings aside. */
  const unsaved = (file: string): boolean => {
    const open = openDocument(file);
    if (!open) return false;
    try {
      return !sameText(open.getText(), fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''));
    } catch {
      return true;
    }
  };

  /** When a file last changed on disk (ms); null when it is gone. */
  const modifiedAt = (file: string): number | null => {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return null;
    }
  };

  /** A test of a spec as the tree reads it: its call, its projects and its describe blocks' lines. */
  interface ReadTest {
    call: TestCall;
    playwright: Array<{ project: string; id: string }>;
    suiteRanges: Array<{ start: number; end: number } | null>;
    /** Its Playwright tags, from the listing; null for a test read from the text. */
    tags: string[] | null;
  }

  /**
   * A spec's tests as the listing gives them: one per test, with each project it runs in, at the line its call starts
   * on, which ends where the spec's text says the call there ends.
   */
  const listedTests = (listed: readonly ListedTest[], lines: string[]): ReadTest[] => {
    const parsed = testCalls(lines);
    const ends = describeEnds(lines);
    const byKey = new Map<string, ReadTest>();
    const read: ReadTest[] = [];
    for (const t of [...listed].sort((a, b) => a.line - b.line || a.column - b.column)) {
      const suite = t.suites.map((s) => s.title);
      const key = [...suite, t.title].join('\x1f');
      const held = byKey.get(key);
      if (held) {
        held.playwright.push({ project: t.project, id: t.id });
        continue;
      }
      const line = t.line - 1;
      const test: ReadTest = {
        call: {
          line,
          endLine: parsed.find((c) => c.line === line)?.endLine ?? line,
          title: t.title,
          suite,
          suiteUnread: false,
        },
        playwright: [{ project: t.project, id: t.id }],
        suiteRanges: t.suites.map((s) => ({ start: s.line - 1, end: ends.get(s.line - 1) ?? s.line - 1 })),
        tags: t.tags,
      };
      byKey.set(key, test);
      read.push(test);
    }
    return read;
  };

  /** A spec's tests as its text reads, each with the projects of the listed test of its titles, if any. */
  const textTests = (listed: readonly ListedTest[], lines: string[]): ReadTest[] =>
    testCalls(lines).map((call) => {
      const key = [...call.suite, call.title].join('\x1f');
      const same = listed.filter((t) => [...t.suites.map((s) => s.title), t.title].join('\x1f') === key);
      return {
        call,
        playwright: same.map((t) => ({ project: t.project, id: t.id })),
        suiteRanges: call.suite.map(() => null),
        tags: same[0]?.tags ?? null,
      };
    });

  /** A test of the catalog that no test of the checkout is, as the tree shows it. */
  const missingTest = (context: PiwiContext, c: CatalogCase): TreeTest => ({
    title: c.title,
    suite: c.suitePath ? c.suitePath.split('\x1f') : [],
    line: 0,
    endLine: 0,
    location: '',
    testCaseId: c.id,
    status: c.status ? testLineStatus(c.status) : null,
    failure: null,
    url: context.client?.testUrl(c.id) ?? null,
    tags: playwrightTags(c.tags),
    owner: c.owner?.trim() || null,
    quarantined: context.quarantined.has(c.id),
    resultDurationMs: typeof c.lastDuration === 'number' ? Math.round(c.lastDuration) : null,
    root: context.root,
    uri: '',
    playwright: [],
  });

  /** Start the listing of each config not listed yet. */
  const startListings = () => {
    for (const context of contexts) {
      if (testListings.listed(context.root)) continue;
      const configFile = playwrightConfigFile(context.root);
      if (configFile) testListings.listAll(context.root, configFile);
    }
  };

  /**
   * The test tree (`piwi/testItems`). A spec takes its tests from the listing while the listing has seen it as it
   * stands (saved, and listed since it last changed, and loading), else from its text, as before a config's first
   * listing or for one Playwright cannot list.
   */
  const testItemsOf = async (params: TestItemsParams | null): Promise<TestItemsResult> => {
    const whole = params?.catalog !== false;
    if (whole) startListings();
    const pass = placer();
    const named = new Set<string>();
    for (const uri of Array.isArray(params?.uris) ? params.uris : []) {
      const file = typeof uri === 'string' ? uriToPath(uri) : null;
      if (file) named.add(file);
    }
    /** The catalog's tests the checkout does not hold, placed once whichever config reads them. */
    const placedMissing = new Set<string>();
    const result: TestItemsResult = { contexts: [] };
    for (const context of contexts) {
      const state = testListings.state(context.root);
      const listing = state?.listing ?? null;
      /** The specs answered, by path, with the catalog's cases of each when they were read with the catalog. */
      const specs = new Map<string, { relative: string; cases: CatalogCase[] | null }>();
      const add = (file: string, relative: string, cases: CatalogCase[] | null) => {
        if (!specs.has(file)) specs.set(file, { relative, cases });
      };
      const casesByFile = new Map<string, CatalogCase[]>();
      const notHeld: CatalogCase[] = [];
      if (whole) {
        const found = new Map<string, string | null>();
        for (const c of await context.allCases()) {
          if (!found.has(c.filePath)) {
            found.set(c.filePath, resolveReportedFile([context.root, context.repoRoot], c.filePath));
          }
          const file = found.get(c.filePath);
          const relative = file ? relativeTo(context.root, file) : null;
          if (!file) notHeld.push(c);
          else if (relative && contextFor(file) === context) {
            casesByFile.set(relative, [...(casesByFile.get(relative) ?? []), c]);
          }
        }
        if (listing) {
          for (const relative of [...listing.specs.keys(), ...listing.broken.keys()]) {
            add(path.join(context.root, ...relative.split('/')), relative, casesByFile.get(relative) ?? []);
          }
        }
        for (const [relative, cases] of casesByFile) {
          if (!SPEC_FILE.test(relative)) continue;
          const file = path.join(context.root, ...relative.split('/'));
          // With a listing, a spec it does not hold is one it has not seen yet: a spec created since.
          if (listing && (modifiedAt(file) ?? 0) <= listing.at) continue;
          add(file, relative, cases);
        }
      }
      for (const file of named) {
        const relative = relativeTo(context.root, file);
        if (!relative || contextFor(file) !== context) continue;
        if (!SPEC_FILE.test(relative) && !listing?.specs.has(relative)) continue;
        add(file, relative, whole ? (casesByFile.get(relative) ?? []) : null);
      }
      const treeSpecs: TreeSpec[] = [];
      const missing: MissingTest[] = [];
      for (const [file, { relative, cases: known }] of specs) {
        const text = readText(file);
        if (text === null) continue;
        const cases = known ?? (await context.casesOf(relative).catch(() => []));
        const lines = text.split(/\r?\n/);
        const listed = listing?.specs.get(relative) ?? [];
        const fresh =
          listed.length > 0 &&
          !listing!.broken.has(relative) &&
          !unsaved(file) &&
          (listing!.listedAt.get(relative) ?? 0) >= (modifiedAt(file) ?? Infinity);
        const read = fresh ? listedTests(listed, lines) : textTests(listed, lines);
        const tests = specTests(
          context,
          file,
          lines,
          cases,
          pass,
          read.map((r) => r.call),
        );
        const uri = pathToFileURL(file).href;
        treeSpecs.push({
          uri,
          file: relative,
          entries: tests.map(({ call, found, failure, status, duration }, i) => ({
            test: {
              title: call.title,
              suite: call.suite,
              line: call.line,
              endLine: call.endLine,
              location: `${relative}:${call.line + 1}`,
              testCaseId: found?.id ?? null,
              status,
              failure: failure ?? null,
              url: found ? (context.client?.testUrl(found.id) ?? null) : null,
              tags: read[i]!.tags ?? playwrightTags(found?.tags),
              owner: found?.owner?.trim() || null,
              quarantined: found ? context.quarantined.has(found.id) : false,
              resultDurationMs: duration,
              root: context.root,
              uri,
              playwright: read[i]!.playwright,
            },
            suiteRanges: read[i]!.suiteRanges,
          })),
        });
        // A test of the catalog the listing does not give in this spec: deleted or renamed here, or another branch's.
        if (fresh && whole) {
          const matched = new Set(tests.flatMap((t) => (t.found ? [t.found.id] : [])));
          for (const c of cases)
            if (!matched.has(c.id)) missing.push({ file: relative, test: missingTest(context, c) });
        }
      }
      if (whole && listing) {
        for (const c of notHeld) {
          const key = context.client?.testUrl(c.id) ?? `${context.root}\0${c.id}`;
          if (placedMissing.has(key)) continue;
          placedMissing.add(key);
          missing.push({ file: c.filePath, test: missingTest(context, c) });
        }
      }
      const nodes = configTree(context.root, treeSpecs, missing, onlyNamedIds(listing));
      if (!nodes.length && !state?.error) continue;
      result.contexts.push({
        root: context.root,
        label: contextLabel(context.root, folders),
        listing: state ? { at: state.listing?.at ?? null, error: state.error, running: state.running } : null,
        nodes,
      });
    }
    return result;
  };

  /** The whole tree last sent or answered, which a push compares with. */
  let testItemsSent = '';
  let testItemsTimer: ReturnType<typeof setTimeout> | null = null;
  /** The whole tree, as the client asks for it: with the specs open in the editor. */
  const wholeTestItems = () =>
    testItemsOf({ uris: documents.all().map((d) => d.uri) }).then((answer) => {
      testItemsSent = JSON.stringify(answer);
      return answer;
    });
  /** A listing ended: the whole tree goes to the client when it changed. */
  const pushTestItemsSoon = () => {
    if (testItemsTimer || stopped) return;
    testItemsTimer = setTimeout(() => {
      testItemsTimer = null;
      const before = testItemsSent;
      void wholeTestItems()
        .then((answer) => {
          if (testItemsSent !== before && !stopped) {
            void connection.sendNotification(TEST_ITEMS_CHANGED_NOTIFICATION, answer);
          }
        })
        .catch(() => {});
    }, TEST_ITEMS_PUSH_MS);
    testItemsTimer.unref?.();
  };

  connection.onRequest(TEST_ITEMS_REQUEST, async (params: TestItemsParams | null): Promise<TestItemsResult> => {
    const answer = await testItemsOf(params);
    if (params?.catalog !== false) testItemsSent = JSON.stringify(answer);
    return answer;
  });

  /** The runs of the nodes a client picked in its test tree, read from the tree as it stands (`nodeRuns`). */
  connection.onRequest(TEST_RUNS_REQUEST, async (params: TestRunsParams | null): Promise<RunTestsArgs[]> => {
    const ids = (value: unknown) =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
    const tree = await testItemsOf({ uris: documents.all().map((d) => d.uri) });
    const repeat = typeof params?.repeat === 'number' ? params.repeat : null;
    const contexts = tree.contexts.map((c) => ({
      ...c,
      folder: canonicalPath(c.root),
      onlyNamed: onlyNamedIds(testListings.state(c.root)?.listing ?? null),
    }));
    return nodeRuns(contexts, ids(params?.nodes), ids(params?.exclude)).map((run) => ({
      uri: run.uri ?? pathToFileURL(run.root).href,
      root: run.root,
      testIds: [],
      ...(run.all ? { all: true } : { locations: run.locations }),
      ...(run.projects.length ? { projects: run.projects } : {}),
      ...(run.grep ? { grep: run.grep } : {}),
      ...(run.grepInvert ? { grepInvert: run.grepInvert } : {}),
      ...(repeat !== null ? { repeat } : {}),
      ...(params?.debug === true ? { headed: true, holdFailures: true, debugging: true } : {}),
    }));
  });

  connection.onRequest(COVERAGE_REQUEST, async (params: CoverageParams): Promise<CoverageResult> => {
    const uri = params.uri;
    const turn = nextCoverageTurn(uri);
    const full = coverageNow(uri);
    // Waited for a while at most: what arrives later is pushed.
    const answer = await within(full, null);
    const result = answer ?? coverageResult(uri, null);
    coverageHeld.set(uri, JSON.stringify(result));
    if (!answer) void full.then((later) => pushCoverage(uri, turn, later));
    // An edit or a read that started meanwhile is computed against what the client now holds.
    else if (coverageTurns.get(uri) !== turn) coverageAgain([uri]);
    return result;
  });

  /**
   * The marks of an application file of `context` as the tests of `testIds` alone recorded it (all its tests without
   * them), read outside the open files' caches; null when none of that coverage names its lines.
   */
  const coverageOfRun = async (
    context: PiwiContext,
    file: string,
    testIds: ReadonlySet<number> | null,
  ): Promise<CoverageResult | null> => {
    const repoRelative = relativeTo(context.repoRoot, file);
    const read = repoRelative ? await context.coverageOnce(repoRelative) : null;
    const coverage = read && testIds ? coverageOfTests(read, testIds) : read;
    const text = readText(file);
    if (!coverage?.fragments.length || text === null) return null;
    const versions = coverageVersions(coverage);
    const chosen = await chooseVersion(
      versions,
      text,
      () => readSaved(file),
      (blob) => blobTexts.textOf(context.repoRoot, blob),
      (seen, blob) => blobTexts.remember(seen, blob),
    );
    const result = coverageResult(pathToFileURL(file).href, coverageMarks(coverage, versions, chosen, text));
    return result.state === 'exact' || result.state === 'mapped' ? result : null;
  };

  connection.onRequest(COVERAGE_FILES_REQUEST, async (params: CoverageFilesParams): Promise<CoverageFilesResult> => {
    const context = contexts.find((c) => c.root === params.root);
    if (!context?.client || !context.project || !context.coverageRoute) return { files: [], truncated: false };
    // Read again: the run the client shows may have recorded coverage the service read before it.
    await context.refreshCodeIndex().catch(() => undefined);
    context.staleCoverage();
    if (!context.codeIndex) return { files: [], truncated: false };
    const wanted = params.testIds?.length ? new Set(params.testIds) : null;
    const candidates = coveredFiles(context.codeIndex, wanted)
      .map((relative) => path.join(context.repoRoot, relative))
      .filter((file) => !isTestCode(context, relativeTo(context.root, file)));
    const read: string[] = [];
    let at = 0;
    for (; at < candidates.length && read.length < MAX_COVERAGE_FILES; at++) {
      if (fs.existsSync(candidates[at]!)) read.push(candidates[at]!);
    }
    const files: CoverageResult[] = [];
    // A few files at a time: each is a request to the instance.
    for (let i = 0; i < read.length; i += COVERAGE_FILES_AT_ONCE) {
      const batch = read.slice(i, i + COVERAGE_FILES_AT_ONCE);
      const results = await Promise.all(batch.map((file) => coverageOfRun(context, file, wanted).catch(() => null)));
      for (const result of results) if (result) files.push(result);
    }
    return { files, truncated: at < candidates.length };
  });

  /** Each test's history as last read, by instance and test, reused for `TEST_HISTORY_MS`: a hover reads it often. */
  const histories = new Map<string, { at: number; read: Promise<TestExecution[]> }>();
  const historyOf = (context: PiwiContext, testCaseId: number): Promise<TestExecution[]> => {
    const client = context.client!;
    const key = `${client.connection.serverUrl}\n${testCaseId}`;
    const kept = histories.get(key);
    if (kept && Date.now() - kept.at < TEST_HISTORY_MS) return kept.read;
    const read = client.testHistory(testCaseId).then((answer) => answer.items ?? []);
    const entry = { at: Date.now(), read };
    histories.delete(key);
    histories.set(key, entry);
    read.catch(() => {
      if (histories.get(key) === entry) histories.delete(key);
    });
    for (const oldest of histories.keys()) {
      if (histories.size <= MAX_HISTORIES) break;
      histories.delete(oldest);
    }
    return read;
  };

  connection.onRequest(TEST_CARD_REQUEST, async (params: TestCardParams, token): Promise<TestCard | null> => {
    const file = uriToPath(params.uri);
    const context = file ? contextFor(file) : null;
    const relative = file && context ? relativeTo(context.root, file) : null;
    if (!context?.client || !context.project || !relative) return null;
    const found = (await context.casesOf(relative).catch(() => [])).find((c) => c.id === params.testCaseId);
    if (!found || token.isCancellationRequested) return null;
    // No card when its history cannot be read.
    const executions = await historyOf(context, found.id).catch(() => null);
    if (!executions || token.isCancellationRequested) return null;
    const title = [...(found.suitePath ? found.suitePath.split('\x1f') : []), found.title].join(' › ');
    return testCard({
      testCaseId: found.id,
      title,
      url: context.client.testUrl(found.id),
      owner: found.owner ?? null,
      tags: found.tags ?? [],
      quarantine: quarantineWords(context, found.id),
      executions,
      runUrl: (runId) => context.client!.runUrl(runId),
      now: Date.now(),
    });
  });

  connection.onRequest(COVERAGE_TESTS_REQUEST, async (params: CoverageTestsParams): Promise<CoverageTestsResult> => {
    const target = coverageTarget(params.uri);
    const found = target ? await coverageMarksOf(params.uri).catch(() => null) : null;
    const marks = found?.marks;
    if (!target || !found || !marks || (marks.state !== 'exact' && marks.state !== 'mapped')) {
      return { args: null, count: 0 };
    }
    const ids = [
      ...new Set((marks.executed.get(params.line + 1) ?? []).flatMap((i) => found.coverage.tests[i]?.id ?? [])),
    ];
    // The run records the coverage of the file's runtime, as its coverage lens's does, so the marks show it.
    const coverage = recordedRuntime(found.coverage);
    return ids.length
      ? {
          args: { uri: params.uri, root: target.context.root, testIds: ids, ...(coverage ? { coverage } : {}) },
          count: ids.length,
        }
      : { args: null, count: 0 };
  });

  /**
   * A test run's command with the editor's breakpoints: `PIWI_PAUSE_AT` for those in the files under the context's
   * folder, each on every line of the statement it is set on as the file stands on disk (`breakpointLines`), and a
   * notice when the project's reporter does not pause at them. Headless, its stop watched in the worker view, unless
   * the project's reporter stops at none headless or the run has no run channel (`breakpointRunHeaded`): `--headed`
   * then. Unchanged without one.
   */
  const withBreakpoints = (
    context: PiwiContext,
    command: RunCommand,
    breakpoints: EditorBreakpoint[] | undefined,
  ): RunCommand => {
    const texts = new Map<string, string | null>();
    const files = (Array.isArray(breakpoints) ? breakpoints : []).flatMap((b) => {
      const file = typeof b?.uri === 'string' ? uriToPath(b.uri) : null;
      if (!file || typeof b.line !== 'number') return [];
      if (!texts.has(file)) texts.set(file, diskFile(file)?.text ?? null);
      const text = texts.get(file);
      return (text ? breakpointLines(text, b.line) : [b.line]).map((line) => ({ file, line }));
    });
    const pauseAt = pauseAtValue(context.root, files);
    if (!pauseAt) return command;
    if (command.ref) watchedRuns.add(command.ref);
    const notice = breakpointsNotice(context.reporterVersion);
    const headed = breakpointRunHeaded(context.reporterVersion, !!recordChannel);
    return {
      ...command,
      ...(headed ? headedCommand(command.command, command.args) : {}),
      env: { ...command.env, PIWI_PAUSE_AT: pauseAt },
      ...(notice ? { notice } : {}),
    };
  };

  /**
   * A test run's command with the record channel in its environment, twice: as the run channel, which each of its
   * workers keeps a connection to (`run-sessions.ts`), and as the record channel, from which a test paused in it
   * records with a reporter that predates the run channel. With `--headed` when a spec it runs (`uri`, or a
   * location's) holds a `page.pause()` call, where it pauses.
   */
  const withRecording = (context: PiwiContext, command: RunCommand, params?: RunTestsArgs): RunCommand => {
    if (!recordChannel) return command;
    const specs = new Set<string>();
    const file = params ? uriToPath(params.uri) : null;
    const relative = file ? relativeTo(context.root, file) : null;
    if (file && relative && SPEC_FILE.test(relative)) specs.add(file);
    for (const location of params?.locations ?? []) {
      if (isTestLocation(location)) specs.add(path.join(context.root, locationSpec(location)));
    }
    const pauses = [...specs].some((spec) => PAGE_PAUSE.test(withoutComments(readText(spec) ?? '')));
    const run: RunCommand = {
      ...command,
      ...(pauses ? { ...headedCommand(command.command, command.args), pauses: true } : {}),
      env: { ...command.env, [RUN_CHANNEL_ENV]: recordChannel.value, [RECORD_CHANNEL_ENV]: recordChannel.value },
    };
    if (run.ref && pauses) watchedRuns.add(run.ref);
    return registered(run);
  };

  /**
   * A run the service built on the run channel, kept by its ref: its command line, which the hub names to Piwi Picker,
   * and its code as it starts. The oldest are forgotten past `MAX_RUN_COMMANDS`, with what was kept of them.
   */
  const registered = (command: RunCommand): RunCommand => {
    if (!command.ref) return command;
    const named = command.args.length || playwrightArgsOf(command.command);
    const run: RunCommand = { ...command, name: named ? runName(command.args) : commandName(command.command) };
    runCommands.delete(run.ref!);
    runCommands.set(run.ref!, run.command);
    runNames.set(run.ref!, { name: run.name!, cwd: run.cwd });
    for (const oldest of runCommands.keys()) {
      if (runCommands.size <= MAX_RUN_COMMANDS) break;
      runCommands.delete(oldest);
    }
    for (const ref of watchedRuns) if (!runCommands.has(ref)) watchedRuns.delete(ref);
    // A live run keeps its name and who started it to its end; a run started again under a ref is a person's until an
    // agent's start names it again.
    const live = new Set(runSessions.current().map((session) => session.ref));
    for (const ref of runNames.keys()) if (!runCommands.has(ref) && !live.has(ref)) runNames.delete(ref);
    for (const ref of runLabels.keys()) if (!runCommands.has(ref) && !live.has(ref)) runLabels.delete(ref);
    runLabels.delete(run.ref!);
    runLines.started(run.ref!, unsavedFiles);
    return run;
  };

  /**
   * A run nobody attends (Verify ×3, a fix plan's verification, a Flake Lab command): its workers keep their run
   * connection, so it is listed, paused and stopped as any run of the editor, but it holds no failure (`holdsFailures`)
   * and turns headed for no `page.pause()`. Unchanged while the run channel does not listen.
   */
  const unattended = (command: RunCommand): RunCommand => {
    if (!recordChannel || !command.ref) return command;
    // Kept apart from the command lines, which a long run may outlive: it stays one nobody attends.
    unattendedRuns.delete(command.ref);
    unattendedRuns.add(command.ref);
    for (const oldest of unattendedRuns) {
      if (unattendedRuns.size <= MAX_RUN_COMMANDS) break;
      unattendedRuns.delete(oldest);
    }
    return registered({ ...command, env: { ...command.env, [RUN_CHANNEL_ENV]: recordChannel.value } });
  };

  /**
   * A test run's command as the person chose to start it (`RunStartOptions`): headed when asked, and with Hold failures
   * on or off from its start when asked, over what its breakpoints and `page.pause()` decided.
   */
  const withStartOptions = (command: RunCommand, options: RunStartOptions | undefined): RunCommand => {
    const run = options?.headed === true ? { ...command, ...headedCommand(command.command, command.args) } : command;
    // Only a run with a run channel holds a failure.
    if (run.ref && run.env?.[RUN_CHANNEL_ENV] && typeof options?.holdFailures === 'boolean') {
      if (options.holdFailures) watchedRuns.add(run.ref);
      else watchedRuns.delete(run.ref);
    }
    return run;
  };

  /**
   * Whether a location names a spec under the context's folder, as `piwi/testAt` gives it (a spec the listing holds
   * too, whatever its name), or a folder of it, by its path and a slash.
   */
  const specLocation = (context: PiwiContext, location: unknown): location is string => {
    if (typeof location === 'string' && location.endsWith('/')) {
      const folder = location.slice(0, -1);
      if (!isTestLocation(folder) || folder.includes(':')) return false;
      try {
        return fs.statSync(path.join(context.root, folder)).isDirectory();
      } catch {
        return false;
      }
    }
    if (!isTestLocation(location)) return false;
    const spec = locationSpec(location);
    const listed = testListings.state(context.root)?.listing?.specs.has(spec) === true;
    return (SPEC_FILE.test(spec) || listed) && fs.existsSync(path.join(context.root, spec));
  };

  /**
   * The Playwright arguments that run the tests `params` names: by location, each as Playwright's file filter reads it
   * (`locationArg`), else by id from the instance. `locations`: the locations the arguments filter by, relative to the
   * config's folder; none when the instance's own filters run.
   */
  const testArgs = async (
    context: PiwiContext,
    params: RunTestsArgs,
  ): Promise<{ args: string[]; locations: string[] } | null> => {
    if (params.all === true) return { args: [], locations: [] };
    if (Array.isArray(params.locations) && params.locations.length) {
      if (!params.locations.every((l) => specLocation(context, l))) return null;
      return {
        args: params.locations.map((l) => locationArg(commandFolder(context), l)),
        locations: params.locations,
      };
    }
    if (!context.client || !context.project || !params.testIds?.length) return null;
    const answer = await context.client.runArgs(context.project.id, params.testIds);
    const own = ownTestFilters(context, answer.tests);
    if (own) return own;
    const args = Array.isArray(answer.args) && answer.args.length ? answer.args : playwrightArgsOf(answer.command);
    return args && { args, locations: [] };
  };

  /**
   * The filters of the tests the instance resolved, written by the service from their specs and lines as the checkout
   * holds them (`locationArg`), so each takes its spec alone: each test by `file:line`, or each spec whole when that
   * would make too long a command, a spec the checkout does not hold left out. Null when none is left, or the specs
   * alone are too long: the run then takes the instance's own filters.
   */
  const ownTestFilters = (
    context: PiwiContext,
    tests: RunArgsAnswer['tests'],
  ): { args: string[]; locations: string[] } | null => {
    const held = tests.filter((t) => specLocation(context, t.filePath));
    if (!held.length) return null;
    const written = (all: string[]) => {
      const locations = [...new Set(all)];
      const args = locations.map((l) => locationArg(commandFolder(context), l));
      // Each filter quoted, and a space.
      return args.reduce((chars, arg) => chars + arg.length + 3, 0) <= MAX_TEST_FILTER_CHARS
        ? { args, locations }
        : null;
    };
    return (
      written(held.map((t) => (t.line ? `${t.filePath}:${t.line}` : t.filePath))) ??
      written(held.map((t) => t.filePath))
    );
  };

  /**
   * The projects a run of `locations` names with `--project` (`namedProjectsAt`), none when no test there needs it. A
   * config the Testing view listed waits for a listing that runs, and lists first a spec changed or moved since its
   * listing and not in it (one just created or renamed), `LIST_FIRST_WAIT_MS` at most in all; a config never listed, or
   * with no listing, names none.
   */
  const namedProjectsFor = async (context: PiwiContext, locations: readonly string[]): Promise<string[]> => {
    if (!locations.length) return [];
    const until = Date.now() + LIST_FIRST_WAIT_MS;
    const settled = () =>
      Promise.race([
        testListings.settled(context.root),
        new Promise((resolve) => setTimeout(resolve, Math.max(0, until - Date.now())).unref()),
      ]);
    if (testListings.state(context.root)?.running) await settled();
    const listing = () => testListings.state(context.root)?.listing ?? null;
    const seen = listing();
    if (!seen) return [];
    // The change time moves with a rename too, which keeps the file's modification time.
    const changedSince = (spec: string) => {
      try {
        const stat = fs.statSync(path.join(context.root, spec));
        return Math.max(stat.mtimeMs, stat.ctimeMs) >= seen.at;
      } catch {
        return false;
      }
    };
    const unseen = [
      ...new Set(locations.filter((l) => !l.endsWith('/')).map((l) => locationSpec(l.replace(/\\/g, '/')))),
    ].filter(
      (spec) => !seen.specs.has(spec) && !seen.broken.has(spec) && !seen.listedAt.has(spec) && changedSince(spec),
    );
    if (unseen.length) {
      testListings.listSpecs(context.root, unseen);
      await settled();
    }
    return namedProjectsAt(listing(), locations) ?? [];
  };

  /** The commands that run each test several times, by ref: what their end says when their run reaches no instance. */
  const repeatedCommands = new Map<string, { root: string; repeat: number; target: string }>();

  /**
   * The command that debugs one test from a failure (`RunTestsArgs.debug`): the test its title names in the spec, as
   * saved, headed with one worker, stopping once at the failing line, with the editor's breakpoints too; the failure's
   * suggested locator asked of the instance at once, for the stop. Null, with a notice saying why, when it cannot run.
   */
  const debugRunArgs = (
    context: PiwiContext | null,
    params: RunTestsArgs,
    settings: { env: Record<string, string>; environment: EnvironmentForRun | null },
  ): RunCommand | null => {
    const refuse = (message: string) => {
      void connection.sendNotification(NOTICE_NOTIFICATION, {
        root: context?.root ?? '',
        severity: 'warning',
        message,
      } satisfies Notice);
      return null;
    };
    if (!context)
      return refuse('No Playwright config of this workspace holds the test to debug, so Piwi runs nothing.');
    const debug = checkedDebugRun(params.debug);
    if (typeof debug === 'string') return refuse(debug);
    const spec = uriToPath(params.uri);
    const relative = spec ? relativeTo(context.root, spec) : null;
    const stopFile = uriToPath(debug.stop.uri);
    if (!spec || !relative || !SPEC_FILE.test(relative) || !stopFile || relativeTo(context.root, stopFile) === null) {
      return refuse('The test to debug and its failing line must be files under the Playwright config’s folder.');
    }
    const text = readText(spec);
    if (text === null) return refuse(`${relative} cannot be read, so Piwi runs nothing.`);
    const test = debugTest(text, relative, debug.title);
    if (typeof test === 'string') return refuse(test);
    const args = keptToEnvironment(
      debugArgs(locationArg(commandFolder(context), `${relative}:${test.line + 1}`), debug.project, test, debug.title),
      settings.environment,
    );
    if (typeof args === 'string') return refuse(ownGrepInvertRefused(settings.environment, args));
    if (!args || !playwrightTestCommand(args)) {
      return refuse(
        args && playwrightTestCommand([args[0]!])
          ? `The Playwright project “${debug.project}” cannot be passed on a command line.`
          : `${relative} cannot be passed on a command line, so Piwi runs nothing.`,
      );
    }
    // Said why by a notice when it cannot be written.
    const command = runCommandLine(context, args, settings.environment);
    if (!command) return null;
    // The dashboard follows the run by the name it gave it, unless a run of this window holds that name.
    const borrowed = !!debug.ref && !runCommands.has(debug.ref);
    const ref = borrowed ? debug.ref! : newRunRef();
    runWatch.watch(context, ref, null, borrowed);
    const run: RunCommand = {
      cwd: commandFolder(context),
      ...headedCommand(command, args),
      env: { ...settings.env, ...editorRunEnv(ref) },
      ref,
      ...(settings.environment?.protected ? { protected: true } : {}),
    };
    const own = Array.isArray(params.breakpoints) ? params.breakpoints : [];
    const built = withRecording(context, withBreakpoints(context, run, [...own, debug.stop]), params);
    const execution = debug.execution;
    const candidate = execution
      ? () => context.healing(execution).then((healing) => healing?.recommendation?.recommended?.locator ?? null)
      : null;
    debugRuns.started(ref, debug.stop, own, candidate);
    return built;
  };

  connection.onRequest(RUN_ARGS_REQUEST, (params: RunTestsArgs) => runCommandFor(params));

  /** The questions about a project's run variables being asked now, so the runs started meanwhile share one. */
  const askingRunVariables = new Map<string, Promise<boolean>>();
  /** The contexts told their project's run variables could not be read, until a read succeeds. */
  const toldUnknownVariables = new Set<string>();

  /**
   * Whether the person allows runs of the context's project to get `variables`: asked once per set while the service
   * runs (`window/showMessageRequest`, **Allow** or **Not now**), as the editor shows it. The set is the project's
   * variables and, for the environment chosen, the environment's over them and its key (`PIWI_ENVIRONMENT`).
   */
  const allowRunVariables = async (
    context: PiwiContext,
    variables: RunVariable[],
    environment: EnvironmentForRun | null,
  ): Promise<boolean> => {
    const key = environment?.key ?? null;
    if (context.runVariablesAllowed(variables, key)) return true;
    const asked = JSON.stringify([context.root, key, variables]);
    let asking = askingRunVariables.get(asked);
    if (!asking) {
      const project = context.project?.name ?? 'This project';
      const set = environment
        ? `${project} and its environment ${environment.name} set run variables that every run Piwi starts for its tests against ${environment.name} gets`
        : `${project} sets run variables that every run Piwi starts for its tests gets`;
      const label = environment ? ` ${ENVIRONMENT_VARIABLE}=${environment.key}` : '';
      asking = Promise.resolve(
        connection.window.showWarningMessage(
          `${set}: ${runVariableAssignments(variables, 'bash')}${label}. Run its tests with them?`,
          { title: 'Allow' },
          { title: 'Not now' },
        ),
      )
        .then((choice) => choice?.title === 'Allow')
        .catch(() => false)
        .finally(() => askingRunVariables.delete(asked));
      askingRunVariables.set(asked, asking);
    }
    const allowed = await asking;
    if (allowed) context.allowRunVariables(variables, key);
    return allowed;
  };

  /**
   * Whether the person confirms a run of the context's project against a protected environment: asked for every run
   * (`window/showMessageRequest`), naming the environment, what the run keeps to (`requiredTagsWords`) and the run
   * variables it gets, which the answer allows for that run.
   */
  const confirmProtected = async (
    context: PiwiContext,
    variables: RunVariable[],
    environment: EnvironmentForRun,
  ): Promise<boolean> => {
    const project = context.project?.name ?? 'this project';
    const set = variables.length ? ` It gets ${runVariableAssignments(variables, 'bash')}.` : '';
    const run = `Run against ${environment.name}`;
    const choice = await Promise.resolve(
      connection.window.showWarningMessage(
        `${environment.name} is a protected environment of ${project}: ${requiredTagsWords(environment.requiredTags)}.${set} Run against ${environment.name}?`,
        { title: run },
        { title: 'Not now' },
      ),
    ).catch(() => undefined);
    return choice?.title === run;
  };

  /**
   * What a run of a context's tests gets: the run variables (the project's, and the environment chosen's over them)
   * and `PIWI_ENVIRONMENT`, as the environment of its process (`env`), and the environment, whose required tags keep a
   * protected one's run to them. Null with a notice when they cannot be set, the person did not allow them, did not
   * confirm a run against a protected environment, or an agent asked for one: the run does not start without them.
   * With no project known to read them for, the run starts with none, and the person hears it once; with an
   * environment chosen, it does not start until the environment is read.
   */
  const runSettingsFor = async (
    context: PiwiContext,
    by: 'person' | 'agent' = 'person',
  ): Promise<{ env: Record<string, string>; environment: EnvironmentForRun | null } | null> => {
    const notice = (message: string) =>
      void connection.sendNotification(NOTICE_NOTIFICATION, {
        root: context.root,
        severity: 'warning',
        message,
      } satisfies Notice);
    const read = await context.readRunVariables();
    if (read.ok && context.environmentId !== null && !read.environment) {
      const name = context.environmentChoice?.name ?? 'the environment chosen';
      const why = read.unknown ?? context.problem;
      notice(
        `Piwi runs nothing for ${name} while it cannot read the instance or the project${why ? ` (${why})` : ''}: Piwi: Choose environment… can choose None, to run without one.`,
      );
      return null;
    }
    if (read.unknown !== undefined) {
      if (!toldUnknownVariables.has(context.root)) {
        toldUnknownVariables.add(context.root);
        notice(`This run gets none of the project’s run variables: Piwi could not read them (${read.unknown}).`);
      }
      return { env: {}, environment: null };
    }
    toldUnknownVariables.delete(context.root);
    const env = runVariablesEnv(read);
    if (typeof env === 'string' || !read.ok) {
      notice(typeof env === 'string' ? env : 'The project’s run variables cannot be set, so Piwi runs nothing.');
      return null;
    }
    const environment = read.environment ?? null;
    if (environment?.protected) {
      if (by === 'agent') {
        notice(
          `An agent asked for a run against ${environment.name}, a protected environment: Piwi runs nothing for an agent there.`,
        );
        return null;
      }
      if (!(await confirmProtected(context, read.value, environment))) {
        notice(`Piwi ran nothing against ${environment.name}: start the run again to be asked.`);
        return null;
      }
      return { env, environment };
    }
    if (!(await allowRunVariables(context, read.value, environment))) {
      notice(
        'Piwi runs nothing without the project’s run variables you did not allow: start the run again to be asked.',
      );
      return null;
    }
    return { env, environment };
  };

  /**
   * A run's `args` kept to `environment` (`keptToEnvironment`); null when they cannot be, with a notice saying why when
   * the run's own `--grep-invert` cannot be kept.
   */
  const keptForRun = (context: PiwiContext, args: string[], environment: EnvironmentForRun | null): string[] | null => {
    const kept = keptToEnvironment(args, environment);
    if (typeof kept !== 'string') return kept;
    void connection.sendNotification(NOTICE_NOTIFICATION, {
      root: context.root,
      severity: 'warning',
      message: ownGrepInvertRefused(environment, kept),
    } satisfies Notice);
    return null;
  };

  /**
   * The command line of a run's `args` in a context, for `environment`: `npx playwright test …`, but for a protected
   * environment on Windows the project's own Playwright CLI started by `node` (`playwrightNodeCommand`), since
   * PowerShell hands `npx.cmd` an argument without whitespace bare, and cmd would read the filter's `^` and `|`. Null,
   * with a notice for that one, when it cannot be written.
   */
  const runCommandLine = (
    context: PiwiContext,
    args: string[],
    environment: EnvironmentForRun | null,
  ): string | null => {
    if (!environment?.protected || (options.platform ?? process.platform) !== 'win32')
      return playwrightTestCommand(args);
    const command = playwrightNodeCommand(resolvePlaywrightCli(commandFolder(context)), args);
    if (!command) {
      void connection.sendNotification(NOTICE_NOTIFICATION, {
        root: context.root,
        severity: 'warning',
        message: `Piwi runs nothing against ${environment.name} here: on Windows it starts the project’s own Playwright with node, and finds none in this folder. Run npm install, or run it from the desktop app.`,
      } satisfies Notice);
    }
    return command;
  };

  /**
   * The command that runs the tests `params` names, as `piwi/runArgs` answers it: null when none can run. `by`: who
   * asked for it, a person or an agent (`run_start`), which never runs against a protected environment. A run for a
   * protected environment says so (`RunCommand.protected`).
   */
  const runCommandFor = async (params: RunTestsArgs, by: 'person' | 'agent' = 'person'): Promise<RunCommand | null> => {
    const file = uriToPath(params.uri);
    const context = contexts.find((c) => c.root === params.root) ?? (file ? contextFor(file) : null);
    const settings = context ? await runSettingsFor(context, by) : { env: {}, environment: null };
    if (settings === null) return null;
    const variables = settings.env;
    if (params.debug) return debugRunArgs(context, params, settings);
    if (!context) return null;
    const repeat = params.repeat ?? null;
    const filtered = await testArgs(context, params);
    const named = filtered?.args ?? null;
    // The projects and the titles the tests run in and by, as Playwright's options.
    const option = (name: string, value: unknown) => (typeof value === 'string' && value ? [name, value] : []);
    // An unnamed project is `--project=`, which Playwright reads as the projects with no name.
    const project = (name: unknown) => (name === '' ? ['--project='] : option('--project', name));
    // Tests named without their projects (Run this spec, the test at the cursor, a failure's run, an agent's run) name
    // the projects of those that run only when `--project` names them (`namedProjectsAt`).
    const projects = Array.isArray(params.projects)
      ? params.projects
      : filtered
        ? await namedProjectsFor(context, filtered.locations)
        : [];
    const tests = named && [
      ...named,
      ...projects.flatMap(project),
      ...option('--grep', params.grep),
      ...option('--grep-invert', params.grepInvert),
    ];
    const repeated = tests && repeat !== null ? repeatArgs(tests, repeat) : tests;
    const args = repeated && keptForRun(context, repeated, settings.environment);
    const command =
      args && (repeated!.length || params.all === true) ? runCommandLine(context, args, settings.environment) : null;
    if (!args || !command) return null;
    const ref = newRunRef();
    runWatch.watch(context, ref, repeat);
    const run: RunCommand = {
      cwd: commandFolder(context),
      args,
      command,
      env: { ...variables, ...editorRunEnv(ref), ...coverageRunEnv(params.coverage) },
      ref,
      ...(settings.environment?.protected ? { protected: true } : {}),
    };
    if (repeat === null) {
      return withStartOptions(
        withRecording(context, withBreakpoints(context, run, params.breakpoints), params),
        params,
      );
    }
    const target = Array.isArray(params.locations) && params.locations.length ? params.locations : tests!;
    repeatedCommands.set(ref, { root: context.root, repeat, target: target.join(' ') || 'every test' });
    for (const oldest of repeatedCommands.keys()) {
      if (repeatedCommands.size <= MAX_REPEATED_COMMANDS) break;
      repeatedCommands.delete(oldest);
    }
    // A repeated run runs headless unless asked, and nobody attends it: it holds no failure.
    return withStartOptions(unattended(run), { headed: params.headed });
  };

  /**
   * The file an agent names, as the workspace holds it: an absolute path, or one relative to a folder of the workspace;
   * a path through a link to a workspace folder is named under that folder. Null when no folder holds it.
   */
  const workspaceFile = (named: string): string | null => {
    const candidates = path.isAbsolute(named)
      ? [path.resolve(named)]
      : folders.map((folder) => path.resolve(folder, named)).filter((candidate) => fs.existsSync(candidate));
    for (const candidate of candidates) {
      if (folders.some((folder) => relativeTo(folder, candidate) !== null)) return candidate;
      const real = realPath(candidate);
      for (const folder of folders) {
        const realFolder = realPath(folder);
        const inside = real && realFolder ? relativeTo(realFolder, real) : null;
        if (inside !== null) return path.join(folder, inside);
      }
    }
    return null;
  };
  const realPath = (file: string): string | null => {
    try {
      return fs.realpathSync(file);
    } catch {
      return null;
    }
  };
  /**
   * The line, from 1, of the test of `file` whose lines hold `line`; `line` itself when no test the spec's text shows
   * holds it, for Playwright to read.
   */
  const testLineAt = (file: string, line: number): number => {
    const text = readText(file);
    const call = text === null ? null : testCallAt(text.split(/\r?\n/), line - 1);
    return call ? call.line + 1 : line;
  };
  /**
   * An agent's run (`run_start`): the spec it names, or the tests declared at a line of it, built as a person's run of it
   * is and run by the client where the developer sees it, labeled with the agent's name. A line inside a test runs the
   * tests declared on that test's line; a title narrows the run to that test (`--grep`, with a `--grep-invert` for the
   * tests whose title goes on past it).
   * Refused for a file no Playwright config of the workspace holds as a spec, and by a client that runs none for an
   * agent.
   */
  const startAgentRun = async (
    start: AgentRunStart,
  ): Promise<{ ok: boolean; message: string; run?: string; root?: string | null }> => {
    if (!startsRuns)
      return { ok: false, message: 'This editor starts no run for an agent: update its Piwi extension.' };
    const file = workspaceFile(start.file);
    const context = file ? contextFor(file) : null;
    const relative = file && context ? relativeTo(context.root, file) : null;
    if (!file || !context || !relative || !SPEC_FILE.test(relative)) {
      return { ok: false, message: `${start.file} is no spec of a Playwright config of this workspace.` };
    }
    const line = start.line === null ? null : testLineAt(file, start.line);
    // Refused before the run is built, so the agent hears why; the person hears it where they watch.
    const read = await context.readRunVariables();
    if (read.ok && read.environment?.protected) {
      const message = `The runs of this folder are for ${read.environment.name}, a protected environment: Piwi starts none there for an agent.`;
      void connection.sendNotification(NOTICE_NOTIFICATION, {
        root: context.root,
        severity: 'warning',
        message: `${start.agent} asked for a run of ${relative}. ${message}`,
      } satisfies Notice);
      return { ok: false, message: `${message} Ask the developer to run it, or to choose another environment.` };
    }
    const command = await runCommandFor(
      {
        uri: pathToFileURL(file).href,
        root: context.root,
        testIds: [],
        locations: [line === null ? relative : `${relative}:${line}`],
        ...(start.title
          ? { grep: titleGrep(relative, start.title), grepInvert: longerTitleGrep(relative, start.title) }
          : {}),
        headed: start.headed,
        holdFailures: start.hold,
      },
      'agent',
    );
    if (!command?.ref) return { ok: false, message: `Piwi could not build a command that runs ${relative}.` };
    const label = `Started by ${start.agent}`;
    runLabels.set(command.ref, label);
    try {
      const answer = (await connection.sendRequest(START_RUN_REQUEST, {
        command: { ...command, ref: command.ref, label },
      } satisfies StartRunParams)) as StartRunResult | null;
      if (!answer?.ok) return { ok: false, message: answer?.message || 'The editor did not start the run.' };
      return {
        ok: true,
        message: `${answer.message} Follow it with run_follow.`,
        run: command.ref,
        root: context.root,
      };
    } catch {
      return { ok: false, message: 'The editor did not start the run.' };
    }
  };

  connection.onRequest(FOLLOW_COMMAND_REQUEST, (params: RunCommandArgs): RunCommand | null => {
    const context = contexts.find((c) => commandFolder(c) === params?.cwd);
    if (!context || !followableCommand(params?.command) || !recordChannel) return null;
    const env = Object.fromEntries(
      Object.entries(params.env ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
    // Named on the run channel alone: a command of several runs (a Flake Lab line's batches) is not the editor's own
    // run on the instance, as it was not before it was followed.
    const ref = newRunRef();
    const run: RunCommand = {
      cwd: commandFolder(context),
      command: params.command,
      args: playwrightArgsOf(params.command) ?? [],
      env: { ...env, [RUN_REF_ENV]: ref },
      ref,
    };
    return unattended(run);
  });

  // An answer is what the client holds from then on: a change is pushed against it, so a client that read the state
  // midway through a refresh still hears where the refresh ends.
  connection.onRequest(STATUS_REQUEST, (): StatusResult => {
    const status = currentStatus();
    lastStatus = JSON.stringify(status);
    return status;
  });

  connection.onRequest(RUN_STATUS_REQUEST, (): RunStatusResult => {
    const status = runStatus();
    lastRunStatus = JSON.stringify(status);
    return status;
  });

  connection.onRequest(DESKTOP_REQUEST, async (): Promise<DesktopResult> => {
    const desktop = readDesktopDiscovery(env);
    if (!desktop) return { url: null, projects: [], linked: null };
    const projects = await new PiwiClient({ serverUrl: desktop.url, apiKey: desktop.token, project: '' })
      .projects()
      .catch(() => []);
    const id = contexts[0] ? linkedDesktopProject(desktop, contexts[0].root) : null;
    const linked = id === null ? null : (projects.find((p) => p.id === id) ?? null);
    return { url: desktop.url, projects, linked };
  });

  connection.onRequest(SELECTIONS_REQUEST, async (params: SelectionsParams): Promise<SelectionsResult> => {
    const file = params.uri ? uriToPath(params.uri) : null;
    const context = (file ? contextFor(file) : null) ?? contexts.find((c) => c.selections.length) ?? null;
    if (!context) return { items: [] };
    const relative = file ? relativeTo(context.root, file) : null;
    const ids =
      relative && SPEC_FILE.test(relative) ? new Set((await context.casesOf(relative)).map((c) => c.id)) : null;
    return {
      items: context.selections.map((sel) => ({
        key: sel.key,
        name: sel.name,
        count: sel.tests.size,
        includesFile: !!ids && [...sel.tests].some((id) => ids.has(id)),
      })),
    };
  });

  connection.onRequest(RUN_SELECTION_REQUEST, async (params: RunSelectionParams): Promise<RunCommand | null> => {
    const file = uriToPath(params.uri);
    const context = (file ? contextFor(file) : null) ?? contexts.find((c) => c.selections.length) ?? null;
    const selection = context?.selections.find((s) => s.key === params.key);
    // Its tests by the service's own filters, else by the command the instance resolved it to.
    const answer =
      selection?.tests.size && context?.client && context.project
        ? await context.client.runArgs(context.project.id, [...selection.tests]).catch(() => null)
        : null;
    const own = context && answer ? ownTestFilters(context, answer.tests) : null;
    const projects = context && own ? await namedProjectsFor(context, own.locations) : [];
    const selected = own
      ? [...own.args, ...projects.flatMap((p) => (p === '' ? ['--project='] : ['--project', p]))]
      : selection
        ? playwrightArgsOf(selection.command)
        : null;
    if (!context || !selected?.length || !playwrightTestCommand(selected)) return null;
    const settings = await runSettingsFor(context);
    if (settings === null) return null;
    const args = keptForRun(context, selected, settings.environment);
    const command = args && runCommandLine(context, args, settings.environment);
    if (!args || !command) return null;
    const ref = newRunRef();
    runWatch.watch(context, ref);
    const run: RunCommand = {
      cwd: commandFolder(context),
      command,
      args,
      env: { ...settings.env, ...editorRunEnv(ref) },
      ref,
      ...(settings.environment?.protected ? { protected: true } : {}),
    };
    return withStartOptions(withRecording(context, withBreakpoints(context, run, params.breakpoints)), params);
  });

  connection.onRequest(APPLY_PICK_REQUEST, (params: ApplyPickParams): ApplyPickResult => {
    const reported = typeof params.file === 'string' ? params.file.replace(/\\/g, '/') : null;
    const inside = !!reported && !path.isAbsolute(reported) && !reported.split('/').includes('..');
    const file = params.uri
      ? uriToPath(params.uri)
      : inside
        ? (contexts.map((c) => path.join(c.root, reported!)).find((f) => fs.existsSync(f)) ?? null)
        : null;
    if (!file) return { uri: null, edit: null };
    const uri = openDocument(file)?.uri ?? pathToFileURL(file).href;
    const now = stopLineNow(file, params.line);
    const line = 'line' in now ? now.line : null;
    const lineText = line === null ? undefined : readText(file)?.split(/\r?\n/)[line];
    const edit = lineText === undefined || !params.locator ? null : pickEditOnLine(lineText, params.locator);
    return {
      uri,
      edit: edit && {
        range: { start: { line: line!, character: edit.start }, end: { line: line!, character: edit.end } },
        newText: edit.newText,
      },
    };
  });

  /**
   * Where the run's 0-based `line` of `file`, which a pick or a recording at a stop names, stands now: mapped through
   * the edits made since the run of a worker stopped there started (`RunLines`), as the code from a stop is, so it
   * lands on the paused call after a recording wrote above it; why not when that line was removed or cannot be
   * followed. The line as it is when no worker is stopped there.
   */
  const stopLineNow = (file: string, line: number): LineNow => {
    const key = lineKey(file);
    const stopped = runSessions.current().find((session) =>
      session.workers.some((w) => {
        const at = w.stop ? uriToPath(w.stop.uri) : null;
        return !!at && lineKey(at) === key && w.stop!.line === line;
      }),
    );
    if (!stopped) return { line };
    const open = !!openDocument(file);
    return runLines.lineNow(stopped.ref, key, line, open, open ? null : diskFile(file));
  };

  connection.onRequest(FAILURES_REQUEST, (params: FailuresParams | null): FailuresResult => {
    failuresGrouping = parseFailuresGrouping(params?.grouping) ?? failuresGrouping;
    const failures = failuresResult(placer());
    failuresSent = JSON.stringify({ ...failures, updatedAt: undefined });
    return failures;
  });

  connection.onRequest(
    AGENT_CONTEXT_REQUEST,
    async (params: AgentContextParams): Promise<AgentContextResult | null> => {
      const file = uriToPath(params.uri);
      const candidates = [file ? contextFor(file) : null, ...contexts].filter((c): c is PiwiContext => !!c);
      for (const context of candidates) {
        const failure = context.failures?.failures.find((f) => f.executionId === params.executionId);
        if (failure) return { text: await agentContext(context, failure) };
      }
      return null;
    },
  );

  connection.onRequest(TRACE_REQUEST, async (params: TraceParams): Promise<TraceResult | null> => {
    const file = uriToPath(params.uri);
    const candidates = [file ? contextFor(file) : null, ...contexts].filter((c): c is PiwiContext => !!c);
    for (const context of candidates) {
      const failure = context.failures?.failures.find((f) => f.executionId === params.executionId);
      if (!failure?.traces.length) continue;
      const trace = await context.evidence(failure.traces[failure.traces.length - 1]!);
      if (!trace) return null;
      return { path: trace, cwd: commandFolder(context), command: `npx playwright show-trace "${trace}"` };
    }
    return null;
  });

  connection.onRequest(FILE_ISSUE_REQUEST, async (params: FileIssueParams): Promise<FileIssueResult> => {
    const file = uriToPath(params.uri);
    const candidates = [file ? contextFor(file) : null, ...contexts].filter((c): c is PiwiContext => !!c);
    for (const context of candidates) {
      const failure = context.failures?.failures.find((f) => f.executionId === params.executionId);
      if (!failure?.clusterId || !context.client) continue;
      const filed = (await context.issuesOf(failure).catch(() => null)) ?? [];
      const ticket = filed[0];
      if (!ticket) return { url: context.client.clusterUrl(failure.clusterId), message: null, issueUrl: null };
      const name = [ticket.key, ticket.title].filter(Boolean).join(' ') || ticket.url;
      return { url: null, message: `Piwi: an issue is filed for this failure already: ${name}.`, issueUrl: ticket.url };
    }
    return { url: null, message: 'Piwi: this failure is no longer in the latest run.', issueUrl: null };
  });

  connection.onRequest(SCREENSHOT_REQUEST, async (params: ScreenshotParams): Promise<ScreenshotResult | null> => {
    const file = uriToPath(params.uri);
    const candidates = [file ? contextFor(file) : null, ...contexts].filter((c): c is PiwiContext => !!c);
    for (const context of candidates) {
      const failure = context.failures?.failures.find((f) => f.executionId === params.executionId);
      if (!failure?.screenshot) continue;
      const shot = await context.evidence(failure.screenshot);
      return shot ? { path: shot } : null;
    }
    return null;
  });

  connection.onRequest(MCP_REQUEST, async (): Promise<McpServersResult> => {
    const signIn = credentials.mcpAuthorization === 'sign-in';
    const seen = new Set<string>();
    const servers: McpServersResult['servers'] = [];
    for (const c of contexts) {
      const conn = c.client?.connection;
      if (!conn || seen.has(conn.serverUrl)) continue;
      seen.add(conn.serverUrl);
      if (
        conn.apiKey &&
        (await requireDesktopProof(conn.serverUrl, conn.apiKey).then(
          () => false,
          () => true,
        ))
      )
        continue;
      let host = conn.serverUrl;
      try {
        host = new URL(conn.serverUrl).host;
      } catch {
        // keep the URL as given
      }
      // The desktop app has no sign-in: its MCP server takes the app's token alone.
      const authorization = !conn.apiKey ? 'none' : signIn && c.source !== 'desktop' ? 'sign-in' : 'key';
      servers.push({
        label: `Piwi (${host})`,
        url: `${conn.serverUrl}/mcp`,
        headers: authorization === 'key' ? { Authorization: `Bearer ${conn.apiKey}` } : {},
        authorization,
        ...(c.source === 'desktop' ? { desktop: true as const } : {}),
      });
    }
    return { servers };
  });

  connection.onRequest(RUN_ID_REQUEST, (params: RunIdParams): RunIdResult => ({
    runId: typeof params?.text === 'string' ? runIdOf(params.text) : null,
  }));

  connection.onRequest(RENDER_STEPS_REQUEST, async (params: RenderStepsParams): Promise<RenderStepsResult> => {
    const parsed = parseSteps(params.steps);
    if (!parsed.ok) return { code: '', warnings: parsed.errors };
    const file = uriToPath(params.uri);
    const context = (file ? contextFor(file) : null) ?? contexts.find((c) => c.client && c.project) ?? null;
    const text = (file ? readText(file) : null) ?? '';
    const atCaret = typeof params.line === 'number' ? params.line : null;
    // The page expression in use at the caret: `this.page` in a page object, `adminPage` in a test with two users.
    const candidates = file && atCaret !== null ? pageCandidates(text, atCaret) : null;
    const page = candidates?.default ?? null;
    const separate = params.imports === 'separate';
    const configFile = context ? playwrightConfigFile(context.root) : null;
    const piwi = configFile
      ? await projectOptions(configFile).then(
          (o) => o.piwi,
          () => null,
        )
      : null;
    // At a caret outside any test, class or function, the steps go in a new test, as Record here writes one there.
    const newTest = !!file && candidates?.context === 'file';
    const testModule = newTest ? newTestModule(file!, text) : null;
    const result = renderSpec(sessionFromSteps(parsed.steps), {
      format: newTest ? 'test' : 'body',
      ...(newTest
        ? { title: freeTestTitle(text, parsed.steps.title?.trim() || undefined), fixtures: fileFixtures(text) }
        : {}),
      urls: context ? await stepUrls(context, parsed.steps.origin) : 'relative',
      locators: 'stable',
      urlChecks: true,
      ...repositoryCodegen(codegenConfigOf(piwi).options, newTest ? 'test' : 'steps', candidates?.context ?? 'file'),
      catalog: context ? await context.functionCatalog() : [],
      preferLocators: suiteLocators(context),
      ...(page ? { page } : {}),
      ...(file && atCaret !== null ? { declaredNames: declaredNamesAt(text, atCaret) } : {}),
      ...(separate ? { bodyImports: 'none' as const } : {}),
    });
    const caretLine = atCaret !== null ? (text.split(/\r\n|\r|\n/)[atCaret] ?? '') : null;
    return {
      code:
        caretLine === null
          ? result.code
          : indentBlock(result.code, caretLine.slice(0, caretLine.length - caretLine.trimStart().length)),
      warnings: result.warnings.map((w) => w.message),
      ...(separate
        ? {
            importEdit: importInsertion(
              text,
              blockImports(text, result, {
                ...(testModule ? { testModule } : {}),
                ...(file
                  ? { expectModule: expectModuleOf(text, { siblings: () => siblingSpecs(file), testModule }) }
                  : {}),
              }),
            ),
          }
        : {}),
    };
  });

  connection.onRequest(NEW_TEST_FILE_REQUEST, async (params: NewTestFileParams | null): Promise<NewTestFileResult> => {
    const at = params?.uri ? uriToPath(params.uri) : null;
    // The config whose folder is the folder at hand, else the one holding the file at hand, else the first.
    const own = at ? contexts.find((c) => path.relative(c.root, at) === '') : undefined;
    const context = own ?? (at ? contextFor(at) : null) ?? contexts[0] ?? null;
    if (!context) return null;
    const configFile = playwrightConfigFile(context.root);
    // Playwright's own reading of the projects' test folders, when it answers soon enough.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const options = configFile
      ? await Promise.race([
          projectOptions(configFile).catch(() => null),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), OPTIONS_WAIT_MS);
          }),
        ])
      : null;
    clearTimeout(timer);
    const place = newTestFile({
      at,
      root: context.root,
      configFile,
      testDirs: options ? options.projects.map((p) => p.testDir) : [],
    });
    return { uri: pathToFileURL(path.join(place.folder, place.name)).href, root: context.root };
  });

  connection.onRequest(PAGE_CANDIDATES_REQUEST, (params: PageCandidatesParams): PageCandidatesResult => {
    const file = uriToPath(params.uri);
    return pageCandidates((file ? readText(file) : null) ?? '', params.line);
  });

  connection.onRequest(RECORD_PLACE_REQUEST, (params: RecordPlaceParams): RecordPlaceResult => {
    const file = uriToPath(params?.uri);
    const context = file && SCRIPT_FILE.test(file) ? contextFor(file) : null;
    // A file under the config's folder, not one of the rest of its repository.
    const text = context && relativeTo(context.root, file!) ? readText(file!) : null;
    const place = text !== null && Number.isSafeInteger(params.line) ? recordPlace(text, params.line) : null;
    if (place === 'test') return { place, title: 'Piwi: record a test here…' };
    if (place === 'steps') return { place, title: 'Piwi: record steps here…' };
    return { place: null, title: null };
  });

  connection.onRequest(RECORD_REQUEST, async (params: RecordParams): Promise<RecordResult> => {
    const file = uriToPath(params.uri);
    const context = file ? contextFor(file) : null;
    const configFile = context ? playwrightConfigFile(context.root) : null;
    if (!file || !context || !configFile) {
      const message = 'No Playwright config holds this file: open the folder of its playwright.config.ts.';
      if (params.handoff) recordChannel?.refuse(params.handoff, message);
      return { ok: false, message };
    }
    // A recording a test asked for is that test's, in its file.
    const handoff = params.handoff ? (recordChannel?.take(params.handoff) ?? null) : null;
    if (handoff && !samePath(handoff.file, file)) {
      handoff.socket.end(`${JSON.stringify({ type: 'refused', message: 'the editor opened another file.' })}\n`);
      return { ok: false, message: 'This recording belongs to another file.' };
    }
    return recordings.start(
      params,
      {
        file,
        text: readText(file) ?? '',
        configFile,
        catalog: context.functionCatalog(),
        preferLocators: suiteLocators(context),
      },
      handoff,
    );
  });

  connection.onNotification(DECLINE_RECORD_NOTIFICATION, (params: DeclineRecordParams) => {
    if (typeof params?.handoff === 'string') recordChannel?.refuse(params.handoff, String(params.message ?? ''));
  });

  connection.onRequest(STOP_RECORDING_REQUEST, async (params: StopRecordingParams) => {
    await recordings.stop(params.sessionId);
    return null;
  });

  connection.onRequest(RECORDING_COMMAND_REQUEST, (params: RecordingCommandParams) => {
    recordings.command(params.sessionId, params.command);
    return null;
  });

  connection.onRequest(REFRESH_REQUEST, async () => {
    // Read the configs again: each listed one is listed whole again.
    for (const context of contexts) {
      const configFile = testListings.listed(context.root) ? playwrightConfigFile(context.root) : null;
      if (configFile) testListings.listAll(context.root, configFile);
    }
    await refreshAll();
    return null;
  });

  /** The files that changed on disk since the last listing they asked for. */
  const changedFiles = new Set<string>();
  let changedFilesTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * List again the specs of a listed config that changed on disk (a spec, or a file the listing holds), and the whole
   * config when a file it reads changed.
   */
  const listChangedFiles = () => {
    changedFilesTimer = null;
    const byRoot = new Map<string, string[]>();
    for (const file of changedFiles) {
      if (file.split(/[\\/]/).includes('node_modules')) continue;
      const context = contextFor(file);
      const relative = context ? relativeTo(context.root, file) : null;
      if (!context || !relative || !testListings.listed(context.root)) continue;
      const listing = testListings.state(context.root)?.listing;
      if (!SPEC_FILE.test(relative) && !listing?.specs.has(relative) && !listing?.broken.has(relative)) continue;
      byRoot.set(context.root, [...(byRoot.get(context.root) ?? []), relative]);
    }
    changedFiles.clear();
    for (const context of contexts) testListings.checkConfig(context.root);
    for (const [root, files] of byRoot) testListings.listSpecs(root, files);
  };

  connection.onDidChangeWatchedFiles((params) => {
    for (const change of params?.changes ?? []) {
      const file = typeof change?.uri === 'string' ? uriToPath(change.uri) : null;
      if (file) changedFiles.add(file);
    }
    if (changedFilesTimer || !changedFiles.size) return;
    changedFilesTimer = setTimeout(listChangedFiles, WATCHED_FILES_MS);
    changedFilesTimer.unref?.();
  });

  connection.onRequest(REFRESH_RUN_REQUEST, async (): Promise<RunStatusResult> => {
    forgetShared(answers);
    await Promise.all(
      contexts.map(async (c) => {
        const before = c.failures;
        const [, ended] = await Promise.all([c.refreshRun(), runWatch.readLive(c)]);
        if (ended) runWatch.end(c, before);
      }),
    );
    runChanged();
    return runStatus();
  });

  connection.onNotification(COMMAND_STARTED_NOTIFICATION, (params: CommandStartedParams) => {
    if (typeof params?.ref !== 'string') return;
    runWatch.commandStarted(params.ref, params.terminalRef);
    // A run that reports under the terminal's own ref is listed once it reaches the service, as a terminal's run is.
    const registeredRun = runNames.get(params.ref);
    if (registeredRun && (!params.terminalRef || params.terminalRef === params.ref)) {
      runSessions.commandStarted(params.ref, registeredRun.cwd);
    }
  });

  // A command that runs each test several times says how it went: from its run when the instance holds it
  // (`piwi/runEnded`), else from its exit code.
  connection.onNotification(COMMAND_ENDED_NOTIFICATION, (params: CommandEndedParams) => {
    if (typeof params?.ref !== 'string') return;
    const { ref } = params;
    runSessions.commandEnded(ref);
    const exitCode = typeof params.exitCode === 'number' ? params.exitCode : null;
    runAgent.commandEnded(ref, exitCode);
    void runWatch.commandEnded(ref, exitCode).then((reached) => {
      const repeated = repeatedCommands.get(ref);
      if (!repeated || reached) return;
      const verdict = exitVerdict(repeated.repeat, exitCode, repeated.target);
      void connection.sendNotification(NOTICE_NOTIFICATION, { root: repeated.root, ...verdict } satisfies Notice);
    });
  });

  connection.onRequest(RUN_CONTROL_REQUEST, (params: RunControlParams): RunControlResult =>
    runSessions.control(params),
  );

  connection.onRequest(SHARE_RUN_REQUEST, (params: ShareRunParams): RunControlResult => runSessions.share(params));
  connection.onRequest(ANSWER_ASK_REQUEST, (params: AnswerAskParams): RunControlResult =>
    runSessions.answerAsk(params),
  );
  connection.onRequest(HOLD_RUN_REQUEST, (params: HoldRunParams): RunControlResult =>
    runSessions.hold(params, 'person'),
  );

  connection.onNotification(SET_RUN_BREAKPOINTS_NOTIFICATION, (params: SetRunBreakpointsParams) =>
    runSessions.setBreakpoints(debugRuns.breakpoints(params)),
  );

  connection.onNotification(SET_BREAKPOINTS_NOTIFICATION, (params: SetBreakpointsParams) =>
    runSessions.setEditorBreakpoints(params),
  );

  connection.onRequest(PAUSED_PAGE_REQUEST, (params: PausedPageParams): Promise<PausedPageResult> =>
    runSessions.pausedPage(params),
  );

  // A pick on the image is the editor's person driving the stop.
  // A pick drives the stop as the view that watches it, its lane's panel included, which gives it back as it goes.
  connection.onRequest(PICK_AT_REQUEST, (params: PickAtParams): Promise<PickAtResult> => {
    const at = { ref: params?.ref, worker: params?.worker ?? -1, since: params?.since, events: [] };
    const view = [clientPageView, clientLaneView].find((v) => v?.takes(at)) ?? clientPageView;
    return runSessions.pickAt(params, view?.viewer);
  });

  connection.onRequest(PAGE_VIEW_REQUEST, (params: PageViewParams): Promise<RunControlResult> =>
    answersStops
      ? clientPageView!.watch(params)
      : Promise.resolve({ ok: false, message: 'This client does not show stopped pages.' }),
  );
  connection.onRequest(PAGE_INPUT_REQUEST, (params: PageInputParams): Promise<RunControlResult> =>
    !clientPageView!.takes(params) && clientLaneView!.takes(params)
      ? clientLaneView!.input(params)
      : clientPageView!.input(params),
  );
  // The person takes a stop one of this client's views watches, as that view; turning Interact off, or Esc, gives back
  // what either view drove there.
  connection.onRequest(DRIVE_STOP_REQUEST, (params: DriveStopParams): RunControlResult => {
    if (!answersStops) return { ok: false, message: 'This client does not show stopped pages.' };
    const at = { ref: params?.ref, worker: params?.worker, since: params?.since, events: [] };
    const watching = [clientPageView!, clientLaneView!].find((view) => view.takes(at));
    if (params?.on === true) {
      if (!watching) return { ok: false, message: 'Watch the stopped page first: you drive the stop you watch.' };
      return runSessions.driveStop(at, watching.viewer, true);
    }
    return runSessions.driveStop(at, clientPageView!.viewer, false, [clientLaneView!.viewer]);
  });
  // The answer is a sentence: the trace's path stays in the service.
  connection.onRequest(OPEN_TRACE_REQUEST, (params: OpenTraceParams): Promise<RunControlResult> =>
    runSessions.openTrace(params),
  );

  connection.onRequest(LANE_VIEW_REQUEST, (params: LaneViewParams): Promise<RunControlResult> =>
    answersStops
      ? clientLaneView!.watch(params)
      : Promise.resolve({ ok: false, message: 'This client does not show running tests.' }),
  );
  connection.onRequest(LANE_PIN_REQUEST, (params: LanePinParams): Promise<RunControlResult> =>
    answersStops
      ? clientLaneView!.pin(params)
      : Promise.resolve({ ok: false, message: 'This client does not show running tests.' }),
  );
  // A CI run's lane, read-only: nothing it sends reaches the run.
  connection.onRequest(CI_WATCH_REQUEST, (params: CiWatchParams): Promise<RunControlResult> => ciWatch.watch(params));
  connection.onRequest(CI_LET_GO_REQUEST, (params: CiLetGoParams): Promise<RunControlResult> => {
    const asked = params && Number.isInteger(params.runId) && Number.isInteger(params.lane) ? params : null;
    if (!asked) return Promise.resolve({ ok: false, message: 'Let it go needs the CI run and the worker’s lane.' });
    const held = ciSessions.heldWorker(asked.root, asked.runId, asked.shard ?? null, asked.lane);
    return ciWatch.letGo(asked, held);
  });
  connection.onRequest(CI_CONTROL_REQUEST, (params: CiControlParams): Promise<RunControlResult> => {
    const asked =
      params &&
      Number.isInteger(params.runId) &&
      Number.isInteger(params.lane) &&
      ['pause', 'resume', 'end'].includes(params.command)
        ? params
        : null;
    if (!asked)
      return Promise.resolve({ ok: false, message: 'A control needs the CI run, the worker’s lane and the command.' });
    return ciWatch.control(asked, ciSessions.laneWorker(asked.root, asked.runId, asked.shard ?? null, asked.lane));
  });

  connection.onRequest(RUNS_WINDOW_REQUEST, (params: RunsWindowParams | null): RunsWindowResult => ({
    url: runsWindowAddress(typeof params?.ref === 'string' && params.ref ? params.ref : null),
  }));

  connection.onRequest(LANE_STREAM_REQUEST, (): LaneStreamResult =>
    runHub
      ? { url: `http://127.0.0.1:${runHub.port}${LANE_STREAM_PATH}`, token: laneStream.grant() }
      : { url: null, token: null },
  );

  connection.onRequest(HUB_REQUEST, (params: HubParams | null): HubResult => {
    if (params?.forwarded !== undefined) hubForwarded = forwardedPorts(params.forwarded);
    return { url: runHub?.url ?? null, forwarded: hubForwarded };
  });

  connection.onRequest(STOP_ACTION_REQUEST, async (params: StopActionParams): Promise<StopActionResult> => {
    const answer = await stopActions.action(params);
    // An intent started from the editor is its person driving the stop, while the worker still stands at it.
    const intent = params?.action === 'pick' || params?.action === 'record' || params?.action === 'assert';
    if (answer.ok && (intent || params?.action === 'assert-region') && clientPageView && params.since) {
      runSessions.driveStop(
        { ref: params.ref, worker: params.worker, since: params.since },
        clientPageView.viewer,
        true,
      );
    }
    return answer;
  });

  /**
   * The MCP server for agents listens only once the client turns it on, and closes as it turns it off; `newToken`
   * gives it a new token, the one before refused from then on. The client keeps the address and the token it hears:
   * in the answer when it asked (`asked`), else in `piwi/agentsChanged`, sent only when they differ from what it holds.
   */
  const setAgents = async (enabled: boolean, newToken: boolean, asked: boolean): Promise<AgentsResult> => {
    agentWanted = enabled;
    const serving = agentServer;
    if (newToken) agentPrefs = { ...agentPrefs, token: agentServer?.newToken() ?? null };
    if (!agentWanted) {
      agentServer?.close();
      agentServer = null;
      // No agent follows a run any more: the workers stop telling, and what the pages said goes.
      runAgent.off();
      return toldAgents({ url: null, token: null, message: "Piwi's runs are not served to agents." }, asked);
    }
    if (!agentServer && !shutDown) {
      const kept = agentPrefs?.port ?? null;
      agentOpening ??= AgentServer.open({
        tools: runAgent,
        port: kept,
        token: agentPrefs?.token ?? null,
        version: SERVICE_VERSION,
      }).finally(() => {
        agentOpening = null;
      });
      const opened = await agentOpening;
      if (opened && (shutDown || !agentWanted || (agentServer && agentServer !== opened))) opened.close();
      else if (!agentServer && opened) {
        agentServer = opened;
        // Another program holds the port kept for agents: a configuration copied before sends it the old token.
        if (opened.moved) {
          void connection.sendNotification(NOTICE_NOTIFICATION, {
            root: folders[0] ?? '',
            severity: 'warning',
            message: `Another program listens at port ${kept}, which Piwi kept for agents: Piwi serves the runs at ${opened.url} with a new token. An agent the editor lists for itself follows; copy the runs' MCP server configuration again for any other.`,
          } satisfies Notice);
        }
      }
      // A server another call was opening takes the new token too.
      if (newToken && !serving && agentServer) agentServer.newToken();
      // Turned off and on again, it listens at the same address with the same token.
      if (agentServer) agentPrefs = { ...agentPrefs, port: agentServer.port, token: agentServer.token };
    }
    return toldAgents(
      agentServer
        ? {
            url: agentServer.url,
            token: agentServer.token,
            message: newToken
              ? `Piwi serves the runs to agents at ${agentServer.url} with a new token: an agent with the one before is refused.`
              : `Piwi serves the runs of this window to agents at ${agentServer.url}.`,
          }
        : { url: null, token: null, message: 'Piwi could not listen on this machine for agents.' },
      asked,
    );
  };
  /** The address and the token the client holds, as it last heard them: `piwi/agentsChanged` tells it a new one. */
  let agentsHeld = JSON.stringify([null, null]);
  const toldAgents = (answer: AgentsResult, asked: boolean): AgentsResult => {
    const held = JSON.stringify([answer.url, answer.token]);
    if (held !== agentsHeld && !asked) void connection.sendNotification(AGENTS_CHANGED_NOTIFICATION, answer);
    // An agent's router reads where the runs are served from the discovery file.
    if (held !== agentsHeld) publishDiscovery();
    agentsHeld = held;
    return answer;
  };
  connection.onRequest(AGENTS_REQUEST, (params: AgentsParams): Promise<AgentsResult> =>
    setAgents(params?.enabled === true, params?.newToken === true, true),
  );

  connection.onRequest(STOP_BIND_REQUEST, async (params: StopBindParams): Promise<StopBindResult> => {
    const answer = await runSessions.bind(
      { ref: params?.ref, worker: params?.worker ?? null, since: params?.since },
      params?.on === true,
    );
    return {
      ok: answer.ok,
      message: answer.message,
      name: answer.name,
      command: answer.name ? `npx playwright cli attach ${answer.name}` : null,
    };
  });

  connection.onRequest(STOP_REQUESTS_REQUEST, (params: StopRequestsParams): Promise<StopRequestsResult> =>
    stopActions.requests(params),
  );

  connection.onRequest(
    LOCATOR_AT_CARET_REQUEST,
    async (params: LocatorAtCaretParams): Promise<LocatorAtCaretResult> =>
      (await debugRuns.atCaret(params)) ?? stopActions.locatorAtCaret(params),
  );

  connection.onRequest(DESKTOP_JOB_REQUEST, async (params: DesktopJobParams): Promise<DesktopJobResult> => {
    const found = params.executionId ? failureOf({ root: params.root, executionId: params.executionId }) : null;
    if (params.kind === 'flake-lab') {
      const context = contextOfRoot(params.root);
      const testCaseId = params.testCaseId || found?.failure.testCaseId;
      if (!context?.client || !testCaseId) return { ok: false, message: 'This test is no longer known here.' };
      if (context.source === 'desktop') {
        return {
          ok: false,
          message: "This test is the desktop app's own: run Reproduce this flake on its Flakiness tab.",
        };
      }
      return desktopJobs.startFlakeLab(
        { client: context.client },
        { testCaseId, title: found?.failure.title, clusterId: found?.failure.clusterId },
      );
    }
    if (!found?.context.client) return { ok: false, message: 'This failure is no longer in the latest run.' };
    return desktopJobs.start({ client: found.context.client }, found.failure, params.kind);
  });

  connection.onRequest(SHARE_DESKTOP_JOB_REQUEST, (params: ShareDesktopJobParams): Promise<ShareDesktopJobResult> =>
    desktopJobs.share(params.jobId),
  );

  connection.onNotification(SET_RUN_PAIRING_NOTIFICATION, (params: SetRunPairingParams) => {
    const next = typeof params?.address === 'string' ? parsePairing(params.address) : null;
    if (next?.url === runPairing?.url && next?.token === runPairing?.token) return;
    runPairing = next;
    publishDiscovery();
  });

  connection.onRequest(SET_ENVIRONMENT_REQUEST, (params: SetEnvironmentParams): SetEnvironmentResult | null => {
    const context = typeof params?.root === 'string' ? contextOfRoot(params.root) : null;
    if (!context) return null;
    // None as null, or left out by a client whose JSON drops nulls.
    const id = params?.environmentId ?? null;
    if (id === null || environmentIdOf(id) !== null) {
      if (context.chooseEnvironment(id)) statusChanged();
    }
    return { kept: context.environmentChoice };
  });

  connection.onRequest(ENVIRONMENTS_REQUEST, (params: EnvironmentsParams): EnvironmentsResult | null => {
    const context = typeof params?.root === 'string' ? contextOfRoot(params.root) : null;
    return context ? environmentChoices(context) : null;
  });

  connection.onNotification(SET_BASELINE_NOTIFICATION, async (params: SetBaselineParams) => {
    const context = typeof params?.root === 'string' ? contextOfRoot(params.root) : null;
    const choice = parseBaselineChoice(params?.choice);
    if (!context || !choice) return;
    context.baseline = choice;
    if (await context.refreshRun()) runChanged();
  });

  connection.onNotification(SET_CREDENTIALS_NOTIFICATION, (next: EditorCredentials) => {
    const lines = runningLinesChoice();
    credentials = next ?? {};
    runningLinesSwitched(lines);
    applyBaselines();
    applyEnvironments();
    // The failures read so far take the severity these credentials choose, the status item its alarm.
    publishFailures();
    sendRunStatus();
    // The refresh opens the streams the instance refused again, with these credentials.
    void refreshAll();
  });

  /**
   * The record channel goes with the service: its socket's folder is removed, a waiting test hears why, and each
   * worker's run connection closes, which lets a stop no pause bar shows go on; a stop the bar shows waits there. The
   * hub closes its connections, and the discovery file goes.
   */
  const closeRecordChannel = () => {
    const open = !!recordChannel || !!runHub;
    shutDown = true;
    clientPageView?.dispose();
    clientLaneView?.dispose();
    runningLines?.dispose();
    recordChannel?.close();
    recordChannel = null;
    runsWindows.close();
    laneStream.close();
    runHub?.close();
    runHub = null;
    agentServer?.close();
    agentServer = null;
    runAgent.dispose();
    runSessions.dispose();
    // Gone with the service: a pairing named after this writes no file again.
    discovered = null;
    if (open) options.publish?.(null);
  };
  connection.onShutdown(() => {
    recordings.dispose();
    closeRecordChannel();
  });
  connection.onExit(closeRecordChannel);

  // The documents' edits, as `didChange` sends them, for the lines of the files the runs stop in: each is read before
  // the documents apply it, with the text it changes.
  documents.listen(
    new Proxy(connection, {
      get(target, property, receiver) {
        if (property !== 'onDidChangeTextDocument') return Reflect.get(target, property, receiver);
        return (handler: (params: DidChangeTextDocumentParams) => void) =>
          target.onDidChangeTextDocument((params) => {
            const file = uriToPath(params.textDocument.uri);
            const before = documents.get(params.textDocument.uri)?.getText() ?? null;
            if (file) runLines.changed(lineKey(file), before, params.contentChanges);
            // A run stopped in this file is told again with the stop's line where it stands now.
            const key = file ? lineKey(file) : null;
            const stoppedHere = (uri: string | undefined) => {
              const stopped = uri ? uriToPath(uri) : null;
              return key !== null && stopped !== null && lineKey(stopped) === key;
            };
            for (const session of runSessions.current()) {
              if (session.workers.some((w) => stoppedHere(w.stop?.uri))) runHub?.push(session);
            }
            return handler(params);
          });
      },
    }),
  );
  connection.listen();
  return () => {
    stopped = true;
    runWatch.dispose();
    ciWatch.dispose();
    ciSessions.dispose();
    runStreams.dispose();
    recordings.dispose();
    closeRecordChannel();
    desktopJobs.dispose();
    if (refreshTimer) clearInterval(refreshTimer);
    if (retryTimer) clearTimeout(retryTimer);
    fs.unwatchFile(desktopFile, onDesktopFile);
    for (const { file, listener } of headWatches) fs.unwatchFile(file, listener);
    if (runTimer) clearTimeout(runTimer);
    if (placeTimer) clearTimeout(placeTimer);
    if (runTestsPending) clearTimeout(runTestsPending);
    if (testItemsTimer) clearTimeout(testItemsTimer);
    if (changedFilesTimer) clearTimeout(changedFilesTimer);
    for (const t of timers.values()) clearTimeout(t);
  };
}

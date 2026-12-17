/**
 * The Piwi editor service's own requests, beside the language server protocol.
 * Diagnostics, quick fixes and hover go through the protocol; what the two
 * editors render differently (the lines above a file, a test or a locator)
 * goes through these requests, and each client draws them natively: CodeLens
 * in VS Code, Code Vision in the JetBrains IDEs.
 */
import type { LaneLayer } from '@piwitests/core/live-layers';
import type { LaneLayerData, LanePage } from '@piwitests/core/run-channel';
import type { ViewInput } from '@piwitests/core/run-view';

/** A command a summary line runs when clicked. Clients implement each `command` id. */
export interface PiwiCommand {
  title: string;
  /**
   * `piwi.openInDashboard` (arguments: `[url]`), `piwi.runTests` (arguments: `[RunTestsArgs]`),
   * `piwi.openTrace` (arguments: `[TraceParams]`), `piwi.openScreenshot` (arguments: `[ScreenshotParams]`),
   * `piwi.runCommand` (arguments: `[RunCommandArgs]`), `piwi.copyText` (arguments: `[text]`),
   * `piwi.copyAgentContext` (arguments: `[AgentContextParams]`), `piwi.desktopJob` (arguments: `[DesktopJobParams]`) or
   * `piwi.record` (arguments: `[uri, line]`, Record here at that 0-based line).
   */
  command:
    | 'piwi.openInDashboard'
    | 'piwi.runTests'
    | 'piwi.openTrace'
    | 'piwi.openScreenshot'
    | 'piwi.runCommand'
    | 'piwi.copyText'
    | 'piwi.copyAgentContext'
    | 'piwi.desktopJob'
    | 'piwi.record';
  arguments: unknown[];
}

/** An edit of a file, as the language server protocol's `TextEdit`: `newText` in place of `range` (0-based). */
export interface FileEdit {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  newText: string;
}

/** One line of text shown above a line of a file. */
export interface SummaryLine {
  /** 0-based line the text sits above. */
  line: number;
  /**
   * On a test's line, the text of its gutter mark's tooltip after `Piwi:`: its latest result and the run it is from
   * (`failing in run #124`, `never run`), then its pass rate, quarantine, flaky score and selections.
   */
  title: string;
  command?: PiwiCommand;
  /**
   * On a test's line: its latest result, which the clients show in the gutter, with `title`
   * as its tooltip, rather than as text above the line. Absent on other lines.
   */
  status?: TestLineStatus;
  /** On a test's line: the 0-based line its `test(…)` call ends on, for the background of a failing test. */
  endLine?: number;
  /** On the line of a test that failed in the latest run the service reads: where and why. */
  failure?: TestFailure;
  /** On a test's line: the test's id, for a client's own **Run** (`RunTestsArgs.testIds`). Absent on other lines. */
  testCaseId?: number;
  /**
   * A line about a problem: a failure's reason and Run with Piwi above its failing line, a file's uncovered changes. The
   * lines `EditorCredentials.codeLens` `problems` keeps.
   */
  problem?: boolean;
  /**
   * On a test's line: what both clients' gutters offer for the test, in order (`TestAction.group` separates them): run
   * it and verify it, record steps in it, its evidence, its context for an agent, then its Flake Lab commands. Absent
   * on other lines.
   */
  actions?: TestAction[];
}

/**
 * An action on a test from its gutter mark. `section` names its group (`group`), which the clients write on the
 * separator before it: none for the first group (`run`), `Record`, `Evidence`, `Agent`, `Flake Lab`. `kind` names the
 * client's own action that does it, which the client runs at the test's line instead (`run`: Run the test at the cursor;
 * `verify`: Verify ×3); `debug` runs `command` once the spec is saved; every other action runs `command`, `piwi.record`
 * as the client's Record here.
 */
export interface TestAction {
  group: 'run' | 'record' | 'evidence' | 'agent' | 'lab';
  section: string;
  kind?: 'run' | 'verify' | 'debug';
  title: string;
  command: PiwiCommand;
}

/**
 * A test's latest result: `failed` when it failed in the latest run the service reads; `running` while the run in
 * progress the service follows runs it, and that run's result as soon as it ends the test; `paused` while it stands at
 * a stop of a run the editor follows, `failed` while its failure is held there.
 */
export type TestLineStatus = 'passed' | 'failed' | 'flaky' | 'skipped' | 'running' | 'paused' | 'unknown';

/**
 * Where and why a test failed. The lines above `line` (the reason, the screenshot, the trace) are
 * ordinary summary lines.
 */
export interface TestFailure {
  /**
   * 0-based line of this file the failure went through, followed through the edits since the run: the innermost
   * frame of the error's stack within the test, else within this file, else the `test(…)` line.
   */
  line: number;
  /** One line on why it failed. */
  headline: string | null;
  /** The error without its stack trace, shortened; null when the instance does not send it. */
  message: string | null;
  executionId: number;
  /** The execution's page in the dashboard. */
  url: string;
  /**
   * `edited` once the line the run failed at changed since (the test stays `failed` until a run covers it),
   * `failing` otherwise.
   */
  state?: 'failing' | 'edited';
  /**
   * Whether the failure's diagnostic, which says why it failed, is on `line` of this file: the clients then say it
   * nowhere else on that line. False on a line that calls the code the failure is in, and while no diagnostic shows
   * (`failureSeverity` `off`).
   */
  diagnosed?: boolean;
}

/**
 * `piwi/fileSummary`: what to show above a file and above its test and locator lines, and above each function of an
 * application file its tests ran.
 */
export interface FileSummaryParams {
  uri: string;
}

export interface FileSummary {
  /** The line shown at the top of the file; null when Piwi knows nothing about it. */
  file: SummaryLine | null;
  lines: SummaryLine[];
}

export const FILE_SUMMARY_REQUEST = 'piwi/fileSummary';

/** A test as the editors list it. */
export interface EditorTest {
  id: number;
  title: string;
  file: string;
  status: 'passed' | 'flaky' | 'failed' | 'skipped' | null;
  /** The test's page in the dashboard. */
  url: string;
}

/** `piwi/testsForFile`: the tests that reach a file (application code), or that a test file defines. */
export interface TestsForFileParams {
  uri: string;
}

export interface TestsForFile {
  tests: EditorTest[];
  /** How the tests were found: `defined` in a spec file, `reach` through code reach, `locators` through call sites. */
  basis: 'defined' | 'reach' | 'locators' | 'none';
}

export const TESTS_FOR_FILE_REQUEST = 'piwi/testsForFile';

/** `piwi/testAt`: the test whose `test(…)` call holds a position of a spec, and the spec's tests. */
export interface TestAtParams {
  uri: string;
  /** 0-based position. */
  line: number;
  character: number;
}

export interface TestAtResult {
  /** The test whose `test(…)` call spans `line`; null outside every test Piwi knows. */
  test: EditorTest | null;
  /**
   * The spec's tests: those Piwi knows (`testIds`), and the spec as a location without a line (`location`, relative to
   * the Playwright config's folder, as `RunTestsArgs.locations` takes it), which runs every test of the file as saved,
   * known to Piwi or not, generated ones included: Run this spec and the spec's lens run it. Null for a file that is not
   * a spec under a Playwright config's folder.
   */
  spec: { uri: string; testIds: number[]; location: string } | null;
  /**
   * Where the `test(…)` call spanning `line` starts, as Playwright's location filter takes it: the spec relative to its
   * Playwright config's folder and the call's 1-based line (`tests/checkout.spec.ts:42`), in the text as it stands,
   * whether Piwi knows the test or not. `piwi/runArgs` runs it (`RunTestsArgs.locations`). Null outside every
   * `test(…)` call of a spec under a Playwright config's folder.
   */
  location?: string | null;
}

export const TEST_AT_REQUEST = 'piwi/testAt';

/**
 * `piwi/testItems`: the tests of the workspace as a tree, for a client's own test tree (VS Code's Testing view). Under
 * each Playwright config, the specs Playwright lists for it (the listing, `playwright test --list`), each test as the
 * listing gives it, or as the spec's text reads while the spec has changes the listing has not seen; and the
 * catalog's tests none of them is, in a group of their own. Before a config's first listing, and for a config
 * Playwright cannot list, the catalog's specs the workspace holds and the specs `uris` names, read from their text.
 * Asking for it starts the listing of each config not listed yet; `piwi/testItemsChanged` brings the tree a listing
 * changes.
 */
export interface TestItemsParams {
  uris?: string[];
  /**
   * Whether the whole tree is answered; true when absent. False answers the specs `uris` names alone, each with the
   * folders above it, and lists nothing.
   */
  catalog?: boolean;
}

/** A test of a spec as it stands. */
export interface SpecTest {
  title: string;
  /** The titles of the `test.describe(…)` blocks around it, outermost first. */
  suite: string[];
  /** 0-based lines its `test(…)` call starts and ends on, in the text as it stands. */
  line: number;
  endLine: number;
  /** Where its call starts, as Playwright's location filter takes it (`TestAtResult.location`, `RunTestsArgs.locations`). */
  location: string;
  /** The catalog's test of that title in those describe blocks; null for a test Piwi does not know. */
  testCaseId: number | null;
  /** Its latest result, as the summary's line of the test gives it (`SummaryLine.status`); null for a test Piwi does not know. */
  status: TestLineStatus | null;
  /** Where and why it failed in the latest run the service reads (`SummaryLine.failure`); null otherwise. */
  failure: TestFailure | null;
  /** Its page in the dashboard; null for a test Piwi does not know. */
  url: string | null;
  /**
   * The catalog's Playwright tags of the test, as Playwright writes them (`@smoke`); empty for a test Piwi does not
   * know.
   */
  tags: string[];
  /** Its `piwi:owner` annotation; null without one. */
  owner: string | null;
  /** Whether the project quarantines it. */
  quarantined: boolean;
  /**
   * The duration of the result `status` stands for, in ms: a failure's own, else the longest final attempt of the
   * catalog's latest run; null for a test the run in progress runs, one a later run fixed, one Piwi does not know, and
   * from an instance that does not say it.
   */
  resultDurationMs: number | null;
}

/** A test of the tree: a test of a spec as it stands, and where it runs from. */
export interface TreeTest extends SpecTest {
  /** The Playwright config's folder it runs from, as `RunTestsArgs.root` names it. */
  root: string;
  /** Its spec; empty for a test of the catalog that the checkout does not hold. */
  uri: string;
  /** Playwright's id of the test in each project it runs in, from the listing; empty for a test read from the text. */
  playwright: Array<{ project: string; id: string }>;
}

/**
 * A node of the test tree. `notInCheckout` is the group of the catalog's tests that no test of the checkout is (a test
 * deleted or renamed here, or one of another branch), each under its spec's path and describe blocks.
 */
export type TestTreeNodeKind = 'folder' | 'spec' | 'describe' | 'test' | 'project' | 'notInCheckout';

export interface TestTreeNode {
  /**
   * Unique in the tree, and the same whichever source gave it: a spec's is its config's folder and its path, a test's
   * its spec's, its describe blocks and its title, joined by `\x1f` (VS Code refuses `\0` in an id). No id holds a
   * URI, which each editor spells its own way.
   */
  id: string;
  label: string;
  kind: TestTreeNodeKind;
  /** Its spec's URI, on a spec, a describe block, a test and a project; null elsewhere. */
  uri: string | null;
  /** 0-based lines, from where its call starts to where it ends: a test's, a project's (its test's), a describe block's. */
  range: { start: number; end: number } | null;
  /** How it is ordered among its siblings: folders before specs, by name; a spec's content as in the file. */
  sortText: string;
  /** Whether a run takes it: false in the `notInCheckout` group. */
  runnable: boolean;
  /** On a test, what the service says of it. */
  test: TreeTest | null;
  /**
   * On a project node (a test that runs in several), the project's name; its label says `(only with --project)` after
   * it for a project that runs only when `--project` names it.
   */
  project: string | null;
  children: TestTreeNode[];
}

/** What the tree says of a config's listing. */
export interface TestListing {
  /** When Playwright last listed the whole config (ms since the epoch); null before it did. */
  at: number | null;
  /** Why the last listing failed, in a sentence; null when it did not. */
  error: string | null;
  /** Whether a listing runs now. */
  running: boolean;
}

export interface TestItemsResult {
  /** One per context holding a test, in the contexts' order. */
  contexts: Array<{
    /** The Playwright config's folder, as `RunTestsArgs.root` names it. */
    root: string;
    /** The config as `piwi/status` names it (`StatusResult.contexts[].label`). */
    label: string;
    /** Its listing; null before one was asked for. */
    listing: TestListing | null;
    /** Its folders and specs, and the `notInCheckout` group last. */
    nodes: TestTreeNode[];
  }>;
}

export const TEST_ITEMS_REQUEST = 'piwi/testItems';

/** The whole tree (`piwi/testItems` with no specs named), pushed when a listing changes it. */
export const TEST_ITEMS_CHANGED_NOTIFICATION = 'piwi/testItemsChanged';

/** The id of a config's node, which a client adds above the service's nodes: this, then the config's folder. */
export const CONFIG_NODE = 'config\x1f';

/**
 * `piwi/testRuns`: the runs of the nodes of the test tree a client picked (`TestTreeNode.id`, or a config's node,
 * `CONFIG_NODE`), without the nodes `exclude` names under them: each node by the narrowest filter Playwright takes for
 * it (a config whole, a folder or a spec by its path, a describe block or a test by `file:line`, a project with
 * `--project`, a test that shares its line with others by its title too), one run per config and set of projects, so
 * that a run needs no instance. A test whose projects all run only when `--project` names them (`default: false`, and
 * no other project a run runs depends on one) runs with `--project`, apart from the tests under the same node that run
 * without it. A node that is not `runnable` runs nothing.
 */
export interface TestRunsParams {
  nodes: string[];
  exclude?: string[];
  /** Runs each test this many times, as `RunTestsArgs.repeat`. */
  repeat?: number;
  /** Debug with Piwi: headed, holding the failures, at the editor's breakpoints. */
  debug?: boolean;
}

export const TEST_RUNS_REQUEST = 'piwi/testRuns';

/** `piwi/coverage`: the lines of an application file the project's tests ran, placed on the file as it stands. */
export interface CoverageParams {
  uri: string;
}

/** Lines `start` to `end`, 0-based and inclusive. */
export interface LineSpan {
  start: number;
  end: number;
}

/** Lines the tests ran, and how many tests ran each. */
export interface ExecutedSpan extends LineSpan {
  tests: number;
}

/**
 * Where the marks come from: `exact`, the coverage was recorded on the file as it stands (its git blob id); `mapped`,
 * on another version, the file as saved or one the repository holds, whose lines are placed on the file through the
 * diff between the two; `other-version`, only on versions the repository does not hold, so no line is marked; `none`,
 * no coverage names lines of this file (a test file, coverage turned off, file-level coverage only, or an instance
 * without coverage).
 */
export type CoverageState = 'exact' | 'mapped' | 'other-version' | 'none';

export interface CoverageResult {
  uri: string;
  state: CoverageState;
  /** The lines the tests ran; consecutive lines run by as many tests are one span. */
  executed: ExecutedSpan[];
  /** The executable lines no test ran; empty unless a run recorded the executable lines of the version shown. */
  notRun: LineSpan[];
  /** The lines changed since the version the coverage was recorded on, with `mapped`: what runs them is not known. */
  changed: LineSpan[];
  /** The tests whose coverage the marks show: those that recorded the version shown, or with `other-version`, any. */
  tests: number;
  /** The lines marked as run. */
  executedLines: number;
  /** The executable lines of the version shown, as placed on the file; null when no run recorded them. */
  executableLines: number | null;
  /** The git blob id of the version the marks come from; null with `other-version` and `none`. */
  blob: string | null;
  /**
   * The marks in a few words, for a tooltip: `41 of 63 lines run by 6 tests · 3 lines changed since the coverage run`,
   * `6 tests ran another version of this file`, or with `uncovered`, `12 lines changed since main, and no test reaches
   * this file`; null with `none` otherwise.
   */
  label: string | null;
  /**
   * Uncovered changes, with `none`: the lines changed since the project's default branch (since the merge base of
   * `HEAD` with it, as a pull request into it counts them) of a file Piwi can observe (a page or a server route by the
   * file-routing convention, or executable lines a run's coverage recorded) and no test reaches, which the pull
   * request's change coverage will list; blank lines left out. Absent when there are none.
   */
  uncovered?: LineSpan[];
}

export const COVERAGE_REQUEST = 'piwi/coverage';

/**
 * `piwi/testCard`: a test's card, laid out as the dashboard's test row: its latest results as a strip, each to its run,
 * how they went, its last failure, its owner, tags and quarantine; null for a test the instance does not know.
 */
export interface TestCardParams {
  uri: string;
  testCaseId: number;
}

/** One of a test's latest results: its outcome, the run's page, when the run started and how long the test took. */
export interface TestCardResult {
  status: 'passed' | 'failed' | 'flaky' | 'skipped';
  runId: number;
  url: string;
  at: string | null;
  durationMs: number | null;
  /** The result in words, as its mark's tooltip says it: `run #3 · failed · 1.2 s`. */
  label: string;
}

/** The latest failure of a test's history: its run, when, and why in one line. */
export interface TestCardFailure {
  runId: number;
  /** The run's page. */
  url: string;
  /** `Last failed in run #3, 2 d ago`. */
  where: string;
  /** Why it failed, in one line: its error's headline (`Expected true, got false — toBe`); null without an error. */
  why: string | null;
}

export interface TestCard {
  testCaseId: number;
  /** Its `describe` blocks and its own title, joined by ` › `. */
  title: string;
  /** Its page in the dashboard. */
  url: string;
  /** Its latest results, newest first, the most `TEST_CARD_RESULTS`. */
  results: TestCardResult[];
  /** How those results went: `Passed 1 of the last 3 runs · 1 flaky · median 1.2 s`, `No result yet`. */
  summary: string;
  /** Its latest failure; null when no run of its history failed. */
  failure: TestCardFailure | null;
  /** Its owner, its tags and its quarantine, each in words (`owner alice`, `@smoke @slow`, `quarantined 3 d · …`). */
  about: string[];
  /**
   * The card in words, newest result on the right as the dashboard's strip, as Markdown for VS Code's hover, with the
   * inline HTML it renders with `supportHtml`: a `span` of a background color for each result, and why it failed in
   * the theme's error color.
   */
  markdown: string;
}

export const TEST_CARD_REQUEST = 'piwi/testCard';

/** The most results a test's card shows. */
export const TEST_CARD_RESULTS = 20;

/**
 * `piwi/coverageFiles`: the application files under a Playwright config's folder (`root`) that the project's recorded
 * coverage names lines of, each with its marks as `piwi/coverage` places them (`exact` or `mapped`); with `testIds`,
 * those the tests of these catalog ids reach alone. The code index and the coverage are read again first, so a client
 * asks it once a run's results were read. At most `MAX_COVERAGE_FILES` files are read (`truncated` past them).
 */
export interface CoverageFilesParams {
  root: string;
  testIds?: number[];
}

export interface CoverageFilesResult {
  files: CoverageResult[];
  truncated: boolean;
}

export const COVERAGE_FILES_REQUEST = 'piwi/coverageFiles';

/** The most files `piwi/coverageFiles` reads. */
export const MAX_COVERAGE_FILES = 200;

/**
 * `piwi/coverageTests`: the tests the coverage says ran a line (0-based) of an application file, as the arguments of a
 * run of them (`RunTestsArgs`), and how many; `args` null when none did.
 */
export interface CoverageTestsParams {
  uri: string;
  line: number;
}

export interface CoverageTestsResult {
  args: RunTestsArgs | null;
  count: number;
}

export const COVERAGE_TESTS_REQUEST = 'piwi/coverageTests';

/**
 * `piwi/coverageChanged` (notification, server to client): the marks of a file the client asked `piwi/coverage` about
 * changed: an edit moved them, the coverage was read again (a refresh, a run that ended), or it arrived after the
 * request was answered. Carries `CoverageResult`, which replaces what the client holds for its `uri`.
 */
export const COVERAGE_NOTIFICATION = 'piwi/coverageChanged';

/** A line breakpoint of the editor: the file and its 0-based line. */
export interface EditorBreakpoint {
  uri: string;
  line: number;
}

/**
 * How a run starts, as the person chose it for every test run the editor starts (kept, so a rerun starts the same
 * way): headed (`headed`), and with **Hold failures** on or off from its start (`holdFailures`). Left out, the service
 * decides: Hold failures on for a run with the editor's breakpoints or a `page.pause()`, off otherwise; headless but
 * for a `page.pause()`, a breakpoint never running a test headed.
 */
export interface RunStartOptions {
  headed?: boolean;
  holdFailures?: boolean;
}

/** `piwi/runArgs`: the command line that runs tests, as `piwi run` builds it. */
export interface RunTestsArgs extends RunStartOptions {
  /** Any file of the workspace the tests belong to, to pick the Playwright config when `root` does not name it. */
  uri: string;
  /** The folder of the Playwright config to run them with, as `WorkspaceFailure.root` names it. */
  root?: string;
  testIds: number[];
  /**
   * A Debug with Piwi run, which pauses at the editor's breakpoints while `piwi.breakpoints` is `debug` (its default),
   * where a plain Run pauses at none; a failure's debug run (`debug`) is one too. The clients pass `breakpoints` by it.
   */
  debugging?: boolean;
  /**
   * The editor's enabled line breakpoints. Those in files under the Playwright config's folder pause the run before a
   * call on their line that Playwright's debugger stops at (a navigation, an action, a read, an assertion)
   * (`PIWI_PAUSE_AT` in `RunCommand.env`). A breakpoint runs a test headed only when the project's reporter stops at
   * none headless or the run has no run channel: the run shows Piwi's pause bar only when it is headed
   * (`RunStartOptions.headed`), and a headless stop shows in the editor.
   */
  breakpoints?: EditorBreakpoint[];
  /**
   * The coverage the run records, so it refreshes the marks of the file whose coverage lens started it: `server`, the
   * backend's by line (`PIWI_COVERAGE_SERVER=lines` in `RunCommand.env`); `browser`, the browser's by function
   * (`PIWI_COVERAGE_BROWSER=functions`). The reporter reads them when the Playwright config leaves `coverage` unset.
   * Set by those lenses; absent otherwise.
   */
  coverage?: 'server' | 'browser';
  /**
   * Tests by where their `test(…)` call starts (`TestAtResult.location`, relative to the folder of the Playwright
   * config `uri` or `root` names), a describe block by the line it starts on, a whole spec by its path alone
   * (`TestAtResult.spec.location`), or a folder of specs by its path and a slash (`tests/cart/`), run in place of
   * `testIds`: a test the instance does not know yet, such as one just recorded, runs too, and the command needs no
   * instance. The spec runs as saved.
   */
  locations?: string[];
  /** Every test of the config, in place of `locations` and `testIds`. */
  all?: boolean;
  /**
   * Runs the tests in these Playwright projects alone (`--project`, `--project=` for an unnamed one); in every project
   * when absent.
   */
  projects?: string[];
  /**
   * Runs only the tests whose title path matches `grep` (`--grep`), and none that `grepInvert` matches
   * (`--grep-invert`): one test of a line that holds several, as a loop builds them.
   */
  grep?: string;
  grepInvert?: string;
  /**
   * Runs each test this many times (1 to 100) without retries (`--repeat-each=3 --retries=0`), headless unless
   * `headed`: the breakpoints are not passed, and it holds no failure. Once it ended, `RunEnded.repeat` says how many of those runs passed, or, when its run
   * did not reach an instance, a `piwi/notice` from its exit code.
   */
  repeat?: number;
  /**
   * Debug one test from a failure (**Debug in my editor**, the dashboard's open link with `debug=1`): the test of the
   * spec at `uri` that `DebugRun.title` names, in place of `testIds` and `locations`, headed, with one worker, stopping
   * once at `DebugRun.stop`. Refused, with a `piwi/notice` saying why, when the spec holds no such test.
   */
  debug?: DebugRun;
}

/** What a run that debugs one test from a failure stops at, runs and shows there (`RunTestsArgs.debug`). */
export interface DebugRun {
  /**
   * The failing line, in the spec or a page object under the Playwright config's folder: the run stops there once. It
   * is a breakpoint of this run alone, kept through `piwi/setRunBreakpoints` until a worker stops there, and never one
   * of the editor's.
   */
  stop: EditorBreakpoint;
  /** The test's title after its describe blocks' (`cart › adds a mug`), as the dashboard joins them; or its own alone. */
  title: string;
  /** The Playwright project it failed in, run alone (`--project`); absent or null runs every project of the config. */
  project?: string | null;
  /**
   * The failed execution on the instance: at the stop, its locator healing's recommended locator is counted on the
   * stopped page, outlined there and said (a `piwi/notice`, and the stopped line's `piwi/locatorAtCaret`).
   */
  execution?: number | null;
  /**
   * The name the dashboard gave the run (`ed-` then 16 to 32 hexadecimal digits), which its page follows the run by on
   * the instance: the run takes it unless a run of this window holds it; absent or null, the service names it.
   */
  ref?: string | null;
}

export interface RunCommand {
  /** The directory to run it in: the Playwright config's. */
  cwd: string;
  /** The whole command, ready for a terminal. */
  command: string;
  /** The arguments after `playwright test`. */
  args: string[];
  /** Environment variables to set on the command's process. */
  env?: Record<string, string>;
  /**
   * The ref the run carries (`PIWI_ORIGIN_REF` in `env`), by which the service finds and follows it: the client
   * names it in `piwi/commandEnded` once the command ends.
   */
  ref?: string;
  /**
   * A sentence for the client to show once as a warning while the command runs anyway: breakpoints were passed to a
   * project whose `@piwitests/reporter` does not pause at them. Absent otherwise.
   */
  notice?: string;
  /**
   * The run pauses in the browser at a `page.pause()` of a spec it runs, where Piwi's pause bar offers **Pick a
   * locator**: the client names its Send to editor pairing (`PIWI_EDITOR_SEND`), as for a run with breakpoints
   * (`PIWI_PAUSE_AT`). Absent otherwise.
   */
  pauses?: boolean;
  /**
   * Who started the run when a person did not: `Started by Claude Code`, for an agent's run (`piwi/startRun`), which
   * the client says as the run starts (VS Code in its task's name too). Absent for a person's run.
   */
  label?: string;
  /**
   * What the run is called (`checkout.spec.ts:12`, `checkout.spec.ts and 2 more`, a title, `every test`), the same in
   * its terminal or Run tab and wherever a client names it (`RunSession.name`); absent from a run the service did not
   * register on the run channel.
   */
  name?: string;
  /**
   * The run is for a protected environment, which the person confirmed for this run alone: the client offers no way
   * to start it again (a Rerun, a run configuration it keeps), so each run against it is asked through the service.
   * Absent otherwise.
   */
  protected?: boolean;
}

export const RUN_ARGS_REQUEST = 'piwi/runArgs';

/**
 * `piwi/startRun` (request, server to client, for a client that sent `InitializationOptions.startsRuns`): run the
 * command the service built for an agent's `run_start` where the developer sees it, as the client runs a person's,
 * labeled `command.label`; the answer says whether it started.
 */
export interface StartRunParams {
  command: RunCommand & { ref: string; label: string };
}

export interface StartRunResult {
  ok: boolean;
  message: string;
}

export const START_RUN_REQUEST = 'piwi/startRun';

/** `piwi.runCommand`'s argument: a command line to run in a terminal. */
export interface RunCommandArgs {
  cwd: string;
  command: string;
  /** Environment variables to set on the command's process. */
  env?: Record<string, string>;
  /**
   * The command runs Playwright for nobody watching (a fix plan's verification, a Flake Lab command): the client asks
   * `piwi/followCommand` for it, and runs the `RunCommand` it answers as it runs a test run, telling its end
   * (`piwi/commandEnded`), so its runs are listed, paused and stopped as the editor's. As a plain terminal command when
   * the answer is null. Absent otherwise.
   */
  follow?: boolean;
}

/**
 * Asks the service to follow a command it gave with `RunCommandArgs.follow`: it answers the command with a ref of its
 * own and the run channel in its environment (`args` its Playwright arguments, none for a command that runs no
 * `playwright test` itself), its runs held to no failure, since nobody attends them. Null for a command of no
 * Playwright config's folder, or while the run channel does not listen.
 */
export const FOLLOW_COMMAND_REQUEST = 'piwi/followCommand';

export type ConnectionSource = 'environment' | 'dotenv' | 'desktop' | 'editor';

/**
 * What a failures view shows: failures, none in a run read (`clear`), an instance that does not answer (`unreachable`),
 * a desktop app that did not prove it holds the token (`desktop-unproven`), an instance that refused the key or asked
 * for one (`refused`), no project chosen or found (`no-project`), an instance still being read (`loading`), no run to
 * read yet (`norun`), or no connection (`disconnected`).
 */
export type FailuresViewState =
  | 'failures'
  | 'clear'
  | 'norun'
  | 'unreachable'
  | 'desktop-unproven'
  | 'refused'
  | 'no-project'
  | 'loading'
  | 'disconnected';

/** A failures view's state, the sentence it shows for it (null beside failures), and the actions it links. */
export interface FailuresView {
  state: FailuresViewState;
  message: string | null;
  /** The actions the state's text links, in order, each by its label and its command or action id in each editor. */
  links: FailuresViewLink[];
}

/** An action a failures view's state links: its label, and the command or action that runs it in each editor. */
export interface FailuresViewLink {
  label: string;
  vscode: string;
  jetbrains: string;
}

/**
 * What keeps a context from the instance's data: no instance named (`not-configured`), no project chosen or found
 * (`no-project`), a key missing or refused (`refused`), a desktop app that answered without proving it holds its token,
 * which the service then does not send (`desktop-unproven`: an app older than the proof, or another program on its
 * port), or an instance that did not answer, or answered with an error (`unreachable`).
 */
export type ProblemKind = 'not-configured' | 'no-project' | 'refused' | 'desktop-unproven' | 'unreachable';

/** `piwi/status`: what the service is connected to, per workspace context. */
export interface StatusResult {
  contexts: Array<{
    /** The Playwright config's directory. */
    root: string;
    /**
     * That directory as the editor names it: relative to the workspace folder holding it, after the folder's name when
     * the workspace has several; the folder's name for a config at its root.
     */
    label?: string;
    connected: boolean;
    serverUrl: string | null;
    /**
     * Where `serverUrl` came from: the environment, the workspace `.env`, the
     * editor's own settings, or the desktop app.
     */
    source: ConnectionSource | null;
    projectId: number | null;
    projectName: string | null;
    /**
     * The environment the runs Piwi starts for this config's tests are for (`piwi/setEnvironment`), as the clients'
     * environment item shows it; null while the project lists no environment and none is chosen, where the clients
     * show no item.
     */
    environment?: StatusEnvironment | null;
    branch: string | null;
    locators: number;
    reachedFiles: number;
    /** Why it is not connected, in one sentence. */
    problem: string | null;
    /** What `problem` is about; null with no problem. */
    problemKind?: ProblemKind | null;
    /**
     * The instance the environment, the workspace `.env` or the editor's
     * settings name, in use or not: Connect offers it beside the desktop app.
     * Null when none does.
     */
    instance?: { serverUrl: string; source: ConnectionSource } | null;
  }>;
  /** The address of the desktop app running on this machine; null when it does not run. */
  desktopUrl?: string | null;
}

/** A context's environment as the clients' environment item shows it (`StatusResult.contexts[].environment`). */
export interface StatusEnvironment {
  /** The environment chosen; null for none, where the Playwright config decides. */
  id: number | null;
  /** What the item says: the environment's name, `No environment` for none. */
  text: string;
  /** What hovering the item says: the project, the environment's key and what choosing another does. */
  tooltip: string;
  /** A protected environment: every run against it is confirmed, and keeps to the tests carrying its required tags. */
  protected: boolean;
}

export const STATUS_REQUEST = 'piwi/status';

/**
 * `piwi/statusChanged` (notification, server to client): what `piwi/status`
 * answers changed, such as a connection, a project, or the desktop app starting
 * or quitting; carries `StatusResult`.
 */
export const STATUS_NOTIFICATION = 'piwi/statusChanged';

/**
 * `piwi/desktop`: the desktop app running on this machine, for Connect to offer
 * it: its address, the projects its token opens, and the one linked there to
 * the folder of the first Playwright config. `url` is null when it does not run.
 */
export interface DesktopResult {
  url: string | null;
  projects: Array<{ id: number; name: string }>;
  linked: { id: number; name: string } | null;
}

export const DESKTOP_REQUEST = 'piwi/desktop';

/** `piwi/refresh`: fetch every index again now. */
export const REFRESH_REQUEST = 'piwi/refresh';

/**
 * `piwi/refreshRun`: read each context's latest run, its failures and the run in progress again now, not the indexes
 * `piwi/refresh` fetches; answers `RunStatusResult`.
 */
export const REFRESH_RUN_REQUEST = 'piwi/refreshRun';

/**
 * `piwi/setCredentials` (notification): the connection the editor's own
 * settings hold, the API key from its secret store. `serverUrl` comes after
 * the environment and the workspace `.env`, and before the desktop app; with
 * `desktop`, the desktop app comes first while it runs.
 */
export interface EditorCredentials {
  serverUrl?: string | null;
  apiKey?: string | null;
  project?: string | null;
  /**
   * Read the desktop app while it runs, before every other source: the choice
   * made with Connect, kept on this machine only. The other sources count again
   * when the app quits.
   */
  desktop?: boolean | null;
  /** The desktop app's project with `desktop`; without one, the project linked there to the folder. */
  desktopProject?: string | null;
  /**
   * The baseline chosen for each context, by its root (`piwi/setBaseline`), kept on this machine by the client and
   * sent again with every `piwi/setCredentials` and in the initialization options, so a restarted service has it. When
   * present, it replaces every choice the service holds: a context it does not name reads the ladder. Absent, the
   * choices stay.
   */
  baselines?: Record<string, BaselineChoice> | null;
  /**
   * The environment chosen for each context, by its root, as `piwi/setEnvironment` answered it. Kept on this machine by
   * the client and sent again with every `piwi/setCredentials` and in the initialization options, so a restarted
   * service has it. When present, it replaces every choice the service holds: a context it does not name runs with
   * none. Absent, the choices stay.
   */
  environments?: Record<string, KeptEnvironment> | null;
  /**
   * The severity of a `ci-failure` diagnostic: a failure of a run on the checked-out branch gets it, one of a run on
   * another branch is a warning at most, one whose line changed since its run an information; `off` publishes none,
   * while `piwi/failures` and `piwi/fileSummary` still give the failures. `error` when absent.
   */
  failureSeverity?: FailureSeverity | null;
  /** Which failures turn the status item to its alarm (`RunStatus.alarm`): `new` when absent, `any` or `never`. */
  statusBarAlert?: StatusBarAlert | null;
  /**
   * The lines `piwi/fileSummary` gives above the code, which the clients show as lenses: `all` when absent; `problems`,
   * a failure's and an uncovered change's alone (`SummaryLine.problem`); `off`, none. A test's line, its gutter mark
   * (`SummaryLine.status`), stays.
   */
  codeLens?: CodeLensChoice | null;
  /** The brittle locators' diagnostics (`brittle`, `watch`): published unless false. */
  locatorWarnings?: boolean | null;
  /**
   * How the editor's agent signs in to Piwi's MCP server (`piwi/mcp`): `key`, with the connection's key; `sign-in`,
   * through the instance's own OAuth, for a token of the agent's own that the person consents to in the browser and
   * can revoke. The desktop app's connection keeps its token either way. `key` when absent.
   */
  mcpAuthorization?: McpAuthorization | null;
  /**
   * The running lines the client marks (`piwi/runningLine`), to a client that marks them
   * (`InitializationOptions.runningLine`): `all`, each lane's of the runs the editor follows; `watched`, the lane's it
   * watches alone; `off`, none. `all` when absent.
   */
  runningLines?: RunningLinesChoice | null;
}

/** The running lines the editor's setting marks (`EditorCredentials.runningLines`). */
export type RunningLinesChoice = 'all' | 'watched' | 'off';

/** The lines above the code the editor's setting shows (`EditorCredentials.codeLens`). */
export type CodeLensChoice = 'all' | 'problems' | 'off';

/** The severity of a failure's diagnostic, as the editor's setting chooses it. */
export type FailureSeverity = 'error' | 'warning' | 'information' | 'off';

/** How the editor's agent signs in to Piwi's MCP server, as the editor's setting chooses it. */
export type McpAuthorization = 'key' | 'sign-in';

export const SET_CREDENTIALS_NOTIFICATION = 'piwi/setCredentials';

/** What a client passes as the `initialize` request's `initializationOptions`. */
export interface InitializationOptions {
  /** The connection the editor's own settings hold, as `piwi/setCredentials` sends it later. */
  credentials?: EditorCredentials;
  /**
   * The client shows where the runs the editor started stop (`piwi/runSessionChanged`) and answers those stops
   * (`piwi/runControl`). Without it, the service resumes a stop that shows no pause bar in the test's page (a
   * headless run) as soon as it hears it, and says so once per run in a `piwi/notice`.
   */
  runControl?: boolean;
  /**
   * The client writes the code made at a stop (`piwi/stopCode`). Without it, Assert, Assert a region and Mock a request
   * are refused, from the client and from Piwi Picker alike.
   */
  stopCode?: boolean;
  /**
   * The client stops a run it started as another tool asks (`piwi/stopRun`). Without it, the hub offers no Stop for a
   * whole run (its `stop` feature).
   */
  stopsRuns?: boolean;
  /**
   * The client runs a command the service built for an agent (`piwi/startRun`). Without it, the agents' tools offer
   * no `run_start`.
   */
  startsRuns?: boolean;
  /**
   * The service's MCP server for agents: turned on as the service starts (`enabled`, as `piwi/agents` turns it on
   * later); the loopback port to listen on, else a free one when it is taken; and the token an agent sends (32 to 256
   * characters of base64url), else a new random one. The client keeps the port and the token, so an agent's
   * configuration copied once still connects after a restart.
   */
  agents?: { enabled?: boolean; port?: number | null; token?: string | null };
  /**
   * Where a run's picks go, as `PIWI_EDITOR_SEND` names it (`<url>#<token>`, on the loopback interface): the service
   * names it in its discovery file, so a run started in a terminal that follows the editor posts **Pick a locator**
   * there. `piwi/setRunPairing` names it later, or again.
   */
  runPairing?: string;
  /**
   * The window's runs are shared live (`piwi/shareRun` with `scope: 'window'`): a service started again while the window
   * is open shares them as the person left them.
   */
  shareWindow?: boolean;
  /**
   * The client marks the line of the call each lane's running test is in (`piwi/runningLine`), as
   * `EditorCredentials.runningLines` chooses. Without it, the service sends none.
   */
  runningLine?: boolean;
  /**
   * The client hosts the Runs window (`piwi/runsWindow`) and opens it as the service asks (`piwi/openRunsWindow`): a
   * test of an attended run that waits for a person (`waitForPerson`) then waits here, and the client opens the window
   * where the person helps it. Without it, such a wait fails at once.
   */
  runsWindow?: boolean;
}

/**
 * `piwi/setRunPairing` (notification, client to server): where a run's picks go (`InitializationOptions.runPairing`),
 * once the client knows it or as it changes; null for none.
 */
export interface SetRunPairingParams {
  address: string | null;
}

export const SET_RUN_PAIRING_NOTIFICATION = 'piwi/setRunPairing';

/**
 * The run the workspace is compared with: `ladder`, the latest complete run of the checked-out branch, a CI run first,
 * else the default branch's, else the newest of any branch; `branch`, that branch's latest complete run; `run`, that
 * run (its id, 1 to 2147483647: `piwi/runId` reads one typed); `local`, a developer's own runs only (a machine, the desktop app, an editor), the newest complete one on the
 * checked-out branch, else those runs alone with no baseline. Each reads the runs laid over it.
 */
export type BaselineChoice =
  | { kind: 'ladder' }
  | { kind: 'branch'; branch: string }
  | { kind: 'run'; runId: number }
  | { kind: 'local' };

/** The baseline in force for a context, and the run it found, in a few words. */
export interface Baseline {
  choice: BaselineChoice;
  /**
   * `CI run #120 on feature/x`, `run #118 on main`, `your local runs only`, `local run #110 on feature/x`, `CI run #41,
   * the newest run of any branch`; ending with `(no run)` when the choice found none: `release (no run)`.
   */
  label: string;
}

/**
 * `piwi/setBaseline` (notification, client to server): the baseline chosen for the context at `root`, which the
 * service reads at once. The client keeps it and sends it again in `EditorCredentials.baselines`.
 */
export interface SetBaselineParams {
  root: string;
  choice: BaselineChoice;
}

export const SET_BASELINE_NOTIFICATION = 'piwi/setBaseline';

/**
 * `piwi/environments`: the environments the runs of the context at `root` can be for, as **Choose environment…**
 * offers them, **None** first (the Playwright config decides). Null for a root that is no context's.
 */
export interface EnvironmentsParams {
  root: string;
}

export interface EnvironmentsResult {
  root: string;
  /** What the picker asks, naming the project: `Run the tests of Acme Mugs for…`. */
  title: string;
  /** **None**, then the project's environments in its order. */
  items: EnvironmentItem[];
}

/** One choice of **Choose environment…**. */
export interface EnvironmentItem {
  /** The environment's id; null for **None**. */
  id: number | null;
  /** Its name, or `None`. */
  label: string;
  /** Its key, the label its runs report (`PIWI_ENVIRONMENT`), or what **None** does. */
  description: string;
  /** Its description, and for a protected one what its runs keep to; null for none. */
  detail: string | null;
  /** The choice in force. */
  picked: boolean;
  protected: boolean;
}

export const ENVIRONMENTS_REQUEST = 'piwi/environments';

/**
 * An environment chosen for a context's runs: its id and name, and the instance (`serverUrl`) and the project whose
 * environment it is. It applies to the context only while the context reads that instance and that project, or one
 * not known yet, where nothing runs until it is: an id names another environment, or none, anywhere else.
 */
export interface KeptEnvironment {
  id: number;
  name: string;
  serverUrl: string;
  projectId: number;
}

/**
 * `piwi/setEnvironment`: choose the environment of the runs of the context at `root`, its id or null for none, which
 * every run the service builds for it reads from then on. An id the project does not list, or a context with no
 * project read, keeps the choice it holds. The answer is the choice the context holds after it (`kept`, null for
 * none), which the client keeps for the root and sends again in `EditorCredentials.environments`; null for a root that
 * is no context's.
 */
export interface SetEnvironmentParams {
  root: string;
  /** The environment's id; null, or left out, for none. */
  environmentId?: number | null;
}

export interface SetEnvironmentResult {
  kept: KeptEnvironment | null;
}

export const SET_ENVIRONMENT_REQUEST = 'piwi/setEnvironment';

/** `piwi/trace`: download an execution's trace and return the command that opens it in Playwright's trace viewer. */
export interface TraceParams {
  /** Any file of the workspace the execution belongs to, to pick the Playwright config. */
  uri: string;
  executionId: number;
}

export interface TraceResult {
  /** The downloaded trace archive. */
  path: string;
  /** The directory to run the command in: the Playwright config's, so its Playwright opens it. */
  cwd: string;
  command: string;
}

export const TRACE_REQUEST = 'piwi/trace';

/** `piwi/screenshot`: download an execution's failure screenshot and return where it is, for the editor to open. */
export type ScreenshotParams = TraceParams;

export interface ScreenshotResult {
  path: string;
}

export const SCREENSHOT_REQUEST = 'piwi/screenshot';

/** `piwi/fileIssue`: File an issue for a failure of `piwi/failures` (`WorkspaceFailure.fileIssue`). */
export type FileIssueParams = TraceParams;

/**
 * `url`: the page of the failure's cluster, where the dashboard files its issue, while no ticket is linked to the
 * cluster or the test; otherwise null, and `message` says why, `issueUrl` being the ticket already filed when there is
 * one.
 */
export interface FileIssueResult {
  url: string | null;
  message: string | null;
  issueUrl: string | null;
}

export const FILE_ISSUE_REQUEST = 'piwi/fileIssue';

/**
 * The latest run on the checked-out branch of one workspace context: its latest complete run, and the later runs of
 * that branch the service lays over it (a test re-run from an editor, a run on a developer's machine).
 */
export interface RunStatus {
  /** The Playwright config's directory. */
  root: string;
  /** The branch whose runs are read; null reads the newest run of any branch. */
  branch: string | null;
  /**
   * The branch checked out in the workspace. When it has no run yet, `branch` is the
   * project's default branch, or null for the newest run of any branch.
   */
  checkedOut?: string | null;
  run: {
    id: number;
    status: string;
    /** `status` in the dashboard's words (`statusWords`): `timed out` for `timedout`. */
    statusText?: string;
    /** ISO 8601. */
    startTime: string;
    totalTests: number;
    passedTests: number;
    failedTests: number;
    flakyTests: number;
    skippedTests: number;
    /** The run's page in the dashboard. */
    url: string;
  } | null;
  /** Failed executions the Problems panel lists for this run, as the runs laid over it leave them. */
  failures: number;
  /** The tests among those failures: a test failing on several Playwright projects counts once. */
  failingTests?: number;
  /**
   * Whether the status item shows its alarm, as the credentials' `statusBarAlert` chooses (`statusAlarm`): with `new`,
   * a test the editor's own run failed and the baseline does not fail on any Playwright project, until a run fixes it;
   * with `any`, any failing test; never with `never`.
   */
  alarm?: boolean;
  /** The tests that failed in `run` and passed since in a run laid over it, on every project they failed on. */
  resolved?: number;
  /** The runs of the branch since `run` that the service lays over it. */
  overlays?: number;
  /**
   * The run in progress the context follows: the editor's own (`own`), wherever it runs, else one on `branch` or the
   * checked-out branch. Null while none runs; it goes back to null in the notification that carries the failures read
   * once it ended.
   */
  live?: LiveRun | null;
  /**
   * `live` while the instance's event stream is connected: the service learns that a run ended within a second, and
   * reads the latest run every five minutes besides; `polling` otherwise, every minute.
   */
  stream?: 'live' | 'polling';
  /** When the latest run was last read (ISO 8601); absent before the first read. */
  updatedAt?: string;
  /**
   * The tests `live` began or ended, as its stream says, until the latest run is read once it ended; absent while it
   * has none.
   */
  liveTests?: LiveTest[];
  /**
   * The tests of this config's runs the editor follows (`piwi/runSessionChanged`), as their workers tell them, which
   * their lines show: each one running or standing at a stop, then each one's result in a run that names no page on an
   * instance, until another run of the config begins; absent while none.
   */
  runTests?: RunLineTest[];
  /**
   * The version of `@piwitests/reporter` the project installs, read from `node_modules` at each refresh; null when
   * none is found.
   */
  reporterVersion?: string | null;
  /** The baseline chosen for this context and what it found. */
  baseline?: Baseline;
  /**
   * The branches a baseline can be chosen from: the default branch, then the branches with runs the project's locator
   * index knows.
   */
  branches?: string[];
}

/**
 * A test of a run the editor follows, as its line shows it: `running`, `paused` while it stands at a stop, `failed`
 * while its failure is held too, then its result.
 */
export type RunLineStatus = 'running' | 'paused' | 'failed' | 'passed' | 'skipped';

/**
 * A test of a run the editor follows: its spec, its titles (`RunTest.title`), its state and the words its line says of
 * it (`paused, line 14,`), which change with the stop it stands at though the state stays.
 */
export interface RunLineTest {
  uri: string;
  title: string[];
  status: RunLineStatus;
  words: string;
}

/** A test of the run in progress: `running` once it began, then its result. */
export type LiveTestStatus = 'running' | 'passed' | 'failed' | 'flaky' | 'skipped';

export interface LiveTest {
  testCaseId: number;
  status: LiveTestStatus;
  /**
   * While it runs, what the instance said of an attempt that runs much longer than it passes (`Stuck? running over 4
   * min, usually 40 s`); absent while that attempt stands stopped.
   */
  stuck?: string;
}

/** A run in progress, as its events count it. */
export interface LiveRun {
  runId: number;
  /** `running`, `initializing` or `finalizing`. */
  status: string;
  /** The tests that ended (passed, failed, flaky, skipped or not run) out of `total`. */
  done: number;
  total: number;
  failed: number;
  /** ISO 8601. */
  startedAt: string;
  /** Whether the editor started it: a command of `piwi/runArgs` or `piwi/runSelection`. */
  own: boolean;
  /** The ref of the command that started it (`RunCommand.ref`), on an own run the service keeps the command of. */
  ref?: string;
  /** Its page on the instance (`/test-runs/:id`), which the status bar opens while it runs. */
  url?: string;
  /** A CI run's (its origin, else the CI it names): the clients say so, never as the person's own tests running. */
  ci?: boolean;
  /** The branch it runs on, as it reported it; absent for a run that names none. */
  branch?: string;
  /**
   * Where a run the editor did not start comes from, by its origin, for the tooltips: `from the desktop app`, `on a
   * developer's machine`, `a Flake Lab run`. Absent for the editor's own run, a CI run, an imported one, and a run that
   * names no origin.
   */
  from?: string;
  /**
   * Who started an own run when a person did not (`Started by Claude Code`, as `RunSession.label` says): the clients
   * say it where they would say the run is the person's. Absent for a person's run.
   */
  label?: string;
  /** How many of its tests run much longer than they pass (`LiveTest.stuck`); absent for none. */
  stuck?: number;
}

/** Which failures turn the status item to its alarm: `new`, `any` or `never`. */
export type StatusBarAlert = 'new' | 'any' | 'never';

/** `piwi/runStatus`: the latest run of each context, for the status bar. */
export interface RunStatusResult {
  contexts: RunStatus[];
  /**
   * For each config no instance reads, which `contexts` leaves out, the tests of the runs the editor follows that its
   * lines show (as `RunStatus.runTests`); absent while none has any.
   */
  runTests?: Array<{ root: string; tests: RunLineTest[] }>;
}

export const RUN_STATUS_REQUEST = 'piwi/runStatus';

/** `piwi/runStatusChanged` (notification, server to client): a context's latest run changed; carries `RunStatusResult`. */
export const RUN_STATUS_NOTIFICATION = 'piwi/runStatusChanged';

/**
 * `piwi/ciSessionChanged` (notification, server to client): a CI run of the branch a context reads, or of the
 * checked-out branch, while it runs, as the instance tells it: read-only, so no control, share or hold reaches it, and
 * its tests never stop, but for a test its project holds at its failure for its controllers (`CiTest.held`), which
 * **Let it go** ends (`piwi/ciLetGo`). Sent when the service starts to follow it, when its progress, its tests or the calls they are
 * at change (a burst at most every 500 ms), and last with `ended`. A client keeps the latest of each `root` and
 * `runId` until one says `ended`.
 */
export interface CiSession {
  /** The run's number on the instance (`#78`). */
  runId: number;
  /** The folder of the Playwright config whose project and branch it runs, as `piwi/status` names it. */
  root: string;
  /** Its page on the instance, which **Open** opens. */
  url: string;
  /** `CI run #78`: how the clients name it. */
  name: string;
  /** The branch it runs on; null for a run that names none. */
  branch: string | null;
  /** ISO 8601. */
  startedAt: string;
  /** How far it is, from the instance's tally. */
  progress: CiProgress;
  /** `12 of 40 tests · 1 failed`: its progress in words. */
  summary: string;
  /**
   * Its tests: those running now, by shard and worker, then the latest that ended, newest first; at most
   * `MAX_CI_TESTS` of them, a failure kept before a pass. The progress counts every test.
   */
  tests: CiTest[];
  /**
   * The project's live view is on and the run holds a key: a running test's lane can be watched in the editor
   * (`piwi/ciWatch`) or on the dashboard, from its `watch` address. False until the run's stream says so.
   */
  watchable: boolean;
  /**
   * The run ended, or the service follows it no more (the context reads another branch, project or instance, or a
   * newer CI run of the branch took its place). Its last notification.
   */
  ended: boolean;
}

/** The most tests a `CiSession` lists. */
export const MAX_CI_TESTS = 60;

/**
 * How far a CI run is: how many tests it holds (`total`), how many ended (`done`, retries counted as the instance counts
 * them, never past `total`), and of them `failed`, `flaky` and `skipped`; `running`, `finalizing`, or how it ended.
 */
export interface CiProgress {
  total: number;
  done: number;
  failed: number;
  flaky: number;
  skipped: number;
  status: string;
}

/** A test of a CI run: running now, or its result. */
export interface CiTest {
  /** Its `test.describe` blocks' titles, then its own. */
  title: string[];
  /** Its spec in the workspace and the 0-based line of its `test(…)` call; null when the workspace holds no such spec. */
  uri: string | null;
  line: number | null;
  /** Its Playwright project's name; empty when the run names none. */
  project: string;
  status: LiveTestStatus;
  /** 0 on its first attempt, 1 on its first retry. */
  retry: number;
  /** Its worker's lane, from 1 in each shard (`worker 2`), and its shard, from 1; null when the run names none. */
  lane: number | null;
  shard: number | null;
  /**
   * While it runs: the call it is at, as the CI run's reporter streams its steps while someone follows the run, in a
   * file of the workspace. A CI position, never a stop: nothing waits there. Null when the run sent no step yet or
   * named a file the workspace does not hold.
   */
  at: CiPosition | null;
  /**
   * While it runs and the run is `watchable`: the dashboard's view of its lane (the run's page with `?watch=`), where
   * it can be watched, as it can in the editor by its `lane` and `shard` (`piwi/ciWatch`); null otherwise.
   */
  watch: string | null;
  /** While it runs and waits at its failure, held for the people who may control its project's runs; absent otherwise. */
  held?: CiHeld;
  /** While it runs and stands paused for the people who may control its project's runs; absent otherwise. */
  paused?: CiPaused;
  /**
   * A Pause of its lane that waits for its next call (`Pause asked by Ana`), or why its worker dropped the last one; in
   * the run page's words, absent for neither.
   */
  pauseAsk?: string;
  /**
   * The controls the client offers on its lane (`piwi/ciControl`), as the run page offers them (`ciControlsOffered`):
   * **Pause** while it runs, **Resume** while a Pause waits or it is paused, **End the test** while it is paused; only
   * while the client's watch shows its lane as a controller's, absent otherwise. `id` names the lane's state they
   * follow (its worker, its test and the instance's count of its pause state's changes): a client asks one control in
   * each state, again after a refusal or once the lane shows anything new after the instance took the ask.
   */
  controls?: { id: string; offered: CiControl[] };
}

/**
 * A running CI test paused for the people who may control its project's runs (the project's setting, by one of them
 * watching its lane), in the run page's words: where it stands (`state`, `Paused`), by whom and until when
 * (`pausedBy`, `Paused by Ana · until 12:05`, null when its worker names no end), the call it stopped before, its place
 * as the run names it (`place`) and in the workspace (`at`, the file and its 0-based line, which the clients open from
 * the place; null when the workspace holds no such file), and that the CI job's own timeout still runs (`note`).
 */
export interface CiPaused {
  state: string;
  pausedBy: string | null;
  call: string;
  place: string | null;
  at: { uri: string; line: number } | null;
  note: string;
}

/** A control of a CI lane, in the run page's words: its command, the button's label and its tooltip. */
export interface CiControl {
  command: CiControlCommand;
  label: string;
  title: string;
}

export type CiControlCommand = 'pause' | 'resume' | 'end';

/**
 * A running test of a CI run held at its failure for the people who may control its project's runs (the project's
 * setting, while one of them watches its lane), in the run page's words: which hold it is (`id`, another for each hold
 * of each worker), where it stands (`state`, `Failed, held at its line`), for whom and until when (`heldFor`,
 * `Held for Ana · until 12:05`, null when its worker names no end), the error (the failing call as its worker titled
 * it), its place as the run names it (`place`, `tests/pay.spec.ts:12`, null for none) and in the workspace (`at`, the
 * file and its 0-based line, which the clients open from the place; null when the workspace holds no such file), and
 * that the CI job's own timeout still runs (`note`). `letGo` says the client offers **Let it go**, in these words
 * (`letGoLabel`, `letGoTitle` its tooltip): the client's watch (`piwi/ciWatch`) shows the lane, and the instance said it
 * counts as a controller's. A client asks it once per hold (`id`), again only after a refusal.
 */
export interface CiHeld {
  id: string;
  state: string;
  heldFor: string | null;
  error: string;
  place: string | null;
  at: { uri: string; line: number } | null;
  note: string;
  letGo: boolean;
  letGoLabel: string;
  letGoTitle: string;
}

/** Where a running test of a CI run is: the call it runs, in a file of the workspace. */
export interface CiPosition {
  /** The call as the run's reporter titled it: `Click getByRole('button', { name: 'Pay' })`. */
  title: string;
  /** The file of its line, as the workspace names it, and its 0-based line and character (null when unknown). */
  uri: string;
  line: number;
  character: number | null;
  /** `CI run #78 · worker 2: Click getByRole('button', { name: 'Pay' })`: the words the clients show at the line. */
  text: string;
}

export const CI_SESSION_NOTIFICATION = 'piwi/ciSessionChanged';

/**
 * `piwi/ciWatch`: the client watches the lane of a running test of a CI session (`lane` and `shard` as its `CiTest`
 * names them), read-only, through the team instance's watch of the run, opened with the editor's key: the page of the
 * test the lane's worker runs, through its next tests and the worker Playwright starts in its place, until the client
 * stops (`on: false`), its session ends, or the instance ends the watch. One watch per client: another replaces it.
 * Answered once the instance opened the watch, or with why not (`ok: false`): a run the service does not follow, one
 * that is not `watchable`, or the instance's refusal. Nothing sent here reaches the run: no control, input or pick. The
 * instance counts the watch as a full view of the lane, a controller's when the key's person may control the
 * project's runs: a test that fails in it then waits for them, when the project holds failing CI tests.
 */
export interface CiWatchParams {
  /** The session's `root`; absent, the first session of the run. */
  root?: string;
  runId: number;
  shard: number | null;
  lane: number;
  on: boolean;
  /**
   * The layers the client shows beside the images (`calls`, `events`, `text`, `filmstrip`), none when left out: the
   * instance's watch takes them (`piwi/ciLayer`), and a watch of the same lane asked again with others changes them.
   */
  layers?: LaneLayer[];
  /** `true` asks the lane's worker for its page's text now, for a watch that takes `text`. */
  text?: boolean;
}

/**
 * `piwi/ciFrame` (notification, server to client): a transient JPEG of the CI lane the client watches, as its worker
 * masked it, with the title of its test and the call it was taken at; or why no image shows now (`refused`), the watch
 * going on; or why the watch ended (`ended`), its last word, unless the client ended it. Never stored.
 */
export type CiFrame = { root: string; runId: number; shard: number | null; lane: number } & (
  | { data: string; test: string | null; call: string | null }
  | { refused: string }
  | { ended: string }
);

/**
 * `piwi/ciLayer` (notification, server to client): a layer of the CI lane the client watches, one it asked for alone
 * (`CiWatchParams.layers`), of the worker `worker` (its index, as the instance names it: a retry runs in another) and
 * the test `test` (its title as the instance names it), as the instance relays it and `@piwitests/core/live-layers`
 * reads it: the call its test is in (`calls`), something its page or its requests said (`events`), the page's text or
 * why none goes (`text`), an image of the test's filmstrip, its JPEG in base64 (`filmstrip`). Never stored, none after
 * the watch ends.
 */
export type CiLayer = {
  root: string;
  runId: number;
  shard: number | null;
  lane: number;
  worker: number;
  test: string | null;
} & LaneLayerData;

/**
 * `piwi/ciLetGo`: **Let it go** on the CI lane the client watches (`lane` and `shard` as its `CiTest` names them), whose
 * test is held at its failure (`CiTest.held`): the service asks the instance on its watch of the lane, which must count
 * as a controller's, and the test then tears down as it would have, its result unchanged. Answered with the instance's
 * sentence, or why not (`ok: false`): no watch of the lane, a watch of someone who may not control the run, no hold,
 * or the instance's refusal in its own words.
 */
export interface CiLetGoParams {
  /** The session's `root`; absent, the first session of the run. */
  root?: string;
  runId: number;
  shard: number | null;
  lane: number;
}

export const CI_LET_GO_REQUEST = 'piwi/ciLetGo';

/**
 * `piwi/ciControl`: **Pause**, **Resume** or **End the test** (`command`) on the CI lane the client watches (`lane` and
 * `shard` as its `CiTest` names them), as its `CiTest.controls` offers them: the service asks the instance on its watch
 * of the lane, which must count as a controller's, for the lane's worker. Answered with the instance's sentence, or why
 * not (`ok: false`): no watch of the lane, a watch of someone who may not control the run, no worker in the lane, or
 * the instance's refusal in its own words.
 */
export interface CiControlParams {
  /** The session's `root`; absent, the first session of the run. */
  root?: string;
  runId: number;
  shard: number | null;
  lane: number;
  command: CiControlCommand;
}

export const CI_CONTROL_REQUEST = 'piwi/ciControl';
export const CI_WATCH_REQUEST = 'piwi/ciWatch';
export const CI_FRAME_NOTIFICATION = 'piwi/ciFrame';
export const CI_LAYER_NOTIFICATION = 'piwi/ciLayer';

/**
 * `piwi/commandStarted` (notification, client to server): the client sent the command of a `RunCommand` built with
 * `ref` to a terminal or a task. `terminalRef` is the ref of that terminal's environment when it is another one, which the run
 * carries instead: the service does not look for `ref`, and recognizes the run by `terminalRef`.
 */
export interface CommandStartedParams {
  ref: string;
  terminalRef?: string;
}

export const COMMAND_STARTED_NOTIFICATION = 'piwi/commandStarted';

/**
 * `piwi/commandEnded` (notification, client to server): the command of a `RunCommand` with a `ref` ended, with its exit
 * code when the client knows it. The service reads the run once more, and says in `piwi/notice` when no run carries
 * the ref; for a command built with `RunTestsArgs.repeat` whose run reached no instance, a `piwi/notice` says how it
 * went from the exit code.
 */
export interface CommandEndedParams {
  ref: string;
  exitCode: number | null;
}

export const COMMAND_ENDED_NOTIFICATION = 'piwi/commandEnded';

/**
 * `piwi/runEnded` (notification, server to client): a run the editor started, or a CI run of the checked-out branch it
 * followed, ended, and the latest run was read again with it. `fixed` counts the tests failing before it that it passed
 * (for a CI run that became the baseline, those failing on the branch before it, a later run's fixes included);
 * `stillFailing` names the tests failing before it
 * that it failed again, `newFailures` those it failed that were not failing before, each as `login.spec.ts › logs in`,
 * at most five, with their counts in `stillFailingCount` and `newFailureCount`.
 */
export interface RunEnded {
  root: string;
  runId: number;
  /**
   * Who started it: `editor`, a command the service built for this editor; `terminal` or `runner`, a run the developer
   * started in a terminal or in the IDE's own test runner, which followed the editor (`RunSession.terminal`,
   * `RunSession.runner`) and named its page on the instance; `ci`, a CI run of the branch the editor followed
   * (`LiveRun.ci`), which a client may leave unsaid (its run notifications' scope).
   */
  origin: 'editor' | 'terminal' | 'runner' | 'ci';
  /** The branch a CI run ran on, which its verdict names. */
  branch?: string;
  /** The ref of the command that started it (`RunCommand.ref`); absent when the service no longer keeps the command. */
  ref?: string;
  /** The run's page in the dashboard. */
  url: string;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  /**
   * How many of `skipped` were ended at a stop (End the test), as the run's own process counted them: the verdict says
   * it beside the skipped. Absent for none, and for a reporter that predates the count.
   */
  endedAtStop?: number;
  fixed: number;
  stillFailing: string[];
  newFailures: string[];
  stillFailingCount: number;
  newFailureCount: number;
  /**
   * For a run of each test several times (`RunTestsArgs.repeat`): how many of those runs passed, `Passed 3 of 3` or
   * `Failed 1 of 3` (`Failed at least 1 of 3` when the run's stream did not bring every result), which the verdict
   * says in place of what the run changed, and whether one of them failed. Absent otherwise.
   */
  repeat?: RepeatVerdict;
  /** The verdict as both clients show it (`verdictWords`). */
  verdict: VerdictWords;
}

/**
 * A run's verdict in words: the run it names (`title`: `run #124`, `CI run #130 on feature-x`), and what it changed
 * (`text`), `1 of 3 CI failures fixed, 2 still failing (login.spec.ts › logs in, checkout.spec.ts › pays) · 1 new
 * failure (…)`, for a CI run `2 fixed · 1 new failure (…)`, else its counts, `9 passed, 0 failed, 1 skipped (1 ended at a
 * stop)`, or for a run of each test several times how its runs went, `Failed 1 of 3`.
 * `failing` makes it a warning; `always` says it whatever the client's run notifications setting (a run of each test
 * several times); `actions` are the client's, in order: open the failures, open the run in the dashboard, re-run the
 * failing tests.
 */
export interface VerdictWords {
  title: string;
  text: string;
  failing: boolean;
  always: boolean;
  actions: VerdictAction[];
}

export type VerdictAction = 'failures' | 'dashboard' | 'rerun';

/** How a run of each test several times went: `Passed 3 of 3`, `Failed 1 of 3`. */
export interface RepeatVerdict {
  verdict: string;
  failed: boolean;
}

export const RUN_ENDED_NOTIFICATION = 'piwi/runEnded';

/** `piwi/notice` (notification, server to client): a sentence for the client to show once, about the context at `root`. */
export interface Notice {
  root: string;
  severity: 'information' | 'warning';
  message: string;
  /**
   * The kind of a notice an editor client offers to stop showing: one that comes unasked, may come again, and hides
   * nothing the developer must hear. Absent for a notice that answers what the developer did, says what an agent does,
   * or says a run was lost.
   */
  key?: NoticeKey;
}

/**
 * The notices an editor client may hide, kept by these values in the developer's settings: `agent-let-go`, a stop an
 * agent held let go once it went idle; `window-shared`, a run shared live as the window's runs are;
 * `unattended-resumed`, a stop nobody attends let go on; `reporter-missing`, a run that did not reach the instance
 * from a config without the Piwi reporter; `picker-inserted`, the client's own confirmation of what Piwi Picker
 * inserted at the cursor.
 */
export const NOTICE_KEYS = [
  'agent-let-go',
  'window-shared',
  'unattended-resumed',
  'reporter-missing',
  'picker-inserted',
] as const;

export type NoticeKey = (typeof NOTICE_KEYS)[number];

export const NOTICE_NOTIFICATION = 'piwi/notice';

/** An MCP server the editor's agent can register: Piwi's, with the connection the service already has. */
export interface McpServerDefinition {
  label: string;
  /** The streamable HTTP endpoint. */
  url: string;
  headers: Record<string, string>;
  /**
   * How the agent is let in: `key`, by the key in `headers`; `sign-in`, by the instance's OAuth, the first time it
   * connects (no `headers`); `none`, the connection has no key and the instance asks for none.
   */
  authorization: 'key' | 'sign-in' | 'none';
  /**
   * The desktop app's bundled server, whose run tools a client that lists its own runs' server to its agent leaves out
   * by listing this one with `?runs=off`. Absent for another instance.
   */
  desktop?: true;
}

/** `piwi/mcp`: one definition per Piwi instance the workspace is connected to. */
export interface McpServersResult {
  servers: McpServerDefinition[];
}

export const MCP_REQUEST = 'piwi/mcp';

/** A saved test selection of the project, resolved against the catalog. */
export interface SelectionItem {
  key: string;
  name: string;
  /** Tests it selects now. */
  count: number;
  /** Whether it selects a test defined in the file asked about. */
  includesFile: boolean;
}

/** `piwi/selections`: the project's saved selections; `uri` marks those selecting a test of that file. */
export interface SelectionsParams {
  uri?: string;
}

export interface SelectionsResult {
  items: SelectionItem[];
}

export const SELECTIONS_REQUEST = 'piwi/selections';

/** `piwi/runSelection`: the command line that runs a saved selection, as `piwi run <key>` resolves it. */
export interface RunSelectionParams extends RunStartOptions {
  /** Any file of the workspace, to pick the Playwright config. */
  uri: string;
  key: string;
  /** The editor's enabled line breakpoints, as in `RunTestsArgs`. */
  breakpoints?: EditorBreakpoint[];
}

export const RUN_SELECTION_REQUEST = 'piwi/runSelection';

/**
 * A failure of the latest run, where it shows in the workspace, or a failure of that run that a later run passed
 * (`state: 'fixed-locally'`), at its `test(…)` line.
 */
export interface WorkspaceFailure {
  /** The file the failure shows in: its failing call, else its `test(…)` line. */
  uri: string;
  /** The folder of the Playwright config the test belongs to, which runs it (`RunTestsArgs.root`). */
  root?: string;
  /** 0-based, followed through the edits since the run. */
  line: number;
  title: string;
  /** Null for a failure fixed since. */
  headline: string | null;
  /** The execution that failed, or for a failure fixed since, the execution that passed. */
  executionId: number;
  /** The run of `executionId`. */
  runId: number;
  /** The execution's page in the dashboard. */
  url: string;
  hasTrace: boolean;
  /**
   * `ci` when `runId` is a CI run, `own` when this editor started it, `local` when it ran elsewhere on a developer's
   * machine, in the desktop app or an editor.
   */
  source?: 'ci' | 'local' | 'own';
  /**
   * `failing`; `edited` once the line the run failed at changed since; `fixed-locally` when a run laid over the
   * latest complete run passed the test since.
   */
  state?: 'failing' | 'edited' | 'fixed-locally';
  /** The Playwright project; null when unknown. */
  browserName?: string | null;
  /** The test's spec, relative to the Playwright config's folder, with forward slashes. */
  file?: string;
  /** How the execution failed: `failed` or `timedOut`. Absent for a failure fixed since. */
  status?: 'failed' | 'timedOut';
  testCaseId?: number;
  /** The failure cluster the execution belongs to, and its title; null when it has none. */
  clusterId?: number | null;
  clusterTitle?: string | null;
  /** The test's owner (`piwi:owner`, CODEOWNERS); null when it has none. */
  owner?: string | null;
  /** A new regression in the latest complete run, or a test that did not fail on this project there. */
  isNew?: boolean;
  /** In milliseconds; null when not recorded. */
  duration?: number | null;
  hasScreenshot?: boolean;
  /** File an issue (`piwi/fileIssue`): on a failure with a cluster, of a team instance. */
  fileIssue?: true;
  /**
   * The test has a flake suspect no experiment tested yet, and the failure is not the desktop app's own: the failure's
   * node offers Run Flake Lab on its untested suspects in the desktop app while it runs.
   */
  untestedSuspects?: true;
  /** Go to the test: its `test(…)` line in its spec, as the spec stands; absent where `debug` explains. */
  test?: { uri: string; line: number };
  /** Verify ×3 with Piwi: its run by its location, three times (`RunTestsArgs.repeat`); absent where `test` is. */
  verify?: RunTestsArgs;
  /**
   * Debug with Piwi: the run that stops once at the line it failed through, on its project, as the dashboard's
   * Debug in my editor does (`RunTestsArgs.debug`), its test named by its describe blocks' titles and its own as the
   * spec spells them, for `piwi/runArgs`. Absent for a failure fixed since, where its spec holds no one test of its
   * title (as are `test` and `verify`), and where the run would be refused: the title or project is not one Piwi takes,
   * or it stops on the test's own `test(…)` line.
   */
  debug?: RunTestsArgs;
}

/** The latest complete run a context reads, as `piwi/failures` names it. */
export interface FailuresRun {
  id: number;
  branch: string | null;
  status: string;
  /** ISO 8601. */
  startTime: string;
  totalTests: number;
  passedTests: number;
  failedTests: number;
  flakyTests: number;
  skippedTests: number;
  /** The run's page in the dashboard. */
  url: string;
  /** What launched it: `ci`, `ci-rerun`, `local`, `desktop`, `editor`…; absent from an older instance. */
  origin?: string;
  /** Whether the editor started it. */
  own?: boolean;
}

/** A run laid over the latest complete run: a test re-run from an editor, a run on a developer's machine. */
export interface FailuresOverlay {
  id: number;
  origin: string;
  /** ISO 8601. */
  startTime: string;
  status: string;
  totalTests: number;
  passedTests: number;
  failedTests: number;
  /** The run's page in the dashboard. */
  url: string;
  /** Whether the editor started it. */
  own: boolean;
}

/** How the failures tree groups the failures under the run: by spec, failure cluster or owner, or not at all. */
export type FailuresGrouping = 'file' | 'cluster' | 'owner' | 'flat';

/**
 * What a node of the failures tree shows as its icon: `context` a Playwright config, `run` the run, `history` the runs
 * laid over it, `failed` and `passed` one of those runs, `file`, `cluster` and `owner` a group, `failing`, `edited` and
 * `fixed` a failure's state.
 */
export type FailureTreeIcon =
  | 'context'
  | 'run'
  | 'history'
  | 'failed'
  | 'passed'
  | 'file'
  | 'cluster'
  | 'owner'
  | 'failing'
  | 'edited'
  | 'fixed'
  | 'flaky';

/**
 * A node of the failures tree both clients draw: the run (`Run #120 · CI · feature/x · 3 failing · 1 fixed locally`,
 * or `Your local runs · 1 failing` with a developer's own runs alone), the runs laid over it under `Your runs since`,
 * then the failures grouped as `FailuresResult.grouping` says, failing first, then edited, then fixed locally, then
 * the run's flaky tests under `Flaky in this run` (a `group` keyed `flaky`, its leaves of kind `flaky`). When
 * several Playwright configs have a run, runs laid over none or failures, each has a `context` node at the root
 * (`apps/admin`, its project and its counts beside it) holding that tree for its config alone, or its run alone without
 * a failure.
 */
export interface FailureTreeNode {
  /** Stable across answers: a client keeps a node's expansion and selection by it. */
  key: string;
  kind: 'context' | 'run' | 'runs' | 'overlay' | 'group' | 'failure' | 'flaky';
  label: string;
  /**
   * Beside the label: a context's project and counts, a group's counts, a failure's place (`tests/login.spec.ts:42 ·
   * chromium · new`). A client adds the age of `startTime`, and on the `run` node of the context running the editor's
   * own run shows that run in progress instead.
   */
  description: string;
  /** When the run a `run` or `overlay` node stands for started (ISO 8601). */
  startTime?: string | null;
  /** What the node's hover says, one line each, as plain text: a failure's title first. */
  tooltip: string[];
  /**
   * On a failure, what it says about its run when that is not the tree's run failing as it stands: `your run #124`,
   * `local run #124`, `edited since run #120`, `fixed locally in run #124`, `run #125`.
   */
  note?: string | null;
  icon: FailureTreeIcon;
  /** Whether a node with children opens expanded. */
  expanded: boolean;
  /** The page a run opens (a `context` node's run too), a failure's execution page. */
  url: string | null;
  /**
   * On a `context` node and a `run` node: the folder of the Playwright config they stand for, whose failures **Re-run
   * the failing tests** runs from them (`FailuresResult.rerun` with this `root`) and whose baseline **Compare with…**
   * chooses.
   */
  root?: string;
  /** On a failure: the `executionId` of its item in `FailuresResult.items`. */
  executionId?: number;
  /** On a flaky test: its spec and the 0-based line of its `test(…)` call, as the file stands. */
  uri?: string;
  line?: number;
  /** On a flaky test: what looks into it (`FailuresFlaky.actions`), which the clients offer in its menu. */
  actions?: PiwiCommand[];
  children: FailureTreeNode[];
}

/** A flaky test of a context's run, placed on its spec as it stands: the tree's `Flaky in this run` group lists it. */
export interface FailuresFlaky {
  testCaseId: number;
  uri: string;
  /** 0-based. */
  line: number;
  title: string;
  /** The spec relative to its Playwright config's folder. */
  file: string;
  browserName: string | null;
  /** The retries it took to pass. */
  retries: number;
  /** Its passing execution's page. */
  url: string;
  /** Flake Lab's share of its runs that failed at least once: `flaky 18%`; null when Flake Lab has none. */
  rate: string | null;
  /** Its Flake Lab line, as above the test: `flaky 18% · top suspect: …`; null when Flake Lab ranks it not. */
  flakeLab: string | null;
  /** What looks into it: its Flakiness tab first, then the `piwi flake` commands and the desktop app's job it can run. */
  actions: PiwiCommand[];
}

/**
 * `piwi/failures`: `grouping` is how the tree groups the failures (`file` when absent); the service keeps it for the
 * `piwi/failuresChanged` it sends after.
 */
export interface FailuresParams {
  grouping?: FailuresGrouping | null;
}

/**
 * `piwi/failures`: the failures of each context's latest run, for a client that lists them natively (the JetBrains
 * IDEs publish diagnostics of open files only). The same failures are published as `ci-failure` diagnostics, an
 * `edited` one as an information; a failure whose test's `test(…)` call left its spec is in neither. The failures a
 * later run fixed (`fixed-locally`) follow them and publish none.
 */
export interface FailuresResult {
  items: WorkspaceFailure[];
  /** What the view says beside its failures, or in their place: the state the workspace is in, and its words. */
  view?: FailuresView;
  /**
   * The baseline run of the one context that has a run, runs laid over none (a developer's own runs only) or failures;
   * null when only overlays are read. Absent when several contexts do, each `context` node of the tree carrying its
   * own.
   */
  run?: FailuresRun | null;
  /** The runs of its branch laid over it, newest first; absent with `run`. */
  overlays?: FailuresOverlay[];
  /** The baseline chosen for that context and what it found; absent with `run`. */
  baseline?: Baseline;
  /** When it was last read (ISO 8601); with several contexts, the latest of their reads. */
  updatedAt?: string;
  /** How `tree` groups the failures. */
  grouping: FailuresGrouping;
  /**
   * The failures as a tree: with one context, empty without a failure, the groups alone without a run; with several,
   * one `context` node each.
   */
  tree: FailureTreeNode[];
  /**
   * The run in a few words, as the tree's `run` node names it, with or without a failure: `Run #120 · CI · feature/x ·
   * 0 failing`, `Your local runs · 1 failing`; null without a run, and with several contexts.
   */
  runLabel: string | null;
  /** How many tests still fail, edited since their run or not; a test failing on several projects counts once. */
  failing: number;
  /**
   * What **Re-run the failing tests** runs: every test still failing or edited since its run, one run per Playwright
   * config (`WorkspaceFailure.root`), in the order of their first failure; none when none fails.
   */
  rerun: RunTestsArgs[];
}

export const FAILURES_REQUEST = 'piwi/failures';

/** `piwi/runId`: the run id typed for **A run by id…** (`118`, `#118`). */
export interface RunIdParams {
  text: string;
}

/** The run id, from 1 to 2147483647 (a run id of the instance); null when the text is not one. */
export interface RunIdResult {
  runId: number | null;
}

export const RUN_ID_REQUEST = 'piwi/runId';

/**
 * `piwi/failuresChanged` (notification, server to client): what `piwi/failures` answers changed, such as a failure's
 * line or state after an edit, or the failures of a run read again; carries `FailuresResult`.
 */
export const FAILURES_NOTIFICATION = 'piwi/failuresChanged';

/** `piwi/agentContext`: one block about a failure for a coding agent: the failure, its healing and its fix plan. */
export interface AgentContextParams {
  /** Any file of the workspace the failure belongs to, to pick the Playwright config. */
  uri: string;
  executionId: number;
}

export interface AgentContextResult {
  text: string;
}

export const AGENT_CONTEXT_REQUEST = 'piwi/agentContext';

/**
 * `piwi/renderSteps`: a flow recorded in Piwi Picker (a steps document, as `piwi codegen` reads it) rendered as the
 * body of a test, for the file at `uri`: with the project's functions and the locators its tests already use, as
 * `piwi codegen --body` renders it.
 */
export interface RenderStepsParams {
  uri: string;
  steps: unknown;
  /**
   * 0-based caret position: the steps run on the page expression in use there (`piwi/pageCandidates`'s default), and
   * a page object already declared there before the caret is not instantiated again.
   */
  line?: number | null;
  character?: number | null;
  /**
   * `separate`: the import lines the code needs come in `imports`, for the client to add at the top of the file,
   * instead of as `// Needs: import …` comments in `code`.
   */
  imports?: 'comments' | 'separate' | null;
}

export interface RenderStepsResult {
  /**
   * The body, to go at the caret: with a `line`, its first line without indentation and the others indented as that
   * line is.
   */
  code: string;
  warnings: string[];
  /**
   * With `imports: 'separate'`: the edit that adds the import lines the code needs whose names the file's import
   * statements do not bind yet, as of the file's text the service holds: after its last top-level import statement,
   * else at its top followed by an empty line; null when it needs none. It is placed in the text before the code goes
   * in, and the client makes it with the code's insertion.
   */
  importEdit?: FileEdit | null;
}

export const RENDER_STEPS_REQUEST = 'piwi/renderSteps';

/**
 * Where a recording writes: `steps`, lines of the test, method or function the caret is in; `test`, a new `test(…)`
 * at the caret; `file`, a whole new spec.
 */
export type RecordInto = 'steps' | 'test' | 'file';

/**
 * `piwi/record`: open a browser through the Playwright of the file's config, with the `use` options of one of its
 * projects, and write the steps recorded there into the file, at the caret, until `piwi/stopRecording`. What is
 * written comes in `piwi/recordingChanged` notifications. A caret that does not fit `into` is refused with `ok: false`
 * and a sentence: `steps` needs the `test` or `function` context of `piwi/pageCandidates`, `test` needs `file`;
 * `file` is not checked.
 */
export interface RecordParams {
  uri: string;
  /** 0-based caret position: where the recorded block starts. */
  line: number;
  character: number;
  into: RecordInto;
  /** The Playwright project whose `use` options the browser gets; the config's only project when absent. */
  project?: string | null;
  /** A path on the project's `baseURL`, or an absolute URL; the `baseURL` when absent. */
  startUrl?: string | null;
  /** The test's title, for `test` and `file`. */
  title?: string | null;
  /** The page expression the steps run on; `piwi/pageCandidates`'s default when absent. */
  page?: string | null;
  /** The editor's display language, a BCP 47 tag such as `fr` or `pt-BR`, for the recorder's panel in the browser. */
  language?: string | null;
  /**
   * A test paused in a run the editor started that asked to record from there, as `piwi/recordRequested` named it:
   * the steps are recorded in that test's page, as it stands, and written on a new line above the statement it is
   * paused before, in `uri` (the hand-off's file). `into` is then `steps`; `line`, `project`, `startUrl` and `page`
   * are not read. A hand-off the test no longer waits for is refused.
   */
  handoff?: string | null;
}

/**
 * `piwi/recordRequested` (notification, server to client): a test paused in a run the editor started asks to record
 * from there (**Record** in Piwi's pause bar, at a breakpoint or at `page.pause()`). The client starts the
 * recording as it starts one at the caret, with `piwi/record` naming `handoff`, without asking anything; a hand-off it
 * does not start within 30 seconds is refused, and the test goes on.
 */
export interface RecordRequested {
  handoff: string;
  uri: string;
  /** 0-based line of the statement the test is paused before. */
  line: number;
  reason: 'breakpoint' | 'pause';
}

export const RECORD_REQUESTED_NOTIFICATION = 'piwi/recordRequested';

/**
 * `piwi/declineRecord` (notification, client to server): the client does not start a recording a test asked for
 * (`RecordRequested`), with why; the test hears it at once and goes on.
 */
export interface DeclineRecordParams {
  handoff: string;
  message: string;
}

export const DECLINE_RECORD_NOTIFICATION = 'piwi/declineRecord';

/**
 * Where the recorded block goes, decided from the file's text when the recording starts. The client writes the block
 * there on the first `piwi/recordingChanged`, then follows it through the edits around it.
 */
export interface RecordingPlacement {
  /** 0-based line the block's first line goes on. */
  line: number;
  /**
   * Whether that line is new: the client first inserts an empty line there, pushing the line that was there down.
   * Otherwise the line is empty (or blank) and the block takes its place.
   */
  newLine: boolean;
  /** What every line of the block starts with; an empty line of the block stays empty. */
  indent: string;
}

export interface RecordResult {
  ok: boolean;
  sessionId?: string;
  /** One sentence for the client to show when the recording did not start. */
  message: string;
  /** When the config has several projects and none was given: their names, for the client to ask which. */
  projects?: string[];
  /** Where the block goes; set when `ok`. For `file`, line 0 of the (empty) file, with no indent. */
  placement?: RecordingPlacement;
}

export const RECORD_REQUEST = 'piwi/record';

/**
 * `piwi/newTestFile`: where Record a new test file offers to create its spec, from the file or folder at hand (`uri`):
 * beside the spec at hand, in a folder of a config's test folder at hand, else in the test folder of the config holding
 * it (`testDir`, as Playwright resolves it), or of the workspace's first config. Named `recorded` with the suffix the
 * suite's specs use, a name the folder does not hold yet.
 */
export interface NewTestFileParams {
  uri?: string | null;
}

/** The new spec's path (`uri`), and the folder of the config it belongs to (`root`, a path). Null with no config. */
export type NewTestFileResult = { uri: string; root: string } | null;

export const NEW_TEST_FILE_REQUEST = 'piwi/newTestFile';

/** `piwi/stopRecording`: stop recording; the browser closes and a last `piwi/recordingChanged` says `stopped`. */
export interface StopRecordingParams {
  sessionId: string;
}

export const STOP_RECORDING_REQUEST = 'piwi/stopRecording';

/**
 * `piwi/recordingCommand`: `pause` stops writing what is done in the browser; `resume` writes again, and the service
 * sends the latest `piwi/recordingChanged` again, which rewrites the recorded block.
 */
export interface RecordingCommandParams {
  sessionId: string;
  command: 'pause' | 'resume';
}

export const RECORDING_COMMAND_REQUEST = 'piwi/recordingCommand';

/** A recorded step, as the recorded block holds it. */
export interface RecordingStep {
  /** The step in words, as the extension's review lists it. */
  words: string;
  /** 0-based line of `RecordingUpdate.code` the step starts on; the steps a function call stands for share it. */
  line: number;
  /** The locators the recorder verified for the step's element, best first; empty for a step without an element. */
  locators: string[];
  /** The index in `locators` of the one written; null when none could be written. */
  chosen: number | null;
  /** The project function the step is part of, when a catalog call stands for it. */
  functionName?: string | null;
}

/** Something about a recorded step the reader of the code should check: a brittle locator, a secret, a file. */
export interface RecordingWarning {
  /** Index of the step in `RecordingUpdate.steps`. */
  step: number;
  /** 0-based line of `RecordingUpdate.code` the warning is about. */
  line: number;
  message: string;
}

/**
 * `piwi/recordingChanged` (notification, server to client): what the recorded block holds now, and the session's
 * state. `code` is the whole block: lines joined with `\n`, no trailing newline, not indented; the client prefixes
 * every non-empty line with `RecordResult.placement.indent`.
 */
export interface RecordingUpdate {
  sessionId: string;
  /** The file the session writes into. */
  uri: string;
  into: RecordInto;
  state: 'starting' | 'recording' | 'paused' | 'stopped' | 'failed';
  code: string;
  /**
   * The edit that adds the import lines the code needs (a catalog call's page object or helper, `expect`) whose names
   * the file's import statements do not bind yet, as of the file's text the service holds when the block is rendered:
   * after its last top-level import statement, else at its top followed by an empty line. It is placed in that text,
   * the block of the previous update included, and the client makes it with the block's write. Null when the file
   * binds them all, and for `into: 'file'`, whose `code` holds its imports.
   */
  importEdit: FileEdit | null;
  steps: RecordingStep[];
  warnings: RecordingWarning[];
  /** One sentence on what happened: why the session failed, or what the client should know. */
  message?: string | null;
  /** An action the client offers with `message`, such as installing the browser (`piwi.runCommand`). */
  command?: PiwiCommand | null;
}

export const RECORDING_NOTIFICATION = 'piwi/recordingChanged';

/** `piwi/pageCandidates`: the page expressions the steps written at a position could run on. */
export interface PageCandidatesParams {
  uri: string;
  line: number;
  character: number;
}

export interface PageCandidate {
  expression: string;
  /** Why it is offered, in a few words: `used on line 12`, `fixture of this test`, `field of SignInPage`. */
  reason: string;
}

export interface PageCandidatesResult {
  /** Best first; the default is always among them. */
  candidates: PageCandidate[];
  default: string;
  /**
   * Where the position is: `test`, in the body of a test's or a hook's callback; `function`, in the body of another
   * function or method (a page object's method, a helper), even inside a class; `class`, in a class body between its
   * members; `file`, anywhere else (the top level, a `test.describe` callback between its tests). `file` takes a new
   * test (`into: 'test'`); `test` and `function` take steps (`into: 'steps'`); `class` takes neither.
   */
  context: 'test' | 'function' | 'class' | 'file';
}

export const PAGE_CANDIDATES_REQUEST = 'piwi/pageCandidates';

/** `piwi/recordPlace`: what Record here writes at a line of a file, for the code action that offers it there. */
export interface RecordPlaceParams {
  uri: string;
  /** 0-based. */
  line: number;
}

export interface RecordPlaceResult {
  /**
   * `test`, a new test, at the top level or between a describe's tests, past the file's imports; `steps`, in the body
   * of a test, a hook or another function. Null where no code action offers Record here: a file that is not a script
   * under a Playwright config's folder, a class body between its members, and the lines down to the last import.
   */
  place: 'test' | 'steps' | null;
  /** The code action's title, `Piwi: record a test here…` or `Piwi: record steps here…`; null with `place`. */
  title: string | null;
}

export const RECORD_PLACE_REQUEST = 'piwi/recordPlace';

/**
 * What the desktop app is asked to do with a failure or a flaky test from the team instance: reproduce the failure,
 * bisect it, or run the test's Flake Lab experiment.
 */
export type DesktopJobKind = 'reproduce' | 'bisect' | 'flake-lab';

/**
 * `piwi/desktopJob`, and the arguments of the client command `piwi.desktopJob` that sends it: ask the desktop app
 * running on this machine to reproduce a failure of the instance the context reads (`root`), at its commit, to
 * bisect it, or to run Flake Lab on a test (`flake-lab`, with `testCaseId`; `executionId` names the failure it was
 * offered on, if any). The app shows the job in its window and runs nothing until the developer starts it there.
 */
export interface DesktopJobParams {
  root: string;
  /** The failure, for `reproduce` and `bisect`. */
  executionId?: number | null;
  /** The test, for `flake-lab`. */
  testCaseId?: number | null;
  kind: DesktopJobKind;
}

export interface DesktopJobResult {
  ok: boolean;
  /** One sentence for the client to show: where to confirm the job, or why it was not sent. */
  message: string;
  jobId?: string;
}

export const DESKTOP_JOB_REQUEST = 'piwi/desktopJob';

/**
 * `piwi/desktopJobChanged`, sent while the service follows a job: the developer started it in the desktop app
 * (`running`), it ended (`done`, with the verdict in `message`), or it was `declined`, `expired`, or the app quit
 * (`gone`). `share` names the instance the verdict can be shared on (`piwi/shareDesktopJob`): a bisect's first bad
 * commit, or the results of a Flake Lab run; null when there is nothing to share.
 */
export interface DesktopJobUpdate {
  jobId: string;
  kind: DesktopJobKind;
  status: 'running' | 'done' | 'declined' | 'expired' | 'gone';
  message: string;
  share: { label: string } | null;
}

export const DESKTOP_JOB_NOTIFICATION = 'piwi/desktopJobChanged';

/** `piwi/shareDesktopJob`: record a job's verdict on the instance the job came from, with the editor's key. */
export interface ShareDesktopJobParams {
  jobId: string;
}

export interface ShareDesktopJobResult {
  ok: boolean;
  message: string;
  /** The failure cluster's page, or the test's Flakiness tab, once shared. */
  url?: string;
}

export const SHARE_DESKTOP_JOB_REQUEST = 'piwi/shareDesktopJob';

/**
 * `piwi/applyPick`: the edit that puts a locator picked while a run was paused at a breakpoint in place of the locator
 * chain its line holds now. The file is `uri`, else `file`, a path relative to a Playwright config's folder as the run
 * reported it (`@piwitests/core/editor-send`'s `at`), looked for under each config's folder; `line` is 0-based.
 */
export interface ApplyPickParams {
  uri?: string;
  file?: string;
  line: number;
  locator: string;
}

/**
 * The file found (null when none is) and the edit on its line, as the file stands, open or saved: null when the line
 * holds no locator, which the client then inserts at the cursor.
 */
export interface ApplyPickResult {
  uri: string | null;
  edit: FileEdit | null;
}

export const APPLY_PICK_REQUEST = 'piwi/applyPick';

/**
 * A line of a file as the run control requests name it: the file's URI and the 0-based line, as `EditorBreakpoint`.
 * The service names a place of the run's to the worker relative to the run's working directory (the Playwright
 * config's folder, `RunCommand.cwd`), and refuses a file outside it.
 */
export type RunPlace = EditorBreakpoint;

/**
 * Why a test stopped: at a breakpoint's line, at the first call after Step, for a Pause, on the line it was run to
 * (`run-to`), at `page.pause()` (`page-pause`), at a failure (`failure`: the test failed there and its page is held
 * before it closes; `title` says how it failed, no call is about to run, and Resume, Step and Finish all let it end
 * as it failed); `other` for a reason of a newer reporter, a plain stop.
 */
export type RunStopReason = 'breakpoint' | 'step' | 'pause' | 'run-to' | 'page-pause' | 'failure' | 'other';

/**
 * What a stop says of why its test stands there, by its reason, as every surface says it: the editors here (the
 * JetBrains plugin's `Glue.RUN_STOP_WORDS` mirrors it), the run page, the desktop app and Piwi Picker
 * (`apps/application/tests/unit/stop-words-drift.test.ts`). A failure held for a look is named so, how it failed after.
 */
export const RUN_STOP_WORDS: Record<RunStopReason, string> = {
  breakpoint: 'Stopped at a breakpoint',
  step: 'Stopped after a step',
  pause: 'Paused',
  'run-to': 'Stopped at the line it ran to',
  'page-pause': 'Stopped at page.pause()',
  failure: 'Held at its failure',
  other: 'Stopped',
};

/**
 * What a worker's reporter takes at a stop, as its run connection lists it: the intents `pick`, `record`, `assert` and
 * `assert-region` (`piwi/stopAction`), the queries `requests` (`piwi/stopRequests`), `mock` and `locator`
 * (`piwi/locatorAtCaret`), and, for a viewer outside the page, the stopped page's live view (`view`), the input played
 * on it (`input`, with the click count of a button's `down` and `up`: `input-clicks`) and the element under a point of
 * an image of it (`pick-at`, `piwi/pickAt`); for an agent, the stopped page read and acted on (`agent`: its ARIA
 * snapshot, an action by an element's ref and that element's ranked locators) and the running tests' events
 * (`events`); its browser shared with Playwright's own tools (`bind`, `piwi/stopBind`); End the test at a stop
 * (`end`, `piwi/runControl`); and the run shared live on the team instance (`share`, `piwi/shareRun`). A worker lists
 * Pick a locator only where its run names a Send to editor pairing, and Record and Assert only where it names the
 * record channel. A run started in a terminal that follows an editor names that editor's run channel as its record
 * channel, and its pairing when the editor's discovery file names one; a run that follows the desktop app names no
 * record channel, and the app's pairing when the app's discovery file names one. A run that sets its own keeps it. An
 * older reporter lists fewer, or none: the service refuses what it does not take.
 */
export type RunTake =
  | 'pick'
  | 'record'
  | 'assert'
  | 'assert-region'
  | 'requests'
  | 'mock'
  | 'locator'
  | 'view'
  | 'input'
  | 'input-clicks'
  | 'pick-at'
  | 'agent'
  | 'events'
  | 'bind'
  | 'end'
  | 'share';

/** Where a worker stands stopped: before a call, which runs as soon as the stop is answered. */
export interface RunStop {
  reason: RunStopReason;
  /** The call about to run, as Playwright titles it: `Click getByRole('button', { name: 'Pay' })`. */
  title: string;
  /** The file of the call's line in the user's code, a spec or a page object, as the workspace names it. */
  uri: string;
  /** 0-based line and character of the call. `character` is null when unknown. */
  line: number;
  character: number | null;
  /** The locator the call acts on, as source; null for a call on none (a navigation, a key press). */
  locator: string | null;
  /** Whether Piwi's pause bar shows in the test's page, which answers the stop too; false in a headless run. */
  bar: boolean;
  /**
   * When the worker stopped, ISO 8601: later than the run's stop before it, so it names this stop, which a control
   * answering it passes back (`RunControlParams.since`).
   */
  since: string;
  /**
   * A failure's error (`reason: 'failure'`): the failing error's first lines as plain text, without the `Error: `
   * Playwright writes before a plain error's message, at most 1,000 characters. Absent for another stop, and from a
   * reporter that predates it, whose `title` (`Failed: ` and the error's first line) alone says how the test failed.
   */
  error?: string;
  /**
   * Who asked for the stop: `agent`, an agent through the service's MCP server (its Pause, Step or Run to), which the
   * client shows beside the stop. Absent for a stop a person or a breakpoint made.
   */
  by?: 'agent';
  /**
   * The stop calls for the person's attention while their client is out of sight, once: a test held at its failure or
   * stopped at `page.pause()`, in a run launched here (not a desktop app's job in its own checkout), that no agent
   * asked for, drives or holds. Absent otherwise.
   */
  calls?: true;
  /**
   * Who drives the stop now, one at a time: the agent that asked for it or acted on its page, or the surface whose
   * person took it (a click, a key or text on its view, a pick, an intent, or a hub's `drive`), which takes it from the
   * agent. An agent's actions there are refused while a person drives. Absent while nobody drives.
   */
  driver?: RunPresence;
  /**
   * An action that takes Escape as its own runs in the test's window at this stop: a pick, a check or a region's pick,
   * started from the pause bar or as an intent. A view sends Escape there while one runs. Absent while none runs, and
   * from a reporter that predates it.
   */
  acting?: 'pick' | 'assert' | 'assert-region';
}

/**
 * A tool present on a run, a lane or a stop: a Runs window of Piwi Picker (`picker`), an editor (`editor`, this client
 * among them, `self`), the desktop app's window (`desktop`) or an agent through the service's MCP server (`agent`), and
 * its name as the service knows it (`Visual Studio Code`, `Piwi Picker`).
 */
export interface RunPresence {
  kind: 'picker' | 'editor' | 'desktop' | 'agent';
  name: string;
  /** It is the client that hears it. */
  self?: true;
}

/** A test a worker runs. */
export interface RunTest {
  /** Playwright's id of the test. */
  id: string;
  /** Its `test.describe` blocks' titles, then its own. */
  title: string[];
  /** Its spec and the 0-based line of its `test(…)` call. */
  uri: string;
  line: number;
  /** Its Playwright project's name; empty for a config without projects. */
  project: string;
  /** 0 on its first attempt, 1 on its first retry. */
  retry: number;
  /**
   * Why it never stops, in a few words (`running under CI — …`, Playwright's own debugger); null when it can. A
   * `piwi/runControl` it cannot take is answered with it.
   */
  cannotPause: string | null;
}

/** A worker of a run, connected to the service. */
export interface RunWorker {
  /** Playwright's worker index, which `piwi/runControl` and `piwi/pausedPage` name. */
  worker: number;
  /** Playwright's parallel index: the slot it runs in, 0 to the number of workers less one. */
  parallelIndex: number;
  /** `running` a test, `stopped` before one of its calls, or `between` tests (before its first one too). */
  state: 'running' | 'stopped' | 'between';
  /** The test it runs, stopped or not; null between tests. */
  test: RunTest | null;
  /** Where it stands stopped; null unless `state` is `stopped`. */
  stop: RunStop | null;
  /** What its reporter takes at a stop. */
  takes: RunTake[];
  /** Its reporter shows its page while its test runs: `piwi/laneView` watches its slot. */
  watchable: boolean;
  /**
   * Its reporter sends the layers of its slot's view beside the frames (`LaneViewParams.layers`): the call log, the
   * page's events, its text and the test's filmstrip.
   */
  layers: boolean;
  /**
   * Its reporter brings the test's window to the front at a stop its pause bar shows: `piwi/stopAction` `front`
   * (**Show the browser**).
   */
  showsWindow: boolean;
  /**
   * Its reporter says where its running test's trace grows: `piwi/openTrace` opens it (**Open the trace so far**).
   * Absent for a reporter that does not, in a run whose folder the service does not know, and on a machine without a
   * display.
   */
  traces?: boolean;
  /** The tools that watch its page now, its slot's view or its stop's, each viewer once; absent while none does. */
  watchers?: RunPresence[];
  /**
   * The open pages of its test while its slot is watched, from a reporter that lists them: each page's id, address
   * (credentials hidden), viewport, whether its test shows it, and how a row of them names it (`name`, `size`). The
   * editor's worker view of the slot can pin one (`piwi/lanePin`), the hub's viewers with their `watch`. Absent
   * otherwise.
   */
  pages?: RunLanePage[];
  /**
   * The page of `pages` the editor's worker view of its slot shows in place of the one its test shows
   * (`piwi/lanePin`); absent while it shows its test's. The service lets go of it as the page closes or another worker
   * takes the slot.
   */
  pinned?: string;
  /**
   * A Pause reached it and it has not stopped yet: it stops before its test's next call that Playwright's debugger
   * stops at (a long call, a `waitForTimeout`, finishes first), or the next test's first one. A client shows
   * **Pausing…**.
   */
  pausing: boolean;
  /**
   * While `pausing`, the call its test waits in before it can stop, as a reporter that ends a test there says it
   * (`piwi/runControl` `give-up`: a client offers End the test); null otherwise.
   */
  waiting: RunWaiting | null;
  /**
   * Its running test waits for a person (`waitForPerson`), at a host that shows such a wait (the desktop app): what they
   * are asked to do, and when the wait began (ISO 8601). Absent otherwise.
   */
  person?: RunPerson;
}

/** A test's wait for a person: what they are asked to do, and when it began (ISO 8601). */
export interface RunPerson {
  text: string;
  since: string;
}

/**
 * The call a pausing worker's test waits in: its title (`Click getByRole('button', { name: 'Pay' })`), its file and
 * 0-based line (null when the worker names none), when it began (`since`, ISO 8601 by the service's clock; null when the
 * worker cannot tell), and whether End the test gives it up at once (`endable`, a locator call that carries the
 * attempt's end signal), else lets it finish first, the test skipped as it returns.
 */
export interface RunWaiting {
  title: string;
  uri: string | null;
  line: number | null;
  since: string | null;
  endable: boolean;
}

/**
 * `piwi/runSessionChanged` (notification, server to client): a run the editor started, as the service hears it from
 * its workers (`PIWI_RUN_CHANNEL` in `RunCommand.env`): sent when a worker connects, starts or ends a test, stops or
 * goes on, or leaves, and when a Pause reaches it, at once (a burst at most every 50 ms) but for a connection and a
 * test's start and end, which are sent at most every 300 ms; and when the run ends, last, with `ended`. A client
 * keeps the latest of each `ref`.
 */
export interface RunSession {
  /**
   * The ref of the command that started it (`RunCommand.ref`), of the terminal it ran in (`terminalRef`), or one of
   * its own for a run started in a terminal (`terminal`).
   */
  ref: string;
  /** The folder of the Playwright config it runs in, as `piwi/status` names it; null when no context holds it. */
  root: string | null;
  /** Its workers connected now, by `worker`; none for a moment while Playwright starts a new one. */
  workers: RunWorker[];
  /**
   * The run ended: the client said its command ended (`piwi/commandEnded`), or no worker was connected for a few
   * seconds after the last one left. Its last notification; a later worker of the same ref (a rerun) starts a new
   * session.
   */
  ended: boolean;
  /**
   * The run was started in a terminal, not by the client: it found this service through its discovery file and runs
   * under a ref of its own (`terminal-<pid>-<time>`), with the editor's breakpoints (`piwi/setBreakpoints`) as it
   * started. Its process is the terminal's, which the client cannot stop. Absent for a run the service built.
   */
  terminal?: boolean;
  /**
   * Of the runs `terminal` names, one the editor's own test runner started (a JetBrains IDE's Playwright run
   * configuration, its gutter's Run included), as its workers said (`run-attach`'s `runner`): its process is that
   * runner's, which stops it. Absent otherwise, and from a reporter that predates it.
   */
  runner?: boolean;
  /**
   * The run is a job the desktop app runs in a throwaway checkout of `commit` (its first 7 to 12 hex digits), outside
   * the workspace: a reproduction, a bisect step or a Flake Lab, named so by its ref
   * (`@piwitests/core/run-channel`'s `checkoutCommitOf`). Its stops are at the checkout's files, the code made at them
   * is offered to copy (`StopCode.copy`), never written, and its process is the desktop app's, which stops it. Absent
   * otherwise.
   */
  checkout?: { commit: string };
  /** What the run is called, as its command says (`RunCommand.name`); absent for a run the service did not build. */
  name?: string;
  /**
   * The run's command started and the run has not reached the service yet: a web server or a global setup may run
   * first. The clients show it as starting, with Stop. Absent once its own process or a worker connects.
   */
  starting?: boolean;
  /**
   * Who started the run when a person did not (`Started by Claude Code`, an agent's `run_start`), as its command's
   * `RunCommand.label` says: the clients name it beside the run, never as the person's own. Absent for a person's run.
   */
  label?: string;
  /**
   * **Share live**: how the run stands on the team instance its reporter reports to, for a run whose workers take
   * `share`; absent for one whose reporter predates it.
   */
  live?: RunLive;
  /** How far the run is, as its own process says; absent for a run whose reporter predates it. */
  progress?: RunProgress;
  /**
   * The run's page on the instance it reports to, its number there and its address, once its own process names it;
   * absent before, for a run that reports to no instance, and for one whose reporter predates it.
   */
  page?: RunPage;
  /**
   * Whether a failure no pause bar shows waits at its line in this run (**Hold failures**), and who said so; absent for
   * a run nobody attends, whose failures always go on at once.
   */
  hold?: RunHoldFailures;
  /**
   * The tools that have the run open beyond this client: each Runs window that follows the runs, the desktop app's
   * window, and an agent that follows this run. Absent while none does.
   */
  presence?: RunPresence[];
}

/**
 * A run's **Hold failures**: whether a failure no pause bar shows waits at its line for an answer (`on`), and who said
 * so last: the run's own start (`start`: on for a run built to be watched, off otherwise), a person on a surface
 * (`person`), or an agent (`agent`).
 */
export interface RunHoldFailures {
  on: boolean;
  by: 'start' | 'person' | 'agent';
}

/** A run's page on an instance: its number there (`#78`) and its address. */
export interface RunPage {
  id: number;
  url: string;
}

/**
 * How far a run is (`run-begin`, `run-progress` and `run-end` of `@piwitests/core/run-channel`): how many tests it
 * holds (`total`, its repeats included), how many ended, each once by the outcome of its last attempt (`done`, and of
 * them `failed`, `flaky` and `skipped`; the others passed), how many of the skipped were ended at a stop (End the
 * test: `endedAtStop`, absent from a reporter that predates the count), whether it still runs or how it ended
 * (`status`, `other` for a status of a newer Playwright), and its first failure once it ended (the test's title and
 * the first line of its error; null for none).
 */
export interface RunProgress {
  total: number;
  done: number;
  failed: number;
  flaky: number;
  skipped: number;
  endedAtStop?: number;
  status: 'running' | 'passed' | 'failed' | 'timedout' | 'interrupted' | 'other';
  failure: { title: string; error: string | null } | null;
}

/**
 * A run on the team instance's live view (**Share live**): shared from the editor's surfaces as a person asks
 * (`piwi/shareRun`), its workers then stream their pages there, while someone watches, to whoever may open the run on
 * that instance; a CI run's stream from the start.
 */
export interface RunLive {
  /** The run is shared now, as its workers say: they hold their streams to the instance, or open them. */
  shared: boolean;
  /** Why the run cannot be shared, in one sentence; null when it can be. */
  refused: string | null;
  /**
   * Why its sharing stopped though nobody asked (the instance stopped answering, the setting turned off), in one
   * sentence, until a person shares it again or stops it; null otherwise.
   */
  stopped: string | null;
  /** The run's page on the instance (`https://piwi.example.com/test-runs/42`), for a teammate; null without a key. */
  page: string | null;
  /** How many people watch its workers on the instance now: 0 unless shared. */
  viewers: number;
}

export const RUN_SESSION_NOTIFICATION = 'piwi/runSessionChanged';

/**
 * `piwi/runTest` (notification, server to client): a worker of a run began a test (`test-begin`, with the test), or
 * ended the test it began last (`test-end`, with Playwright's status of it: `passed`, `failed`, `timedOut`, `skipped`,
 * `interrupted`, the last too for a worker that left before it said), as its run connection says it. Each comes once, as it happens, for a client that draws a test tree of
 * the run; the session (`piwi/runSessionChanged`) holds only what each worker runs now.
 */
export interface RunTestEvent {
  ref: string;
  /** The folder of the run's Playwright config, as `piwi/status` names it; null when no context holds it. */
  root: string | null;
  worker: number;
  type: 'test-begin' | 'test-end';
  test?: RunTest;
  status?: string;
  /**
   * Of a `test-end` a worker said: whether `status` is the one the test was expected to end with (Playwright's
   * `expectedStatus`, `passed` from a reporter that does not say): a `test.fail()` test that failed is ok, one that
   * passed is not. Absent for a worker that left, whose test ends `interrupted`.
   */
  ok?: boolean;
}

export const RUN_TEST_NOTIFICATION = 'piwi/runTest';

/**
 * What `piwi/runControl` asks: `pause` stops before the next call (of every running worker without `worker`); the
 * others answer a stop: `step` goes on and stops before the next call, `resume` goes on to the next breakpoint,
 * `finish` goes on with no breakpoint more in this attempt, `run-to` goes on and stops at the first call on `place`'s
 * line (or at a breakpoint before it), `end` ends the test there, reported as skipped (for a worker that takes `end`):
 * the stopped call never runs where the worker holds it (a locator call, a `page.pause()`), else it runs first and the
 * test ends before its next locator call. At a failure, or once the test function ended (an `afterEach` hook), `end`
 * lets the test end as Resume does, its result kept. `give-up` ends a test a Pause waits for, naming no stop: the call
 * it waits in (`RunWorker.waiting`) is given up where it can be, else the test is skipped at its next locator call, and
 * the Pause is dropped.
 */
export type RunControlAction = 'pause' | 'step' | 'resume' | 'finish' | 'run-to' | 'end' | 'give-up';

/**
 * `piwi/runControl`: steer a run the editor started. Without `worker`, `pause` goes to every worker that runs or is
 * between tests, `give-up` to the one whose test waits in a call (`RunWorker.waiting`), and the other actions to the
 * one stopped (each refused when several are). `place` is required for
 * `run-to`, as the line of the run's code: a client maps a line of a document edited since the run started back to
 * it.
 */
export interface RunControlParams {
  ref: string;
  worker?: number | null;
  action: RunControlAction;
  place?: RunPlace | null;
  /**
   * The stop the control answers, as the client showed it (`RunStop.since`): when no worker stands at that stop any
   * more, nothing is asked and the answer is `The test went on.` Without it, the control answers the stop that holds
   * now.
   */
  since?: string | null;
}

/**
 * What happened, in one sentence for the client to show when `ok` is false: a control that does not fit the state
 * (`The test is running.`, `2 workers are stopped: choose one.`) is answered so, never dropped. `ok` once the worker
 * was asked: the state it reaches comes in `piwi/runSessionChanged`.
 */
export interface RunControlResult {
  ok: boolean;
  message: string;
}

export const RUN_CONTROL_REQUEST = 'piwi/runControl';

/**
 * `piwi/shareRun`: **Share live**, a person's own choice, asked after the client's warning: share the run of `ref` on
 * the team instance its reporter reports to (`on`), so whoever may open the run there watches its pages from the run
 * page while it runs, and sees when a test is paused; or stop sharing it (`on: false`), which ends the views there. A
 * worker that connects later follows the choice. Answered with `RunControlResult`: refused, with why, for a run whose
 * reporter predates it or that cannot be shared (no instance, the project's live view off). No agent asks it.
 *
 * `scope: 'window'` shares this window's runs until the person stops, or the window closes: the run of `ref`, when one
 * is named, and each run that starts from then on, each one said as it is shared (`piwi/notice`) and continuing the one
 * shared before it on the instance (`after`); `on: false` with it stops sharing every run of the window. The service
 * says the window's scope in `piwi/shareWindowChanged`.
 */
export interface ShareRunParams {
  ref?: string;
  on: boolean;
  scope?: 'run' | 'window';
}

export const SHARE_RUN_REQUEST = 'piwi/shareRun';

/**
 * `piwi/runLineChanged` (notification, server to client): the line both clients' status items show of the runs the
 * editor follows (`runLine` in `src/run-line.ts`), null once none is left: where a test stands stopped, or the call a
 * pausing test waits in, the share and how far the runs are, `Piwi: held at its failure · checkout.page.ts:12 · run
 * #78 · 3 of 9 · 1 failed`. `state` chooses the item's glyph (a held failure's and failed runs' alike, a stop's and a Pause's alike); `calls` counts the stops that wait for the
 * person (`RunStop.calls`), which the item marks until they are answered; `since`, while a pausing test waits in a
 * call, is when it began, which the clients count after the call (`waits in waitForResponse · 12 s`). Sent only when
 * it changed.
 */
export interface RunLineParams {
  line: RunLine | null;
}

export interface RunLine {
  text: string;
  state: RunLineState;
  calls: number;
  since?: string;
}

/**
 * The glyph a run line takes: a stop (`held`, every stop a held failure), a Pause on its way, a share, then how the
 * runs go or ended (`interrupted`: stopped short, or not every one passed).
 */
export type RunLineState = 'held' | 'stopped' | 'pausing' | 'live' | 'running' | 'passed' | 'failed' | 'interrupted';

export const RUN_LINE_NOTIFICATION = 'piwi/runLineChanged';

/** `piwi/shareWindowChanged` (notification, server to client): whether this window's runs are shared live. */
export interface ShareWindowParams {
  on: boolean;
}

export const SHARE_WINDOW_NOTIFICATION = 'piwi/shareWindowChanged';

/**
 * `piwi/askToWatch` (notification, server to client): a signed-in teammate asks to watch the run of `ref`, which is
 * not shared live (**Ask to watch**): the client asks the developer, naming them (`by`) and the run (`run`, its number
 * on the instance; null when unknown), with **Share live** (`piwi/shareRun`) and **Not now** (`piwi/answerAsk`).
 */
export interface AskToWatchParams {
  ref: string;
  id: string;
  by: string;
  run: number | null;
}

export const ASK_TO_WATCH_NOTIFICATION = 'piwi/askToWatch';

/** `piwi/answerAsk`: the developer's **Not now** to an ask, which the teammate's page shows. Answers `RunControlResult`. */
export interface AnswerAskParams {
  ref: string;
  id: string;
  answer: 'not-now';
}

export const ANSWER_ASK_REQUEST = 'piwi/answerAsk';

/**
 * `piwi/holdRun`: **Hold failures** for the run of `ref`, as a person asks: on, a failure no pause bar shows waits at
 * its line for an answer; off, it goes on at once, one held now included. The run keeps it whichever surface set it,
 * the hub's `hold` and an agent's `run_follow` included. Answered with `RunControlResult`: refused for a run nobody
 * attends.
 */
export interface HoldRunParams {
  ref: string;
  on: boolean;
}

export const HOLD_RUN_REQUEST = 'piwi/holdRun';

/**
 * `piwi/stopRun` (request, server to client): stop the run of `ref` the client started, as its own Stop does (VS Code
 * ends the run's task, the JetBrains plugin its process), as another tool asks through the hub (`stop`). Sent only to a
 * client whose `InitializationOptions.stopsRuns` is true, never for a run started in a terminal. Answered with
 * `RunControlResult`: refused for a run the client did not start, its `message` saying where to stop it.
 */
export interface StopRunParams {
  ref: string;
}

export const STOP_RUN_REQUEST = 'piwi/stopRun';

/**
 * `piwi/setRunBreakpoints` (notification, client to server): the editor's line breakpoints changed while the run of
 * `ref` runs: its workers stop at `places` from now on, in place of the ones the command started with
 * (`PIWI_PAUSE_AT`) and of those sent before, a worker that starts later included. A place outside the run's folder
 * is left out, as `piwi/runArgs` leaves it out. A place is a line of the run's code: a breakpoint that only moved with
 * an edit keeps the line the run was given, and one added since in an edited document is mapped back.
 */
export interface SetRunBreakpointsParams {
  ref: string;
  places: RunPlace[];
}

export const SET_RUN_BREAKPOINTS_NOTIFICATION = 'piwi/setRunBreakpoints';

/**
 * `piwi/setBreakpoints` (notification, client to server): the editor's line breakpoints as the editor holds them now,
 * sent as the client starts and whenever they change. A run started in a terminal (`RunSession.terminal`) starts with
 * them: its code is the files as they stand as it attaches. After that, the client sends it `piwi/setRunBreakpoints`
 * as for its own runs.
 */
export interface SetBreakpointsParams {
  places: RunPlace[];
}

export const SET_BREAKPOINTS_NOTIFICATION = 'piwi/setBreakpoints';

/** `piwi/pausedPage`: what the page of a stopped worker shows: an image of it (`what: 'image'`). */
export interface PausedPageParams {
  ref: string;
  worker: number;
  what: 'image';
}

/**
 * An image of a stopped page, without the pause bar: a JPEG, base64, and the page's viewport in CSS pixels (`width`,
 * `height`), which `piwi/pickAt` names a point in: a point of the image a client shows is `x * width / naturalWidth`,
 * whatever the image's own size and the page's device scale factor. A reporter that predates them names neither.
 */
export interface PausedImage {
  mime: 'image/jpeg';
  data: string;
  width?: number;
  height?: number;
}

/**
 * The image; null when the worker is not stopped, its stop has no page, it did not answer within 10 seconds, or its
 * reporter takes no such request.
 */
export interface PausedPageResult {
  image: PausedImage | null;
}

export const PAUSED_PAGE_REQUEST = 'piwi/pausedPage';

/** The editor watches one stopped page through its existing language-service connection. */
export interface PageViewParams {
  ref: string;
  worker: number;
  since: string;
  on: boolean;
}

/** Input is accepted only from the editor while it watches this exact stop. */
export interface PageInputParams extends Omit<PageViewParams, 'on'> {
  events: ViewInput[];
  release?: boolean;
}

/** A transient JPEG of the stop the editor watches, or why its page has no frame. */
export type PageFrame = Omit<PageViewParams, 'on'> &
  ({ data: string; width: number; height: number } | { refused: string });

export const PAGE_VIEW_REQUEST = 'piwi/pageView';
export const PAGE_INPUT_REQUEST = 'piwi/pageInput';

/**
 * `piwi/driveStop`: the editor's person gives back the stop `since` names (`on: false`, as **Interact** goes off: `Esc`,
 * unchecked, the watch off or refused, the view hidden or closed), whichever of the client's views drove it, or takes
 * it (`on: true`: an agent's actions there are refused until it is given back) as the view of the client that watches
 * it, refused while none does. Answered with `RunControlResult`; giving back a stop the editor did not drive changes
 * nothing.
 */
export interface DriveStopParams {
  ref: string;
  worker: number;
  since: string;
  on: boolean;
}

export const DRIVE_STOP_REQUEST = 'piwi/driveStop';
export const PAGE_FRAME_NOTIFICATION = 'piwi/pageFrame';

/**
 * `piwi/laneView`: the editor watches a worker's slot of a run (`lane`, its `RunWorker.parallelIndex`), running or
 * stopped, through its existing connection: the page of the test the worker there runs, of its stop while it stands at
 * one, through its tests and the worker Playwright starts in its place, until it stops watching (`on: false`) or the
 * run ends. One lane at a time: watching another stops the first. Refused for a worker whose reporter does not show it
 * (`RunWorker.watchable`). At a stop of the lane's running test, `piwi/pageInput` takes the editor's input as from a
 * viewer of that stop.
 */
export interface LaneViewParams {
  ref: string;
  lane: number;
  on: boolean;
  /**
   * The layers the client shows beside the frames (`calls`, `events`, `text`, `filmstrip`), none when left out: each
   * goes as `piwi/laneLayer`. A watch of the lane it watches, asked again with other layers, changes them in place.
   */
  layers?: LaneLayer[];
  /** `true` asks the lane's worker for its page's text now, for a watch that takes `text`. */
  text?: boolean;
}

/**
 * `piwi/laneFrame` (notification, server to client): a transient JPEG of the lane the editor watches, of the worker
 * `worker` while its test `test` (Playwright's id) runs, or at the stop `since` names; or why its page has no frame now
 * (`refused`). From a reporter that lists its pages, `page` names the page it shows (`RunWorker.pages`), and `pinned`
 * says it is the one the view pins (`piwi/lanePin`). Never stored; the worker sends none of a test it left, and the
 * service none of a stop that ended. While the client's lane stream is open (`piwi/laneStream`), its frames go there.
 */
export type LaneFrame = { ref: string; lane: number; worker: number; test: string | null; since: string | null } & (
  | { data: string; width: number; height: number; page?: string; pinned?: true }
  | { refused: string }
);

/**
 * `piwi/laneLayer` (notification, server to client): a layer of the lane the editor watches, one it asked for alone
 * (`LaneViewParams.layers`), of the worker `worker` and its test `test` (Playwright's id; null for the text of a page no
 * test shows), as `@piwitests/core/live-layers` bounds and masks it: the call its test is in (`calls`), something its
 * page or its requests said (`events`), the page's text or why none goes (`text`), an image of the test's filmstrip,
 * its JPEG in base64 (`filmstrip`). Never stored, none after the watch ends. The worker sends the call log and the
 * filmstrip again as the layers change: a client keeps one image of the filmstrip per call.
 */
export type LaneViewLayer = { ref: string; lane: number; worker: number; test: string | null } & LaneLayerData;

/**
 * An open page of a watched slot's test (`RunWorker.pages`): its id, address, viewport and whether its test shows it, as
 * the worker says them, with its name (host and path, at most 48 characters) and its viewport as a row shows them
 * (`1280×720`, null for a page without one).
 */
export type RunLanePage = LanePage & { name: string; size: string | null };

/**
 * `piwi/lanePin`: the worker view shows the page `page` of the slot it watches (`LaneViewParams`), a page of
 * `RunWorker.pages`, in place of the one its test shows, its test's again when `page` is left out. The view then takes
 * no input at a stop (`piwi/pageInput`). Refused for a slot it does not watch, a worker whose reporter lists no pages,
 * and a fifth page pinned by the slot's viewers; the pin lasts until the page closes, another worker takes the slot or
 * the watch ends (`RunWorker.pinned`).
 */
export interface LanePinParams {
  ref: string;
  lane: number;
  page?: string;
}

/**
 * `piwi/laneStream`: a byte stream of the frames of the lane the editor watches (`piwi/laneView`), for a client that
 * reads them on the machine the service runs on: `GET url` with the token as `Authorization: Bearer` and no `Origin`.
 * Each frame is a run record of its `piwi/laneFrame` message without `data`, `type` `lane-frame`, and its JPEG's bytes:
 * the byte 0, the message's length in 4 bytes (big-endian), the message as UTF-8 JSON, the JPEG's length in 4 bytes,
 * then the JPEG; a frame that says why none comes (`refused`) is a line of that JSON, and a blank line comes every
 * 15 s. While the stream is open, `piwi/laneFrame` carries no frame of it. Each ask gives a new token and closes the
 * stream of the last one. Null while the hub does not listen: the frames stay on `piwi/laneFrame`.
 */
export interface LaneStreamResult {
  /** `http://127.0.0.1:<port>/api/lane-stream`; null while the hub does not listen. */
  url: string | null;
  token: string | null;
}

export const LANE_STREAM_REQUEST = 'piwi/laneStream';
export const LANE_VIEW_REQUEST = 'piwi/laneView';
export const LANE_PIN_REQUEST = 'piwi/lanePin';
export const LANE_FRAME_NOTIFICATION = 'piwi/laneFrame';
export const LANE_LAYER_NOTIFICATION = 'piwi/laneLayer';

/**
 * `piwi/runningLine` (notification, server to client), to a client that takes it (`InitializationOptions.runningLine`):
 * the call the running test of a lane is in, its title (`Click getByRole('button', { name: 'Pay' })`) and its place in
 * the run's code (`uri` and the 0-based `line`, as a stop's: a client maps it through the edits since the run
 * started); or null once the line goes: the test ended or stopped (a stop has a mark of its own), the worker left, the
 * run ended, or the setting no longer marks the lane. A call that names no place leaves the line where it was. Each
 * lane of a run the editor follows (a desktop app's checkout left out) as `EditorCredentials.runningLines` chooses: the
 * lane the editor watches (`piwi/laneView`) from its call log, every other one from its worker's positions, which an
 * older reporter does not send. Sent only when it differs from the last one sent for the lane, of the worker `worker` and its test `test`
 * (Playwright's id); the lines that changed go together, at most four times a second.
 */
export interface RunningLine {
  ref: string;
  lane: number;
  worker: number;
  call: RunningCall | null;
}

/** The call a lane's running test is in, and its place in the run's code. */
export interface RunningCall {
  test: string;
  title: string;
  uri: string;
  line: number;
}

export const RUNNING_LINE_NOTIFICATION = 'piwi/runningLine';

/**
 * `piwi/pickAt`: Pick on the image, at the stop `since` names, of the run's one stopped worker or `worker`: the element
 * under the point `x`, `y` of the stopped page, in CSS pixels of its viewport (a point of the image `piwi/pausedPage`
 * gave is `x * image.width / naturalWidth`, `y * image.height / naturalHeight`). The worker reads the page's ARIA
 * snapshot with its boxes and takes, of the elements under the point, the innermost that is or holds the element a
 * click there lands on (the page's hit test, in paint order: a dialog or a fixed banner over another element is the
 * one taken; Piwi's own overlays left out), ranks it as the pause bar's Pick a locator does, and sends the first
 * locator that finds it alone where the bar's pick goes: the client's Send to editor listener, then `piwi/applyPick`,
 * in place of the locator on the stopped line.
 */
export interface PickAtParams {
  ref: string;
  worker?: number | null;
  since: string;
  x: number;
  y: number;
}

/**
 * The locator sent, with `ok`; null with why otherwise: no element there (the page's background), an iframe, a stop
 * the test went on from, a Playwright older than 1.60 or a reporter that does not take it.
 */
export interface PickAtResult {
  ok: boolean;
  message: string;
  locator: string | null;
  /** Whether an editor took the locator; absent when the run's reporter does not say. */
  taken?: boolean;
}

export const PICK_AT_REQUEST = 'piwi/pickAt';

/**
 * `piwi/openTrace`: **Open the trace so far** of the lane `lane` (Playwright's `parallelIndex`) of the run `ref`: the
 * service asks the lane's worker where its running test's trace grows, checks the file (a regular `.trace` file in the
 * runner's trace folder, inside the run's folder) and starts Playwright's trace viewer on it, from the project's own
 * Playwright, on this machine. Answered with `RunControlResult`, whose sentence never names the file. Refused for a
 * worker whose reporter does not say where its trace grows (`RunWorker.traces`), with no test running, for an attempt
 * the runner does not trace, in a run whose folder the service does not know, and on a machine without a display.
 */
export interface OpenTraceParams {
  ref: string;
  lane: number;
}

export const OPEN_TRACE_REQUEST = 'piwi/openTrace';

/**
 * `piwi/hub`: the address of the service's hub, Piwi Picker's WebSocket, and, with `forwarded`, the loopback ports of
 * the browser's machine that the client forwards to it, in place of those it named before (a remote window: VS Code's
 * `asExternalUri`). The hub then takes a handshake whose `Host` is `127.0.0.1` or `localhost` at one of those ports,
 * beside its own; the extension's `Origin` and the token are required all the same. Ports that are not ports are left
 * out, and 8 are kept at most. Answered once the hub takes them, so a client lists a forwarded address only after.
 */
export interface HubParams {
  forwarded?: number[];
}

export interface HubResult {
  /** `ws://127.0.0.1:<port>/piwi/hub`; null while the hub does not listen. */
  url: string | null;
  /** The forwarded ports the hub takes now. */
  forwarded: number[];
}

export const HUB_REQUEST = 'piwi/hub';

/**
 * `piwi/runsWindow`: the address of the Runs window the service's hub serves (`http://127.0.0.1:<port>/runs/`), a new
 * pass to it in its fragment (traded once for the hub's token within a minute), showing the run `ref` first when the
 * hub has it. A remote window maps the address as it
 * maps the hub's (`piwi/hub` with `forwarded`). Null while the hub does not listen, or when this build of the service
 * has no Runs window.
 */
export interface RunsWindowParams {
  ref?: string | null;
}

export interface RunsWindowResult {
  url: string | null;
}

export const RUNS_WINDOW_REQUEST = 'piwi/runsWindow';

/**
 * `piwi/openRunsWindow` (notification, server to client): a test of the run `ref` waits for a person; the client opens
 * the Runs window at `url` (as `piwi/runsWindow` answers it), or brings it forward. Sent once a wait, to a client that
 * said it hosts the window (`InitializationOptions.runsWindow`).
 */
export interface OpenRunsWindowParams {
  ref: string;
  /** What the test asks the person to do. */
  text: string;
  url: string;
}

export const OPEN_RUNS_WINDOW_NOTIFICATION = 'piwi/openRunsWindow';

/**
 * What a client starts at a stop (`piwi/stopAction`): `pick` and `record` start the pause bar's Pick a locator and
 * Record in the test's window (the locator comes back through the client's Send to editor listener, then
 * `piwi/applyPick`; the recording through `piwi/recordRequested`); `assert` opens the check panel's Check an element
 * there, and `assert-region` the picker, for a region whose ARIA snapshot is read; `mock` makes `page.route(…)` from a
 * response the test kept (`request`, an id `piwi/stopRequests` lists). The code of `assert`, `assert-region` and
 * `mock` comes in `piwi/stopCode`. `front` (**Show the browser**) brings the test's window to the front. `pick`,
 * `record`, `assert`, `assert-region` and `front` need the pause bar (a headed window); `mock` does not.
 */
export type StopActionKind = 'pick' | 'record' | 'assert' | 'assert-region' | 'mock' | 'front';

/**
 * `piwi/stopAction`: start an action at the stop `since` names, of the run's one stopped worker or `worker`. Answered
 * once the worker said whether it started (`pick`, `record`, `assert`, `assert-region`; the person then acts in the
 * test's window), once its window came to the front (`front`) or once the code was sent (`mock`); `ok: false` with why otherwise: a stop the test went on from
 * (`The test went on.`), a stop no pause bar shows, a reporter that does not take the action, a client without
 * `InitializationOptions.stopCode` for an action that writes code, and, before `assert` or `assert-region` starts in
 * the test's window, a stopped line no code can be written above: outside a test's or a function's body, on its
 * declaration's line, the body of an `if` without braces, or a file changed since the run started in a way the
 * service cannot follow. A refusal that comes once an `assert` started (the check could not be written) is a
 * `piwi/notice`.
 */
export interface StopActionParams {
  ref: string;
  worker?: number | null;
  since: string;
  action: StopActionKind;
  /** For `mock`: the kept response, by the `id` `piwi/stopRequests` lists. */
  request?: number | null;
}

export type StopActionResult = RunControlResult;

export const STOP_ACTION_REQUEST = 'piwi/stopAction';

/** `piwi/stopRequests`: the responses the stopped test kept at the stop `since` names, for Mock a request. */
export interface StopRequestsParams {
  ref: string;
  worker?: number | null;
  since: string;
}

/**
 * A response a stopped test's pages received for a fetch or an XHR request since the test began, whose text body the
 * worker keeps (an interactive run keeps the latest 50, 256 KB each at most, in memory): no header, no body.
 */
export interface StopRequest {
  /** What `piwi/stopAction`'s `request` names it by. */
  id: number;
  method: string;
  url: string;
  status: number;
  /** The response's MIME type without its parameters; empty when it named none. */
  type: string;
  /** The body's size, in bytes, as the response said it; null when it did not (a body sent in chunks). */
  size: number | null;
  /** When it finished, in ms after the test began. */
  time: number;
}

/** The responses, oldest first (empty with `ok: false` and why when there is no stop to ask). */
export interface StopRequestsResult {
  ok: boolean;
  message: string;
  requests: StopRequest[];
}

export const STOP_REQUESTS_REQUEST = 'piwi/stopRequests';

/**
 * `piwi/locatorAtCaret`: while a test is stopped, count the matches on the stopped page of the locator at the caret's
 * line (`uri`, a 0-based `line`): the service reads the line's locator chain from the file as the editor holds it, the
 * one `piwi/applyPick` replaces, which must start from a page expression in scope there (`page`, `this.page`,
 * `adminPage`), and be the page the test stopped on: the expression the code written at the stop runs on, in the
 * stopped file; another (`adminPage` at a stop on `page`), or a chain in another file, is refused. Where the pause bar
 * shows, the worker outlines the matches until the test goes on or the next `piwi/locatorAtCaret`; a `uri` or `line`
 * of null, or a line without a locator, takes the outline down. `since` names the stop, as for `piwi/stopAction`. At
 * the stop of a run that debugs a failure (`RunTestsArgs.debug`), while the failure's suggested locator is outlined,
 * the stopped line is answered with that locator and no count, and the outline stays.
 */
export interface LocatorAtCaretParams {
  ref: string;
  worker?: number | null;
  since: string;
  uri: string | null;
  line: number | null;
}

/** The locator read on the line and how many elements it matches; why not, with `ok: false`. */
export interface LocatorAtCaretResult {
  ok: boolean;
  message: string;
  /**
   * The chain read on the line, as the line holds it, without its page, counted or refused (another page, an older
   * reporter); null when the line held none Piwi reads, which a client shows nothing for.
   */
  locator: string | null;
  count: number | null;
}

export const LOCATOR_AT_CARET_REQUEST = 'piwi/locatorAtCaret';

/**
 * `piwi/stopCode` (notification, server to client): code made at a stop, for the client to write, sent only to a client
 * with `InitializationOptions.stopCode`: the check the person made (`assert`), a region's `toMatchAriaSnapshot`
 * (`assert-region`) or a `page.route(…)` (`mock`), started from the client or from Piwi Picker. `edits` write it: the
 * import lines it needs, then the block on a new line above the stopped statement, indented for it, on the page
 * expression in scope there (`this.page` in a page object). Both are placed in the file's text as the service holds it
 * (`version`, the open document's, null for the file as saved), and the client applies them together, as one edit
 * (one undo step), opening the file when it is not open.
 */
export interface StopCode {
  ref: string;
  worker: number;
  /** The stop the code was made at (`RunStop.since`). */
  since: string;
  /**
   * What made it: a check, a region's snapshot or a mock, of a person or an agent; or an agent's own: the steps it took
   * on the stopped page (`steps`) and a locator it picked (`locator`), whose edit replaces the stopped line's locator.
   */
  action: 'assert' | 'assert-region' | 'mock' | 'steps' | 'locator';
  uri: string;
  /** The document's version the edits are placed in; null when the file is not open. */
  version: number | null;
  /** 0-based line the block's first line goes on: the stopped statement's, which the block pushes down. */
  line: number;
  /** The block as written, indented, lines joined with `\n`, without the import lines. */
  code: string;
  edits: FileEdit[];
  /** One sentence to show: what was written where; the first code of a run adds that the test goes on as it started. */
  message: string;
  /** What the reader of the code should check (a brittle locator, values hidden as credentials). */
  warnings: string[];
  /**
   * The code is offered to copy, never written: the stop is in a file of a throwaway checkout the desktop app runs a
   * job in (`RunSession.checkout`), and `message` says so. The client shows the code to copy and edits no file. Absent
   * for code to write.
   */
  copy?: true;
}

export const STOP_CODE_NOTIFICATION = 'piwi/stopCode';

/**
 * `piwi/agents`: turn the service's MCP server for agents on (`enabled`) or off. It serves the runs the service
 * started to the agents of this machine (Claude Code, Copilot, Cursor): on `127.0.0.1` alone, its `Host` its own, no
 * browser's `Origin`, the token as a bearer `Authorization`, the tools a closed set acting only at a stop of a run of
 * this editor window, the code written through the client (`piwi/stopCode`).
 */
export interface AgentsParams {
  enabled: boolean;
  /**
   * Give the server a new token (the client's Reset the token), the one before refused from then on: one a
   * configuration copied out of the editor may have taken.
   */
  newToken?: boolean;
}

export interface AgentsResult {
  /** The streamable HTTP endpoint, `http://127.0.0.1:<port>/mcp`; null while it is off or could not listen. */
  url: string | null;
  /** The bearer token an agent sends: null while it is off. */
  token: string | null;
  /** One sentence: that it serves, or why not. */
  message: string;
}

export const AGENTS_REQUEST = 'piwi/agents';

/**
 * `piwi/agentsChanged`: the address or the token of the MCP server for agents changed without the client asking (it
 * listened as the service started, or found the port the client kept taken and took another with a new token): the
 * client keeps them for the next start, as it keeps `piwi/agents`'s answer, and its own agent's entry follows.
 */
export const AGENTS_CHANGED_NOTIFICATION = 'piwi/agentsChanged';

/**
 * `piwi/stopBind`: at the stop `since` names, of the run's one stopped worker or `worker`, share its browser with
 * Playwright's own tools (`on`: `browser.bind('piwi-<ref>-w<worker>', { workspaceDir })`), until the test ends, or stop
 * sharing it. A bound browser is open to any process of this user: off until asked, every time.
 */
export interface StopBindParams {
  ref: string;
  worker?: number | null;
  since: string;
  on: boolean;
}

export interface StopBindResult {
  ok: boolean;
  /** One sentence: what was shared and until when, its risk, or why not. */
  message: string;
  /** The name `playwright-cli attach` takes; null once unshared or refused. */
  name: string | null;
  /** The command that joins it, `npx playwright cli attach <name>`; null once unshared or refused. */
  command: string | null;
}

export const STOP_BIND_REQUEST = 'piwi/stopBind';

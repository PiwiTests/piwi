package dev.piwitests.jetbrains

import org.eclipse.lsp4j.jsonrpc.services.JsonNotification
import org.eclipse.lsp4j.jsonrpc.services.JsonRequest
import org.eclipse.lsp4j.services.LanguageServer
import java.util.concurrent.CompletableFuture

/*
 * The editor service's own requests (packages/editor/src/protocol.ts), as lsp4j
 * reads them. Fields are nullable: Gson fills what the service sends.
 */

data class UriParams(val uri: String)

data class PiwiCommand(val title: String? = null, val command: String? = null, val arguments: List<Any?>? = null)

/**
 * A line of `piwi/fileSummary`. On a test's line, `status` is its latest result (`passed`, `failed`, `flaky`,
 * `skipped`, `running` while the run in progress runs it, `paused` while it stands at a stop of a run the IDE follows,
 * or `unknown`), shown in the gutter with `title` as its tooltip, `endLine` where its call ends, `failure` where and
 * why it failed, `testCaseId` the test's id, and `actions` what its gutter mark offers.
 */
data class SummaryLine(
    val line: Int = 0,
    val title: String? = null,
    val command: PiwiCommand? = null,
    val status: String? = null,
    val endLine: Int? = null,
    val failure: TestFailure? = null,
    val testCaseId: Int? = null,
    val actions: List<TestAction>? = null,
    val problem: Boolean? = null,
)

/**
 * An action on a test from its gutter mark (`SummaryLine.actions`), in its `group` (`run`, `record`, `evidence`, `agent`,
 * `lab`), whose words `section` gives for the separator before it: `kind` (`run`, `verify`) names the IDE's own action
 * that does it at the test's line; `debug` runs `command` once the files are saved; any other runs `command`.
 */
data class TestAction(
    val group: String = "run",
    val section: String = "",
    val kind: String? = null,
    val title: String = "",
    val command: PiwiCommand? = null,
)

/**
 * The line of the test a failure went through (0-based), followed through the edits since the run, and why it failed.
 * `state` is `edited` once the line the run failed at changed since, `failing` otherwise; may be null. `diagnosed` when
 * the failure's diagnostic is on that line, which then says why it failed.
 */
data class TestFailure(
    val line: Int = 0,
    val headline: String? = null,
    val message: String? = null,
    val executionId: Int = 0,
    val url: String? = null,
    val state: String? = null,
    val diagnosed: Boolean = false,
)

data class FileSummary(val file: SummaryLine? = null, val lines: List<SummaryLine>? = null)

data class EditorTest(
    val id: Int = 0,
    val title: String? = null,
    val file: String? = null,
    val status: String? = null,
    val url: String? = null,
)

data class TestsForFile(val tests: List<EditorTest>? = null, val basis: String? = null)

/** `piwi/testAt`: a 0-based position of a spec. */
data class TestAtParams(val uri: String, val line: Int, val character: Int)

/**
 * The tests of a spec: those Piwi knows, by id, and the spec as a location without a line (`location`), which runs every
 * test of the file as saved: Run this spec runs it.
 */
data class SpecTests(val uri: String? = null, val testIds: List<Int>? = null, val location: String? = null)

/**
 * `piwi/testAt`: the test whose `test(…)` call spans the line, null outside every test Piwi knows; the spec's tests,
 * null for a file that is not a spec under a Playwright config's folder; and where that `test(…)` call starts, as Playwright's
 * location filter takes it (`tests/checkout.spec.ts:42`, relative to the Playwright config's folder), whether Piwi
 * knows the test or not, null outside every `test(…)` call.
 */
data class TestAtResult(val test: EditorTest? = null, val spec: SpecTests? = null, val location: String? = null)

/**
 * `piwi/testItems`: the tests of the workspace as a tree, for a client's own test tree. Under each Playwright config,
 * the specs Playwright lists for it, each test as the listing gives it or as the spec's text reads while the spec has
 * changes the listing has not seen, then the catalog's tests none of them is (`notInCheckout`). `catalog` false
 * answers the specs `uris` names alone, each with the folders above it.
 */
data class TestItemsParams(val uris: List<String>? = null, val catalog: Boolean? = null)

/**
 * A test of a spec as it stands: its title and describe blocks, the 0-based lines of its `test(…)` call, its location
 * for Playwright's filter, the catalog's id when Piwi knows it, its latest result and where it failed, its tags, owner
 * and quarantine, and its average duration.
 */
data class SpecTest(
    val title: String? = null,
    val suite: List<String>? = null,
    val line: Int = 0,
    val endLine: Int = 0,
    val location: String? = null,
    val testCaseId: Int? = null,
    val status: String? = null,
    val failure: TestFailure? = null,
    val url: String? = null,
    val tags: List<String>? = null,
    val owner: String? = null,
    val quarantined: Boolean = false,
    /** The duration of the result `status` stands for, in ms (`SpecTest.resultDurationMs`). */
    val resultDurationMs: Long? = null,
)

/**
 * A test of the tree: a test of a spec as it stands (`SpecTest`), the folder of the Playwright config it runs from, its
 * spec (empty for a test the checkout does not hold) and Playwright's id of it in each project, from the listing.
 */
data class TreeTest(
    val title: String? = null,
    val suite: List<String>? = null,
    val line: Int = 0,
    val endLine: Int = 0,
    val location: String? = null,
    val testCaseId: Int? = null,
    val status: String? = null,
    val failure: TestFailure? = null,
    val url: String? = null,
    val tags: List<String>? = null,
    val owner: String? = null,
    val quarantined: Boolean = false,
    val resultDurationMs: Long? = null,
    val root: String? = null,
    val uri: String? = null,
    val playwright: List<PlaywrightTestId>? = null,
)

/** Playwright's id of a test in one of its projects. */
data class PlaywrightTestId(val project: String? = null, val id: String? = null)

/** 0-based lines, `start` to `end` inclusive. */
data class LineRange(val start: Int = 0, val end: Int = 0)

/**
 * A node of the test tree: `kind` is `folder`, `spec`, `describe`, `test`, `project` or `notInCheckout`; `runnable` is
 * false in the `notInCheckout` group.
 */
data class TestTreeNode(
    val id: String? = null,
    val label: String? = null,
    val kind: String? = null,
    val uri: String? = null,
    val range: LineRange? = null,
    val sortText: String? = null,
    val runnable: Boolean = false,
    val test: TreeTest? = null,
    val project: String? = null,
    val children: List<TestTreeNode>? = null,
)

/** A config's listing: when it was last listed whole (ms since the epoch), why the last listing failed, and if one runs. */
data class TestListing(val at: Long? = null, val error: String? = null, val running: Boolean = false)

/** One Playwright config's tree: its folders and specs, then the `notInCheckout` group. */
data class TestItemsContext(
    val root: String? = null,
    val label: String? = null,
    val listing: TestListing? = null,
    val nodes: List<TestTreeNode>? = null,
)

data class TestItemsResult(val contexts: List<TestItemsContext>? = null)

/** Lines `start` to `end`, 0-based and inclusive; for lines the tests ran, `tests` is how many ran each. */
data class LineSpan(val start: Int = 0, val end: Int = 0, val tests: Int? = null)

/**
 * `piwi/coverage` and `piwi/coverageChanged`: the coverage marks of the file at `uri` as it stands. `state` is `exact`
 * (recorded on the file as it stands), `mapped` (on a version the repository holds, placed through the diff),
 * `other-version` (on versions the repository lacks: no mark) or `none`. `executed` are the lines tests ran, `notRun`
 * the executable lines none runs, `changed` the lines changed since the coverage run; `label` says so in a few words,
 * null with `none` unless `uncovered` holds lines: with `none`, the lines changed since the default branch of a file Piwi
 * can observe and no test reaches, uncovered changes, absent when there are none.
 */
data class CoverageResult(
    val uri: String? = null,
    val state: String? = null,
    val executed: List<LineSpan>? = null,
    val notRun: List<LineSpan>? = null,
    val changed: List<LineSpan>? = null,
    val tests: Int = 0,
    val executedLines: Int = 0,
    val executableLines: Int? = null,
    val blob: String? = null,
    val label: String? = null,
    val uncovered: List<LineSpan>? = null,
)

/** A line breakpoint of the IDE: the file's URI and its 0-based line. */
data class EditorBreakpoint(val uri: String, val line: Int)

/** `piwi/coverageFiles`: the files under a Playwright config's folder the coverage names, those of `testIds` alone. */
data class CoverageFilesParams(val root: String, val testIds: List<Int>? = null)

/** Each file the coverage names, with its marks; `truncated` past the most the service reads. */
data class CoverageFilesResult(val files: List<CoverageResult>? = null, val truncated: Boolean = false)

/** `piwi/testCard`: a test's card, laid out as the dashboard's test row. */
data class TestCardParams(val uri: String, val testCaseId: Int)

/**
 * One of a test's latest results: `passed`, `failed`, `flaky` or `skipped`, its run and its page, and the result in
 * words (`run #3 · failed · 1.2 s`).
 */
data class TestCardResult(
    val status: String? = null,
    val runId: Int = 0,
    val url: String? = null,
    val at: String? = null,
    val durationMs: Long? = null,
    val label: String? = null,
)

/** A test's latest failure: its run's page, `Last failed in run #3, 2 d ago`, and why in one line. */
data class TestCardFailure(
    val runId: Int = 0,
    val url: String? = null,
    val where: String? = null,
    val why: String? = null,
)

/**
 * A test's card: its latest results, newest first, how they went (`summary`), its latest failure, its owner, tags and
 * quarantine (`about`), and the card in words as Markdown.
 */
data class TestCard(
    val testCaseId: Int = 0,
    val title: String? = null,
    val url: String? = null,
    val results: List<TestCardResult>? = null,
    val summary: String? = null,
    val failure: TestCardFailure? = null,
    val about: List<String>? = null,
    val markdown: String? = null,
)

/** `piwi/coverageTests`: the tests the coverage says ran a line (0-based) of an application file. */
data class CoverageTestsParams(val uri: String, val line: Int)

/** A run of the tests that ran the line, and how many; `args` null when none did. */
data class CoverageTestsResult(val args: RunTestsArgs? = null, val count: Int = 0)

/**
 * `piwi/runArgs`: the tests to run. `breakpoints`, the IDE's enabled line breakpoints, pause the run before a call on
 * their line that Playwright's debugger stops at (a navigation, an action, a read, an assertion) when their file is
 * under the Playwright config's folder; they run it headed only when the project's reporter stops at none headless
 * (older than 0.62.0, or of a version unknown) or the run has no run channel. `root` names the Playwright config's
 * folder to run them with; without it, the config of `uri`. `coverage` `server`, set by a server file's coverage lens, has the
 * run record the backend's coverage by line; `browser`, set by a browser file's, the browser's coverage by function.
 * `locations` names tests by where their `test(…)` call starts (`TestAtResult.location`), in place of `testIds`: a
 * test the instance does not know yet runs too, without an instance. `repeat` runs each test that many times without
 * retries (`--repeat-each=3 --retries=0`), headless unless `headed`, and the run's end says how many of those runs
 * passed. `debug` debugs one test from a failure (**Debug in my editor**): the test of the spec at `uri` its title
 * names, headed, with one worker, stopping once at the failing line; refused with a `piwi/notice` when the spec holds
 * no such test. `headed` and `holdFailures` start the run as the person chose for every run of the project
 * (`RunStartOptions`): headed (`--headed`), and with **Hold failures** on or off from its start, over what its
 * breakpoints decided; left out, the service decides: headless but for a `page.pause()` and the breakpoints above,
 * and Hold failures on with a breakpoint or a `page.pause()`. A repeated run takes `headed` alone.
 */
data class RunTestsArgs(
    val uri: String,
    val testIds: List<Int>,
    val breakpoints: List<EditorBreakpoint>? = null,
    val root: String? = null,
    val coverage: String? = null,
    val locations: List<String>? = null,
    val repeat: Int? = null,
    val debug: DebugRun? = null,
    val headed: Boolean? = null,
    val holdFailures: Boolean? = null,
    /** A Debug with Piwi run, which pauses at the IDE's breakpoints while `breakpoints` is `debug`; `debug` is one too. */
    val debugging: Boolean? = null,
    /** Every test of the config, in place of `locations` and `testIds`. */
    val all: Boolean? = null,
    /** The Playwright projects the tests run in alone (`--project`); every project when absent. */
    val projects: List<String>? = null,
    /** The title filters of one test of a line that holds several (`--grep`, `--grep-invert`). */
    val grep: String? = null,
    val grepInvert: String? = null,
)

/**
 * `piwi/testRuns`: the runs of the test tree's nodes picked (a config's node is `config` + `\u001f` + its folder),
 * without those `exclude` names under them, each by the narrowest filter Playwright takes for it.
 */
data class TestRunsParams(
    val nodes: List<String>,
    val exclude: List<String>? = null,
    val repeat: Int? = null,
    val debug: Boolean? = null,
)

/**
 * What a run that debugs one test from a failure stops at, runs and shows there (`RunTestsArgs.debug`): the failing
 * line it stops at once (`stop`, a breakpoint of that run alone, never one of the IDE's), the test's title after its
 * describe blocks' joined by ` › `, the Playwright project it failed in, and the failed execution whose locator
 * healing's recommended locator is outlined at the stop.
 */
data class DebugRun(
    val stop: EditorBreakpoint,
    val title: String,
    val project: String? = null,
    val execution: Int? = null,
    /** The name the dashboard gave the run, which its page follows the run by. */
    val ref: String? = null,
)

/**
 * `piwi.runCommand`'s argument: a command line to run in a terminal. `follow` says it runs Playwright for nobody
 * watching (a fix plan's verification, a Flake Lab command): the plugin asks `piwi/followCommand` for it and runs the
 * command it answers as a test run, so its runs are listed, paused and stopped as the IDE's; as a plain command when the
 * answer is null.
 */
data class RunCommandArgs(
    val cwd: String,
    val command: String,
    val env: Map<String, String>? = null,
    val follow: Boolean? = null,
)

/**
 * A command line that runs tests. `ref` is the ref its run carries (`PIWI_ORIGIN_REF` in `env`), which
 * `piwi/commandEnded` names once the command ends; may be null. `notice` is a sentence to show once
 * as a warning while it runs anyway: breakpoints passed to a project whose reporter does not pause at them. `pauses`
 * says the run pauses at a `page.pause()` of a spec it runs, where a locator can be picked: the plugin names its
 * Send to editor pairing (`PIWI_EDITOR_SEND`), as for a run with breakpoints (`PIWI_PAUSE_AT`). `label` says who
 * started it when a person did not (`Started by Claude Code`, an agent's `run_start`). `name` is what the run is called
 * (`checkout.spec.ts:12`), its Run tab's title and its name wherever it is picked. `protected` says the run is for a
 * protected environment, confirmed for this run alone: the plugin offers no Rerun of it and keeps no run configuration.
 */
data class RunCommand(
    val cwd: String? = null,
    val command: String? = null,
    val args: List<String>? = null,
    val env: Map<String, String>? = null,
    val ref: String? = null,
    val notice: String? = null,
    val pauses: Boolean? = null,
    val label: String? = null,
    val name: String? = null,
    val protected: Boolean? = null,
)

/** `piwi/startRun`: run the command the service built for an agent's `run_start`, as a person's run starts. */
data class StartRunParams(val command: RunCommand)

data class StartRunResult(val ok: Boolean, val message: String)

/**
 * `piwi/commandStarted`: the command of a `RunCommand` built with `ref` was sent to a terminal; `terminalRef` is the ref
 * of that terminal's environment when it is another one, which the run carries instead.
 */
data class CommandStartedParams(val ref: String, val terminalRef: String? = null)

/** `piwi/commandEnded`: the command of a `RunCommand` with `ref` ended, with its exit code. */
data class CommandEndedParams(val ref: String, val exitCode: Int? = null)

/**
 * `piwi/notice`: a sentence to show once about the context at `root`; `severity` is `information` or `warning`; `key`,
 * the kind of a notice that comes unasked and may come again (`NOTICE_KEYS`).
 */
data class NoticeParams(
    val root: String? = null,
    val severity: String? = null,
    val message: String? = null,
    val key: String? = null,
)

data class TraceParams(val uri: String, val executionId: Int)

data class TraceResult(val path: String? = null, val cwd: String? = null, val command: String? = null)

data class ScreenshotResult(val path: String? = null)

/**
 * `piwi/fileIssue`: `url`, the page of the failure's cluster where the dashboard files its issue, while no ticket is
 * linked; otherwise `message` says why, `issueUrl` being the ticket already filed when there is one.
 */
data class FileIssueResult(val url: String? = null, val message: String? = null, val issueUrl: String? = null)

data class ContextStatus(
    val root: String? = null,
    val connected: Boolean = false,
    val serverUrl: String? = null,
    /** `environment`, `dotenv`, `desktop` or `editor`: where `serverUrl` came from. */
    val source: String? = null,
    val projectId: Int? = null,
    val projectName: String? = null,
    /**
     * The environment the runs Piwi starts for this config's tests are for (`piwi/setEnvironment`), as the environment
     * widget shows it; null while the project lists no environment and none is chosen, where the widget hides.
     */
    val environment: StatusEnvironment? = null,
    val branch: String? = null,
    val locators: Int = 0,
    val reachedFiles: Int = 0,
    val problem: String? = null,
    /**
     * What `problem` is about: `not-configured`, `no-project`, `refused`, `desktop-unproven` or `unreachable`; null with
     * no problem.
     */
    val problemKind: String? = null,
    /** The instance the environment, the `.env` or the settings name, in use or not; Connect offers it beside the desktop app. */
    val instance: NamedInstance? = null,
    /**
     * `root` as the editor names it: relative to the workspace folder holding it, after the folder's name when the
     * workspace has several; the folder's name for a config at its root. May be null.
     */
    val label: String? = null,
)

data class NamedInstance(val serverUrl: String? = null, val source: String? = null)

/**
 * A context's environment as the environment widget shows it: `id` the one chosen (null for none, where the Playwright
 * config decides), `text` what the widget says, `tooltip` what hovering it says, and whether it is `protected`: every
 * run against it is confirmed, and keeps to the tests carrying its required tags.
 */
data class StatusEnvironment(
    val id: Int? = null,
    val text: String = "",
    val tooltip: String = "",
    val protected: Boolean = false,
)

/** `piwi/environments`: what **Choose environment…** offers for the context at `root`; null for a root that is no context's. */
data class EnvironmentsParams(val root: String)

/** The choices, **None** first, then the project's environments in its order; `title` names the project. */
data class EnvironmentsResult(val root: String = "", val title: String = "", val items: List<EnvironmentItem>? = null)

/**
 * One choice of **Choose environment…**: `id` the environment's (null for **None**), `label` its name, `description` its
 * key, `detail` its description and what a protected one keeps to, `picked` the choice in force.
 */
data class EnvironmentItem(
    val id: Int? = null,
    val label: String = "",
    val description: String = "",
    val detail: String? = null,
    val picked: Boolean = false,
    val protected: Boolean = false,
)

/**
 * An environment chosen for a context's runs: its `id` and `name`, and the instance (`serverUrl`) and the project whose
 * environment it is; it applies to the context only while the context reads them.
 */
data class KeptEnvironment(val id: Int = 0, val name: String = "", val serverUrl: String = "", val projectId: Int = 0)

/**
 * `piwi/setEnvironment`: choose the environment of the runs of the context at `root`, its id, or null for none. The
 * answer is the choice the context holds after it (`kept`, null for none), which the plugin keeps for the root.
 */
data class SetEnvironmentParams(val root: String, val environmentId: Int?)

data class SetEnvironmentResult(val kept: KeptEnvironment? = null)

/** `piwi/status`; `desktopUrl` is the desktop app running on this machine, null when it does not run. */
data class StatusResult(val contexts: List<ContextStatus>? = null, val desktopUrl: String? = null)

data class RunInfo(
    val id: Int = 0,
    val status: String? = null,
    /** `status` in the dashboard's words: `timed out` for `timedout`. */
    val statusText: String? = null,
    val startTime: String? = null,
    val totalTests: Int = 0,
    val passedTests: Int = 0,
    val failedTests: Int = 0,
    val flakyTests: Int = 0,
    val skippedTests: Int = 0,
    val url: String? = null,
)

/**
 * A run in progress: `status` is `running`, `initializing` or `finalizing`, `done` the tests that ended out of
 * `total`, `startedAt` ISO 8601, `own` whether the editor started it, and `ref` the ref of its command on an own run.
 */
data class LiveRun(
    val runId: Int = 0,
    val status: String? = null,
    val done: Int = 0,
    val total: Int = 0,
    val failed: Int = 0,
    val startedAt: String? = null,
    val own: Boolean = false,
    val ref: String? = null,
    /** Its page on the instance, which the status bar opens while it runs. */
    val url: String? = null,
    /** A CI run's: the status bar says so, never as the person's own tests running. */
    val ci: Boolean = false,
    /** The branch it runs on, as it reported it; null for a run that names none. */
    val branch: String? = null,
    /**
     * Where a run the IDE did not start comes from, by its origin, for the tooltip (`from the desktop app`); null for the
     * IDE's own, a CI run, an imported one and one that names no origin.
     */
    val from: String? = null,
    /** Who started an own run when a person did not (`Started by Claude Code`); null for a person's run. */
    val label: String? = null,
    /** How many of its tests run much longer than they pass (`LiveTest.stuck`); null for none. */
    val stuck: Int? = null,
)

/**
 * A test of the run in progress: `running` once it began, then `passed`, `failed`, `flaky` or `skipped`; `stuck` what
 * the instance said of a running attempt that runs much longer than it passes, while it is not stopped.
 */
data class LiveTest(val testCaseId: Int = 0, val status: String? = null, val stuck: String? = null)

/**
 * A test of a run the IDE follows, as its line shows it: its spec, its titles (`RunTest.title`), its `status`
 * (`running`, `paused` at a stop, `failed` while its failure is held too, then its result) and the `words` its line says
 * of it, which change with the stop it stands at though the status stays.
 */
data class RunLineTest(
    val uri: String = "",
    val title: List<String> = emptyList(),
    val status: String = "running",
    val words: String = "",
)

/**
 * The latest run a context reads; `checkedOut` differs from `branch` while the checked-out branch has no run.
 * `failures` counts the failed executions as the runs laid over it (a test re-run from the editor, a local run) leave
 * them, `failingTests` the tests among them, `alarm` whether the status item shows its alarm (the credentials'
 * `statusBarAlert` chooses), `resolved` the tests those runs fixed and `overlays` those runs. `live` is
 * the run in progress the context follows, the editor's own or one on its branch, `stream` `live` while the instance's
 * event stream is connected or `polling`, `updatedAt` when the latest run was last read (ISO 8601), and `liveTests` the
 * tests `live` began or ended until the latest run is read once it ended, `runTests` the tests of the runs the IDE
 * follows as their workers tell them (running or at a stop, then each result of a run that names no page on an
 * instance, until another run of the config begins), `reporterVersion` the version of
 * `@piwitests/reporter` the project installs (null when none is found), `baseline` the baseline chosen and what it
 * found, `branches` the branches a baseline can be chosen from, the default branch first.
 */
data class RunStatus(
    val root: String? = null,
    val branch: String? = null,
    val run: RunInfo? = null,
    val failures: Int = 0,
    val checkedOut: String? = null,
    val failingTests: Int? = null,
    val alarm: Boolean = false,
    val resolved: Int? = null,
    val overlays: Int? = null,
    val live: LiveRun? = null,
    val stream: String? = null,
    val updatedAt: String? = null,
    val liveTests: List<LiveTest>? = null,
    val runTests: List<RunLineTest>? = null,
    val reporterVersion: String? = null,
    val baseline: Baseline? = null,
    val branches: List<String>? = null,
)

/**
 * The run the workspace is compared with: `kind` `ladder` (the latest complete run of the checked-out branch, a CI run
 * first, else the default branch's, else the newest of any branch), `branch` (that `branch`'s latest complete run),
 * `run` (the run `runId`) or `local` (a developer's own runs only, laid over none when no complete one exists).
 */
data class BaselineChoice(val kind: String = "ladder", val branch: String? = null, val runId: Int? = null)

/** The baseline in force and what it found: `CI run #120 on feature/x`, ending with `(no run)` when it found none. */
data class Baseline(val choice: BaselineChoice? = null, val label: String? = null)

/** `piwi/setBaseline`: the baseline chosen for the context at `root`, read at once. */
data class SetBaselineParams(val root: String, val choice: BaselineChoice)

/**
 * The runs each context reads (`contexts`), and for each config no instance reads, which `contexts` leaves out, the tests
 * of the runs the IDE follows that its lines show (`runTests`).
 */
data class RunStatusResult(val contexts: List<RunStatus>? = null, val runTests: List<UnreadRunTests>? = null)

/** A config no instance reads, by its folder, and the tests of its runs the IDE follows that its lines show. */
data class UnreadRunTests(val root: String = "", val tests: List<RunLineTest> = emptyList())

/**
 * `piwi/ciSessionChanged`: a CI run of the branch a context reads, or of the checked-out branch, while it runs,
 * read-only: no control, share or hold reaches it, and its tests never stop, but a test held at its failure for its
 * project's controllers (`CiTest.held`), which **Let it go** ends (`piwi/ciLetGo`). `name` (`CI run #78`) and `summary`
 * (`12 of 40 tests · 1 failed`) are the words the IDE shows; `tests` lists the running ones, then the latest that
 * ended; `watchable` says a running test's lane can be watched in the IDE (`piwi/ciWatch`) or on the dashboard, from
 * its `watch` address. The last of a run says `ended`. The plugin keeps the latest of each `root` and `runId` until then.
 */
data class CiSession(
    val runId: Int = 0,
    val root: String? = null,
    val url: String = "",
    val name: String = "",
    val branch: String? = null,
    val startedAt: String? = null,
    val progress: CiProgress? = null,
    val summary: String = "",
    val tests: List<CiTest>? = null,
    val watchable: Boolean = false,
    val ended: Boolean = false,
)

/** How far a CI run is: its tests (`total`), those that ended (`done`) and of them `failed`, `flaky` and `skipped`. */
data class CiProgress(
    val total: Int = 0,
    val done: Int = 0,
    val failed: Int = 0,
    val flaky: Int = 0,
    val skipped: Int = 0,
    val status: String = "running",
)

/**
 * A test of a CI run: its describe blocks' titles then its own, its spec in the project and the 0-based line of its
 * `test(…)` call (null when the project holds no such spec), its Playwright project, `running` or its result, its
 * attempt, its worker's lane from 1 and its shard (null when the run names none); while it runs, the call it is at (`at`,
 * a CI position, never a stop) and its lane's view on the dashboard (`watch`, while the run can be watched), and while
 * it waits at its failure for the people who may control the run, its hold (`held`).
 */
data class CiTest(
    val title: List<String>? = null,
    val uri: String? = null,
    val line: Int? = null,
    val project: String = "",
    val status: String = "running",
    val retry: Int = 0,
    val lane: Int? = null,
    val shard: Int? = null,
    val at: CiPosition? = null,
    val watch: String? = null,
    val held: CiHeld? = null,
    val paused: CiPaused? = null,
    val pauseAsk: String? = null,
    val controls: CiControls? = null,
)

/**
 * A running CI test paused for the people who may control its project's runs, in the run page's words: where it stands
 * (`state`), by whom and until when (`pausedBy`, null when its worker names no end), the call it stopped before, its
 * place as the run names it (`place`) and in the project (`at`, which the place opens; null when the project holds no
 * such file), and that the CI job's own timeout still runs (`note`).
 */
data class CiPaused(
    val state: String = "",
    val pausedBy: String? = null,
    val call: String = "",
    val place: String? = null,
    val at: CiHeldAt? = null,
    val note: String = "",
)

/**
 * The controls the IDE offers on a CI lane (`piwi/ciControl`), as the service decides them for its watch of the lane:
 * `id` names the lane's state they follow, in which the IDE asks one, again only after a refusal; each `offered` one its
 * command (`pause`, `resume`, `end`), label and tooltip.
 */
data class CiControls(val id: String = "", val offered: List<CiControl>? = null)

data class CiControl(val command: String = "", val label: String = "", val title: String = "")

/**
 * `piwi/ciControl`: **Pause**, **Resume** or **End the test** (`command`) on the CI lane the IDE watches; the service
 * asks the instance on its watch of the lane, and answers with the instance's sentence or why not.
 */
data class CiControlParams(val root: String?, val runId: Int, val shard: Int?, val lane: Int, val command: String)

/**
 * A running CI test held at its failure for the people who may control its project's runs, in the run page's words:
 * which hold it is (`id`), where it stands (`state`), for whom and until when (`heldFor`, null when its worker names no
 * end), its error, its place as the run names it (`place`) and in the project (`at`, which the place opens; null when
 * the project holds no such file), that the CI job's own timeout still runs (`note`), and whether the IDE offers
 * **Let it go** (`letGo`: its watch shows the lane as a controller's), in the service's words (`letGoLabel`, and
 * `letGoTitle` its tooltip). The IDE asks it once per hold (`id`), again only after a refusal.
 */
data class CiHeld(
    val id: String = "",
    val state: String = "",
    val heldFor: String? = null,
    val error: String = "",
    val place: String? = null,
    val at: CiHeldAt? = null,
    val note: String = "",
    val letGo: Boolean = false,
    val letGoLabel: String = "",
    val letGoTitle: String = "",
)

/** Where a held CI failure is in the project: its file and 0-based line. */
data class CiHeldAt(val uri: String = "", val line: Int = 0)

/**
 * `piwi/ciLetGo`: **Let it go** on the CI lane the IDE watches, whose test is held at its failure; the service asks the
 * instance on its watch of the lane, and answers with the instance's sentence or why not.
 */
data class CiLetGoParams(val root: String?, val runId: Int, val shard: Int?, val lane: Int)

/** Where a running test of a CI run is: the call it runs (`title`), its file and 0-based line, and the words to show there. */
data class CiPosition(
    val title: String = "",
    val uri: String = "",
    val line: Int = 0,
    val character: Int? = null,
    val text: String = "",
)

/**
 * `piwi/ciWatch`: the IDE watches the lane of a running test of a CI session (`lane` and `shard` as its `CiTest` names
 * them), read-only, through the team instance's watch of the run with the editor's key, until `on` is false, its
 * session ends or the instance ends the watch; one at a time, another replacing it. Nothing it sends reaches the run.
 */
data class CiWatchParams(
    val root: String?,
    val runId: Int,
    val shard: Int?,
    val lane: Int,
    val on: Boolean,
    /** The layers the Worker tab shows beside the images (`calls`, `events`, `text`, `filmstrip`): `piwi/ciLayer`. */
    val layers: List<String>? = null,
    /** True asks the lane's worker for its page's text now, for a watch that takes `text`. */
    val text: Boolean? = null,
)

/**
 * `piwi/ciLayer`: a layer of the CI lane the IDE watches, one it asked for (`CiWatchParams.layers`), of the worker
 * `worker` (its index, as the instance names it) and the test `test` (its title): `layer` names which, and its fields
 * as `LaneLayerFields` says.
 */
data class CiLayer(
    val root: String = "",
    val runId: Int = 0,
    val shard: Int? = null,
    val lane: Int = 0,
    override val worker: Int = 0,
    override val test: String? = null,
    override val layer: String = "",
    override val log: LiveCallLog? = null,
    override val event: PageEvent? = null,
    override val at: Long? = null,
    override val text: LaneText? = null,
    override val refused: String? = null,
    override val thumb: LaneThumb? = null,
    override val data: String? = null,
) : LaneLayerFields

/**
 * `piwi/ciFrame`: a JPEG of the CI lane the IDE watches (`data`, base64), as its worker masked it, with its test's title
 * and the call it was taken at; or why no image shows now (`refused`); or why the watch ended (`ended`), its last word.
 */
data class CiFrame(
    val root: String = "",
    val runId: Int = 0,
    val shard: Int? = null,
    val lane: Int = 0,
    val data: String? = null,
    val test: String? = null,
    val call: String? = null,
    val refused: String? = null,
    val ended: String? = null,
)

/**
 * `piwi/runEnded`: a run the editor started ended and the latest run was read again with it: its counts, `fixed` the
 * tests failing before it that it passed, `stillFailing` and `newFailures` the titles (`login.spec.ts › logs in`, at
 * most five) of the tests it failed again and of those that were not failing before, with their counts. `repeat`, for
 * a run of each test several times (`RunTestsArgs.repeat`), says how many of those runs passed. `ref` is the ref of the
 * command that started it (`RunCommand.ref`), when the service still keeps it. `endedAtStop` is how many of `skipped`
 * were ended at a stop (End the test), null for none. `verdict` is the verdict in the service's words, as both clients
 * show it.
 */
data class RunEnded(
    val root: String? = null,
    val runId: Int = 0,
    /**
     * `editor`, a command built for this IDE; `terminal` or `runner`, a run started in a terminal or in the IDE's own
     * test runner that followed the IDE; `ci`, a CI run of the branch the service followed.
     */
    val origin: String = "editor",
    /** The branch a CI run ran on. */
    val branch: String? = null,
    val ref: String? = null,
    val url: String? = null,
    val passed: Int = 0,
    val failed: Int = 0,
    val flaky: Int = 0,
    val skipped: Int = 0,
    val endedAtStop: Int? = null,
    val fixed: Int = 0,
    val stillFailing: List<String>? = null,
    val newFailures: List<String>? = null,
    val stillFailingCount: Int? = null,
    val newFailureCount: Int? = null,
    val repeat: RepeatVerdict? = null,
    val verdict: VerdictWords? = null,
)

/**
 * A run's verdict in words: `title`, the run it names (`run #124`, `CI run #130 on feature-x`); `text`, what it changed
 * or its counts; `failing`, a warning; `always`, said whatever the run notifications setting; `actions`, `failures`,
 * `dashboard` and `rerun`, in order.
 */
data class VerdictWords(
    val title: String = "",
    val text: String = "",
    val failing: Boolean = false,
    val always: Boolean = false,
    val actions: List<String> = emptyList(),
)

/** How a run of each test several times went: `Passed 3 of 3`, `Failed 1 of 3`, and whether one of the runs failed. */
data class RepeatVerdict(val verdict: String? = null, val failed: Boolean = false)

/**
 * A failure of the latest run where it shows, its line followed through the edits since the run, or, with `state`
 * `fixed-locally`, a failure a later run passed, at its test's line (`executionId` and `runId` are then the passing
 * ones). `source` is `ci`, `own` (a run the editor started) or `local`, `state` `failing`, `edited` (the line the run
 * failed at changed since) or `fixed-locally`, `browserName` the Playwright project. `file` is the test's spec relative
 * to the Playwright config's folder, `status` `failed` or `timedOut`, `clusterId` and `clusterTitle` its failure
 * cluster, `owner` the test's owner, `isNew` whether it did not fail on this project in the latest complete run,
 * `duration` in milliseconds. `piwi/failuresChanged`
 * carries the list again when a line or a state changes.
 */
data class WorkspaceFailure(
    val uri: String? = null,
    /** The folder of the Playwright config the test belongs to, which runs it. */
    val root: String? = null,
    val line: Int = 0,
    val title: String? = null,
    val headline: String? = null,
    val executionId: Int = 0,
    val runId: Int = 0,
    val url: String? = null,
    val hasTrace: Boolean = false,
    val source: String? = null,
    val state: String? = null,
    val browserName: String? = null,
    val file: String? = null,
    val status: String? = null,
    val testCaseId: Int? = null,
    val clusterId: Int? = null,
    val clusterTitle: String? = null,
    val owner: String? = null,
    val isNew: Boolean? = null,
    val duration: Long? = null,
    val hasScreenshot: Boolean? = null,
    /** File an issue (`piwi/fileIssue`): on a failure with a cluster, of a team instance. */
    val fileIssue: Boolean? = null,
    /**
     * Whether its test has a flake suspect no experiment tested yet, and the failure is not the desktop app's own: Flake
     * Lab in the desktop app runs it.
     */
    val untestedSuspects: Boolean? = null,
    /** Go to the test: its `test(…)` line in its spec; null where its spec holds no one test of its title. */
    val test: EditorBreakpoint? = null,
    /** Verify ×3 with Piwi: its run by its location, three times; null where `test` is. */
    val verify: RunTestsArgs? = null,
    /** Debug with Piwi: the run that stops once at the line it failed through (`RunTestsArgs.debug`); null without. */
    val debug: RunTestsArgs? = null,
)

/**
 * The latest complete run a context reads: `origin` is what launched it (`ci`, `local`, `editor`…, null from an older
 * instance), `own` whether the editor started it, `startTime` ISO 8601, `url` its page in the dashboard.
 */
data class FailuresRun(
    val id: Int = 0,
    val branch: String? = null,
    val status: String? = null,
    val startTime: String? = null,
    val totalTests: Int = 0,
    val passedTests: Int = 0,
    val failedTests: Int = 0,
    val flakyTests: Int = 0,
    val skippedTests: Int = 0,
    val url: String? = null,
    val origin: String? = null,
    val own: Boolean? = null,
)

/** A run laid over the latest complete run, such as a test re-run from an editor; `own` when the editor started it. */
data class FailuresOverlay(
    val id: Int = 0,
    val origin: String? = null,
    val startTime: String? = null,
    val status: String? = null,
    val totalTests: Int = 0,
    val passedTests: Int = 0,
    val failedTests: Int = 0,
    val url: String? = null,
    val own: Boolean? = null,
)

/**
 * A node of the failures tree the service groups (`FailuresResult.tree`): the run, the runs laid over it, the groups and
 * the failures, under a `context` node per Playwright config when several have a run, runs laid over none or failures.
 * `kind` is `context`, `run`, `runs`, `overlay`, `group` or `failure`; `key` stays the same across answers;
 * `description` is a context's project and counts, a group's counts or a failure's place, after which a client adds the
 * age of `startTime` (a run's); `tooltip` its lines, plain text; `note` what a failure says about its run when that is
 * not the tree's run failing as it stands; `icon` one of `context`, `run`, `history`, `failed`, `passed`, `file`,
 * `cluster`, `owner`, `failing`, `edited`, `fixed`, `flaky`; `expanded` whether a node with children opens expanded; `url` the
 * page a run opens (a context's run too); `executionId` a failure's item in `FailuresResult.items`; `root`, on a
 * `context` node and a `run` node, the Playwright config's folder whose failures Re-run the failing tests runs from them
 * and whose baseline Compare with… chooses.
 */
data class FailureTreeNode(
    val key: String = "",
    val kind: String = "",
    val label: String = "",
    val description: String = "",
    val startTime: String? = null,
    val tooltip: List<String>? = null,
    val note: String? = null,
    val icon: String = "",
    val expanded: Boolean = false,
    val url: String? = null,
    val executionId: Int? = null,
    val children: List<FailureTreeNode>? = null,
    val root: String? = null,
    /** On a flaky test: its spec and the 0-based line of its `test(…)` call. */
    val uri: String? = null,
    val line: Int? = null,
    /** On a flaky test: what looks into it, its Flakiness tab first, offered in its menu. */
    val actions: List<PiwiCommand>? = null,
)

/** `piwi/failures`: `grouping` (`file`, `cluster`, `owner` or `flat`) is kept by the service for what it pushes after. */
data class FailuresParams(val grouping: String? = null)

/**
 * What a failures view shows (`state`: failures, clear, norun, unreachable, desktop-unproven, refused, no-project,
 * loading, disconnected) and the sentence it shows for it; null beside failures.
 */
data class FailuresView(
    val state: String = "failures",
    val message: String? = null,
    /** The actions the state's text links, in order, by their label and their id in each editor. */
    val links: List<FailuresViewLink> = emptyList(),
)

/** An action a failures view's state links: its label, and the command or action that runs it in each editor. */
data class FailuresViewLink(val label: String = "", val vscode: String = "", val jetbrains: String = "")

/**
 * `piwi/failures`: the failures, the baseline run of the one context that has a run, runs laid over none or failures
 * (`run`, null when a developer's own runs are read alone), the runs laid over it, newest first, when they were read
 * (ISO 8601) and the baseline chosen; then the tree in `grouping`, the run as its root names it (`runLabel`, with or
 * without a failure), how many tests still fail (`failing`) and what Re-run the failing tests runs (`rerun`, one run
 * per Playwright config). When several contexts have one, the tree holds a `context` node each, which carries its run,
 * and `run`, `overlays`, `baseline` and `runLabel` are null.
 */
data class FailuresResult(
    val items: List<WorkspaceFailure>? = null,
    val run: FailuresRun? = null,
    val overlays: List<FailuresOverlay>? = null,
    val updatedAt: String? = null,
    val baseline: Baseline? = null,
    val grouping: String? = null,
    val tree: List<FailureTreeNode>? = null,
    val runLabel: String? = null,
    val failing: Int = 0,
    val rerun: List<RunTestsArgs>? = null,
    val view: FailuresView? = null,
)

/** `piwi/runId`: the run id typed for A run by id… (`118`, `#118`); null in the answer when the text is not one. */
data class RunIdParams(val text: String)

data class RunIdResult(val runId: Int? = null)

/** `piwi/agentContext`: one block about a failure for a coding agent: the failure, its healing and its fix plan. */
data class AgentContextResult(val text: String? = null)

/**
 * Piwi's MCP server for the agent. `authorization` is how the agent is let in: `key`, by the key in `headers`;
 * `sign-in`, by the instance's OAuth the first time it connects (no `headers`); `none`, no key and none asked.
 */
data class McpServerDefinition(
    val label: String? = null,
    val url: String? = null,
    val headers: Map<String, String>? = null,
    val authorization: String? = null,
)

data class McpServersResult(val servers: List<McpServerDefinition>? = null)

/**
 * `piwi/renderSteps`: a steps document from Piwi Picker, rendered for the file at `uri`. `line` and `character` are
 * the caret (0-based), whose page expression the steps run on and whose line's indentation the code's lines after the
 * first take; with `imports` `separate`, the edit that adds the import lines the code needs and the file does not
 * bind comes in the result's `importEdit`, placed in the file's text before the code goes in, rather than as comments
 * in its `code`.
 */
data class RenderStepsParams(
    val uri: String,
    val steps: Any?,
    val line: Int? = null,
    val character: Int? = null,
    val imports: String? = null,
)

data class RenderStepsResult(val code: String? = null, val warnings: List<String>? = null, val importEdit: FileEdit? = null)

/**
 * `piwi/newTestFile`: where Record a new test file offers to create its spec, from the file or folder at hand (`uri`):
 * beside the spec at hand, else in the test folder of the config holding it (`testDir`, as Playwright resolves it),
 * named `recorded` with the suffix the suite's specs use, a name the folder does not hold yet.
 */
data class NewTestFileParams(val uri: String? = null)

/** The new spec's path (`uri`) and the folder of its config (`root`, a path); null with no config. */
data class NewTestFileResult(val uri: String? = null, val root: String? = null)

/**
 * `piwi/record`: open a browser through the Playwright of the file's config and write what is done there into the
 * file at `uri`, from the caret (0-based). `into` is `steps` (lines of the test the caret is in), `test` (a new test at
 * the caret) or `file` (a whole new spec). `project` names the Playwright project whose `use` options the browser
 * gets, `startUrl` the page it opens (a path on the `baseURL`, or a URL), `title` the test's, `page` the expression
 * the steps run on, and `language` the editor's display language (a BCP 47 tag) for the recorder's panel. `handoff`
 * names a test paused in a run the editor started that asked to record from there (`piwi/recordRequested`): the steps
 * are then recorded in that test's page, and written above the statement it is paused before.
 */
data class RecordParams(
    val uri: String,
    val line: Int,
    val character: Int,
    val into: String,
    val project: String? = null,
    val startUrl: String? = null,
    val title: String? = null,
    val page: String? = null,
    val language: String? = null,
    val handoff: String? = null,
)

/**
 * `piwi/recordRequested`: a test paused in a run the editor started (Piwi's pause bar at a breakpoint or at
 * `page.pause()`) asks to record from there, in the file at `uri`, before its 0-based `line`; `reason` is
 * `breakpoint` or `pause`. The plugin starts it with `piwi/record` naming `handoff`, asking nothing.
 */
data class RecordRequested(val handoff: String? = null, val uri: String? = null, val line: Int = 0, val reason: String? = null)

/** `piwi/declineRecord`: the plugin does not start the recording a test asked for, with why; the test goes on. */
data class DeclineRecordParams(val handoff: String, val message: String)

/**
 * Where the recorded block goes: its first line (0-based), whether that line is a new one inserted first (otherwise
 * a blank line the block takes the place of), and what every line of the block that is not empty starts with.
 */
data class RecordingPlacement(val line: Int = 0, val newLine: Boolean = false, val indent: String = "")

/** `piwi/record`'s answer: the session and where its block goes, or the sentence to show; `projects` to ask which. */
data class RecordResult(
    val ok: Boolean = false,
    val sessionId: String? = null,
    val message: String? = null,
    val projects: List<String>? = null,
    val placement: RecordingPlacement? = null,
)

data class StopRecordingParams(val sessionId: String)

/** `piwi/recordingCommand`: `pause` or `resume`. */
data class RecordingCommandParams(val sessionId: String, val command: String)

/**
 * A recorded step: in words, the 0-based line of `RecordingUpdate.code` it starts on, the locators verified for its
 * element (best first) and the index of the one written, and the project function it is part of, if any.
 */
data class RecordingStep(
    val words: String? = null,
    val line: Int = 0,
    val locators: List<String>? = null,
    val chosen: Int? = null,
    val functionName: String? = null,
)

/** What a reader of the recorded code should check about the step `step`, on the 0-based line `line` of the code. */
data class RecordingWarning(val step: Int = 0, val line: Int = 0, val message: String? = null)

/**
 * `piwi/recordingChanged`: what the recorded block holds now (`code`: its lines joined with `\n`, not indented) and
 * the session's `state` (`starting`, `recording`, `paused`, `stopped` or `failed`), with the edit that adds the import
 * lines the code needs whose names the file does not bind yet (`importEdit`, placed in the file's text as the service
 * holds it, the previous block included), its steps and warnings, and a sentence on what happened with the action it
 * offers.
 */
data class RecordingUpdate(
    val sessionId: String? = null,
    val uri: String? = null,
    val into: String? = null,
    val state: String? = null,
    val code: String? = null,
    val importEdit: FileEdit? = null,
    val steps: List<RecordingStep>? = null,
    val warnings: List<RecordingWarning>? = null,
    val message: String? = null,
    val command: PiwiCommand? = null,
)

data class PageCandidatesParams(val uri: String, val line: Int, val character: Int)

/** `piwi/recordPlace`: what Record here writes at a 0-based line of a file, for the intention that offers it there. */
data class RecordPlaceParams(val uri: String, val line: Int)

/**
 * `test`, a new test, past the file's imports, at the top level or between a describe's tests; `steps`, in a test's,
 * a hook's or another function's body; null where nothing offers it (a class body, the imports, a file that is no
 * script under a config's folder). `title` names the intention: `Piwi: record a test here…`.
 */
data class RecordPlaceResult(val place: String? = null, val title: String? = null)

/** A page expression the steps written at a position could run on, and why it is offered. */
data class PageCandidate(val expression: String? = null, val reason: String? = null)

/**
 * `piwi/pageCandidates`: the candidates, best first, the default, and where the position is: `test` (in the body of a
 * test's or a hook's callback), `function` (in the body of any other function or method), `class` (in a class body,
 * outside its methods) or `file` (anywhere else).
 */
data class PageCandidatesResult(
    val candidates: List<PageCandidate>? = null,
    val default: String? = null,
    val context: String? = null,
)

data class SelectionsParams(val uri: String?)

data class SelectionItem(val key: String = "", val name: String? = null, val count: Int = 0, val includesFile: Boolean = false)

data class SelectionsResult(val items: List<SelectionItem>? = null)

/**
 * `piwi/runSelection`: a saved selection to run, with the IDE's breakpoints, and started as the person chose (`headed`,
 * `holdFailures`), as in `RunTestsArgs`.
 */
data class RunSelectionParams(
    val uri: String,
    val key: String,
    val breakpoints: List<EditorBreakpoint>? = null,
    val headed: Boolean? = null,
    val holdFailures: Boolean? = null,
)

/**
 * `piwi/applyPick`: the edit that puts a locator picked while a run was paused at a breakpoint in place of the locator
 * chain its line holds. The file is `uri`, else `file`, a path relative to a Playwright config's folder as the run
 * reported it; `line` is 0-based.
 */
data class ApplyPickParams(val uri: String? = null, val file: String? = null, val line: Int, val locator: String)

data class EditPosition(val line: Int = 0, val character: Int = 0)

data class EditRange(val start: EditPosition? = null, val end: EditPosition? = null)

/** An edit of a file, as the language server protocol's `TextEdit`: `newText` in place of `range` (0-based). */
data class FileEdit(val range: EditRange? = null, val newText: String? = null)

/** The file found (null when none is) and the edit on its line; `edit` is null when the line holds no locator. */
data class ApplyPickResult(val uri: String? = null, val edit: FileEdit? = null)

data class ProjectRef(val id: Int = 0, val name: String = "")

/** `piwi/desktop`: the desktop app running on this machine; `url` is null when it does not run. */
data class DesktopResult(val url: String? = null, val projects: List<ProjectRef>? = null, val linked: ProjectRef? = null)

/**
 * `piwi/setCredentials`: the instance saved in the IDE, and, with `desktop`, the desktop app first while it runs,
 * on the project `desktopProject` names, else the one linked there to the folder. `baselines` are the baselines chosen
 * per context root, kept on this machine; when sent, a context they leave out reads the ladder. `environments` are the
 * environments chosen per context root, as `piwi/setEnvironment` answered them, kept on this machine; when sent, a
 * context they leave out runs with none. `failureSeverity` is the
 * severity of a failure's diagnostic (`error`, `warning`, `information` or `off`; `error` when null): a run on another
 * branch is a warning at most, and `off` publishes none while the tool window and the gutter still show the failures.
 * `mcpAuthorization` is how the agent signs in to Piwi's MCP server (`piwi/mcp`): `key`, with the connection's key, or
 * `sign-in`, through the instance's OAuth; `key` when null. `statusBarAlert` chooses which failures turn the status
 * item to its alarm (`RunStatus.alarm`): `new`, `any` or `never`; `new` when null.
 */
data class EditorCredentials(
    val serverUrl: String? = null,
    val apiKey: String? = null,
    val project: String? = null,
    val desktop: Boolean = false,
    val desktopProject: String? = null,
    val baselines: Map<String, BaselineChoice>? = null,
    val environments: Map<String, KeptEnvironment>? = null,
    val failureSeverity: String? = null,
    val mcpAuthorization: String? = null,
    val statusBarAlert: String? = null,
    val codeLens: String? = null,
    val locatorWarnings: Boolean? = null,
    val runningLines: String? = null,
)

/**
 * `piwi/desktopJob`, and the arguments of the client command `piwi.desktopJob`: ask the desktop app to reproduce
 * (`kind` `reproduce`) or bisect (`bisect`) the failure `executionId` of the instance the context at `root` reads, or
 * to run Flake Lab (`flake-lab`) on the test `testCaseId`.
 */
data class DesktopJobParams(
    val root: String = "",
    val executionId: Int? = null,
    val testCaseId: Int? = null,
    val kind: String = "reproduce",
)

data class DesktopJobResult(val ok: Boolean = false, val message: String? = null, val jobId: String? = null)

data class DesktopJobShare(val label: String? = null)

/**
 * `piwi/desktopJobChanged`: a job's `status` (`running`, `done`, `declined`, `expired`, `gone`), the sentence to
 * show, and `share` when its verdict can be shared on the instance (`piwi/shareDesktopJob`).
 */
data class DesktopJobUpdate(
    val jobId: String? = null,
    val kind: String? = null,
    val status: String? = null,
    val message: String? = null,
    val share: DesktopJobShare? = null,
)

data class ShareDesktopJobParams(val jobId: String)

data class ShareDesktopJobResult(val ok: Boolean = false, val message: String? = null, val url: String? = null)

/**
 * Where a worker of a run the IDE started stands stopped (`piwi/runSessionChanged`): why (`breakpoint`, `step`,
 * `pause`, `run-to`, `page-pause`, `failure`, `other`), the call about to run as Playwright titles it (at a failure, how
 * the test failed: `Failed: …`, its page held until any answer lets it end as it failed), its file's URI and 0-based
 * line and character, the locator it acts on, whether Piwi's pause bar shows in the page (`bar`, false in a headless
 * run), when it stopped, and who asked for it (`by`: `agent` for an agent's Pause, Step or Run to through the
 * service's MCP server; null for a person's or a breakpoint's).
 */
data class RunStop(
    val reason: String? = null,
    val title: String? = null,
    val uri: String? = null,
    val line: Int = 0,
    val character: Int? = null,
    val locator: String? = null,
    val bar: Boolean = false,
    val since: String? = null,
    val by: String? = null,
    /**
     * The stop calls for the person's attention while the IDE is out of sight, once: a held failure or a `page.pause()`
     * in a run launched here that no agent asked for, drives or holds.
     */
    val calls: Boolean = false,
    /**
     * Who drives the stop now, one at a time: the agent that asked for it or acted on its page, else the tool whose
     * person last acted on it. A person's action takes it from the agent. Null while nobody drives.
     */
    val driver: RunPresence? = null,
    /**
     * An action that runs in the test's window at this stop (`pick`, `record`, `assert`, `assert-region`), started from
     * the pause bar or as an intent: Escape on the view goes to the page, whose Escape it is. Null while none runs.
     */
    val acting: String? = null,
)

/**
 * A tool present on a run, a worker's page or a stop: a Runs window of Piwi Picker (`picker`), an editor (`editor`,
 * this IDE among them, `self`), the desktop app's window (`desktop`) or an agent through the service's MCP server
 * (`agent`), and its name as the service knows it (`Piwi Picker`, `an agent`).
 */
data class RunPresence(
    val kind: String? = null,
    val name: String = "",
    /** It is this IDE. */
    val self: Boolean = false,
)

/**
 * A test a worker runs: Playwright's id, its describe blocks' titles then its own, its spec and 0-based line, its
 * project, the retry (0 on the first attempt), and why it never stops (`cannotPause`), null when it can.
 */
data class RunTest(
    val id: String? = null,
    val title: List<String>? = null,
    val uri: String? = null,
    val line: Int = 0,
    val project: String? = null,
    val retry: Int = 0,
    val cannotPause: String? = null,
)

/**
 * `piwi/runTest`: a worker of a run began a test (`test-begin`, with `test`), or ended the test it began last
 * (`test-end`, with Playwright's `status` of it), each once, as it happens.
 */
data class RunTestEvent(
    val ref: String? = null,
    /** The folder of the run's Playwright config; null when no context holds it. */
    val root: String? = null,
    val worker: Int = 0,
    val type: String? = null,
    val test: RunTest? = null,
    val status: String? = null,
    /**
     * Of a `test-end` a worker said: whether `status` is the one the test was expected to end with (a `test.fail()`
     * test that failed is ok, one that passed is not); null for a worker that left, whose test ends `interrupted`.
     */
    val ok: Boolean? = null,
)

/**
 * A worker of a run, by Playwright's worker index: `running` a test, `stopped` before one of its calls, or `between`
 * tests; `pausing` once a Pause reached it until it stops; what its reporter takes at a stop (`takes`: the intents
 * `pick`, `record`, `assert`, `assert-region`, the queries `requests`, `mock`, `locator`, for a viewer outside the
 * page `view`, `input`, `input-clicks` and `pick-at`, `piwi/pickAt`, for an agent `agent` and `events`, `bind`,
 * `piwi/stopBind`, `end`, and `share`, `piwi/shareRun`), none for an older one.
 */
data class RunWorker(
    val worker: Int = 0,
    val parallelIndex: Int = 0,
    val state: String? = null,
    val test: RunTest? = null,
    val stop: RunStop? = null,
    val pausing: Boolean = false,
    val takes: List<String>? = null,
    /** Its reporter shows its page while its test runs: `piwi/laneView` watches its slot. */
    val watchable: Boolean = false,
    /** Its reporter sends the layers of its slot's view: the call log, the page's events, its text, the filmstrip. */
    val layers: Boolean = false,
    /** Its reporter brings the test's window to the front at a stop its pause bar shows (`front`, Show the browser). */
    val showsWindow: Boolean = false,
    /** While pausing, the call its test waits in, End the test ending it there (`give-up`); null otherwise. */
    val waiting: RunWaiting? = null,
    /** The tools that watch its page now, its slot's view or its stop's, each once; null while none does. */
    val watchers: List<RunPresence>? = null,
    /** Its reporter answers a trace ask: `piwi/openTrace` opens its running test's trace so far; null otherwise. */
    val traces: Boolean? = null,
    /** The open pages of its test while its slot is watched, from a reporter that lists them; null otherwise. */
    val pages: List<RunLanePage>? = null,
    /**
     * The page of `pages` the Worker tab's view of its slot shows in place of the one its test shows (`piwi/lanePin`);
     * null while it shows its test's. The service lets go of it as the page closes or another worker takes the slot.
     */
    val pinned: String? = null,
    /** Its running test waits for a person, at a host that shows such a wait (the desktop app); null otherwise. */
    val person: RunPerson? = null,
)

/** A test's wait for a person: what they are asked to do, and when it began (ISO 8601). */
data class RunPerson(
    val text: String = "",
    val since: String = "",
)

/**
 * An open page of a worker's slot: its id (`p1`, `p2`…), its address with its credentials hidden, its viewport (null
 * for a page without one), whether its test shows it, and how a row of them names it: `name` (host and path, at most 48
 * characters) and `size` (`1280×720`, null for a page without a viewport).
 */
data class RunLanePage(
    val page: String = "",
    val url: String = "",
    val width: Int? = null,
    val height: Int? = null,
    val shown: Boolean = false,
    val name: String = "",
    val size: String? = null,
)

/**
 * The call a pausing worker's test waits in: its title, its file and 0-based line (null when the worker names none),
 * when it began (`since`, ISO 8601; null when the worker cannot tell), and whether End the test gives it up at once.
 */
data class RunWaiting(
    val title: String = "",
    val uri: String? = null,
    val line: Int? = null,
    val since: String? = null,
    val endable: Boolean = false,
)

/**
 * `piwi/runSessionChanged`: a run the IDE started, by the ref of its command, with the folder of its Playwright config
 * and its workers connected now; the last one has `ended`, and a later worker of the ref starts a new session.
 * `terminal` marks a run started in a terminal, which found the service through its discovery file. `live` says how
 * the run stands on the team instance's live view (Share live), for a run whose reporter shares it, and `progress`
 * how far it is, as its own process says. `checkout` marks a job the desktop app runs in a throwaway checkout of a
 * commit, outside the workspace: its code is offered to copy (`StopCode.copy`), and the app stops it.
 */
data class RunSession(
    val ref: String? = null,
    val root: String? = null,
    val workers: List<RunWorker>? = null,
    val ended: Boolean = false,
    val terminal: Boolean = false,
    val runner: Boolean = false,
    val checkout: RunCheckout? = null,
    /** Who started the run when a person did not (`Started by Claude Code`, an agent's); null for a person's run. */
    val label: String? = null,
    /** What the run is called, as its command says (`RunCommand.name`); null for a run the service did not build. */
    val name: String? = null,
    /** Its command started and the run has not reached the service yet: shown as starting, with Stop. */
    val starting: Boolean = false,
    val live: RunLive? = null,
    val progress: RunProgress? = null,
    /** The run's page on the instance once its own process names it: its number there and its address. */
    val page: RunPage? = null,
    /** Hold failures: whether a failure no pause bar shows waits at its line; null for a run nobody attends. */
    val hold: RunHoldFailures? = null,
    /**
     * The tools that have the run open beyond this IDE: each Runs window that follows the runs, the desktop app's
     * window, and an agent that follows this run. Null while none does.
     */
    val presence: List<RunPresence>? = null,
)

/**
 * A run's Hold failures: whether a failure no pause bar shows waits at its line for an answer (`on`), and who said so
 * last (`by`: `start`, `person` or `agent`).
 */
data class RunHoldFailures(val on: Boolean = false, val by: String? = null)

/** The throwaway checkout a desktop app's job runs in: its commit's first 7 to 12 hex digits. */
data class RunCheckout(val commit: String = "")

/** A run's page on an instance: its number there (`#78`) and its address. */
data class RunPage(val id: Int = 0, val url: String = "")

/**
 * How far a run is, as its own process says: how many tests it holds (`total`), how many ended, each once by the
 * outcome of its last attempt (`done`, and of them `failed`, `flaky` and `skipped`, and of the skipped those ended at a
 * stop, `endedAtStop`, null from a reporter that predates the count), whether it still runs or how it ended (`status`:
 * `running`, `passed`, `failed`, `timedout`, `interrupted` or `other`), and its first failure once it ended (null for
 * none). Null for a run whose reporter predates it.
 */
data class RunProgress(
    val total: Int = 0,
    val done: Int = 0,
    val failed: Int = 0,
    val flaky: Int = 0,
    val skipped: Int = 0,
    val endedAtStop: Int? = null,
    val status: String = "running",
    val failure: RunFailure? = null,
)

/** A run's first failure: its test's title and its error's first line (null for none). */
data class RunFailure(
    val title: String = "",
    val error: String? = null,
)

/**
 * Share live: the run shared on the team instance its reporter reports to, as its workers say (`shared`), why it
 * cannot be (`refused`, null when it can be), its page there (`page`, for a teammate), how many views of its workers
 * are open there now (`viewers`), and why its sharing stopped though nobody asked (`stopped`, until it is shared
 * again).
 */
data class RunLive(
    val shared: Boolean = false,
    val refused: String? = null,
    val page: String? = null,
    val viewers: Int = 0,
    val stopped: String? = null,
)

/**
 * `piwi/shareRun`: Share live, the person's own choice after the plugin's warning: share the run of `ref` on the team
 * instance (`on`), or stop sharing it. Answered with what was done or why not. `scope` `window` shares this project's
 * runs until the person stops or the project closes, the run of `ref` too when one is named; off, it stops them all.
 */
data class ShareRunParams(val ref: String?, val on: Boolean, val scope: String? = null)

/**
 * `piwi/runLineChanged`: the line the status bar item shows of the runs the IDE follows, null once none is left: its
 * words (`Piwi: held at its failure · checkout.page.ts:12 · run #78 · 3 of 9 · 1 failed`), the state its icon shows
 * (`held`, `stopped`, `pausing`, `live`, `running`, `passed`, `failed`, `interrupted`), how many stops wait for the
 * person (`calls`), and, while a pausing test waits in a call, when it began (`since`).
 */
data class RunLineParams(val line: RunLine? = null)

data class RunLine(
    val text: String = "",
    val state: String = "running",
    val calls: Int = 0,
    val since: String? = null,
)

/** `piwi/shareWindowChanged`: whether this project's runs are shared live. */
data class ShareWindowParams(val on: Boolean = false)

/** `piwi/askToWatch`: a signed-in teammate asks to watch the run of `ref`, which is not shared live. */
data class AskToWatchParams(val ref: String? = null, val id: String? = null, val by: String? = null, val run: Int? = null)

/** `piwi/answerAsk`: the developer's Not now to an ask, which the teammate's page shows. */
data class AnswerAskParams(val ref: String, val id: String, val answer: String = "not-now")

/**
 * `piwi/holdRun`: Hold failures for the run of `ref`, as the person asks: on, a failure no pause bar shows waits at its
 * line; off, it goes on at once, one held now included. Answered with what was done or why not.
 */
data class HoldRunParams(val ref: String, val on: Boolean)

/**
 * `piwi/stopRun` (request, server to client): stop the run of `ref` this IDE started, as Stop the run does, as another
 * tool asks through the hub. Sent only to a client that said `stopsRuns`, never for a run started in a terminal.
 * Answered with `RunControlResult`: refused for a run this IDE did not start, saying where to stop it.
 */
data class StopRunParams(val ref: String = "")

/**
 * `piwi/runControl`: `pause` (every running worker without `worker`), `step`, `resume`, `finish`, `end` (the test
 * ends there, skipped, for a worker that takes it), or `run-to` with `place`, a line of the run's code (the stopped
 * worker, which `worker` names when several are). `since` names the stop it answers (`RunStop.since`): a worker past
 * it is not asked, `The test went on.` Answered with what was asked or why not.
 */
data class RunControlParams(
    val ref: String,
    val worker: Int? = null,
    val action: String,
    val place: EditorBreakpoint? = null,
    val since: String? = null,
)

data class RunControlResult(val ok: Boolean = false, val message: String? = null)

/**
 * `piwi/setRunBreakpoints`: the IDE's line breakpoints for the run of `ref`, in place of those it had, as lines of the
 * run's code.
 */
data class SetRunBreakpointsParams(val ref: String, val places: List<EditorBreakpoint>)

/**
 * `piwi/setBreakpoints`: the IDE's line breakpoints as it holds them now, sent as the service starts and as they
 * change: a run started in a terminal starts with them.
 */
data class SetBreakpointsParams(val places: List<EditorBreakpoint>)

/**
 * `piwi/setRunPairing`: where a run's picks go (`PIWI_EDITOR_SEND`, `<url>#<token>`), which the service names in its
 * discovery file for a run started in a terminal; null for none. The plugin gives it in the initialization options
 * (`runPairing`) as the service starts while a token is kept, and with this once it mints one.
 */
data class SetRunPairingParams(val address: String?)

/** `piwi/pausedPage`: an image of the page of a stopped worker (`what` is `image`). */
data class PausedPageParams(val ref: String, val worker: Int, val what: String = "image")

/**
 * A JPEG of a stopped page, in base64, without the pause bar, and the page's viewport in CSS pixels (`width`,
 * `height`), which `piwi/pickAt` names a point in; an older reporter names neither.
 */
data class PausedImage(val mime: String? = null, val data: String? = null, val width: Int? = null, val height: Int? = null)

/** The image; null when the worker is not stopped, has no page, or did not answer within 10 seconds. */
data class PausedPageResult(val image: PausedImage? = null)

data class PageViewParams(val ref: String, val worker: Int, val since: String, val on: Boolean)

data class PageInput(
    val type: String,
    val action: String? = null,
    val x: Double? = null,
    val y: Double? = null,
    val button: String? = null,
    val clickCount: Int? = null,
    val key: String? = null,
    val text: String? = null,
    val deltaX: Double? = null,
    val deltaY: Double? = null,
)

data class PageInputParams(val ref: String, val worker: Int, val since: String, val events: List<PageInput>, val release: Boolean = false)

/**
 * `piwi/driveStop`: the IDE's person takes the stop `since` names (`on`: an agent's actions there are refused until it
 * is given back), refused unless one of the IDE's views watches it, or gives it back (`on: false`, as **Interact**
 * goes off), whichever of the IDE's views drove it. The plugin sends only `on: false`: the person's first click, key,
 * wheel or pick on a view drives the stop. Answered with `RunControlResult`; giving back a stop the IDE did not drive
 * changes nothing.
 */
data class DriveStopParams(val ref: String, val worker: Int, val since: String, val on: Boolean)

data class PageFrame(val ref: String, val worker: Int, val since: String, val data: String? = null, val width: Int? = null, val height: Int? = null, val refused: String? = null)

/**
 * `piwi/laneView`: the IDE watches a worker's slot of a run (`lane`, its `RunWorker.parallelIndex`), running or stopped,
 * through its tests and the worker Playwright starts in its place, until `on` is false or the run ends; one at a time.
 */
data class LaneViewParams(
    val ref: String,
    val lane: Int,
    val on: Boolean,
    /** The layers the Worker tab shows beside the frames (`calls`, `events`, `text`, `filmstrip`): `piwi/laneLayer`. */
    val layers: List<String>? = null,
    /** True asks the lane's worker for its page's text now, for a watch that takes `text`. */
    val text: Boolean? = null,
)

/**
 * `piwi/lanePin`: the Worker tab shows the page `page` of the slot it watches (a `RunWorker.pages` entry's `page`) in
 * place of the one its test shows, its test's again when `page` is null. The view then takes no input at a stop.
 * Refused for a slot it does not watch, a worker whose reporter lists no pages, a closed page and a fifth page pinned.
 */
data class LanePinParams(val ref: String, val lane: Int, val page: String? = null)

/**
 * `piwi/openTrace`: **Open the trace so far** for the slot `lane` of the run `ref` (its `RunWorker.parallelIndex`): the
 * service starts Playwright's trace viewer, on the machine the run runs on, on the running test's trace up to now.
 * Answered with `RunControlResult`, its message said to the person; the trace's path never reaches the IDE.
 */
data class OpenTraceParams(val ref: String, val lane: Int)

/**
 * A layer of a watched lane (`@piwitests/core/live-layers`), of the worker `worker` (a retry runs in another), by
 * `layer`: the call its test is in (`calls`: `log`), something its page or its requests said (`events`: `event`, when,
 * `at`), the page's text or why none goes (`text`: `text` or `refused`), an image of the test's filmstrip, its JPEG in
 * base64 (`filmstrip`: `thumb`, `data`). Every text in it comes from the run: shown as plain text alone.
 */
interface LaneLayerFields {
    val worker: Int?
    val test: String?
    val layer: String
    val log: LiveCallLog?
    val event: PageEvent?
    val at: Long?
    val text: LaneText?
    val refused: String?
    val thumb: LaneThumb?
    val data: String?
}

/**
 * `piwi/laneLayer`: a layer of the slot the IDE watches, one it asked for (`LaneViewParams.layers`), of the worker
 * `worker` and its test `test` (Playwright's id; null for the text of a page no test shows).
 */
data class LaneViewLayer(
    val ref: String = "",
    val lane: Int = 0,
    override val worker: Int = 0,
    override val test: String? = null,
    override val layer: String = "",
    override val log: LiveCallLog? = null,
    override val event: PageEvent? = null,
    override val at: Long? = null,
    override val text: LaneText? = null,
    override val refused: String? = null,
    override val thumb: LaneThumb? = null,
    override val data: String? = null,
) : LaneLayerFields

/** The call a lane's test is in, as Playwright logs it: its title and place, how it stands, its log's last lines. */
data class LiveCallLog(
    val id: String = "",
    val call: LiveCall? = null,
    /** `running`, `passed` or `failed`. */
    val status: String = "",
    val lines: List<String>? = null,
    /** While it waits on a locator: how many elements match, and whether the first is enabled. */
    val target: LiveCallTarget? = null,
    /** How long it had run, in milliseconds. */
    val ms: Long = 0,
    /** The first line of the error it ended with. */
    val error: String? = null,
)

data class LiveCall(val title: String = "", val file: String? = null, val line: Int? = null)

data class LiveCallTarget(val count: Int = 0, val enabled: Boolean? = null)

/**
 * Something a lane's page or its test's requests said, by `kind`: `console`, `page-error` (`text`), `request-failed`
 * (`method`, `url`, `status`, `failure`), `request-pending` (`id`, `method`, `url`, `ms`, `done`), `backend` (`method`,
 * `url`, `status`, `level`, `text`), `api` (`method`, `url`, `status`, `ms`, `failure`), `dropped` (`count`).
 */
data class PageEvent(
    val kind: String = "",
    val text: String? = null,
    val method: String? = null,
    val url: String? = null,
    val status: Int? = null,
    val failure: String? = null,
    val id: Long? = null,
    val ms: Long? = null,
    val done: Boolean? = null,
    val level: String? = null,
    val count: Long? = null,
)

/** A lane's page as roles and names, masked: from the trace (`source: trace`) or read as asked; `cut` at its bound. */
data class LaneText(val call: String? = null, val source: String = "", val text: String = "", val cut: Boolean = false, val at: Long = 0)

/** An image of a lane's filmstrip: the call it ended (`call`), its title and its place in the strip (`index`, from 1). */
data class LaneThumb(val call: String = "", val title: String = "", val index: Int = 0, val width: Int = 0, val height: Int = 0, val at: Long = 0)

/**
 * `piwi/runningLine`, to a client that takes it (`runningLine` in its initialization options): the call the running
 * test of a slot is in, of the worker `worker`, for each slot `runningLines` in the credentials marks; or none (`call`
 * null) once the line goes: the test ended or stopped (a stop has a mark of its own), the worker left, the run ended or
 * the setting no longer marks the slot. Sent only when it differs from the last one sent for the slot, the lines that
 * changed together.
 */
data class RunningLine(val ref: String = "", val lane: Int = 0, val worker: Int = 0, val call: RunningCall? = null)

/**
 * The call a slot's running test (`test`, Playwright's id) is in: its title, and its place in the run's code (`uri` and
 * the 0-based `line`, as a stop's: mapped through the edits since the run started).
 */
data class RunningCall(val test: String = "", val title: String = "", val uri: String = "", val line: Int = 0)

/**
 * `piwi/laneFrame`: a frame of the slot the IDE watches, of the worker `worker` while its test `test` runs, or at the
 * stop `since` names; or why it has none now (`refused`). From a reporter that lists its pages, `page` names the page it
 * shows, and `pinned` says it is the one the view pins (`piwi/lanePin`).
 */
data class LaneFrame(
    val ref: String,
    val lane: Int,
    val worker: Int,
    val test: String? = null,
    val since: String? = null,
    val data: String? = null,
    val width: Int? = null,
    val height: Int? = null,
    val refused: String? = null,
    val page: String? = null,
    val pinned: Boolean? = null,
    /** The JPEG's bytes, of a frame the lane stream brought (`piwi/laneStream`): never on `piwi/laneFrame`. */
    @Transient val bytes: ByteArray? = null,
)

/**
 * `piwi/laneStream`: a byte stream of the frames of the lane the IDE watches (`piwi/laneView`), read on the machine the
 * service runs on, `GET url` with the token as `Authorization: Bearer`; each ask gives a new token and closes the stream
 * of the last one. While it is open, `piwi/laneFrame` carries no frame of it. Null `url` while the hub does not listen.
 */
data class LaneStreamResult(val url: String? = null, val token: String? = null)

/**
 * `piwi/pickAt`: the element under the point `x`, `y` of the page stopped at `since` (CSS pixels of its viewport: a
 * point of the image is `x * width / naturalWidth`), of the run's one stopped worker or `worker`, its locator sent
 * where the pause bar's pick goes (the Send to editor endpoint, then `piwi/applyPick`).
 */
data class PickAtParams(val ref: String, val worker: Int? = null, val since: String, val x: Int, val y: Int)

/**
 * The locator sent, with `ok`; null with why otherwise (no element there, an iframe, a stop the test went on from).
 * `taken`: whether an editor took the locator; null when the run's reporter does not say.
 */
data class PickAtResult(
    val ok: Boolean = false,
    val message: String? = null,
    val locator: String? = null,
    val taken: Boolean? = null,
)

/**
 * `piwi/hub`: the address of the service's hub, and, with `forwarded`, the loopback ports of the browser's machine a
 * client forwards to it, which it then takes in `Host` beside its own. The plugin names none: the platform has no
 * public API for Gateway's port forwarding.
 */
data class HubParams(val forwarded: List<Int>? = null)

data class HubResult(val url: String? = null, val forwarded: List<Int>? = null)

/**
 * `piwi/runsWindow`: the address of the Runs window the service's hub serves, a pass to it in its fragment, showing
 * the run `ref` first; null while the hub does not listen or the build has no Runs window.
 */
data class RunsWindowParams(val ref: String? = null)

data class RunsWindowResult(val url: String? = null)

/**
 * `piwi/openRunsWindow`, to a client that hosts the Runs window (`runsWindow` in its initialization options): a test of
 * the run `ref` waits for a person, who is asked `text`; the window opens at `url`, or comes forward.
 */
data class OpenRunsWindowParams(val ref: String? = null, val text: String? = null, val url: String? = null)

/**
 * `piwi/stopAction`: start an action at the stop `since` names (`RunStop.since`), of the run's one stopped worker or
 * `worker`: `pick`, `record`, `assert` and `assert-region` in the test's window (where the pause bar shows), `mock`
 * with `request`, a response `piwi/stopRequests` lists, and `front` (Show the browser), which brings the test's window
 * to the front where the pause bar shows. Answered with whether it started, or why not; the code of `assert`,
 * `assert-region` and `mock` comes in `piwi/stopCode`.
 */
data class StopActionParams(val ref: String, val worker: Int? = null, val since: String, val action: String, val request: Int? = null)

/** `piwi/stopRequests`: the responses the test stopped at `since` kept, for Mock a request. */
data class StopRequestsParams(val ref: String, val worker: Int? = null, val since: String)

/**
 * A response the stopped test's pages received for a fetch or an XHR request: what `request` names it by, its method,
 * URL (credential values hidden), status, MIME type (empty when it named none), its body's size in bytes as the
 * response said it (null when it did not) and when it finished, in ms after the test began. No header, no body.
 */
data class StopRequest(
    val id: Int = 0,
    val method: String? = null,
    val url: String? = null,
    val status: Int = 0,
    val type: String? = null,
    val size: Long? = null,
    val time: Double = 0.0,
)

/** The responses, oldest first; none, with `ok` false and why, when there is no stop to ask. */
data class StopRequestsResult(val ok: Boolean = false, val message: String? = null, val requests: List<StopRequest>? = null)

/**
 * `piwi/locatorAtCaret`: count on the page of the stop `since` names the locator at the caret's 0-based `line` of the
 * file at `uri`, outlined there where the pause bar shows; a null `uri` or `line` takes the outline down. At the stop
 * of a run that debugs a failure, while the failure's suggested locator is outlined, the stopped line is answered with
 * that locator and no count, and the outline stays.
 */
data class LocatorAtCaretParams(val ref: String, val worker: Int? = null, val since: String, val uri: String?, val line: Int?)

/**
 * The chain read on the line (counted or refused; null when the line holds none Piwi reads) and how many elements it
 * matches; why not, with `ok` false.
 */
data class LocatorAtCaretResult(val ok: Boolean = false, val message: String? = null, val locator: String? = null, val count: Int? = null)

/**
 * `piwi/stopCode`: code made at a stop (`assert`, `assert-region`, `mock`, and an agent's `steps` and `locator`, whose
 * edit replaces the stopped line's locator), from the IDE, Piwi Picker or an agent, for the IDE to write: `edits`, the import lines it needs then the block on a new line above the stopped statement, placed in the
 * file's text at `version` (null for the file as saved), made together as one edit; the block as written (`code`),
 * the 0-based line it goes on, the sentence to show and what its reader should check (`warnings`). With `copy`, the
 * code is offered to copy, never written: the stop is in a desktop app's throwaway checkout, and `message` says so.
 */
data class StopCode(
    val ref: String? = null,
    val worker: Int = 0,
    val since: String? = null,
    val action: String? = null,
    val uri: String? = null,
    val version: Int? = null,
    val line: Int = 0,
    val code: String? = null,
    val edits: List<FileEdit>? = null,
    val message: String? = null,
    val warnings: List<String>? = null,
    val copy: Boolean = false,
)

/**
 * `piwi/agents`: turn the service's MCP server for the agents of this machine on (`enabled`) or off; it answers its
 * streamable HTTP endpoint (`http://127.0.0.1:<port>/mcp`) and the bearer token an agent sends, null while it is off.
 */
data class AgentsParams(
    val enabled: Boolean,
    /** A new token (Reset the runs' MCP server token), the one before refused from then on. */
    val newToken: Boolean? = null,
)

data class AgentsResult(val url: String? = null, val token: String? = null, val message: String? = null)

/**
 * `piwi/stopBind`: at the stop `since` names, share the stopped worker's browser with Playwright's own tools until its
 * test ends (`on`), or stop sharing it; the answer names it and the command that joins it.
 */
data class StopBindParams(val ref: String, val worker: Int? = null, val since: String, val on: Boolean)

data class StopBindResult(
    val ok: Boolean = false,
    val message: String? = null,
    val name: String? = null,
    val command: String? = null,
)

/** The service's custom requests beside the language server protocol. */
interface PiwiLanguageServer : LanguageServer {
    @JsonRequest("piwi/fileSummary")
    fun fileSummary(params: UriParams): CompletableFuture<FileSummary?>

    @JsonRequest("piwi/testsForFile")
    fun testsForFile(params: UriParams): CompletableFuture<TestsForFile?>

    @JsonRequest("piwi/testAt")
    fun testAt(params: TestAtParams): CompletableFuture<TestAtResult?>

    @JsonRequest("piwi/testItems")
    fun testItems(params: TestItemsParams): CompletableFuture<TestItemsResult?>

    @JsonRequest("piwi/testRuns")
    fun testRuns(params: TestRunsParams): CompletableFuture<List<RunTestsArgs>?>

    @JsonRequest("piwi/coverage")
    fun coverage(params: UriParams): CompletableFuture<CoverageResult?>

    @JsonRequest("piwi/coverageFiles")
    fun coverageFiles(params: CoverageFilesParams): CompletableFuture<CoverageFilesResult?>

    @JsonRequest("piwi/coverageTests")
    fun coverageTests(params: CoverageTestsParams): CompletableFuture<CoverageTestsResult?>

    @JsonRequest("piwi/testCard")
    fun testCard(params: TestCardParams): CompletableFuture<TestCard?>

    @JsonRequest("piwi/runArgs")
    fun runArgs(params: RunTestsArgs): CompletableFuture<RunCommand?>

    /**
     * `piwi/followCommand`: a command given with `RunCommandArgs.follow`, answered with a ref of the service's own and
     * the run channel in its environment, its runs held to no failure since nobody attends them; null when the service
     * cannot follow it.
     */
    @JsonRequest("piwi/followCommand")
    fun followCommand(params: RunCommandArgs): CompletableFuture<RunCommand?>

    @JsonRequest("piwi/status")
    fun status(): CompletableFuture<StatusResult?>

    @JsonRequest("piwi/runStatus")
    fun runStatus(): CompletableFuture<RunStatusResult?>

    @JsonRequest("piwi/failures")
    fun failures(params: FailuresParams): CompletableFuture<FailuresResult?>

    @JsonRequest("piwi/runId")
    fun runId(params: RunIdParams): CompletableFuture<RunIdResult?>

    @JsonRequest("piwi/trace")
    fun trace(params: TraceParams): CompletableFuture<TraceResult?>

    @JsonRequest("piwi/screenshot")
    fun screenshot(params: TraceParams): CompletableFuture<ScreenshotResult?>

    @JsonRequest("piwi/fileIssue")
    fun fileIssue(params: TraceParams): CompletableFuture<FileIssueResult?>

    @JsonRequest("piwi/agentContext")
    fun agentContext(params: TraceParams): CompletableFuture<AgentContextResult?>

    @JsonRequest("piwi/mcp")
    fun mcp(): CompletableFuture<McpServersResult?>

    @JsonRequest("piwi/renderSteps")
    fun renderSteps(params: RenderStepsParams): CompletableFuture<RenderStepsResult?>

    @JsonRequest("piwi/newTestFile")
    fun newTestFile(params: NewTestFileParams): CompletableFuture<NewTestFileResult?>

    @JsonRequest("piwi/selections")
    fun selections(params: SelectionsParams): CompletableFuture<SelectionsResult?>

    @JsonRequest("piwi/runSelection")
    fun runSelection(params: RunSelectionParams): CompletableFuture<RunCommand?>

    @JsonRequest("piwi/desktop")
    fun desktop(): CompletableFuture<DesktopResult?>

    @JsonRequest("piwi/refresh")
    fun refresh(): CompletableFuture<Any?>

    @JsonRequest("piwi/refreshRun")
    fun refreshRun(): CompletableFuture<RunStatusResult?>

    @JsonRequest("piwi/desktopJob")
    fun desktopJob(params: DesktopJobParams): CompletableFuture<DesktopJobResult?>

    @JsonRequest("piwi/shareDesktopJob")
    fun shareDesktopJob(params: ShareDesktopJobParams): CompletableFuture<ShareDesktopJobResult?>

    @JsonRequest("piwi/record")
    fun record(params: RecordParams): CompletableFuture<RecordResult?>

    @JsonRequest("piwi/stopRecording")
    fun stopRecording(params: StopRecordingParams): CompletableFuture<Any?>

    @JsonRequest("piwi/recordingCommand")
    fun recordingCommand(params: RecordingCommandParams): CompletableFuture<Any?>

    @JsonRequest("piwi/pageCandidates")
    fun pageCandidates(params: PageCandidatesParams): CompletableFuture<PageCandidatesResult?>

    @JsonRequest("piwi/recordPlace")
    fun recordPlace(params: RecordPlaceParams): CompletableFuture<RecordPlaceResult?>

    @JsonRequest("piwi/applyPick")
    fun applyPick(params: ApplyPickParams): CompletableFuture<ApplyPickResult?>

    @JsonRequest("piwi/runControl")
    fun runControl(params: RunControlParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/shareRun")
    fun shareRun(params: ShareRunParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/answerAsk")
    fun answerAsk(params: AnswerAskParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/holdRun")
    fun holdRun(params: HoldRunParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/pausedPage")
    fun pausedPage(params: PausedPageParams): CompletableFuture<PausedPageResult?>

    @JsonRequest("piwi/pageView")
    fun pageView(params: PageViewParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/pageInput")
    fun pageInput(params: PageInputParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/driveStop")
    fun driveStop(params: DriveStopParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/laneView")
    fun laneView(params: LaneViewParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/lanePin")
    fun lanePin(params: LanePinParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/laneStream")
    fun laneStream(): CompletableFuture<LaneStreamResult?>

    @JsonRequest("piwi/ciWatch")
    fun ciWatch(params: CiWatchParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/ciControl")
    fun ciControl(params: CiControlParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/ciLetGo")
    fun ciLetGo(params: CiLetGoParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/openTrace")
    fun openTrace(params: OpenTraceParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/pickAt")
    fun pickAt(params: PickAtParams): CompletableFuture<PickAtResult?>

    @JsonRequest("piwi/hub")
    fun hub(params: HubParams): CompletableFuture<HubResult?>

    @JsonRequest("piwi/runsWindow")
    fun runsWindow(params: RunsWindowParams): CompletableFuture<RunsWindowResult?>

    @JsonRequest("piwi/stopAction")
    fun stopAction(params: StopActionParams): CompletableFuture<RunControlResult?>

    @JsonRequest("piwi/stopRequests")
    fun stopRequests(params: StopRequestsParams): CompletableFuture<StopRequestsResult?>

    @JsonRequest("piwi/locatorAtCaret")
    fun locatorAtCaret(params: LocatorAtCaretParams): CompletableFuture<LocatorAtCaretResult?>

    @JsonRequest("piwi/agents")
    fun agents(params: AgentsParams): CompletableFuture<AgentsResult?>

    @JsonRequest("piwi/stopBind")
    fun stopBind(params: StopBindParams): CompletableFuture<StopBindResult?>

    @JsonNotification("piwi/setCredentials")
    fun setCredentials(params: EditorCredentials)

    @JsonNotification("piwi/commandStarted")
    fun commandStarted(params: CommandStartedParams)

    @JsonNotification("piwi/commandEnded")
    fun commandEnded(params: CommandEndedParams)

    @JsonNotification("piwi/setBaseline")
    fun setBaseline(params: SetBaselineParams)

    @JsonRequest("piwi/environments")
    fun environments(params: EnvironmentsParams): CompletableFuture<EnvironmentsResult?>

    @JsonRequest("piwi/setEnvironment")
    fun setEnvironment(params: SetEnvironmentParams): CompletableFuture<SetEnvironmentResult?>

    @JsonNotification("piwi/declineRecord")
    fun declineRecord(params: DeclineRecordParams)

    @JsonNotification("piwi/setRunBreakpoints")
    fun setRunBreakpoints(params: SetRunBreakpointsParams)

    @JsonNotification("piwi/setBreakpoints")
    fun setBreakpoints(params: SetBreakpointsParams)

    @JsonNotification("piwi/setRunPairing")
    fun setRunPairing(params: SetRunPairingParams)
}

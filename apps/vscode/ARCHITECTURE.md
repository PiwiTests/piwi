# VS Code extension architecture

How the VS Code extension in `apps/vscode/` works: what it draws from each answer of the editor service, its views and
commands, recording, and its test suites. The rules are in [`AGENTS.md`](AGENTS.md). What the service answers, and why,
is in [`packages/editor/ARCHITECTURE.md`](../../packages/editor/ARCHITECTURE.md): this file describes only what the
extension does with it. It is reference material: open the section for the area you change.

## Contents

- [Overview](#overview)
- [Service, lenses and credentials](#service-lenses-and-credentials)
  - [Proxy and the log](#proxy-and-the-log)
- [Settings and stored state](#settings-and-stored-state)
- [Walkthrough](#walkthrough)
- [Coverage marks](#coverage-marks)
- [Failures view](#failures-view)
- [Runs](#runs)
  - [Run notifications and tests in progress](#run-notifications-and-tests-in-progress)
  - [Test runs as tasks](#test-runs-as-tasks)
  - [Running the test at the cursor](#running-the-test-at-the-cursor)
  - [How a run starts](#how-a-run-starts)
  - [Breakpoints](#breakpoints)
  - [Run control](#run-control)
  - [The Runs window](#the-runs-window)
  - [Code from a stop](#code-from-a-stop)
  - [CI runs of the branch](#ci-runs-of-the-branch)
- [Status bar](#status-bar)
  - [Compare with](#compare-with)
  - [Choose environment](#choose-environment)
- [Open in IDE](#open-in-ide)
  - [Debug in my editor](#debug-in-my-editor)
- [Send to editor](#send-to-editor)
- [Recording](#recording)
  - [Recording a test](#recording-a-test)
  - [Locator quick fixes](#locator-quick-fixes)
  - [Edits, recording from a paused test, and Stop](#edits-recording-from-a-paused-test-and-stop)
  - [Undo during a recording](#undo-during-a-recording)
- [Testing view](#testing-view)
  - [Test items](#test-items)
  - [Results and test runs](#results-and-test-runs)
- [Connect](#connect)
- [The pure half](#the-pure-half)
- [Keybindings](#keybindings)
- [Changelog](#changelog)
- [Screenshots](#screenshots)
- [Nightly suite](#nightly-suite)
- [Integration suite](#integration-suite)

## Overview

The extension is a thin client of the editor service. `npm run vscode:build` builds the service, then `build.mjs`
bundles the extension into `dist/extension.cjs` (esbuild, with `vscode` as an external module) and copies the service
beside it:

- `dist/piwi-language-server.cjs`, the service;
- the recorder's files the service looks for next to itself: `piwi-recorder-launcher.cjs`, `piwi-use-reporter.cjs`,
  `record-ide.js` and `record-ide-messages.json`.

`build.mjs` fails when one of these files is missing. What each file is:
[Build output](../../packages/editor/ARCHITECTURE.md#build-output) in the editor service's reference. The requests and
notifications named below: [Protocol](../../packages/editor/ARCHITECTURE.md#protocol), in the same reference.

**Glyphs.** Every command in `package.json` has a codicon from the concept table of
[editor-ux-coherence.md](../../proposals/editor-ux-coherence.md#appendix-a-the-concept-table-first-draft), checked by
hand against the codicons of VS Code 1.91 (`@vscode/codicons` 0.0.36), or a glyph of Piwi's own. VS Code draws them in
title bars, a view's inline row and a quick pick, not in the palette or a context menu. The stop's code actions show
their command's glyph in the choice among them (`STOP_ACTIONS.icon`). `tests/menus.test.ts` holds both. Piwi's own
glyphs are those of the product icon font the brand asset generator writes (`media/piwi-icons.woff`,
`contributes.icons`, ids of two segments as VS Code takes them): `$(piwi-mark)`, which the idle status item and the
failures view's run draw, the JetBrains plugin's flaky, Pause and watch, Stop sharing, reload, Assert a region, Mock a
request and unreachable glyphs (`$(piwi-flaky)`, `$(piwi-pause-watch)`, `$(piwi-stop-live)`, `$(piwi-reload)`,
`$(piwi-region)`, `$(piwi-mock)`, `$(piwi-unreachable)`), and Run to the cursor's
(`$(piwi-run-to-cursor)`, an arrow into a text caret as the JetBrains platform draws it), at one line weight.

## Service, lenses and credentials

`src/extension.ts` starts the service with `vscode-languageclient` and draws its answers.

**Each file's summary.** The extension asks `piwi/fileSummary` once per text version of a file and per drawing of the
files (`summaryOf`), and draws it in two places:

- A test's line goes to the gutter: an icon from `media/`, and a hover, from a hover provider on the line, with the
  test's card (`piwi/testCard`'s Markdown, waited for `CARD_WAIT_MS`, else the summary the service writes), **Run**
  (`piwi.runTests` with `SummaryLine.testCaseId`), **Open in dashboard** and **More…** (`testDecorations`,
  `testHoverMarkdown`, `TEST_HOVER_COMMANDS` in `src/glue.ts`). **More…**, the Testing view's gutter and item menus,
  its message menu, and the line number's menu with the view off (`editor/lineNumber/context`) open **Piwi: Show the
  test's actions…** (`piwi.testActions`): a quick pick of the service's list (`SummaryLine.actions`, `testLineAt`,
  `testActionPicks`, a separator with the service's words before each group), Run and Verify ×3 through
  `piwi.runTestAtCursor` and `piwi.verifyTestAtCursor` at the test's line, every other action its command. The Testing
  view's menus offer it on a test's item alone (`testId` names a spec's URI, then `\x1f`), and a menu's item is never
  replaced by the cursor's test (`testActionsAt`). A failing test gets the `piwi.failingTestBackground` color, and the line it
  failed at gets `piwi.failingLineBackground`. That line keeps its color after it changed since the run, and the
  service's summary says so. Each tint has a scrollbar mark of its own, opaque as the JetBrains schemes' error stripes
  (`piwi.*OverviewRuler`), and so do a recording's block, the execution point and a held failure.
- Every other line of the summary (the file's line, a locator's tests) is a CodeLens (`lensLines`), eight on a line at
  most, but a blank one, one outside the document and a line a stop's row draws; the JetBrains plugin's Code Vision
  draws the same rows, a stopped line's too.

The gutter is drawn with CodeLens turned off too (`decorateVisible`). `piwi/failuresChanged` and `piwi/coverageChanged`
draw the CodeLens and the gutter again, once for all the notifications of a 50 ms burst (`filesChanged`, `coalesced`
in `src/glue.ts`).

**The runs.** `piwi/runStatus` goes to the status bar: the tests still failing, those fixed locally since the latest
run (`failingTests`, `resolved`), and the run in progress (`live`). A notification that moves only the run in progress
leaves the CodeLens and the gutter as they are (`runsInFiles`). What the item shows: [Status bar](#status-bar).

**The service's commands.** The extension implements the commands the service names: `piwi.openInDashboard`,
`piwi.runTests`, `piwi.openTrace`, `piwi.openScreenshot`, `piwi.runCommand`, `piwi.copyText`,
`piwi.copyAgentContext` and `piwi.desktopJob`. `piwi.desktopJob` comes from a quick fix or from a flaky test's lens;
the job's updates (`piwi/desktopJobChanged`) show as notifications, with a button that shares the verdict.

**The credentials.** The connection is the instance (`piwi.serverUrl`), the project (`piwi.project`), the API key
(kept in `SecretStorage`), the choice of the desktop app, the baselines, `piwi.failureSeverity` (sent as
`failureSeverity`) and `piwi.mcpAuthorization` (sent as `mcpAuthorization`). The extension hands it to the service in
two ways:

- `piwi/setCredentials`, when a setting or the key changes: 250 ms after the last change of a burst, and only when the
  connection differs from the one last handed (`handChangedCredentials`), since each handing makes the service read
  everything again. The MCP servers are then asked again (`mcpServersChanged`).
- the initialization options of each start of the service (`handed`), since the client starts the service again after
  it stops unexpectedly.

**The MCP server.** Where the editor has `vscode.lm.registerMcpServerDefinitionProvider` (VS Code 1.101 and later),
the extension provides Piwi's MCP server through it. The API is looked up at run time: `engines.vscode` stays at the
oldest version `vscode-languageclient` supports, for Cursor and VSCodium. Once per machine, a notification says where
the server went, or, in an editor without that API, offers to copy its configuration (`offerMcp`).

**The runs' MCP server.** The service serves the runs this window starts to the agents of this machine
([Agents](../../packages/editor/ARCHITECTURE.md#agents)) while `piwi.serveRunsToAgents` says so: from the start (the
initialization options' `agents.enabled`), and as the setting changes (`piwi/agents`, sent too after each start of the
service for its address: `onDidChangeState`). The extension provides it beside Piwi's own, as the provider
`piwi.runs` (**Piwi runs**), an HTTP definition with the token as a bearer `Authorization` header (`runsMcpHeaders`),
changed as the service answers or tells (`piwi/agentsChanged`, `agentsHeard`). The token is the workspace's
(`agentsTokenKey`: `piwi.agentsToken <workspace>` in `SecretStorage`, made once) and the port the last one the service
listened at (`piwi.agentsPort`), both in the initialization options (`agents`), so **Piwi: Copy the runs' MCP server
configuration for agents** (`piwi.copyRunsMcpConfiguration`, `runsMcpConfiguration`, as an `mcpServers` entry for
Claude Code and Cursor or VS Code's `mcp.json`, `RUNS_MCP_FORMATS`) gives an agent outside the editor a configuration
that still connects after a restart, while the port stays free. When another program holds that port, the service
takes another with a new token and says so: the extension keeps both, and the provider's entry follows. **Piwi: Reset
the runs' MCP server token** (`piwi.resetRunsMcpToken`, after a modal warning) has the service take a new token
(`piwi/agents` with `newToken`), kept the same way.

### Proxy and the log

The service's environment is the extension host's, with the editor's proxy settings on top (`serviceEnvironment` in
`src/glue.ts`):

- `http.proxy` becomes `HTTPS_PROXY` and `HTTP_PROXY`, with a `Basic` `http.proxyAuthorization` as the proxy URL's
  credentials;
- `http.noProxy` becomes `NO_PROXY`;
- `http.proxyStrictSSL` turned off sets `NODE_TLS_REJECT_UNAUTHORIZED=0`;
- `NODE_EXTRA_CA_CERTS` passes through from the extension host's environment.

A setting left empty keeps the environment's own variable. A change of one of these settings starts the service again,
250 ms after the last change of a burst (`proxyChanged`). **Piwi: Open the log** (`piwi.openLog`) shows the client's
output channel, where `piwi.trace.server` writes the traffic with the service. **Piwi: Restart the editor service**
(`piwi.restartService`) stops the client and starts it again, after `restarting` as a proxy change does: the Failures
view's welcome offers it while the service does not answer, and so does **Read the instance and the configs again** when
it does not answer. A failed request reveals no output channel (`RevealOutputChannelOn.Never`): it is in the log, and
the status item and the view say the service is down. The client writes to the extension's own log channel
(`outputChannel`), which a restart keeps; a service whose first start failed starts again only with the window.

## Settings and stored state

The settings (`contributes.configuration` in `package.json`), in the groups and order of the editor service's settings
registry (`packages/editor/src/settings.json`), which `tests/settings.test.ts` holds them to with their scope, type,
default and choice labels (`enumItemLabels`). A team's options (`piwi.serverUrl`, `piwi.project`) and those a project
may set for itself (`piwi.failureSeverity`, `piwi.serveRunsToAgents`, `piwi.testExplorer`) are window-scoped; every
other one is each person's own, application-scoped, which a committed `.vscode/settings.json` cannot set:

| Setting                      | Values, default first                    | What it does                                                                                                |
| ---------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `piwi.serverUrl`             | a URL                                    | The instance. Connect writes it in the workspace settings.                                                  |
| `piwi.project`               | a project name                           | The project. Connect writes it in the workspace settings.                                                   |
| `piwi.breakpoints`           | `debug`, `always`, `never`               | Which test runs pass the editor's breakpoints ([Breakpoints](#breakpoints)).                                |
| `piwi.runHeaded`             | `false`, `true`                          | Every test run starts headed ([How a run starts](#how-a-run-starts)). Application scope.                    |
| `piwi.runHoldFailures`       | `auto`, `on`, `off`                      | Hold failures from each run's start ([How a run starts](#how-a-run-starts)). Application scope.             |
| `piwi.runNotifications`      | `always`, `failures`, `never`            | The notification at a run's end ([Runs](#runs)), `failures` by default.                                     |
| `piwi.runNotificationsScope` | `mineAndCi`, `mine`                      | Whether the branch's CI runs have one too ([Runs](#runs)).                                                  |
| `piwi.statusBarAlert`        | `new`, `any`, `never`                    | Which failures turn the status item red ([Status bar](#status-bar)). Application scope.                     |
| `piwi.hiddenMessages`        | `[]`, the `NOTICE_KEYS`                  | The service's notices and the extension's own messages **Don't Show Again** hid ([Runs](#runs)). App scope. |
| `piwi.failureSeverity`       | `error`, `warning`, `information`, `off` | The severity of a failure's diagnostic.                                                                     |
| `piwi.codeLens`              | `all`, `problems`, `off`                 | The lines the service gives above the code (`EditorCredentials.codeLens`). Application scope.               |
| `piwi.gutterIcons`           | `true`, `false`                          | Each test's outcome mark in the gutter; off, its line keeps the hover (`decorateTests`). Application scope. |
| `piwi.coverageMarks`         | `true`, `false`                          | The coverage marks ([Coverage marks](#coverage-marks)). Application scope.                                  |
| `piwi.locatorWarnings`       | `true`, `false`                          | The brittle locators' diagnostics (`EditorCredentials.locatorWarnings`). Application scope.                 |
| `piwi.failingTestTint`       | `true`, `false`                          | A failing test's and its failing line's background (`decorateTests`). Application scope.                    |
| `piwi.ciPositions`           | `true`, `false`                          | The CI positions at the ends of lines ([CI runs](#ci-runs-of-the-branch)). Application scope.               |
| `piwi.runningLines`          | `all`, `watched`, `off`                  | The running lines of your run (`EditorCredentials.runningLines`). Application scope.                        |
| `piwi.mcpAuthorization`      | `key`, `sign-in`                         | How the agent signs in to Piwi's MCP server. Application scope: a workspace cannot override it.             |
| `piwi.serveRunsToAgents`     | `true`, `false`                          | The runs this window starts served to agents (**Piwi runs**).                                               |
| `piwi.testExplorer`          | `true`, `false`                          | Piwi's tests in the Testing view ([Testing view](#testing-view)).                                           |
| `piwi.trace.server`          | `off`, `messages`, `verbose`             | The traffic with the service in the log.                                                                    |

What the extension stores:

- **`SecretStorage`**: the API key of each instance (`piwi.apiKey <url>`), the Send to editor token
  (`piwi.sendToken`) and the runs' MCP server's token of each workspace (`piwi.agentsToken <workspace>`). The old key
  slot shared by every instance (`piwi.apiKey`) is deleted once (`forgetSharedKey`).
- **Global state** (this machine): `piwi.walkthroughOpened`, `piwi.mcpOffered`, `piwi.sendPort`,
  `piwi.sharedKeyForgotten`, the pairing Piwi Picker was given by code (`piwi.pickerPaired`: when, and its browser)
  and when it was last heard from (`piwi.pickerHeard`).
- **Workspace state** (this machine and this workspace, never a file the team shares): the desktop app chosen with
  Connect and its project (`piwi.desktop`, `piwi.desktopProject`, `piwi.desktopOffered`), the baselines
  (`piwi.baseline`), the environments (`piwi.environments`), `piwi.failuresGrouping`, `piwi.followEditor`, a recording's choices
  (`piwi.recordStartUrl`, `piwi.recordPage`, `piwi.recordProject`), and the runs' MCP server's port
  (`piwi.agentsPort`).

The context keys the extension sets, which `package.json` reads in `when` clauses: `piwi.active`, `piwi.failuresView`,
`piwi.followEditor`, `piwi.hasCoverage`, `piwi.liveRun` (a run in progress the status bar counts has a page),
`piwi.recording`, `piwi.recordingPaused`, and the run control's `piwi.runActive`, `piwi.runPausable`,
`piwi.runStopped`, `piwi.runResumed`, `piwi.runCanShare`, `piwi.runCanEnd`, `piwi.runHoldable` (a live run has a Hold
failures) and `piwi.runPage` (a run named its page) ([Run control](#run-control)).

## Walkthrough

**Get started with Piwi** is the walkthrough (`contributes.walkthroughs`), which plays the editor service's onboarding
script (`@piwitests/editor/onboarding`, `onboarding.json`), as the JetBrains plugin's Get Started tab does: connect, the
failures, a run, a breakpoint stop, a recording, pairing Piwi Picker, the MCP server, and the settings.

- Each step's title, text and button are the script's, its button the action catalog's command in VS Code's words.
- Its media is the docs screenshot the script names, which `build.mjs` copies to `dist/walkthrough/`, or else a
  Markdown file of `walkthrough/`; `.vscodeignore` ships both.
- The MCP step comes in two forms: `piwi.mcpProvided`, set where VS Code lists Piwi's MCP server itself (1.101 and
  later), shows the one that says so.
- Each step is checked off by its completion events (`onContext:piwi.active`, `onView:piwi.failures`,
  `onContext:piwi.runStopped`, `onCommand:…`).

**The first-run queue.** The walkthrough comes first; the desktop app's offer and the MCP notice then share one turn per
window (`takeFirstRunTurn`), and one that does not get it keeps its flag unset for a later window. Where VS Code lists
the MCP server itself, the notice stays silent once the walkthrough opened.

The walkthrough opens once per machine (`piwi.walkthroughOpened` in global state), on the first activation in a
workspace that holds a Playwright config (`PLAYWRIGHT_CONFIGS` in `src/glue.ts`, the activation event's glob). It does
not open when `workbench.welcomePage.walkthroughs.openOnInstall` is off, nor in the integration suite's window
(`ExtensionMode.Test`). **Piwi: Get started** (`piwi.getStarted`) opens it again (`WALKTHROUGH`).

`tests/walkthrough.test.ts` holds the steps to the script, and checks that each names a contributed command or view, a
context key the extension sets, and a shipped Markdown file or screenshot, and that the settings step names every
setting of the registry.

## Coverage marks

Each visible file the service reads (C# files among them) is asked `piwi/coverage` once, and again after a
`piwi/statusChanged`. The answer is drawn as whole-line left borders (`coverageDecorations` in `src/glue.ts`):

| Lines                                                                         | Color                        | Style  |
| ----------------------------------------------------------------------------- | ---------------------------- | ------ |
| Lines tests ran                                                               | `piwi.coverageRunBorder`     | solid  |
| Executable lines no test runs                                                 | `piwi.coverageNotRunBorder`  | solid  |
| Lines changed since the coverage run                                          | `piwi.coverageChangedBorder` | dashed |
| In a file no test reaches, its uncovered changes (`CoverageResult.uncovered`) | `piwi.uncoveredChangeBorder` | solid  |

The four colors default to `COVERAGE_MARK_COLORS` in `@piwitests/core/coverage`, the first two the dashboard's, and
the JetBrains plugin's color schemes hold the same (checked by `apps/application/tests/unit/coverage-mark-colors.test.ts`). Every mark but the lines run also shows in the overview
ruler.

`piwi/coverageChanged` replaces a file's answer and draws it again, with the file's lenses. An edit asks for nothing:
the service pushes the marks it moved. The service's hover names the tests behind a line and ends on what the marks
mean, since VS Code shows no hover on a decoration's border. What the service computes:
[Coverage marks](../../packages/editor/ARCHITECTURE.md#coverage-marks) in the editor service's reference.

**Piwi: Show or hide the coverage marks** (`piwi.toggleCoverage`) hides or shows them, writing `piwi.coverageMarks` to the
user settings (shown by default). The command is in the palette only once a file showed marks
(`piwi.hasCoverage`), so a workspace without coverage shows nothing of it.

## Failures view

`src/failures-view.ts` is the **Failures** view of the **Piwi** panel (`viewsContainers.panel`), a `TreeView`.

**Where its failures come from.**

- It shows what `piwi/failuresChanged` pushes (`show`). A push is never answered with a read.
- It reads `piwi/failures`, with its grouping, 200 ms after the extension starts or after a `piwi/statusChanged`, and
  when the grouping changes.
- It is drawn again when a `piwi/runStatusChanged` moves the editor's own run in progress (`ownLiveRun`).

**Its nodes** are the tree the service grouped (`FailuresResult.tree`), drawn by `failureNodes` in `src/glue.ts` with
each run's age. From the top: the run, **Your runs since**, then the failures by file, cluster, owner or flat. The
editor's own run in progress shows on the run of its Playwright config (`liveRoot`). When several configs have something
to show, each has a node of its own (icon `root-folder`) above its tree. **Group the failures by…**
(`piwi.groupFailuresBy`) changes the grouping, kept in workspace state (`piwi.failuresGrouping`). How the service builds
the tree: [The failures answer](../../packages/editor/ARCHITECTURE.md#the-failures-answer) in the editor service's
reference.

**Actions.** A node's `contextValue` decides its inline actions and its context menu (`view/item/context` in
`package.json`):

- A failure: `piwi.failure.<state>`, then `trace`, `screenshot`, `agent` and `desktop` for what it offers.
  **Copy context for agent** asks `piwi/agentContext`.
- A Playwright config's node: `piwi.context`, with `failing` and `run`. It runs **Re-run the failing tests**,
  **Open in dashboard** and **Compare with…** for that config.
- A run's node runs **Compare with…** for its config (`FailureNode.root`).
- A flaky test: `piwi.flaky`. **Look into this flake…** (`piwi.lookIntoFlake`) lists its `FailureNode.actions` in a
  quick pick and runs the one chosen.

**Re-run the failing tests** (`piwi.rerunFailing`) runs `FailuresResult.rerun`, one run per Playwright config, or one
config's alone from its node (`failingRuns`), each started once the task before it ended (`untilRunEnds`, which follows a restart of the task under its ref), under a notification whose Cancel starts no more. **Run with Piwi** runs `failureRunArgs`. Both name the failure's config
(`root`). **Debug with Piwi** (`piwi.debugFailure`, on a failure whose `contextValue` says `debug`) runs the run the
service built for it (`WorkspaceFailure.debug`) once every file is saved, quietly (the service says why it refuses a
debug run); so does **Debug with Piwi** among a test's actions (`TestAction.kind` `debug`). **Verify ×3 with Piwi**
(`piwi.verifyFailure`) runs `WorkspaceFailure.verify`, and **Go to the test** (`piwi.goToFailureTest`) opens
`WorkspaceFailure.test`, each on a failure whose `contextValue` says `verify` or `test`. While the desktop app runs,
**Reproduce in the desktop app** and **Find the breaking commit in the desktop app** on a CI failure (`desktop`), and
**Run Flake Lab on its untested suspects in the desktop app** where `WorkspaceFailure.untestedSuspects` says
(`flakelab`), pass the job to `piwi.desktopJob`; **File an issue** (`piwi.fileIssue`, `issue`) asks `piwi/fileIssue`,
opening the cluster's page it answers or saying which ticket is linked already.

**The rest of the view.**

- The badge counts the failing tests (`FailuresResult.failing`).
- **Follow the active editor** (`piwi.toggleFollowEditor`, `piwi.stopFollowingEditor`, kept as `piwi.followEditor`)
  reveals the active file's first failure. It is in the title's `…` menu, worded by its state, with **Connect**,
  **Open settings** and **Open the log**; the run's actions are the title's icons.
- The commands that read the instance (Refresh the latest run, Open the latest run, Open in dashboard, Compare with…,
  Group by…, Run a saved selection…, Run the tests that reach this file) show in the palette and the view's title only while a
  context is connected (`piwi.active`); reached otherwise, from a key, each says why (`notConnectedNotice`): an instance
  that does not answer, in the service's sentence (that it is not running, or what reaching it failed on), with
  **Retry**, one still being read, or `NOT_CONNECTED` with **Connect**. Re-run the failing
  tests shows while the view lists failures (`piwi.failuresView == failures`), the instance answering or not.
  `tests/menus.test.ts` holds the gates.
- While the tree draws no node, the view says its state (`failuresViewEmpty`): for `clear`, `norun`, `unreachable`,
  `desktop-unproven`, `refused`, `no-project` and `loading` the view's message is the service's sentence and the tree
  a node for each action the state links (`FailuresView.links`), as VS Code hides the welcome under a message; for `disconnected` and
  `unavailable` (the service does not answer, read again when the client stops), the welcome content that follows the
  `piwi.failuresView` context key, with its buttons.
- The view's `getChildren` is in the API `activate` returns (`failureChildren`).

## Runs

### Run notifications and tests in progress

When a run started from the editor, or a CI run of the branch the service followed (`RunEnded.origin`), ends,
`piwi/runEnded` shows as a notification in the service's words (`RunEnded.verdict`, `runVerdict` in `src/glue.ts`,
`Piwi: CI run #130 on feature-x · 1 new failure (…)`), as the `piwi.runNotifications` setting allows (`always`,
`failures`, the default, `never`), a CI run's only while `piwi.runNotificationsScope` is `mineAndCi`, the default:

- a warning with **Re-run failing** when something fails, an information message otherwise;
- both with **Open the failures** (`piwi.failures.focus`) and **Open in dashboard**;
- the information, while the setting is `always`, with **Only on failure**, which sets it to `failures` where it is set
  (the workspace's value when it has one, else the user's) and says so in the status bar;
- each last with **Settings**, which opens the Settings editor at `piwi.runNotifications`.

A run with `repeat` (**Verify ×3**) is reported whatever the setting, as `Piwi: run #124 · Failed 1 of 3`, a warning
when one of the runs failed. A test held at its failure or stopped at `page.pause()` while the window is in the
background calls once, as the service says (`RunStop.calls`), as a warning with **Resume** and **Go to the stopped
line**, which reveals it with the focus (`attentionStops` in `src/run-control.ts`, `callAttention` in
`src/run-view.ts`); never a stop the person asked for, one an agent drives or holds, or a desktop app's job's. A `piwi/notice` is shown as a warning or an information message, as its severity says.
One with a `key` also offers **Don't Show Again**, which adds the key to `piwi.hiddenMessages` (`withHiddenMessage`,
one write after the other); a key that setting holds is not shown (`noticeShown`).

A test the run in progress runs has the `running` gutter icon (`media/test-running.svg`), then that run's result. The
ring spins in twelve steps a second (a CSS animation inside the SVG), and holds still when the system asks for less motion; VS Code's own
`workbench.reduceMotion` does not reach an image.
A test standing at a stop of a run the editor follows has the `paused` icon (`media/test-paused.svg`, two bars on the
pause bar's violet), and a held failure the `failed` one.
`runsInFiles` keeps the run's `liveTests` and the followed runs' `runTests`, so the files are drawn again as their tests
begin, stop and end, at most once a second (`filesRedraw`, `drawFiles` in `src/extension.ts`), and at once when the
latest run changes.

### Test runs as tasks

A test run carries its own ref (`RunCommand.ref`, also in its environment). It runs as a VS Code task (`runAsTask`):

- a `vscode.Task` of the `piwi` type (`taskDefinitions` in `package.json`, `{ type: 'piwi', ref }`);
- its command is a `ShellExecution` in the Playwright config's folder, named `playwright test` and its arguments, or,
  for a command whose arguments the service did not give, the command (`runTaskName` in `src/glue.ts`: a chain of
  `playwright test` whole, any other up to its first option, `piwi flake verify 12`);
- it runs in a dedicated terminal, shown and cleared.

Its start sends `piwi/commandStarted`, and `tasks.onDidEndTaskProcess` sends `piwi/commandEnded` with the exit code, on
every VS Code version and in every shell. **Tasks: Rerun Last Task** runs the same command with the same ref:
`tasks.onDidStartTaskProcess` sends `piwi/commandStarted` for it, and the service follows it as a rerun of a ref it
knows.

A command the service follows (`piwi.runCommand` with `RunCommandArgs.follow`: a Flake Lab line, a fix plan's
verification) is asked of `piwi/followCommand` and runs as a test run's task. A command without a ref (a trace viewer,
an install, a followed command the service did not answer) runs in a terminal instead (`runInTerminal`), reused per
folder and environment.

### Running the test at the cursor

Three commands, in the palette, in the **Piwi** submenu of the editor's context menu on a spec
(`piwi.editorContext` in `contributes.submenus`, the same sections in the same order as the JetBrains plugin's
`Piwi.EditorPopup`: run, record, a recording's controls) and under the editor title's Run button; the explorer's
**Piwi** submenu (`piwi.explorerContext`) runs a spec or the tests that reach a file, and records a new test file in a
folder or beside a file, as the JetBrains project view's does
(`editor/title/run`), the spec first. The title also holds Piwi's buttons by state (`editor/title`): Stop recording
while a recording runs, else a live run's controls ([Run control](#run-control)), else Record here on a spec, and in
its `…` menu the run's other controls and the recording's, each as the palette offers it. Each button has a glyph no
other command has, but Record here, which Resume recording shares (`tests/menus.test.ts`, and the nightly suite on a
spec):

- **Piwi: Run the test at the cursor** (`piwi.runTestAtCursor`);
- **Piwi: Verify the test at the cursor ×3** (`piwi.verifyTestAtCursor`);
- **Piwi: Run this spec** (`piwi.runSpec`), on a spec, with or without an instance.

Each asks `piwi/testAt` for the cursor and saves the spec when it has unsaved changes, as **Piwi: Debug the test at
the cursor** (`piwi.debugTestAtCursor`, in the editor's **Piwi** submenu and the palette) does before it runs the test
as Debug with Piwi. Then it runs through `runTests`
(`runTestAt`, `runSpec`): the test by its id when Piwi knows it, else by its location (`testAtRun` in `src/glue.ts`); to
verify, by its location, three times (`VERIFY_REPEAT`); the spec, every test of it by its path
(`TestAtResult.spec.location`). When there is no test, a message says so. The first two commands take a `{ uri, line }`
argument (`testLineArg`) for the test at another line: the notification after a recording names the line its block ends
on.

### How a run starts

Every test run takes the person's start options (`withRunStart` in `src/glue.ts`, `RunStartOptions`), read from
`piwi.runHeaded` and `piwi.runHoldFailures` at each run: `headed: true` when Run headed is on, `holdFailures` when Hold
failures is On or Off (Auto sends nothing, so the service decides). That covers every run through `runTests`, the
Testing view's and Verify ×3 included, and **Run a saved selection…**; a debug run (`RunTestsArgs.debug`) is sent as built.
**Piwi: Turn headed runs on or off** (`piwi.toggleRunHeaded`) and **Piwi: Hold failures from each run's start…**
(`piwi.setRunHoldFailures`) change them, and **Piwi: Run options…** (`piwi.runOptions`) offers both in a QuickPick, each written in the user's settings, which no workspace overrides (both are
application-scoped), and the status bar item's tooltip ends with them (`runStartLine`).

### Breakpoints

A test run passes the editor's breakpoints to the service (`breakpoints`) as the `piwi.breakpoints` setting says
(`breakpointsMode`, `runTakesBreakpoints`): `debug`, the default, a Debug with Piwi run alone (`RunTestsArgs.debugging`,
or a failure's `debug`: the Testing view's Debug profile, a test's Debug with Piwi, Debug with Piwi on a failure, a
debug link); `always`, every run through `runTests` and **Run a saved selection…**; `never`, none; an older `true`
or `false` reads as `always` or `never`. The breakpoints passed are the enabled `vscode.SourceBreakpoint`s in script files under
a Playwright config's folder (`runBreakpoints` in `src/breakpoints.ts`). A run with breakpoints stays headless unless
**Run headed** is on ([How a run starts](#how-a-run-starts)) or the service makes it headed for a reporter that stops at
none headless (`breakpointRunHeaded`), and its stops show in the editor as any headless stop does.

When the answer's environment carries `PIWI_PAUSE_AT` or `PIWI_RUN_CHANNEL` (a run the editor or Piwi Picker can
pause), or the command says the run pauses at a `page.pause()` (`RunCommand.pauses`), `startRun` adds the pairing
address as `PIWI_EDITOR_SEND`. It starts the send listener when it is not running, minting its token as **Pair with
Piwi Picker** does, but copies nothing. The listener takes the port Pair with Piwi Picker saved, else, while another
window holds it, any free one, which it does not save (`sendPairing` in `src/send-listener.ts`: only the pairing Piwi
Picker is given saves its port). A `RunCommand.notice` (a reporter too old for breakpoints) shows as a warning, once
per notice. The API `activate` returns gives the latest run's command (`lastRun`). What the service does with the
breakpoints: [Breakpoints and picked locators](../../packages/editor/ARCHITECTURE.md#breakpoints-and-picked-locators)
in the editor service's reference.

### Run control

`src/run-view.ts` shows and steers the runs started here (`registerRunControl`), with Piwi's own commands and no debug
session. The initialization options say so (`runControl: true`). What the service does:
[Run control](../../packages/editor/ARCHITECTURE.md#run-control) in the editor service's reference.

**Sessions.** The extension keeps the latest `piwi/runSessionChanged` of each ref until one says `ended`, or the service
stops (`onDidChangeState`). A run started in a terminal (`RunSession.terminal`) is one too: its stops say `run in a
terminal` (`pausedText`), and it has no Stop, its process being the terminal's (`ControlState.stoppable`).

**Commands.**

- **Pause** (`piwi.pauseRun`: the running workers of every run of the window) and **Stop** (`piwi.stopRun`, which
  terminates the ref's task), while a run is live; another tool's Stop through the hub reaches the same task
  (`piwi/stopRun`, `terminateRun`, answered with `stopRunAnswer`);
- **Resume**, **Step**, **Run to the cursor** (`run-to` the caret's line) and **Finish** (`piwi.resumeRun`,
  `piwi.stepRun`, `piwi.runToCursor`, `piwi.finishRun`), while a worker is stopped;
- **End the test** (`piwi.endTest`, `end`), at a stop whose worker takes `end` and is no failure (`canEnd`), else,
  while no stop can end and the command names none, where a Pause waits for the call a test runs (`give-up`, to the
  worker `endChoice` gives, naming no stop); the `piwi.runCanEnd` context key holds in both cases; with no key. The
  Piwi item names the call a Pause waits in, with how long it has run, and its menu offers End the test there.

All but Stop send `piwi/runControl`, those that answer a stop naming it (`since`); an answer with `ok: false` shows as
an information message. The commands show in the Piwi item's menu (`statusMenu`), after **Go to the stopped line**
(`piwi.showStop`, the stop `chooseStop` gives, its file shown with the focus), a held failure offering Resume without
Step or Finish (`ControlState.failed`); and in the palette and on keys while they apply: the context keys `piwi.runActive`, `piwi.runPausable` and `piwi.runStopped`, and
`piwi.runResumed` for two seconds after an answer (`RESUMED_KEY_MS`). The editor title shows, while no recording runs,
Pause (while no test is stopped) or Resume, Step, Finish and Stop (`piwi.runStoppable`) in the debug toolbar's order,
and its `…` menu every other control as the palette offers it; the editor's context menu holds a stop's controls while
a test is stopped and no recording runs, as the palette offers each (`0_piwi_run`, after VS Code's `navigation` group,
which a menu always sorts first). A run's task is named after the run (`RunCommand.name`, cut as `runTaskName` cuts),
and the choosers and the Watch chooser name a run by `runTitle` (`Run #78 · checkout.spec.ts:12`), with its ref while
another of the list reads the same, a worker's run only while several runs have workers to watch ([Running the test at
the cursor](#running-the-test-at-the-cursor)). A Stop while VS Code starts the task ends it once started
(`executing`), and a task that ends before its process started ends its command (`onDidEndTask`). The keys:
[Keybindings](#keybindings).

**A stop.** A stop opens its file at its line once (`stopKey`, `StopsShown`), one after the other, each waited for
`OPEN_MS` at most (a file that shows later takes no focus), and none that went on before its turn. It takes the focus,
decided as it opens, only as a stop of the worker slot (`parallelIndex`, which a worker restarted after a failure keeps)
the person is on, or while no other stop held had its file opened by the extension (its tab closed since or not) and no
Step or Run to the cursor from the editor waits for its slot's next stop (`RESERVED_MS` at most, while a worker of the
run holds the slot; another stop of that slot opening ends the wait, the stepped one not). The slot the person is on is
the one whose stop last took the focus, or that they last acted on: a control from the editor (counted as it is sent; a
refusal, `ok: false`, undoes what nothing changed since, each answer by its token, and no answer undoes nothing:
`refused`, `taken`), a code action (`piwi/stopAction`), or a press, a key, text, the wheel or a pick on the paused page
or the worker panel (`acted`, `actsOnPage`; a pointer moving or a release is not acting). Acting that ends a wait, and a
refusal, show the stops again (`changed`). A slot the worker panel watches is not the person's for that: the panel shows
its page whatever the focus, while the focus chooses the stop the keys and the cursor act on. A file that never opened
counts as none. It never opens over a panel in sight (the paused page view, the worker panel). With the focus, it opens
as a debugger's does, where the file shows already, else in the active group. Without it, the editor in use is left
alone: a file that shows already keeps its selection, so the keys still act on the stop at the cursor, and another opens
with `preserveFocus` in a group that is neither the active one nor a panel's, else in a new one at the right
(`asideColumn`). It is drawn as the execution point: `media/execution-point.svg` in the gutter, and the line's
background in `piwi.executionPointBackground` (the debugger's stack frame color by default), a held failure's in red
(`media/failure-point.svg`, `piwi.failurePointBackground`), with a hover that holds every control. A CodeLens above it
reads `pausedText` (`Paused · <title> · attempt N`, the attempt on a retry only) after `$(debug-pause)`, then Resume,
Step, Finish and **Write code…** (`stopLensControls`; Resume and Write code… at a failure), each naming its worker and
its stop; one whose stop went on says `the test went on.` (`targetStop`). The choice among several stops shows the same
text after `$(debug-pause)`; the hover and the paused page's caption show it as plain text. A key or a palette command,
for a control within `RESUMED_KEY_MS` of an answer and until another stop of that slot opens, acts on a stop of the
answered slot or on none, whatever the caret or another worker's new stop say, so a key pressed again answers no other
worker; else on the stop at the caret's line; else on the only stop whose file or page the person was shown; else it
asks (`stopsFor`, `StopsShown.choose`).

**Edits since the run started.** A run's lines are the documents as they stood when it started (`started`, else when it
is first heard, a rerun under the ref of a run that ended included: `heardSession`). `EditLog` keeps the edits that
move lines while a run is live or starting (`workspace.onDidChangeTextDocument`, `lineEditOf`). They bring a stop to
the line it stands on now (the mark, the lens, the caret's match), and the caret's line back to the run's for Run to
the cursor, which is refused on a line written since. An event of several changes (the code a stop made, its undo) is
read change by change in the document after them all (`linesAbove`), so the mark follows it.

**The paused page.** A stop with no pause bar (`bar: false`) that the worker panel does not show (`watches`: its slot,
in sight and watched) asks `piwi/pausedPage` and shows the JPEG in the paused page webview beside the
editor, as **Piwi: Show the paused page** (`piwi.showPausedPage`) does at any stop. One page per worker: it is titled
after the stop's worker as the worker panel is (`Piwi: worker N`), with the same tab icon (`workerPageIcon`). Both pages
hold the stop's controls, the stopped line's row (`stopLensControls`: Resume, Step, Finish, Write code…), as a toolbar
(`PausedPageView.controls`) the script draws from each state, or a script of its own draws on a page with no live view;
a press runs its command for the stop the page shows. Watch and Interact are checkboxes drawn as toggles with their
glyphs, named in the words both editors write (`page.watch`, `page.interact`), under one input rule (`INPUT_RULE`,
`page.input-rule`). The view keeps the stop it shows while that stop is held
(`StopsShown`). Once it went on after a Step or a Run to the cursor from the editor, the view says so and waits for
that slot's next stop while a worker of the run holds the slot, `RESERVED_MS` at most (`waitsUntil`: a timer asks
again then); otherwise it opens the first new stop no pause bar or worker panel shows, else the first such stop held.
A view already shown stays in its group. The webview takes images from `data:` only (`img-src data:`; a live view,
`blob:` too, for the worker panel's bytes) and its one style by nonce (`pausedPageHtml`). Where its worker takes `pick-at` and the image names its viewport (`picksOnImage`), a
click on the image picks the element under it: a script by the same nonce, the webview's only one, posts the click's
offset and the size the image is shown at, with which image it was on (`imageClickOf`); the extension maps it to the
page's CSS pixels (`pagePoint`) and asks `piwi/pickAt`, the locator going where a pick goes and the answer said under
the caption. A click on an image the view no longer shows picks nothing.

When the stop takes `view`, the compact **Watch** checkbox starts `piwi/pageView`; the service delivers
`piwi/pageFrame` through the existing language-client connection. `paused-page-client.ts` is bundled into
`dist/paused-page.js`, loaded by nonce from the panel's only local resource root. State updates use messages without
replacing the document, preserving focus. **Interact** is a separate opt-in for `piwi/pageInput`: clicks, scrolling and
typing, batched through the Runs window's input helper. It is offered, and its input sent, only once the service
accepted the watch (`acceptedPage`; with Watch on, the view's `live.input` follows it). Turning it on only routes
the input: the person's first click, key, text, wheel or pick drives the stop, in the service. Interact going off,
whatever turns it off, gives back the stop it was last on for (`interactOff`: `piwi/driveStop` with `on: false`,
`giveBackParams`); the extension never sends `on: true`. As Interact or Watch changes, the script sends the input
before it first, a click held back for a second one included (`ViewInputBatcher.finish`), then the release, then the
change, each change's message in the order they were made and the checkboxes left as the person set them meanwhile
(`toggle`); input made after a change waits for its message. Watch off, the panel hiding or closing and another
slot's stop give the stop back before the watch ends (`piwi/pageView` off), so the service hears the input, the
give-back and the watch's end in that order; a click held back as the panel hides goes with its document. Escape while
Interact is on turns Interact off the same way and focuses its checkbox, but goes to the page while an action runs in
the test's window there (the view's `acting`, from the stop's); Shift+click still picks. Help is collapsed.
Hiding, closing, showing another stop or resuming ends the watch; another worker's new stop does not. The panel
remembers Watch until closed. Interact stays on for the worker slot of the stop it was last on for (`interactOn`):
the slot's next stop shown while Watch stays on keeps it (`keepsInteract`), checked again and taking input once
that stop's watch is accepted. It goes off as it is unchecked or Escape is pressed, as Watch is turned off or
refused, as the panel hides or closes, at another slot's stop, at a stop that takes no input and as its run ends or goes
away (`changed`), so a rerun under the ref starts with it off.

**The worker panel.** **Piwi: Watch a worker's test** (`piwi.watchWorker`), **Piwi: Pause and watch a worker's test**
(`piwi.pauseAndWatch`, which then sends `pause` to that worker) and the status menu's Watch a worker's test open
**Piwi: worker N** (`src/worker-panel.ts`) on a worker whose reporter shows its running test (`RunWorker.watchable`,
`watchableWorkers`). It watches the worker's lane with `piwi/laneView` and reads its frames as bytes on the lane stream
`piwi/laneStream` names (`src/lane-stream.ts`: `node:http` and core's `runChannelReader`, each frame checked by
`readLaneStreamFrame` or `readLaneStreamLine`), `piwi/laneFrame` in base64 while the stream is not open. The image goes
to the webview as bytes (`ShownImage`), which its script shows through a `blob:` URL, revoking the one before. It draws them with the paused page's
HTML and script (`pausedPageHtml` with `lane`), its caption from `laneShown` and its image dimmed (`stale`) while it is
not of what the worker does now (`frameIsCurrent`). Each stop, and each stretch the worker runs between them, is a
view of its own (`shown`), so a message of the view before reaches nothing; at a stop, Interact's input and the pick on
a click name that stop, as on the paused page. The document stays the slot's: its script takes the next view's `shown`
from the state posted, the input made for the view before naming that one, so it goes nowhere, and keeps the layers
and the strip's images it holds. A new slot or CI lane draws a new document; closing the panel forgets the layers. Interact is offered, and its input sent, only once the service accepted the
watch (`accepted`, which the view's `live.input` follows). It stays on through the stops of the slot and the
stretches between them (`laneKeepsInteract`), and going off gives back the stop it was last on for (`interactAt`), as
on the paused page. A headless stop of the slot the panel watches, in sight, opens no paused page, and once the
service accepts the panel's watch of a slot (`WorkerPanelHooks.watching`), the panel takes that slot's headless stop
from the paused page, which closes with its Watch kept for its next stop (`takeSlot`); no stop's file opens over the
panel. A press, a key, text, the wheel or a pick there make the slot the person's; hiding or closing the panel, or its
watch ending (Watch off, a refused watch), shows the stops again (`WorkerPanelHooks`), a held headless stop it showed
offered to the paused page as a new stop is, the view closed or not. Each watch starts with
Interact off, and Interact goes off with the watch (Watch off, a refused watch, the panel hidden or closed, the run's
end), at another slot's view and at a stop that takes no input; the watch ends while the panel is hidden and starts
again as it shows (`pausedPageViewChange`). Once the watch is accepted, a row over the image lists the slot's pages
while its test has more than one open or the view pins one (`lanePagesRow`, from `RunWorker.pages` and
`RunWorker.pinned`, drawn by the page's script as `#pages`): a press sends `piwi/lanePin` for its page, or with no page
for **Follow the test** and for the page pinned, Interact going off first and the row off until the answer
(`pinAsking`); while a page is pinned, Interact and the pick are not offered.

**The running line and Piwi: Page.** The extension takes `piwi/runningLine` (`runningLine` in its initialization
options, `runningLines` in the credentials for `piwi.runningLines`): the line of the call each slot's running test is
in is drawn whole, in `editor.rangeHighlightBackground`, with `Worker 1 · <the call>` after it in the CodeLens color
(`RunningLines`, one per slot, the slots at one line in one mark, at the line it stands on now through `EditLog`, as a
stop's, drawn again on an edit of a file a line is told in, one pushed past the document's end and back included:
`tells`; the lines told together drawn once). It goes as the service says (the test ended or stopped, the setting no
longer marks it), as its run ends, and as the service starts again; the API `activate` returns gives the lines
(`runningLines`). The slot's `events` layer also goes, one line each in the worker panel's words, to the **Piwi: Page**
output channel, made as its first line comes, the test the slot's worker begins named once per attempt
(`PageLog`): only while the panel watches, as the layers do. It is a plain channel, never a log one, so no file of the
extension's log folder keeps it, and holds its last `MAX_PAGE_LINES` (`PageOutputLines`); a request said pending is
kept until it is answered, its test ends or `MAX_PAGE_PENDING` newer ones are.

**Open the trace so far.** Beside Watch and Interact, while the slot's worker runs a test whose reporter answers trace
asks (`canOpenTrace` of `@piwitests/run-model/stop`, the view's `trace`), the button posts `trace`; it and
**Piwi: Open the trace so far** (`piwi.openTraceSoFar`) send `piwi/openTrace` for the slot (`openTraceParams`). The
palette offers the command while the panel is the active editor (`activeWebviewPanelId`) and `piwi.runCanOpenTrace` is
set: the panel sets it, only as it changes, while its slot can open its trace and no ask of that slot waits
(`openTraceOffered`), so never on a CI run's lane, between tests or for an older reporter. One ask per slot at a time
(`TraceAsks`): a slot's button is off until the service answers its own ask, another slot's stays on and asks for its
own. Each answer shows as an information message, a warning when it is not `ok`, its worker named in front
(`Worker 1: …`, `traceAnswerText`) when the panel shows another slot by then. The service starts Playwright's trace
viewer on the machine the run runs on; the trace's path never reaches the extension. A CI run's lane has neither.

**Breakpoints during a run.** The enabled breakpoints go to each live run that takes them as they change
(`vscode.debug.onDidChangeBreakpoints`, the `piwi.breakpoints` setting) with `piwi/setRunBreakpoints`, as lines of the
run's code (`runPlaces`). A breakpoint the run was given, known by `vscode.Breakpoint.id`, keeps its line while it only
moved with the edits; another is mapped back through them. A run started here takes them as its start said
(`RunBreakpoints.takes`), one heard of but not started here, and one a terminal starts (`piwi/setBreakpoints`), with
`always` alone. They go only to a run whose places differ from those its
command started with or was last sent (`breakpointUpdates`), and once to a run as its first worker connects. The service
hears them as they stand too (`piwi/setBreakpoints`, as the service starts, as the Playwright configs change and as they
change, only when they differ): a run started in a terminal starts with them.

**A held failure** (`reason: 'failure'`) is `Held at its failure · <how it failed> · attempt N` after `$(error)`, with Resume alone
among its controls. A stop an agent asked for (`RunStop.by: 'agent'`) reads `Paused by the agent · <title>`.

**Who else is there.** The paused page's caption (`stopCaption`), the worker panel's (`laneShown`) and a stop's hover
(`stopPresence`) add who drives the stop (`driverText`, from `RunStop.driver`: `You drive this stop`, `An agent drives
this stop: your input takes control` where the stop takes input) and who else watches its page (`watchersText`, from
`RunWorker.watchers`, the editor itself named `you` and left out when alone); the paused page's caption follows them as
they change. The count's tooltip, leading the status item's, names the other tools that have each run open (`presenceText`, from
`RunSession.presence`). A click, key or wheel through Interact, or a pick, takes a stop from the agent; Interact going
off, Escape included, gives it back.

**Share with Playwright tools.** At a stop whose worker takes `bind` (`canShare`, the `piwi.runCanShare` context key),
the hover and the palette offer **Piwi: Share the stopped test's browser with Playwright tools**
(`piwi.shareWithPlaywright`). It warns first, in a modal, that any process of the user can then drive the browser
(`SHARE_WARNING`), and only a yes sends `piwi/stopBind`; the answer names the command that joins it
(`npx playwright cli attach piwi-<ref>-w<n>`), with **Copy the command** and **Stop sharing**. The browser is shared
until the test ends, never by an agent.

**Share live.** **Piwi: Share the run live on the team instance** (`piwi.shareRunLive`, while a run is live) shares a
run on the team instance its reporter reports to (`piwi/shareRun`, `RunSession.live`), for a teammate to watch from
the run page: the command's run, else the only one it fits, else the one chosen (`liveTarget`). The first share in the
window warns, in a modal, what goes out and to whom (`shareLiveWarning`), and only a yes sends it, a run its workers
have not said anything of yet included; a run known not to be shareable is asked without it, and the service says why.
Shared, the answer offers **Copy the run page's link** and **Stop sharing**. The status menu offers Share live to a run
that can be shared (the `piwi.runLiveOffered` context key), and the Live menu while one is (`piwi.runSharedLive`,
`piwi.windowSharedLive`; `piwi.liveMenu`, `liveMenu`): **Open the run page**, **Copy the run page's link** and **Stop
sharing…** for each shared run, **Stop sharing this window's runs…** while the window's are. The menu's Stop sharing
asks to confirm in a modal first (`stopSharingQuestion`), of the run as the menu showed it (`LiveMenuItem.question`),
whatever became of it while the menu was open; the palette's commands (`piwi.stopSharingRun`,
`piwi.stopSharingWindowLive`) stop at once. The Piwi status item itself shows the service's line of the window's runs
(`piwi/runLineChanged`, `runLineText`): where a test stands stopped, or the call a pausing test waits in and for how
long, the share and the views open of it, and how far the runs are (`$(error) Piwi: held at its failure ·
checkout.page.ts:12 · run #78 · 3 of 9 · 1 failed`), its state's glyph (`RUN_LINE_GLYPHS`), the warning background
while a stop waits for the person (`RunLine.calls`), from `RunSession.progress`, which the run's own process tells the
service: so it counts offline and with the desktop app, the line the JetBrains plugin's item shows. The runs' count
leads its tooltip (`progressItem`), and its menu offers Watch a worker's test and Open the run page. An agent's run ends it with its label
(`RunSession.label`, `· Started by Claude Code`), so it never reads as the person's own.

`src/run-control.ts` is the pure half, tested without an editor (`tests/run-control.test.ts`). The API `activate`
returns gives the sessions (`runSessions`), the lines drawn as the execution point (`executionPoints`), what the
paused page shows (`pausedPage`) and what the cursor's line says (`caretCount`).

### The Runs window

**Piwi: Open the Runs window** (`piwi.openRunsWindow`, in the command palette and inline on a live run's row of the
**Runs** view) opens one editor panel, `Piwi: Runs window` (`src/runs-window.ts`), which frames the page the service's
hub serves ([The Runs window's page](../../packages/editor/ARCHITECTURE.md#the-runs-windows-page)): every worker of
the window's runs live, with its timeline, its controls, Assist and Take over. The panel asks `piwi/runsWindow` for the
page's address, the run's ref when opened from its row, and keeps its page while hidden (`retainContextWhenHidden`).
Its document runs no script of its own: it frames the hub's origin alone (`runsWindowHtml`, `frame-src`). A remote
window maps the hub's port through `asExternalUri` first, and has the hub take the port it forwards to (`piwi/hub`'s
`forwarded`, `runsWindowHere` in `src/send-listener.ts`), as for the hub's listing.

The extension says `runsWindow` in its initialization options, so a stop no pause bar shows is offered to the person
there, and a worker that waits for the person (`waitForPerson`) opens the panel on its run, with the reporter's
sentence in a notification (`piwi/openRunsWindow`, once per wait).

### Code from a stop

What the service does: [Code from a stop](../../packages/editor/ARCHITECTURE.md#code-from-a-stop) in the editor
service's reference.

**The actions.** A stop's lens and hover also offer the code actions its worker takes (`RunWorker.takes`,
`stopActions`): **Pick a locator**, **Record**, **Assert** and **Assert a region** at a stop the pause bar shows,
**Mock a request** at any. The lens row above the stop offers them together as **Write code…**, after Resume, Step and
Finish (`stopLensControls`): Run to the cursor, End the test and each action are in its hover, so the row fits; the line's own lenses
give way while a stop shows (`executionPoints`, `stopsDrawn`). Each is a `piwi/stopAction` naming its stop. They are in the palette while a stop offers them
(`piwi.pickAtStop`, `piwi.recordAtStop`, `piwi.assertAtStop`, `piwi.assertRegionAtStop`, `piwi.mockAtStop`, the
`piwi.runCan…` context keys) and in the status bar's `$(code)` item, **Piwi: Write code at the stop…**
(`piwi.codeAtStop`); none has a key. Mock a request lists `piwi/stopRequests` in a quick pick, the latest first
(`requestPicks`: the method and URL, which it filters on, then the status, type, size or `no size`, and when it
finished).

**The code a stop makes**, from here or Piwi Picker (`piwi/stopCode`, which the initialization options ask for:
`stopCode: true`), is one workspace edit in its document, opened when it is not. It is made only in the version the
service placed it in (else the file as saved; otherwise a warning offers **Copy the code**). The block is revealed
without taking the focus, and its sentence said, as a warning with what its reader should check (`stopCodeNotice`).

**The count at the cursor.** While a stopped worker counts locators (`takes` holds `locator`), the end of the cursor's
line in the stopped file says how many elements the locator there matches on the stopped page
(`piwi/locatorAtCaret`, `CaretCounts`): asked 200 ms after the cursor settles, one request at a time, an answer the
cursor left dropped, asked again when the cursor comes back; `3 matches`, `no match`, a refusal for three seconds,
nothing on a line holding no locator. The cursor leaving the file takes the page's outline down.

### CI runs of the branch

`src/ci-view.ts` shows the CI runs of the branch while they run, read-only, as the service tells them
(`piwi/ciSessionChanged`; the service's side: [CI runs of the
branch](../../packages/editor/ARCHITECTURE.md#ci-runs-of-the-branch)). The extension keeps the latest of each run
until one says `ended`, or the service stops (`withCiSession`).

- **The CI Runs view** (`piwi.ciRuns`, in the Piwi panel while `piwi.ciRuns` holds) lists each run as `CI run #78`,
  its branch and progress beside it, then **Open run #78**, its running tests and the latest that ended (`ciNodes`). A
  running test opens the call it is at, else its spec; one whose run can be watched holds **Watch**, which opens its
  lane in the worker panel (`piwi.watchWorker` with `{ ci: CiLane }`, read by `ciLaneArg`), then **Watch on the
  dashboard**, which opens its lane's view on the run's page (`piwi.openInDashboard`), as does the warning of a Watch
  the editor cannot show. No node pauses, steers, shares or holds.
- **A CI lane in the worker panel** (`openCi`) is watched with `piwi/ciWatch` and drawn from `piwi/ciFrame`, titled
  `Piwi: CI run #78 · worker 2` (`ciLaneTitle`), captioned from the CI sessions (`ciLaneCaption`, which `ciChanged`
  follows, drawing again only when the caption, the watch or the held failure changed: `ciLaneRedraws`) and drawn by
  `pausedPageHtml` with `ci`: **Watch** alone, Interact hidden, no pick, and every message but `ready`, Watch, the
  layers' sections and the lane's buttons (`ci-command`) dropped in the extension too (`ciLaneTakes`), input answered refused. Why the
  watch ended (`ended`) or was refused shows under the caption, Watch then off.
- **A held or paused CI test** (`CiTest.held`, `CiTest.paused`, `ciLaneStop`) shows above the image in the service's
  words (`ciStopHtml`, filled again by the view's script on each state): where it stands and by or for whom, its call
  and place, and that the CI job's own timeout still runs; its place opens its line (`ci-place`, `ciStopPlace`). The
  lane's buttons are the service's, in its words: **Let it go** on a held failure (`piwi/ciLetGo`), else
  `CiTest.controls` (**Pause**, **Resume**, **End the test**: `piwi/ciControl`, `ciCommandParams`), with a Pause waiting
  or dropped said under them (`pauseAsk`). One is asked in each state of the lane (`CiAsks` of
  `@piwitests/run-model/ci`, by `ciLaneKey` and the state's `id`), the buttons off until that state changes, the lane
  shows anything new after the instance took the ask (`ciStopShown`), or the ask is refused; the answer shows under the
  caption while the lane stands in that state (`ciNoteStands`), a refusal as a warning too. The **CI Runs** view marks a held or
  paused test with its state (`ciNodes`). Another CI lane takes the watch's place on the service's side without an
  `on: false`; a local slot ends it, and so does a `piwi/ciWatch` the service never answered.
- **The lane's layers** show under the worker panel's image, a local slot's (`piwi/laneLayer`) and a CI lane's
  (`piwi/ciLayer`) alike: **Why it waits** (the call log's last lines, what the locator matches: `waitsView`), then
  **Events** (`eventLine`, the newest first, `MAX_LANE_EVENTS` at most, a pending request's line replaced in place),
  **Text** (the masked ARIA text, which the webview's Find searches: `enableFindWidget`) and **Filmstrip** (one image
  per call, a click showing it larger with its call's title). The watch asks for the call log and the events, and for
  the text and the filmstrip while their `<details>` is open (`laneLayersAsked`), changing them on the open watch once
  it was accepted; **Take the text again** sends `text: true`, and is off until the service answers (`textAsking`). The extension keeps them for the slot it shows
  (`withLaneLayer`, which keeps one image per call as the worker sends the strip again, and starts the call log and
  the strip anew for another test, another worker, a retry's, or an image placed at or before the strip's last of a
  call it does not hold) and posts its script the parts
  that changed, each JPEG once per document, the slot's (`laneLayersMessage`); the script sets every run text with
  `textContent`.
  A worker whose reporter sends no layers (`RunWorker.layers`) says so over them (`laneLayersNote`); a CI lane, whose
  instance and reporter say nothing of it, says until its first layer but the call log comes that an older one of
  either sends the images alone (`ciLaneLayersNote`). A change of the layers the service refused is not held as asked
  (`layersAfterAnswer`): the next change of the sections asks again.
- **The CI position** of each running test is a plain mark at the end of its line, in the CodeLens color, italic,
  with no gutter icon and no background (`ciPositionsIn`), its hover saying nothing waits there. The tests of several
  runs on one line share one mark.

The pure half is `src/run-control.ts` (`tests/run-control.test.ts`, "the CI runs of the branch").

## Status bar

The status bar item (`statusBarView` in `src/glue.ts`) speaks for one Playwright config (`statusContext`): the deepest
config folder that holds the active editor's file, else the first connected config, else the first the instance did
not answer or the desktop app did not prove itself to, else the first. It is drawn again from the answers it holds on `window.onDidChangeActiveTextEditor`.

**The alarm**, `statusBarItem.errorBackground`, is the service's (`RunStatus.alarm`), as `piwi.statusBarAlert`, sent in
the credentials, chooses: `new`, the default, only for a test a run this window started failed that the baseline does
not fail, until a run fixes it or the service restarts (it knows its own runs, `ownRuns`, while it runs), so a CI
failure or a teammate's is counted but never red; `any`, any failing test;
`never`. A run in progress is never the alarm.

**The editor's own run in progress** is counted from its own process's events (`RunSession.progress`, the run
control's sessions, `withOwnProgress`) when its run session says them, before the instance hears them; any other run
in progress, CI's and the branch's, as the instance counts it (`RunStatus.live`). Once the session ended, the count it
told last stays while the instance's is behind it (`OwnRunCounts`), until the instance's reaches it, the instance says
the run is finalizing or another run takes the ref, so the count never goes back. While the window's runs count from
their own events, with or without an instance, the item shows the service's line of them instead (`runLineText`).

**A click** opens the status menu (`piwi.statusMenu`, `statusMenu` in `src/glue.ts`): a quick pick in the JetBrains
popup's sections, each row titled by the action catalog and offered only where its command acts, from the context keys
this extension last set (`src/context-keys.ts`, since VS Code reads none back). Its first row, which Enter picks, is
the item's own action (a recording's controls follow it), which depends on the state:

- a test is stopped: **Go to the stopped line** (`piwi.showStop`), then the connected state's action;
- connected: `piwi.refreshRun` (`piwi/refreshRun`), with the item's icon spinning meanwhile (`refreshingText`) unless
  it shows the runs' line;
- the instance does not answer (`problemKind: 'unreachable'`, the `retry` action): **Piwi: Read the instance and the
  configs again**, its tooltip linking it, **Piwi: Restart the editor service** and **Piwi: Connect…**;
- the desktop app did not prove its token (`problemKind: 'desktop-unproven'`, **Piwi: restart the desktop app**, the
  `retry` action): **Piwi: Read the instance and the configs again**; the service also reads it again as the restarted
  app rewrites its discovery file;
- not connected: **Piwi: Connect…**;
- the editor service's start failed, or the client stayed stopped `SERVICE_DOWN_MS`, as when it gave up starting it
  (`serviceDownView`, `Piwi: not running`; a restart's stop is shorter): **Piwi: Restart the editor service**, the
  tooltip offering **Open the log**;
- no Playwright config found: nothing.

**The tooltip** is a trusted `MarkdownString` whose commands are `STATUS_TOOLTIP_COMMANDS`. It holds, in order:

- the counts and the branch, and the config it speaks for when there are several (`StatusResult.contexts[].label`),
  with the tests the failed results are when a test failed on several Playwright projects (`2 failed (1 test)`);
- the baseline, the local runs with what they fixed and the tests failing after them (the item's count), and the run
  in progress;
- when the run was read, `Updated 12 s ago · live` or `· read every minute` (`relativeTime`, written again every
  30 s);
- the instance and where its address comes from, the reporter version the project installs (`reporter 0.47.0`), and
  a hint when the desktop app runs but is not in use, or was chosen but does not run;
- links to `piwi.openRun`, `piwi.openInDashboard` and `piwi.compareWith`, to `piwi.connect` only while not connected,
  to `piwi.refresh` (**Retry**) while the instance does not answer, and to `piwi.showFlakyTests` with the config's folder while the
  failures view lists flaky tests for it (`flakyTestsByRoot`; the view draws the item again once it has read its tree),
  which selects and opens that config's **Flaky in this run** group (`FailuresView.revealFlaky`).

**Piwi: Open the latest run** (`piwi.openRun`) is in the palette too.

### Compare with

**Piwi: Compare with…** (`piwi.compareWith`, also in the failures view's title bar and in the tooltip) picks the
baseline of a config: the one of the node it runs from, else the active file's. The choices (`baselinePicks` in
`src/glue.ts`) are the default ladder, each branch of `RunStatus.branches`, a run by its id (typed in an input box and
read by `piwi/runId`), and the local runs only.

The choice is kept in workspace state (`piwi.baseline`, by config folder, the ladder as no entry: `withBaseline`) and
sent with `piwi/setBaseline`; the credentials carry the whole map (`baselines`). The tooltip and the view's run node
name the baseline (`baselineLine`); with the local runs alone, the run node reads `Your local runs`. What the ladder is:
[Latest run and baseline](../../packages/editor/ARCHITECTURE.md#latest-run-and-baseline) in the editor service's
reference.

### Choose environment

The environment item (`piwi.environment`, beside the status item) shows the environment the runs of the active file's
config are for, or nothing when that config shows none; with the active file in no config, the first config's that
shows one (`environmentItem` in `src/glue.ts`, from `StatusResult.contexts[].environment`), a lock and the warning
background for a protected one. A click, or **Piwi: Choose environment…** (`piwi.chooseEnvironment`, in the palette
while a context is connected or the item shows: `piwi.environmentShown`), offers that config's choices as
`piwi/environments` answers them, **None** first, also for a config whose instance or project cannot be read now but
that has an environment chosen. `piwi/setEnvironment` answers the choice the config holds (`KeptEnvironment`: the
environment with its instance and project), which is kept in workspace state (`piwi.environments`, by config folder,
none as no entry: `withEnvironment`); the credentials carry the whole map (`environments`). What a run for an
environment gets, and the confirmation a protected one asks:
[Environments](../../packages/editor/ARCHITECTURE.md#environments) in the editor service's reference.

A run for a protected environment (`RunCommand.protected`) is confirmed for that run alone, and its task says so in its
definition (`protected`). **Tasks: Rerun Last Task** cannot be kept from starting it again: the extension ends such a
task as it starts (`tasks.onDidStartTask`) and says to start it from Piwi. That is a known limit: the task's shell has
started by then, and Playwright may have begun before the task ends.

## Open in IDE

The dashboard's **Open in IDE** reaches the extension through a URI handler (`vscode.window.registerUriHandler`, the
`onUri` activation event). The link is
`vscode://piwitests.piwi/open?file=<path as the run reported it>&line=&column=&root=`, built by the dashboard's
`buildVscodeExtensionUrl`.

`resolveOpenFile` in `src/glue.ts` finds the file as the service finds a run's path. It looks under `root` when that
lies in a workspace folder, then under the Playwright configs' folders, then under the workspace folders, and never
returns a file outside the workspace folders. The file opens at the 1-based line and column. When this window holds no
such file, a warning says so: VS Code hands the link to the window focused last.

### Debug in my editor

A link with `debug=1` (`isDebugLink`) also names the test's spec (`spec`), its title after its describe blocks'
(`test`), its Playwright project (`playwrightProject`) and the failed execution (`execution`). `src/debug-link.ts`
reads it field by field (`debugLink`): `debug` must be `1`, the line, column and execution positive whole numbers, the
title and the project plain text (no control character, `[`, `]`, `<`, `>`, backtick or backslash; a project no shell
expands), a path without `..` nor a network share, and no field twice. `debugFiles` finds both files as an open link's
are, then follows every symbolic link: each must be in a workspace folder and under a Playwright config's folder, the
failing one a script file, the test's a spec. A refusal is a warning, and nothing opens or runs.

`src/debug-from-link.ts` opens the failing line, then asks in a notification (`debugPrompt`, never modal). Only
**Debug** runs anything: the spec saved, `runTests` with `RunTestsArgs.debug` (the failing line, the title, the
project, the execution), so the editor's breakpoints go with it as for every run; the service says why it builds
none. The failing line is the run's own breakpoint, kept by the service until the stop
([A run that debugs a failure](../../packages/editor/ARCHITECTURE.md#a-run-that-debugs-a-failure)), so nothing is
added to `vscode.debug.breakpoints`. The API `activate` returns takes a debug link with its prompt answered
(`openDebugLink`), for the integration suite.

## Send to editor

`src/send-listener.ts` is the Send to editor endpoint: `POST /piwi/send` on `127.0.0.1`, on the port kept in global
state (`piwi.sendPort`), with the token from `SecretStorage` (`piwi.sendToken`).

- **Where it listens.** A window with no listener takes the saved port, else the first free pairing port of
  `VSCODE_PAIRING_PORTS` (7247 to 7251, where Piwi Picker's **Pair** looks), as it starts and every 10 s after
  (`takeSavedPort`). A pairing port whose listener proves it holds this editor's token (`held`, `holdsToken`, the
  token minted first when none is kept) is another window's, and ends the try as the saved port does; one another
  program or another user holds is passed. The window that holds it shows in the view (`heldPort`).
- **Pairing by code.** `GET /piwi/hello` answers without a token which editor listens (`editorHello`: VS Code's
  `appName` and the window's folders); `POST /piwi/pairings` and `GET /piwi/pairings/<id>` are
  `EditorPairingRequests` of `@piwitests/core/editor-pairing`. A new request shows a notification with **Type the
  code…** and **Deny** and reveals the **Piwi Picker** view; `allowPickerPairing` asks in an input box for the code
  Piwi Picker shows (the command's `code` argument stands in for it), reads the saved port again, saves the one Piwi
  Picker reached (`pairing(true)`) and hands the token to the request with the proof of that code
  (`allowEditorPairing`), which Piwi Picker's next poll takes once. The editor never makes nor sees Piwi Picker's
  code but as typed, and cannot tell a wrong one: Piwi Picker refuses its proof.
- **The Piwi Picker view** (`piwi.picker`, `src/picker-view.ts`, its rows from `pickerRows` in
  `src/picker-pairing.ts`): the requests waiting with inline **Allow Piwi Picker to pair…** (the input box) and Deny, the pairing kept, when Piwi Picker was
  last heard from (an authorized request from an extension's `Origin`, written once a minute at most), and the port.
  Not paired, its welcome (`piwi.pickerView == unpaired`) says how to pair; **Unpair** shows once paired
  (`piwi.pickerPaired`). **Unpair** (`piwi.unpairPicker`) asks, then mints a new token, makes the requests allowed and
  not polled yet hand over nothing (`forgetTokens`), and lets go of a saved port outside the pairing ports for the
  first one free.
- **Piwi: Pair with Piwi Picker** reveals the view and says how to pair; it starts no listener and saves no port.
  **Piwi: Copy the pairing address for Piwi Picker** copies the pairing address as the browser's machine reaches it
  (`pickerPairing`: `vscode.env.asExternalUri`, which a remote window forwards), on `127.0.0.1` whatever name VS
  Code gives it (`onLoopback`): `localhost` may resolve to `[::1]`, where another program could listen.
- A run's `PIWI_EDITOR_SEND` keeps the loopback address (`runPairing`), since the reporter runs where the extension
  does. Which port it takes: [Breakpoints](#breakpoints). The extension names it to the service once the window
  listens (the saved port, Piwi Picker's pairing or a run's own) and again as the listener or the token changes
  (`piwi/setRunPairing`, `InitializationOptions.runPairing` on a restart), so a run started in a terminal that follows
  the window posts its picks here too. It starts no listener for this: a window with none names no pairing.
- One window holds the saved port, so it takes the port once the window holding it closes (`SAVED_PORT_RETRY_MS`),
  and Piwi Picker's pairing reaches every window's hub through it. A window listening on another port for a run's
  pairing keeps it.

**Who gets an answer.** The listener answers only a request whose `Host` is `127.0.0.1` or `localhost` at its port, or
at the port of the browser's machine a remote window forwards to it (`forwarded`, set as the pairing address goes
through `asExternalUri`; a 403 otherwise: a page reached under another name). Every answer to a request carrying
`x-piwi-editor-challenge` (`isEditorChallenge`), whatever its route and status, the 401, the 403, the preflight and a
failure's 500 included, carries `x-piwi-editor-proof` (`editorTokenProof` of `@piwitests/core/editor-send`, for the
port the request named).
So Piwi Picker sends the token only to a listener that holds it. The CORS headers allow the challenge header and expose
the proof's.

**The live hubs.** With the same token and the same CORS rules (an extension's origin alone is named),
`GET /piwi/live` answers `{ hubs }`: the hub of every editor service running on the machine, read at each request from
their discovery files (`readLiveHubs` of `@piwitests/editor/discovery`, in `PIWI_EDITORS_DIR` or `~/.piwi/editors`).
Each hub carries the WebSocket's address and token, the pid, version, client, workspace folders and start, never a run
channel's token. So the one pairing reaches the runs of every window, the other windows' included. A request without
the token is a 401. The addresses are loopback ones: a remote window (`vscode.env.remoteName` set) lists its own
service's hub alone (`piwi/hub` names its address), at the loopback port of the browser's machine `asExternalUri`
forwards to it, on `127.0.0.1`, once `piwi/hub` with `forwarded` made the hub take that port in `Host` (`liveHubsHere`); none when
the forward is not a loopback `http:` address (Codespaces in the browser) or the service does not answer, and the
other windows' hubs never. How the files are read:
[The discovery file](../../packages/editor/ARCHITECTURE.md#the-discovery-file) in the editor service's reference.

What it inserts:

- A recorded flow is rendered by the service first (`piwi/renderSteps`, indented for the caret's line), and the
  service's import edit goes in the same edit.
- A locator with `at`, picked while a run was paused at a breakpoint, asks `piwi/applyPick` and applies the answer as a
  workspace edit on that line. When the line holds no locator, or the file is not in the workspace, the locator goes to
  the cursor and the notification says why (`pickNotice` in `src/glue.ts`).
- With no editor open, the text goes into a new untitled editor.

## Recording

What the service does during a recording: [Recorder](../../packages/editor/ARCHITECTURE.md#recorder) in the editor
service's reference.

### Recording a test

`src/recording.ts` records a test from the editor.

- **Piwi: Record here…** asks `piwi/pageCandidates` where the caret is (`recordInto` in `src/glue.ts`): outside every
  test, function and class it records a new `test`; anywhere else, `steps` there. Ctrl+. and the Refactor… menu offer
  it as a code action (kind `refactor.piwi`) where `piwi/recordPlace` says it writes, under the service's title
  (**Piwi: record a test here…**, **Piwi: record steps here…**), recording at the line it asked about (`piwi.record`
  with the document's `uri` and the `line`); the light bulb, asked on every cursor move, does not.
- **Piwi: Record a new test file…** creates a spec first (`file`), next to the active test file or in the config's
  `testDir`.

The start page and the page expression (asked when there are several candidates) are kept in workspace state, with the
Playwright project, which is asked only when `piwi/record` answers with the list of projects.

Nothing is written before the first `piwi/recordingChanged`. Each one then replaces the recorded block (the first one
at `RecordResult.placement`), with the service's import edit (`importEdit`) in the same edit. While it records:

- the block is tinted with `piwi.recordingBlockBackground`, its first line marked in the gutter with a red dot in a
  ring (`media/recording.svg`), a gray ring while paused or after an edit of the block (`media/recording-paused.svg`),
  each with a `-dark` copy, the JetBrains plugin's glyphs byte for byte (a mark, not a menu), with a CodeLens above it: the state, the step count, and Stop, Pause or Resume;
- the status bar shows the recording;
- the recording's warnings are diagnostics. Each stays after Stop until its line is edited in place (`editedLine`); an
  edit that adds or removes a line of the block removes them all.

### Locator quick fixes

Once the recording stopped, a warning on a step with other verified locators (`RecordingStep.locators`) offers each one
as a quick fix (a `CodeActionProvider` on the diagnostic, `locatorChoices` in `src/glue.ts`).
**Piwi: use getByTestId('pay')** puts it in place of the written locator, found on the line exactly once, as one workspace
edit. None is offered while it records, since the next update writes the block again.

### Edits, recording from a paused test, and Stop

The block follows the edits made around it. Typing inside it pauses the recording: **Resume** writes it again, **Keep
my edits** stops.

A test paused in a run started here can ask to record from there (`piwi/recordRequested`). Its file is shown at the
paused line and its recording starts at once, as one at the caret, with nothing asked (`recordFromTest`: `piwi/record`
with the `handoff`); the answer's sentence is shown. A recording that cannot start (the file is being recorded into,
cannot be opened, or the service failed) is declined at once with the reason (`piwi/declineRecord`). How the hand-off
works: [Recording from a paused test](../../packages/editor/ARCHITECTURE.md#recording-from-a-paused-test) in the editor
service's reference.

Closing the file or the window stops its recording. The notification after Stop says what was written
(`recordingSummary`: `Piwi: recorded 6 steps into checkout.spec.ts.`). When `piwi/testAt` finds a test holding the
block's last line, it offers **Run** and **Verify ×3** (`RECORDED_ACTIONS`), which run `piwi.runTestAtCursor` and
`piwi.verifyTestAtCursor` at that line, as the block stands when clicked. No CodeLens offers them: the recording's lens
goes away with Stop.

### Undo during a recording

A recording is one undo step. The block's writes go through the editor that shows the file: the first one opens an
undo stop and the later ones join it (`undoStopBefore: false`; the write Stop brings closes it), so one Undo after Stop
removes the block and its imports.

Three cases start another undo step: a save during the recording (auto save included), an edit of the file between
two writes, and a write while no editor shows the file (a workspace edit is an undo step of its own).

## Testing view

### Test items

`src/test-explorer.ts` lists Piwi's tests in VS Code's Testing view while `piwi.testExplorer` is on (the default). A
change of the setting creates or disposes it (`showTestExplorer`).

It is a `TestController` whose items are the tree the service builds (`piwi/testItems`): the tests Playwright lists for
each config, a spec with changes read from its text, and the catalog's tests the checkout does not hold in a **Not in
this checkout** group. It is read again in full when the connection or the runs change, and one spec alone 300 ms after
its last edit or when it opens (`withSpec`, which puts the spec and the folders above it in place); the tree a listing
changes comes pushed (`piwi/testItemsChanged`, `itemsChanged`). The view's Refresh lists every config again
(`piwi/refresh`), then reads the tree. What the service answers:
[Test items](../../packages/editor/ARCHITECTURE.md#test-items) in the editor service's reference.

`testTree` in `src/glue.ts` adds a node per Playwright config above the service's nodes when there are several, or
when one could not be listed: its item's `error` says why. The service gives the ids, joined by `\x1f`, since VS Code
refuses `\0` in an id. An item is kept while its id stays, so its result stays too.

**What a run takes**: every item the service says is `runnable` carries the `runnable` tag (`RUNNABLE_TAG`), and the
four profiles take only items with it (`TestRunProfile.tag`), so the **Not in this checkout** group shows no Run
button, and **Run Tests** leaves it out.

### Results and test runs

**The latest results** are published as one test run (`resultsRunName`, `testOutcome`: a failure's message and line from
`TestFailure`, its headline left out where the diagnostic on the line gives it, `diagnosed`) whenever `resultsKey`
changes. A read that made items anew publishes the results again. **A run in progress** (`RunStatus.live`) is a test run
of its own (`liveRunName`), showing `liveTests` as they come. It ends once the run was read, and nothing is published
again for it.

**The run profiles**, **Run with Piwi**, **Debug with Piwi** (the Debug kind: headed, holding the failures, Piwi's
run control rather than a debug session), **Run with Piwi** of the Coverage kind and **Verify ×3 with Piwi**, send
the ids of the picked items, and of those the request excludes, to `piwi/testRuns`, then run each `RunTestsArgs` it
answers through `runTests`, each once the task before it ended (`untilRunEnds`; a cancel stops the rest), since runs
in one folder share its output folder and web server: the service gives each node the narrowest filter Playwright takes for it
([Test runs](../../packages/editor/ARCHITECTURE.md#test-runs)). The test run shows the tests under the picked items
queued, a project's node as its test. A run that names its own start
keeps it (`withRunStart`). Before a Coverage run ends, `showCoverage` adds a `FileCoverage` for each file
`piwi/coverageFiles` names for its tests, with their coverage alone (`testCoverageOf`: the lines run of the executable
ones), whose statements `loadDetailedCoverage` gives from the same answer; its output says how many tests the
instance does not know yet, which have none, and Stop while it reads ends it at once (`reading`, `endProfile`). The commands are queued in their
test run, which:

- follows the runs from its first command on (a command that ends while the next starts is kept in `endedEarly`);
- takes each command's run in progress by its ref (`LiveRun.ref`), or by its config when the service no longer keeps
  the command;
- shows each of its tests running as a worker of the command's run begins it, from the run sessions
  (`sessionChanged`, `testsBegun`), so offline and before the instance names the run too;
- ends once each command's task ended (`taskEnded`, from `tasks.onDidEndTaskProcess`, or at once for a task VS Code
  could not start) and its run was read.

A run that ended before it was followed is read from `piwi/runEnded` by its ref. 15 s after a task's end with neither,
a test no run gave a result for passes when every command exited with 0, and is an error otherwise
(`unfollowedOutcome`). **Cancel** terminates the commands' tasks and ends the test run; the tests it showed no result
for are skipped.

**A test a run's worker begins or ends** is found by Playwright's id, which the listing gives each test in each project
(`itemOf`), else by the line of its call: a loop's tests share it. A test that runs in several projects shows each
project's result on its project's node too.

**A test run's output** says what the run of this window it follows does, from its run sessions (`sessionChanged`, fed
each `piwi/runSessionChanged`): the test each worker starts, each stop and why (`pausedText`, with the stop's place as
its location), and each stop answered (`sessionLines` in `src/run-control.ts`), each line placed on the test it is of.
The run is the one a profile run's command started, by its ref, or the editor's own run in progress (`LiveRun.ref`).

The spec URIs the service answers are spelled as VS Code spells a document's (`asEditorUris`). While the view lists the
tests, the gutter's own icons give way to the Testing view's, and a test's line keeps the hover (`testHover`). The view
has no flaky result (`testOutcome` shows one as passed), so a flaky test's item carries the `flaky` tag
(`testItemTags`, `@piwi:flaky` in the view's filter), and its line ends with _flaky_ (`flakyMark`). Every known test's
item also carries its Playwright tags, `owner:<name>` and `quarantined` as tags, from `SpecTest`. An item has no
description: the view names an item by its description when it has one, in place of its title. A result is published with its own
duration (`SpecTest.resultDurationMs`): a failure's, else the longest final attempt of the catalog's latest run, none
for a run in progress. With the view off, a test with no recent result (`unknown`) has its own gutter icon, a dashed
ring. The API `activate` returns gives what the view shows (`testExplorer`).

## Connect

**Piwi: Connect…** (`connect` in `src/extension.ts`):

1. When the desktop app runs, it first lists the app beside the instance the workspace names (`connectChoices` in
   `src/glue.ts`).
2. Otherwise it asks for the instance's address, then asks the instance whether it needs a key.
3. A key comes from the browser sign-in (the device authorization Piwi Picker uses) or is pasted. While the sign-in
   waits, a picker holds the code with **Copy code**, **Copy link** and **Open browser again**; it closes with the
   sign-in, and closing it first cancels the sign-in, whose answer is then dropped.
4. Then it asks for the project, and saves the address and the project in the workspace settings and the key in
   `SecretStorage`.

A failure is said in the JetBrains plugin's words (`connectFailure`, as its `Glue.connectFailure`): a refused key, a 404
or a page that is not a Piwi instance, a read-only instance refusing the browser sign-in (its `data.errorCode`), a certificate the editor does not trust (its host and `NODE_EXTRA_CA_CERTS`), one
expired or issued for another address, HTTPS asked of an HTTP server, no answer, nothing listening, a name not found;
else the deepest cause's own message, never the bare `fetch failed`. The requests to the instance (`needsKey`,
`startSignIn`, `waitForSignIn`, `listProjects`) are in `src/connect.ts`, which uses no VS Code API and is tested against
a stub (`tests/connect.test.ts`). The order in which the service picks a connection: [Connection order and watching
`HEAD`](../../packages/editor/ARCHITECTURE.md#connection-order-and-watching-head) in the editor service's reference.

## The pure half

`src/glue.ts` is the pure half, tested without an editor (`tests/glue.test.ts`). It computes:

- the status bar item and the failures view's nodes;
- the MCP configuration to paste, and the file an open link names;
- the recorded block's text and writes, with the service's import edit, and how they follow a change (`writeBlock`,
  `followBlock`, `followEdit`), and the quick fixes of a recorded line's warning (`locatorChoices`);
- what runs the test at a line (`testAtRun`);
- the Testing view's tree and results (`testTree`, `withSpec`, `testOutcome`).

`src/connect.ts`, `src/breakpoints.ts`, `src/send-listener.ts` and `src/run-control.ts` use no VS Code API either, each
with its unit test.

## Keybindings

The default keybindings (`contributes.keybindings`) are the editor service's chord table (`packages/editor/src/keys.ts`),
which the JetBrains plugin binds in its `$default` keymap too:

| Chord (`cmd` instead of `ctrl` on macOS) | Command                                                                                  |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| `ctrl+shift+alt+r`                       | `piwi.record` in a TypeScript or JavaScript editor, `piwi.stopRecording` while recording |
| `ctrl+shift+alt+f`                       | `piwi.rerunFailing`                                                                      |
| `ctrl+shift+alt+k`                       | `piwi.runTestAtCursor`, in a TypeScript or JavaScript editor                             |
| `ctrl+shift+alt+b`                       | `piwi.openFailures`                                                                      |

`piwi.record` and `piwi.runTestAtCursor` act only in a focused TypeScript or JavaScript editor, the others there and in
a focused view of Piwi's (`CHORD_CONTEXT`), as in a JetBrains IDE, where a chord may then share its key with an action
acting elsewhere alone.

**VS Code** binds `ctrl+shift+alt` (`cmd` on macOS) with these letters, checked in the `microsoft/vscode` sources
(1.145): `a`, `c`, `g`, `i` (Linux only), `l`, `n` (VS Code for the Web only) and `o` (`VSCODE_TAKEN`). It binds none of
Piwi's. `ctrl+alt+<key>` and the `ctrl+k` chords are taken too.

**The JetBrains IDEs**: what each keymap bundled with WebStorm, IntelliJ IDEA Ultimate, Rider, PyCharm, PhpStorm,
GoLand and RubyMine binds to the chords is
`apps/jetbrains/keymap-chords.json`, against which `packages/editor/tests/keys.test.ts` checks the table; a keymap where
a chord is another action's takes another letter ([`apps/jetbrains/ARCHITECTURE.md`](../jetbrains/ARCHITECTURE.md#keymaps)).

**A run's controls** ([Run control](#run-control)) take the debugger's keys instead, only while they apply and the
debugger does not take the key: Stop while no debug session runs (`!inDebugMode`), the others while none is paused
(`debugState != 'stopped'`), the only state in which the debugger's continue and step keys act:

| Key                             | Command                                                                                                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `shift+f5`                      | `piwi.stopRun`                                                                                                             |
| `f5`                            | `piwi.resumeRun`, which does nothing for two seconds after an answer (`piwi.runResumed`) rather than start a debug session |
| `f10`                           | `piwi.stepRun`                                                                                                             |
| `shift+f11`                     | `piwi.finishRun`                                                                                                           |
| `ctrl+f10` (`cmd+f10` on macOS) | `piwi.runToCursor`, in a focused editor                                                                                    |

**Pause** has no default key: it applies for as long as a test runs, and a key bound that long takes one from the
workbench (`f6` moves the focus between parts).

## Changelog

The Marketplace's Changelog tab shows the package's `CHANGELOG.md`. `reusable-publish-vscode.yml` writes it before
`vsce package`, from the `ide` entries of the root `CHANGELOG.md`, under their version and section
(`node scripts/ide-changelog.mjs --format md --all > apps/vscode/CHANGELOG.md` from the repository root). A commit with
the `ide` scope is what puts a line in it. The file is gitignored, and `.vscodeignore` lets it into the VSIX.

## Screenshots

`scripts/take-screenshots.mjs` writes the extension's illustrations, `apps/docs/public/screenshots/vscode-*.png`, shown
by the docs, the README and the Marketplace README. It:

- opens the fixture project of `scripts/lib/editor-fixture.mjs` (a small shop's suite with one brittle locator, two CI
  failures and a local run since) against the stub instance the same module serves, which answers the cases of the
  spec the service names (the nightly suite checks the spec's lens counts its own three tests) and each test's history
  over fourteen runs, which its card reads (`testHistory`);
- runs the VS Code that `scripts/lib/vscode-window.mjs` downloads, at the release `VSCODE_VERSION` pins (moved on
  purpose, since the workbench's DOM changes between releases);
- drives the window with Playwright's Electron support.

On Linux, run it under Xvfb at twice the window size for 2× images:
`xvfb-run -a -s "-screen 0 2880x1800x24" node scripts/take-screenshots.mjs`. A scene is a function of `SCENES`. A scene
that fails leaves `vscode-<scene>-failed.png`, the window as it stood, in the temporary directory.

The `run-control` scenes share one run of the coupon test, started with **Run the test at the cursor**. Its task's
`npx playwright` finds the stand-in command `scripts/lib/run-worker.mjs` writes into the fixture, which hands the
script the run channel, and the script plays the run's worker there, as the integration suite does: its reporter takes
every code action (`RUN_TAKES`), answers a count at the cursor with one match and lists three kept responses, which
`run-control-code` shows in Mock a request's list. The paused page is the fixture shop's page, rendered by Playwright's
Chromium. The window keeps its secrets in a file (`--password-store=basic`): without an OS keyring, `SecretStorage`
never answers and no run starts.

`scripts/record-loop.mjs` films the docs' loop of a recording, `apps/docs/public/videos/editor-recording-loop.mp4`, on
the same fixture: VS Code and the browser the fixture's own Playwright opens (this repository's, which `writeWorkspace`
copies into its `node_modules`) side by side on one Xvfb screen, which ffmpeg captures. The browser takes its place from
the loop's Playwright config (`--window-position`, `--window-size`), and the script drives it over its debugging port,
as a person's trusted input. The stub instance lists the page object method the coupon's steps fold into.

The JetBrains plugin's script reuses the fixture, so a change to the fixture means recapturing both sets. What was found
about driving VS Code this way is recorded in
[`proposals/real-editor-checks.md`](../../proposals/real-editor-checks.md).

## Nightly suite

The nightly suite (`tests/e2e/`, `npm run vscode:test:e2e`) opens the same fixture, in one window for
`editor.spec.mjs`. It asserts on
the workbench's DOM what the in-process suites check as answers: the status bar's counts, the Problems panel's rows,
the quick fixes, the hover, CodeLens, the failures view and the Testing view. It also checks the layout: no row of
lenses of the active editor, at the window's width and in an editor half as wide, is cut short (its text past its
box, or its box past the code's area), and a flaky test's line says so. `failures-states.spec.mjs` opens a window of its
own for six states of the failures view without a failure to list: a run with no failure, no run yet and no project
chosen, from the stub (`startStub`'s `latest`), an instance that does not answer, one that asks for a key, and none
named. It holds the view's sentence and link rows, or its welcome and buttons, to
`packages/editor/tests/golden/failures-view.json`; the loading, desktop-app and baseline states are held there by the
unit tests alone.

`.github/workflows/nightly-vscode.yml` runs it every night and on demand, not on pull requests. A failure leaves the
HTML report, with a screenshot of the window.

- Find elements by ARIA role and name where the workbench gives one
  (`getByRole('tree', { name: 'Test Explorer' })`), and by a class name only where it does not.
- A step that opens a menu or a hover clears the notification toasts first (`clearNotifications`).

## Integration suite

The integration suite (`tests/integration/`) starts a stub instance, writes a fixture repository, and drives VS Code
(downloaded by `@vscode/test-electron`). CI runs it on pull requests that change the extension
(`reusable-e2e-vscode.yml`, from `ci.yml`). It drives VS Code in two ways:

- through its public commands (`vscode.executeCodeActionProvider`, `vscode.executeCodeLensProvider`, …);
- through the API `activate` returns:
  - `pageCandidates`: the service's answer for a position;
  - `failureChildren`: the failures view's nodes;
  - `lastRun`: the command a breakpoint's run was given;
  - `gutter`: the tests last drawn in a file's gutter;
  - `coverage`: a file's coverage answer, and whether its marks are shown;
  - `testExplorer`: the Testing view's tests, with the result last shown for each;
  - `runSessions`, `executionPoints`, `pausedPage` and `caretCount`: a run's stops, as a fake worker on the run
    channel plays them, and the code written there, a check's included, whose hand-off it plays too.
  - `openDebugLink`: a debug link, its prompt answered, then its run's stop as a fake worker plays it.
